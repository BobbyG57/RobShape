import { DurableObject } from 'cloudflare:workers';
import type { Env } from './worker';
import { CHUNK, fail, isFull, json, MB, okId, readBody } from './http';

/**
 * Every document, folder, version list and edit lock, in one SQLite database, so checking a lock and saving
 * happen as one step.
 *
 *   GET  /api/me                              who you are, storage used
 *   GET  /api/library?since=<seq>             folders and documents changed since then, what was deleted, who is editing what
 *   POST /api/library                         { docs, folders, goneDocs, goneFolders }: names, places, trash, thumbnails
 *   POST /api/docs/<id>/lock                  { session, device, label, takeOver }: start or keep editing
 *   POST /api/docs/<id>/unlock                { session }
 *   POST /api/docs/<id>/files                 { files }: imported files it uses; answers which are not stored yet
 *   GET  /api/docs/<id>/doc | versions        gzipped JSON, revision in x-rev
 *   PUT  /api/docs/<id>/doc | versions ?base=<rev you started from>&session=&device=
 *
 * A save is refused when someone else holds the lock (423), when the document moved on since `base` (409) or when
 * it was deleted (410), so nobody's work is ever overwritten; the app then keeps the refused work as a copy.
 */

/** A lock lasts this long after the last sign of life from the page holding it. */
const LOCK_MS = 150_000;
const MAX_CONTENT = 25 * MB;
const MAX_LIST = 5 * MB;
/** The free plan's allowance for everything together. */
const LIMIT = 5 * 1024 * MB;
/** Storage objects emptied per request (the free plan allows 50 calls each). */
const SWEEP = 40;

type Kind = 'doc' | 'versions';
type LockRow = { doc: string; session: string; user: string; device: string; label: string; since: number; expires: number };

export class LibraryStore extends DurableObject<Env> {
  private sql: SqlStorage;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS seq (one INTEGER PRIMARY KEY CHECK (one = 1), n INTEGER);
      INSERT OR IGNORE INTO seq VALUES (1, 0);
      CREATE TABLE IF NOT EXISTS docs (id TEXT PRIMARY KEY, meta TEXT, seq INTEGER, rev INTEGER DEFAULT 0, vrev INTEGER DEFAULT 0, savedBy TEXT, savedAt INTEGER, device TEXT, vdevice TEXT);
      CREATE TABLE IF NOT EXISTS folders (id TEXT PRIMARY KEY, meta TEXT, seq INTEGER);
      CREATE TABLE IF NOT EXISTS gone (id TEXT PRIMARY KEY, kind TEXT, seq INTEGER);
      CREATE TABLE IF NOT EXISTS content (doc TEXT, kind TEXT, n INTEGER, data BLOB, PRIMARY KEY (doc, kind, n)) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS files (id TEXT PRIMARY KEY, size INTEGER);
      CREATE TABLE IF NOT EXISTS docFiles (doc TEXT, file TEXT, PRIMARY KEY (doc, file)) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS sweep (file TEXT PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS locks (doc TEXT PRIMARY KEY, session TEXT, user TEXT, device TEXT, label TEXT, since INTEGER, expires INTEGER);
    `);
  }

  async fetch(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const user = req.headers.get('x-user')!;
    const route = `${req.method} ${url.pathname}`;
    try {
      if (route === 'GET /api/me') return json({ email: user, used: this.used(), limit: LIMIT });
      if (route === 'GET /api/library') return json(this.changes(Number(url.searchParams.get('since')) || 0, user));
      if (route === 'POST /api/library') {
        const b = await this.body(req);
        if (!b) return fail('Too large', 413);
        this.edit(b);
        await this.sweep();
        return json({ ok: true });
      }
      const m = /^\/api\/docs\/([^/]+)\/(\w+)$/.exec(url.pathname);
      if (!m || !okId(m[1])) return fail('Not found', 404);
      const [, id, what] = m;
      if (what === 'doc' || what === 'versions') {
        if (req.method === 'GET') return this.read(id, what);
        if (req.method === 'PUT') {
          const data = await readBody(req, MAX_CONTENT);
          if (!data) return fail('This document is too large to save online', 413);
          return this.write(id, what, data, Number(url.searchParams.get('base')), url.searchParams.get('session') ?? '', url.searchParams.get('device') ?? '', user);
        }
      }
      if (req.method === 'POST') {
        const b = await this.body(req);
        if (!b) return fail('Too large', 413);
        if (what === 'lock') return this.lock(id, b, user);
        if (what === 'unlock') {
          this.sql.exec('DELETE FROM locks WHERE doc = ? AND session = ?', id, String(b.session));
          return json({ ok: true });
        }
        if (what === 'files') return this.useFiles(id, b);
      }
      return fail('Not found', 404);
    } catch (err) {
      if (isFull(err)) return fail('Online storage is full', 507);
      if (err instanceof SyntaxError) return fail('Bad request', 400);
      throw err;
    }
  }

  private async body(req: Request): Promise<Record<string, any> | null> {
    const raw = await readBody(req, MAX_LIST);
    if (!raw) return null;
    const v = JSON.parse(new TextDecoder().decode(raw));
    if (!v || typeof v !== 'object') throw new SyntaxError('not an object');
    return v;
  }

  private next() {
    return this.sql.exec<{ n: number }>('UPDATE seq SET n = n + 1 RETURNING n').one().n;
  }
  private used() {
    return this.sql.databaseSize + (this.sql.exec<{ s: number | null }>('SELECT SUM(size) s FROM files').one().s ?? 0);
  }
  private isGone(id: string) {
    return this.sql.exec('SELECT 1 FROM gone WHERE id = ?', id).toArray().length > 0;
  }
  private doc(id: string) {
    return this.sql.exec<{ rev: number; vrev: number; device: string | null; vdevice: string | null }>('SELECT rev, vrev, device, vdevice FROM docs WHERE id = ?', id).toArray()[0];
  }
  /** The live lock on a document, if any. */
  private holder(id: string) {
    return this.sql.exec<LockRow>('SELECT * FROM locks WHERE doc = ? AND expires > ?', id, Date.now()).toArray()[0];
  }
  private lockInfo = (l: LockRow, user: string) => ({ doc: l.doc, session: l.session, user: l.user, label: l.label, since: l.since, you: l.user === user });

  // ---- library ----
  private changes(since: number, user: string) {
    const seq = this.sql.exec<{ n: number }>('SELECT n FROM seq').one().n;
    // a document shows up once its content has arrived
    const docs = this.sql
      .exec<{ meta: string; rev: number; vrev: number; savedBy: string | null }>('SELECT meta, rev, vrev, savedBy FROM docs WHERE seq > ? AND rev > 0', since)
      .toArray()
      .map((r) => ({ ...JSON.parse(r.meta), rev: r.rev, vrev: r.vrev, savedBy: r.savedBy }));
    const folders = this.sql.exec<{ meta: string }>('SELECT meta FROM folders WHERE seq > ?', since).toArray().map((r) => JSON.parse(r.meta));
    const gone = this.sql.exec<{ id: string; kind: string }>('SELECT id, kind FROM gone WHERE seq > ?', since).toArray();
    const locks = this.sql.exec<LockRow>('SELECT * FROM locks WHERE expires > ?', Date.now()).toArray().map((l) => this.lockInfo(l, user));
    return { seq, docs, folders, goneDocs: gone.filter((g) => g.kind === 'doc').map((g) => g.id), goneFolders: gone.filter((g) => g.kind === 'folder').map((g) => g.id), locks };
  }

  private edit(b: Record<string, any>) {
    this.ctx.storage.transactionSync(() => {
      const n = this.next();
      for (const [table, rows] of [['docs', b.docs], ['folders', b.folders]] as const) {
        for (const r of Array.isArray(rows) ? rows : []) {
          if (!okId(r?.id) || typeof r.name !== 'string' || this.isGone(r.id)) continue;
          this.sql.exec(`INSERT INTO ${table} (id, meta, seq) VALUES (?, ?, ?) ON CONFLICT (id) DO UPDATE SET meta = excluded.meta, seq = excluded.seq`, r.id, JSON.stringify(r), n);
        }
      }
      for (const id of Array.isArray(b.goneFolders) ? b.goneFolders : []) {
        if (!okId(id)) continue;
        this.sql.exec('DELETE FROM folders WHERE id = ?', id);
        this.sql.exec(`INSERT OR REPLACE INTO gone VALUES (?, 'folder', ?)`, id, n);
      }
      for (const id of Array.isArray(b.goneDocs) ? b.goneDocs : []) {
        if (!okId(id)) continue;
        // its imported files go too, unless another document uses them
        this.sql.exec(
          `INSERT OR IGNORE INTO sweep SELECT file FROM docFiles a WHERE doc = ?1 AND NOT EXISTS (SELECT 1 FROM docFiles b WHERE b.file = a.file AND b.doc <> ?1)`,
          id,
        );
        for (const t of ['docFiles', 'content', 'locks']) this.sql.exec(`DELETE FROM ${t} WHERE doc = ?`, id);
        this.sql.exec('DELETE FROM docs WHERE id = ?', id);
        this.sql.exec('DELETE FROM files WHERE id IN (SELECT file FROM sweep)');
        this.sql.exec(`INSERT OR REPLACE INTO gone VALUES (?, 'doc', ?)`, id, n);
      }
    });
  }

  /** Empty the storage of files nothing uses, a few at a time. */
  private async sweep() {
    for (const { file } of this.sql.exec<{ file: string }>('SELECT file FROM sweep LIMIT ?', SWEEP).toArray()) {
      await this.env.FILES.getByName(file).destroy();
      this.sql.exec('DELETE FROM sweep WHERE file = ?', file);
    }
  }

  // ---- locks ----
  private lock(id: string, b: Record<string, any>, user: string) {
    if (!okId(b.session) || !okId(b.device)) return fail('Bad request', 400);
    if (this.isGone(id)) return fail('This document was deleted', 410);
    const now = Date.now();
    const cur = this.holder(id);
    const d = this.doc(id);
    const revs = { rev: d?.rev ?? 0, vrev: d?.vrev ?? 0 };
    // your own lock can be taken over: silently from the same browser, by asking from another computer
    const free = !cur || cur.session === b.session || (cur.user === user && (b.takeOver === true || (b.opening === true && cur.device === b.device)));
    if (!free) return json({ held: false, by: this.lockInfo(cur, user), ...revs });
    const since = cur?.session === b.session ? cur.since : now;
    this.sql.exec('INSERT OR REPLACE INTO locks VALUES (?, ?, ?, ?, ?, ?, ?)', id, b.session, user, b.device, String(b.label ?? '').slice(0, 80), since, now + LOCK_MS);
    return json({ held: true, ...revs });
  }

  // ---- content ----
  private read(id: string, kind: Kind) {
    const d = this.doc(id);
    const rev = kind === 'doc' ? d?.rev : d?.vrev;
    if (!rev) return fail('No such document', 404);
    const rows = this.sql.exec<{ data: ArrayBuffer }>('SELECT data FROM content WHERE doc = ? AND kind = ? ORDER BY n', id, kind).toArray();
    return new Response(new Blob(rows.map((r) => r.data)), { headers: { 'content-type': 'application/octet-stream', 'cache-control': 'no-store', 'x-rev': String(rev) } });
  }

  private write(id: string, kind: Kind, data: Uint8Array, base: number, session: string, device: string, user: string) {
    if (!data.byteLength || !Number.isInteger(base)) return fail('Bad request', 400);
    return this.ctx.storage.transactionSync(() => {
      if (this.isGone(id)) return fail('This document was deleted', 410);
      const d = this.doc(id);
      if (!d) return fail('No such document', 404);
      const cur = this.holder(id);
      if (cur && cur.session !== session) return fail('Someone else is editing this document', 423, { by: this.lockInfo(cur, user) });
      const have = kind === 'doc' ? d.rev : d.vrev;
      // yours: the last save came from this same browser, whose reply must have got lost on the way
      const yours = !!device && have === base + 1 && device === (kind === 'doc' ? d.device : d.vdevice);
      if (have !== base && !yours) return fail('This document changed since you opened it', 409, { rev: have });
      const rev = have + 1;
      this.sql.exec('DELETE FROM content WHERE doc = ? AND kind = ?', id, kind);
      for (let n = 0; n * CHUNK < data.byteLength; n++) this.sql.exec('INSERT INTO content VALUES (?, ?, ?, ?)', id, kind, n, data.slice(n * CHUNK, (n + 1) * CHUNK));
      this.sql.exec(`UPDATE docs SET ${kind === 'doc' ? 'rev = ?, device = ?' : 'vrev = ?, vdevice = ?'}, seq = ?, savedBy = ?, savedAt = ? WHERE id = ?`, rev, device, this.next(), user, Date.now(), id);
      return json({ rev });
    });
  }

  // ---- imported files ----
  /** Files stay tied to a document until it is deleted, so undo and versions always find them. */
  private useFiles(id: string, b: Record<string, any>) {
    const ids: string[] = (Array.isArray(b.files) ? b.files : []).filter(okId);
    if (this.isGone(id)) return fail('This document was deleted', 410);
    if (!this.doc(id)) return fail('No such document', 404);
    const missing: string[] = [];
    this.ctx.storage.transactionSync(() => {
      for (const f of ids) {
        this.sql.exec('INSERT OR IGNORE INTO docFiles VALUES (?, ?)', id, f);
        if (!this.sql.exec('SELECT 1 FROM files WHERE id = ?', f).toArray().length) missing.push(f);
      }
    });
    return json({ missing });
  }

  fileStored(id: string, size: number) {
    this.sql.exec('INSERT OR REPLACE INTO files VALUES (?, ?)', id, size);
    this.sql.exec('DELETE FROM sweep WHERE file = ?', id);
  }
}
