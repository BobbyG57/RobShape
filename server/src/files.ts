import { DurableObject } from 'cloudflare:workers';
import type { Env } from './worker';
import { CHUNK, fail, isFull, json, okId, readBody } from './http';

/**
 * One imported file (its STEP bytes and meshes, already gzipped by the app). Stored once and never changed.
 *   PUT  /api/files/<id>/parts/<n>?upload=<upload id>   up to 1 MB each, any order, safe to repeat
 *   POST /api/files/<id>/done                           (see worker.ts) checks nothing is missing, then it counts
 *   GET  /api/files/<id>
 * Parts belong to an upload, so two computers sending the same file at once can't mix theirs up.
 */
export class FileStore extends DurableObject<Env> {
  private sql: SqlStorage;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
  }

  private setup() {
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS parts (upload TEXT, n INTEGER, data BLOB, PRIMARY KEY (upload, n)) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS done (one INTEGER PRIMARY KEY CHECK (one = 1), upload TEXT, parts INTEGER, size INTEGER);
    `);
  }
  private info() {
    const made = this.sql.exec(`SELECT 1 FROM sqlite_master WHERE name = 'done'`).toArray().length;
    return made ? this.sql.exec<{ upload: string; parts: number; size: number }>('SELECT upload, parts, size FROM done').toArray()[0] : undefined;
  }

  async fetch(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const part = /\/parts\/(\d{1,5})$/.exec(url.pathname);
    if (req.method === 'PUT' && part) {
      if (this.info()) return json({ ok: true, already: true });
      const upload = url.searchParams.get('upload');
      if (!okId(upload)) return fail('Bad upload id', 400);
      const data = await readBody(req, CHUNK);
      if (!data) return fail('That part is too large', 413);
      try {
        this.setup();
        this.sql.exec('INSERT OR REPLACE INTO parts VALUES (?, ?, ?)', upload, Number(part[1]), data);
      } catch (err) {
        if (isFull(err)) return fail('Online storage is full', 507);
        throw err;
      }
      return json({ ok: true });
    }
    if (req.method === 'GET' && /\/api\/files\/[^/]+$/.test(url.pathname)) {
      const info = this.info();
      if (!info) return fail('No such file', 404);
      let n = 0;
      const body = new ReadableStream<Uint8Array>({
        pull: (c) => {
          if (n >= info.parts) return c.close();
          const row = this.sql.exec<{ data: ArrayBuffer }>('SELECT data FROM parts WHERE upload = ? AND n = ?', info.upload, n++).toArray()[0];
          if (!row) return c.error(new Error('A part of this file is missing'));
          c.enqueue(new Uint8Array(row.data));
        },
      });
      return new Response(body, { headers: { 'content-type': 'application/octet-stream', 'cache-control': 'no-store', 'x-size': String(info.size) } });
    }
    return fail('Not found', 404);
  }

  /** The upload is complete: keep it and drop any other half-finished ones. Returns the stored size, or null if parts are missing. */
  finish(upload: string, parts: number, size: number): number | null {
    const have = this.info();
    if (have) return have.size;
    this.setup();
    const got = this.sql
      .exec<{ n: number; top: number | null; size: number | null }>('SELECT COUNT(*) n, MAX(n) top, SUM(LENGTH(data)) size FROM parts WHERE upload = ?', upload)
      .one();
    if (parts < 1 || got.n !== parts || got.top !== parts - 1 || got.size !== size) return null;
    this.ctx.storage.transactionSync(() => {
      this.sql.exec('DELETE FROM parts WHERE upload <> ?', upload);
      this.sql.exec('INSERT INTO done VALUES (1, ?, ?, ?)', upload, parts, size);
    });
    return size;
  }

  /** No document uses this file any more. */
  async destroy() {
    await this.ctx.storage.deleteAll();
  }
}
