import { useEffect, useState } from 'react';
import { normalizeDocument, type RsDocument } from '../model/document';
import { importIds, pack, readImport, unpack, writeImport, type ImportData } from '../model/docFile';
import { hooks } from '../model/hooks';
import { openDb, idb } from '../model/idb.js';
import {
  adoptLibrary,
  createDoc,
  deleteForever,
  localDoc,
  loadLibrary,
  putServerDoc,
  updateLibrary,
  type DocMeta,
  type Folder,
  type Library,
} from '../model/library';
import { forgetVersions, listVersions, setVersions, type Version } from '../model/versions';
import { ApiError, call, callJson, uploadFile, type LockInfo, type Trouble } from './api';

/**
 * Online saving. The browser's own storage stays the first place everything is written, so work survives a dropped
 * connection; this keeps it and the server in step.
 *
 * What still has to be sent is remembered in IndexedDB ("docs" store, key "sync"), shared by every tab of this browser.
 * Each document has a revision number on the server. A save says which revision it started from; if the server has
 * moved on, or the document was deleted, our work is kept as a separate copy instead of overwriting anything.
 */

interface DocSync {
  /** server revisions this browser's copy matches */
  rev: number;
  vrev: number;
  /** changes not sent yet (a count, so a change made while sending is not missed); 0 = none */
  dirty: number;
  vdirty: number;
}
interface SyncRecord {
  /** documents that live online. Any other document in the library is only in this browser. */
  docs: Record<string, DocSync>;
  folders: Record<string, 1>;
  /** names, places and thumbnails to send: id -> change count */
  meta: Record<string, number>;
  fmeta: Record<string, number>;
  goneDocs: string[];
  goneFolders: string[];
}

export interface OnlineStatus {
  state: 'starting' | 'ok' | 'busy' | Trouble;
  /** what is being sent or fetched */
  doing?: string;
  error?: string;
  /** documents with changes still to send */
  waiting: number;
  email?: string;
  used?: number;
  limit?: number;
}

const KEY = 'sync';
const empty = (): SyncRecord => ({ docs: {}, folders: {}, meta: {}, fmeta: {}, goneDocs: [], goneFolders: [] });
export const SESSION = 's' + crypto.randomUUID();
let channel: BroadcastChannel | null = null;

/** This browser, remembered between visits. */
export function deviceId() {
  let id = localStorage.getItem('robshape.device');
  if (!id) localStorage.setItem('robshape.device', (id = 'd' + crypto.randomUUID()));
  return id;
}

// ---- the record: read, change and write in one transaction, so tabs can't undo each other's notes ----
let rec: SyncRecord = empty();

function change(fn: (r: SyncRecord) => void): Promise<SyncRecord> {
  return openDb().then(
    (db) =>
      new Promise((resolve, reject) => {
        const tx = db.transaction('docs', 'readwrite');
        const store = tx.objectStore('docs');
        const get = store.get(KEY);
        get.onsuccess = () => {
          const r: SyncRecord = { ...empty(), ...get.result };
          fn(r);
          store.put(r, KEY);
          rec = r;
        };
        tx.oncomplete = () => {
          tell({ waiting: waitingCount(rec) });
          resolve(rec);
        };
        tx.onerror = tx.onabort = () => reject(tx.error);
      }),
  );
}
const waitingCount = (r: SyncRecord) => Object.values(r.docs).filter((d) => d.dirty || d.vdirty).length;

// ---- status and locks, for the page ----
let status: OnlineStatus = { state: 'starting', waiting: 0 };
let locks: LockInfo[] = [];
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((l) => l());
function tell(s: Partial<OnlineStatus>) {
  status = { ...status, ...s };
  emit();
}
function useOnline<T>(read: () => T): T {
  const [, bump] = useState(0);
  useEffect(() => {
    const l = () => bump((n) => n + 1);
    listeners.add(l);
    l();
    return () => void listeners.delete(l);
  }, []);
  return read();
}
export const useOnlineStatus = () => useOnline(() => status);
/** Who else has each document open for editing. */
export const useLocks = () => useOnline(() => locks.filter((l) => l.session !== SESSION));
/** Documents in the library that are only in this browser. */
export const useLocalOnly = (lib: Library | null) => useOnline(() => (status.state === 'starting' ? [] : (lib?.docs.filter((d) => !rec.docs[d.id]) ?? [])));

export const isOnlineDoc = (id: string) => !!rec.docs[id];
export const docSync = (id: string): DocSync | undefined => rec.docs[id];
export const otherLock = (id: string) => locks.find((l) => l.doc === id && l.session !== SESSION);

/** Set by editing.ts. moved: our unsent work on an open document was kept as another document. refused: someone else holds the lock. */
export const events: { moved?: (from: string, to: string) => void; refused?: (id: string, by: LockInfo) => void } = {};

function report(err: unknown) {
  if (err instanceof ApiError) tell({ state: err.trouble, error: err.message, doing: undefined });
  else tell({ state: 'refused', error: err instanceof Error ? err.message : String(err), doing: undefined });
}

// ---- noticing changes made in this browser ----
const metaOf = (d: DocMeta) => ({ id: d.id, name: d.name, folder: d.folder, created: d.created, modified: d.modified, thumb: d.thumb, trashed: d.trashed, studios: d.studios, assemblies: d.assemblies });
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

async function libraryChanged(prev: Library, next: Library) {
  const was = new Map(prev.docs.map((d) => [d.id, d]));
  const wasF = new Map(prev.folders.map((f) => [f.id, f]));
  await change((r) => {
    for (const d of next.docs) {
      const old = was.get(d.id);
      if (!old) r.docs[d.id] ??= { rev: 0, vrev: 0, dirty: 1, vdirty: 0 }; // made here: goes online
      if (r.docs[d.id] && (!old || !same(metaOf(old), metaOf(d)))) r.meta[d.id] = (r.meta[d.id] ?? 0) + 1;
      was.delete(d.id);
    }
    for (const id of was.keys()) if (r.docs[id]) forget(r, id, true);
    for (const f of next.folders) {
      const old = wasF.get(f.id);
      if (!old || (r.folders[f.id] && !same(old, f))) r.fmeta[f.id] = (r.fmeta[f.id] ?? 0) + 1;
      wasF.delete(f.id);
    }
    for (const id of wasF.keys()) {
      delete r.fmeta[id];
      if (r.folders[id]) r.goneFolders.push(id);
      delete r.folders[id];
    }
  });
  schedule();
}
function forget(r: SyncRecord, id: string, deleted: boolean) {
  delete r.docs[id];
  delete r.meta[id];
  if (deleted) r.goneDocs.push(id);
}
const touched = (key: 'dirty' | 'vdirty') => async (id: string) => {
  if (!rec.docs[id]) return;
  await change((r) => { if (r.docs[id]) r.docs[id][key]++; });
  schedule();
};

// ---- sending ----
const SEND_DELAY = 1500;
let timer: ReturnType<typeof setTimeout> | undefined;
let retry = 0;
function schedule(ms = SEND_DELAY) {
  clearTimeout(timer);
  timer = setTimeout(() => void syncNow(), ms);
}

let running: Promise<void> | null = null;
let again = false;
/** Send what is waiting, then fetch what changed. One at a time, across all tabs of this browser. */
export function syncNow(): Promise<void> {
  if (running) {
    again = true;
    return running;
  }
  running = navigator.locks
    .request('robshape-sync', async () => {
      do {
        again = false;
        const refused = await sendAll();
        await fetchLibrary();
        if (refused) throw refused;
      } while (again);
    })
    .then(
      () => {
        retry = 0;
        tell({ state: 'ok', error: undefined, doing: undefined });
      },
      (err) => {
        report(err);
        // keep trying, further apart each time; coming back online or to the page tries at once
        if (!(err instanceof ApiError) || err.trouble !== 'signedOut') schedule(Math.min(120_000, 5000 * 2 ** retry++));
      },
    )
    .finally(() => (running = null));
  return running;
}

/** Returns the problem when a document can't be saved online (too large, say); the others are still sent. */
async function sendAll(): Promise<ApiError | null> {
  let r = await change(() => undefined);
  const lib = await loadLibrary();

  // folders and names first: a document needs its entry before its content
  for (const id of Object.keys(r.docs)) {
    // a folder that was only in this browser goes online with the first document put in it
    const d = lib.docs.find((x) => x.id === id);
    for (let f = lib.folders.find((x) => x.id === d?.folder), n = 0; f && n < 50; f = lib.folders.find((x) => x.id === f!.parent), n++) {
      if (!r.folders[f.id]) r.fmeta[f.id] ??= 1;
    }
  }
  const docs = lib.docs.filter((d) => r.meta[d.id] && r.docs[d.id]);
  const folders = lib.folders.filter((f) => r.fmeta[f.id]);
  if (docs.length || folders.length || r.goneDocs.length || r.goneFolders.length) {
    await callJson('POST', '/library', { docs: docs.map(metaOf), folders, goneDocs: r.goneDocs, goneFolders: r.goneFolders });
    const sent = r;
    r = await change((now) => {
      for (const d of docs) if (now.meta[d.id] === sent.meta[d.id]) delete now.meta[d.id];
      for (const f of folders) {
        now.folders[f.id] = 1;
        if ((now.fmeta[f.id] ?? 1) === sent.fmeta[f.id]) delete now.fmeta[f.id];
      }
      now.goneDocs = now.goneDocs.filter((x) => !sent.goneDocs.includes(x));
      now.goneFolders = now.goneFolders.filter((x) => !sent.goneFolders.includes(x));
    });
  }

  const todo = Object.keys(r.docs).filter((id) => r.docs[id].dirty || r.docs[id].vdirty);
  let trouble: ApiError | null = null;
  for (const [n, id] of todo.entries()) {
    const name = lib.docs.find((d) => d.id === id)?.name ?? 'document';
    tell({ state: 'busy', doing: todo.length > 1 ? `Saving ${name} (${n + 1} of ${todo.length})` : 'Saving' });
    try {
      await sendDoc(id, name, lib);
    } catch (err) {
      if (!(err instanceof ApiError) || err.trouble !== 'refused') throw err;
      if (err.status === 423) events.refused?.(id, err.data.by as LockInfo); // stays waiting until they are done
      else trouble = err; // this one can't be saved online; still send the others
    }
  }
  return trouble;
}

async function sendDoc(id: string, name: string, lib: Library) {
  const seen = rec.docs[id];
  if (!seen) return;
  const doc = await localDoc(id);
  if (!doc) return void (await change((r) => { if (r.docs[id]) r.docs[id].dirty = 0; }));
  const versions = seen.vdirty ? await listVersions(id) : [];

  try {
    const { missing } = await callJson<{ missing: string[] }>('POST', `/docs/${id}/files`, { files: [...filesOf([doc, ...versions.map((v) => v.doc)])] });
    for (const [n, f] of missing.entries()) {
      const data = await readImport(f);
      if (!data) continue; // not in this browser either
      tell({ state: 'busy', doing: `Uploading ${name}: imported file ${n + 1} of ${missing.length}` });
      await uploadFile(f, await pack(data));
    }
    if (seen.dirty) {
      const { rev } = await callJson<{ rev: number }>('PUT', `/docs/${id}/doc?base=${seen.rev}&session=${SESSION}&device=${deviceId()}`, await pack(doc));
      await change((r) => {
        const d = r.docs[id];
        if (d) Object.assign(d, { rev, dirty: d.dirty === seen.dirty ? 0 : d.dirty });
      });
    }
    if (seen.vdirty) await sendVersions(id, versions, seen);
  } catch (err) {
    if (err instanceof ApiError && (err.status === 409 || err.status === 410) && rec.docs[id]) await keepAsCopy(id, doc, lib, err.status === 410);
    else throw err;
  }
}

async function sendVersions(id: string, mine: Version[], seen: DocSync) {
  let list = mine;
  let base = seen.vrev;
  for (let attempt = 0; ; attempt++) {
    try {
      const { rev } = await callJson<{ rev: number }>('PUT', `/docs/${id}/versions?base=${base}&session=${SESSION}&device=${deviceId()}`, await pack(list));
      if (list !== mine) await setVersions(id, list, true);
      await change((r) => {
        const d = r.docs[id];
        if (d) Object.assign(d, { vrev: rev, vdirty: d.vdirty === seen.vdirty ? 0 : d.vdirty });
      });
      return;
    } catch (err) {
      if (!(err instanceof ApiError) || err.status !== 409 || attempt > 2) throw err;
      // versions never change once made, so two lists simply add up
      const theirs = await getContent<Version[]>(id, 'versions');
      base = theirs?.rev ?? 0;
      const have = new Set(mine.map((v) => v.id));
      list = [...mine, ...(theirs?.data ?? []).filter((v) => !have.has(v.id)).map((v) => ({ ...v, doc: normalizeDocument(v.doc) }))];
    }
  }
}

/** Someone else saved this document (or deleted it) while we had changes: ours become a new document. */
async function keepAsCopy(id: string, doc: RsDocument, lib: Library, deleted: boolean) {
  const meta = lib.docs.find((d) => d.id === id);
  const versions = await listVersions(id);
  const day = new Date().toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
  const copy = await createDoc({ ...doc, name: `${doc.name} (my changes, ${day})` }, meta?.folder ?? null);
  if (versions.length) await setVersions(copy, versions);
  if (deleted) {
    await change((r) => forget(r, id, false));
    await deleteForever([id], true);
  } else {
    // forget our copy of the original, so the next read fetches the server's
    await change((r) => { r.docs[id] = { rev: 0, vrev: 0, dirty: 0, vdirty: 0 }; });
  }
  again = true;
  events.moved?.(id, copy);
}

// ---- fetching ----
interface Changes {
  seq: number;
  docs: (DocMeta & { rev: number; vrev: number; savedBy: string | null })[];
  folders: Folder[];
  goneDocs: string[];
  goneFolders: string[];
  locks: LockInfo[];
}
/** Where this tab is in the server's list of changes. Each page load starts over, so nothing is ever missed for good. */
let seq = 0;
/** Latest revisions on the server, as far as we know. */
const server = new Map<string, { rev: number; vrev: number }>();

async function fetchLibrary() {
  const c = await callJson<Changes>('GET', `/library?since=${seq}`);
  locks = c.locks;
  for (const d of c.docs) server.set(d.id, { rev: d.rev, vrev: d.vrev });
  const goneDocs = c.goneDocs.filter((id) => rec.docs[id] && !rec.docs[id].dirty);
  if (c.docs.length || c.folders.length || c.goneFolders.length || goneDocs.length) {
    const r = await change((now) => {
      for (const d of c.docs) if (!now.goneDocs.includes(d.id)) now.docs[d.id] ??= { rev: 0, vrev: 0, dirty: 0, vdirty: 0 };
      for (const f of c.folders) if (!now.goneFolders.includes(f.id)) now.folders[f.id] = 1;
      for (const id of c.goneFolders) (delete now.folders[id], delete now.fmeta[id]);
      for (const id of goneDocs) forget(now, id, false);
    });
    if (goneDocs.length) await deleteForever(goneDocs, true);
    await updateLibrary((l) => {
      const goneF = new Set(c.goneFolders);
      l.folders = l.folders.filter((f) => !goneF.has(f.id));
      for (const f of c.folders) if (r.folders[f.id] && !r.fmeta[f.id]) put(l.folders, f);
      for (const { rev: _r, vrev: _v, savedBy: _s, ...d } of c.docs) {
        if (!r.docs[d.id] || r.meta[d.id]) continue; // deleted or changed here, not sent yet
        put(l.docs, { ...d, opened: l.docs.find((x) => x.id === d.id)?.opened });
      }
      // a folder deleted on another computer: what was still in it moves to the top
      const have = new Set(l.folders.map((f) => f.id));
      for (const d of l.docs) if (d.folder && !have.has(d.folder)) d.folder = null;
      for (const f of l.folders) if (f.parent && !have.has(f.parent)) f.parent = null;
    }, true);
  }
  seq = c.seq;
  emit();
}
function put<T extends { id: string }>(list: T[], item: T) {
  const i = list.findIndex((x) => x.id === item.id);
  if (i < 0) list.push(item);
  else list[i] = item;
}

async function getContent<T>(id: string, kind: 'doc' | 'versions'): Promise<{ data: T; rev: number } | null> {
  try {
    const res = await call('GET', `/docs/${id}/${kind}`);
    return { data: await unpack<T>(await res.blob().catch(() => { throw new ApiError('offline', 0, 'The connection dropped'); })), rev: Number(res.headers.get('x-rev')) };
  } catch (err) {
    if (err instanceof ApiError && err.status === 404) return null;
    throw err;
  }
}

/** Every imported file these documents need. */
function filesOf(docs: RsDocument[]) {
  const ids = new Set<string>();
  docs.forEach((d) => importIds(d, ids));
  return ids;
}

export const noteServerRev = (id: string, r: { rev: number; vrev: number }) => void server.set(id, { rev: r.rev, vrev: r.vrev });
/** Does the server have a newer copy than this browser? */
export function isBehind(id: string) {
  const s = server.get(id);
  const d = rec.docs[id];
  return !!s && !!d && (s.rev > d.rev || s.vrev > d.vrev);
}

/** Bring this browser's copy of a document up to the server's, imported files included. Leaves unsent work alone. */
export async function pullDoc(id: string, onProgress?: (s: string) => void) {
  await change(() => undefined);
  const d = rec.docs[id];
  if (!d) return;
  const s = server.get(id);
  if (!d.dirty && (!s || s.rev > d.rev || !(await localDoc(id)))) {
    const got = await getContent<unknown>(id, 'doc');
    if (got) {
      const doc = normalizeDocument(got.data);
      if (!rec.docs[id]?.dirty) {
        await putServerDoc(id, doc);
        await change((r) => { if (r.docs[id]) r.docs[id].rev = got.rev; });
      }
    }
  }
  if (!d.vdirty && (!s || s.vrev > d.vrev)) {
    const got = await getContent<Version[]>(id, 'versions');
    if (got && !rec.docs[id]?.vdirty) {
      await setVersions(id, got.data.map((v) => ({ ...v, doc: normalizeDocument(v.doc) })), true);
      await change((r) => { if (r.docs[id]) r.docs[id].vrev = got.rev; });
    }
  }
  const doc = await localDoc(id);
  if (!doc) return;
  forgetVersions(id); // another tab may have written a newer list
  const all = [doc, ...(await listVersions(id)).map((v) => v.doc)];
  const meshed = new Set(all.flatMap((x) => x.imports.map((f) => f.id)));
  const need: string[] = [];
  for (const f of filesOf(all)) {
    // the meshes are written last, so finding them means the whole file is here
    const store = meshed.has(f) ? 'imports' : 'steps';
    if ((await idb(store, 'readonly', (st) => st.count(f)).catch(() => 0)) === 0) need.push(f);
  }
  for (const [n, f] of need.entries()) {
    onProgress?.(`Getting imported parts (${n + 1} of ${need.length})…`);
    let res: Response;
    try {
      res = await call('GET', `/files/${f}`);
    } catch (err) {
      if (err instanceof ApiError && err.status === 404) continue;
      throw err;
    }
    const blob = await res.blob().catch(() => { throw new ApiError('offline', 0, 'The connection dropped'); });
    await writeImport(f, await unpack<ImportData>(blob));
  }
}

// ---- moving this browser's documents online ----
export async function moveOnline(ids: string[]) {
  const vers = new Map<string, number>();
  for (const id of ids) vers.set(id, (await listVersions(id)).length ? 1 : 0);
  await change((r) => {
    for (const id of ids) {
      r.docs[id] ??= { rev: 0, vrev: 0, dirty: 1, vdirty: vers.get(id)! };
      r.meta[id] = (r.meta[id] ?? 0) + 1;
    }
  });
  await syncNow();
}

// ---- starting up ----
let started: Promise<void> | null = null;
/** Resolves once the list of documents has been fetched, or found unreachable. */
export const startOnline = () => (started ??= start());

async function start() {
  hooks.libraryChanged = libraryChanged;
  channel = new BroadcastChannel('robshape-online');
  hooks.librarySaved = (l) => channel?.postMessage(l);
  hooks.docChanged = touched('dirty');
  hooks.versionsChanged = touched('vdirty');
  hooks.beforeRead = (id) => pullDoc(id).catch(() => undefined); // offline: this browser's copy will do
  channel.onmessage = (e) => {
    adoptLibrary(e.data);
    void change(() => undefined);
  };
  await change(() => undefined);
  const who = () =>
    callJson<{ email: string; used: number; limit: number }>('GET', '/me').then(tell, () => undefined);
  await Promise.all([who(), fetchLibrary().then(() => tell({ state: 'ok' }), report)]);
  void syncNow();

  const visible = () => document.visibilityState === 'visible';
  window.addEventListener('online', () => void syncNow());
  window.addEventListener('focus', () => void syncNow());
  document.addEventListener('visibilitychange', () => (!visible() && status.waiting ? void syncNow() : undefined));
  window.addEventListener('beforeunload', (e) => {
    // offline work is safe here and goes up next time; only hold the page while it is actually sending
    if (status.waiting && (status.state === 'busy' || status.state === 'ok')) e.preventDefault();
  });
  setInterval(() => visible() && status.state !== 'signedOut' && void syncNow(), 60_000);
  setInterval(() => visible() && void who(), 600_000);
}
