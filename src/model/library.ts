import { useEffect, useState } from 'react';
import { emptyAssembly, emptyPartStudio, normalizeDocument, starterDocument, uid, type RsDocument } from './document';
import { lastUnits } from './units';
import { idb } from './idb.js';
import { forgetVersions, listVersions, setVersions } from './versions';
import { hooks, ONLINE } from './hooks';

/**
 * The documents library behind the home page: every document the browser holds, the folders
 * they sit in, and when each was last opened. All of it lives in the IndexedDB "docs" store:
 *   "library"     this index (folders + one DocMeta per document, with a small thumbnail)
 *   "doc:<id>"    each document's JSON
 * Before the library existed the app kept one document under "current"; it is moved in on first load.
 */

export interface Folder {
  id: string;
  name: string;
  /** parent folder, null = top level */
  parent: string | null;
  created: number;
  modified: number;
}

export interface DocMeta {
  id: string;
  name: string;
  folder: string | null;
  created: number;
  modified: number;
  /** last time it was opened in the workspace */
  opened?: number;
  /** small JPEG data URL of the view when the document was last saved */
  thumb?: string;
  /** when it was moved to the trash */
  trashed?: number;
  /** tab counts, shown on the home page */
  studios?: number;
  assemblies?: number;
}

export interface Library {
  version: 1;
  folders: Folder[];
  docs: DocMeta[];
}

const LIB_KEY = 'library';
const docKey = (id: string) => `doc:${id}`;

/** A new, empty document: one Part Studio and one Assembly, like Onshape. */
export function blankDocument(name: string): RsDocument {
  return { version: 1, name, units: lastUnits(), tabs: [emptyPartStudio('Part Studio 1'), emptyAssembly('Assembly 1')], imports: [] };
}

function tabCounts(doc: RsDocument) {
  return {
    studios: doc.tabs.filter((t) => t.kind === 'partStudio').length,
    assemblies: doc.tabs.filter((t) => t.kind === 'assembly').length,
  };
}

// ---- library index, with change notification so open pages stay in step ----
let cache: Library | null = null;
let loading: Promise<Library> | null = null;
const listeners = new Set<(l: Library) => void>();

async function readLibrary(): Promise<Library> {
  const raw = await idb<Library | undefined>('docs', 'readonly', (s) => s.get(LIB_KEY)).catch(() => undefined);
  if (raw && Array.isArray(raw.docs)) return { version: 1, folders: raw.folders ?? [], docs: raw.docs };
  // First run of the library: move the old single document in, or start with the sample.
  const now = Date.now();
  const lib: Library = { version: 1, folders: [], docs: [] };
  if (ONLINE) return lib; // a new browser starts with what is online, not with a sample
  let doc: RsDocument;
  try {
    const old = await idb<unknown>('docs', 'readonly', (s) => s.get('current'));
    doc = old ? normalizeDocument(old) : { ...starterDocument(), name: 'Sample bracket' };
  } catch {
    doc = { ...starterDocument(), name: 'Sample bracket' };
  }
  const id = uid('doc');
  await idb('docs', 'readwrite', (s) => s.put(doc, docKey(id)));
  lib.docs.push({ id, name: doc.name, folder: null, created: now, modified: now, ...tabCounts(doc) });
  await idb('docs', 'readwrite', (s) => s.put(lib, LIB_KEY));
  return lib;
}

export function loadLibrary(): Promise<Library> {
  if (cache) return Promise.resolve(cache);
  loading ??= readLibrary().then((l) => (cache = l));
  return loading;
}

/** Show a library another browser tab just saved (online saving keeps tabs in step, see src/cloud/sync.ts). */
export function adoptLibrary(next: Library) {
  cache = next;
  listeners.forEach((l) => l(next));
}

/**
 * Change the library: fn gets a copy to edit in place. Saved, then every subscriber is told.
 * fromServer: the change came from online saving, so it is not sent back there.
 */
export async function updateLibrary(fn: (l: Library) => void, fromServer = false): Promise<Library> {
  const cur = await loadLibrary();
  const next: Library = { version: 1, folders: cur.folders.map((f) => ({ ...f })), docs: cur.docs.map((d) => ({ ...d })) };
  fn(next);
  cache = next;
  listeners.forEach((l) => l(next));
  await idb('docs', 'readwrite', (s) => s.put(next, LIB_KEY)).catch(() => undefined);
  if (!fromServer) await hooks.libraryChanged?.(cur, next);
  hooks.librarySaved?.(next);
  return next;
}

export function useLibrary(): Library | null {
  const [lib, setLib] = useState<Library | null>(cache);
  useEffect(() => {
    listeners.add(setLib);
    loadLibrary().then(setLib);
    return () => void listeners.delete(setLib);
  }, []);
  return lib;
}

// ---- documents ----
export async function loadDoc(id: string): Promise<RsDocument | null> {
  await hooks.beforeRead?.(id);
  return localDoc(id);
}

/** The copy of a document this browser holds, without asking the server for a newer one. */
export async function localDoc(id: string): Promise<RsDocument | null> {
  try {
    const raw = await idb<unknown>('docs', 'readonly', (s) => s.get(docKey(id)));
    return raw ? normalizeDocument(raw) : null;
  } catch {
    return null;
  }
}

/** Replace this browser's copy with the server's. */
export async function putServerDoc(id: string, doc: RsDocument) {
  await idb('docs', 'readwrite', (s) => s.put(doc, docKey(id)));
}

/** Save a document's JSON and bring its library entry (name, modified time, tab counts, thumbnail) up to date. */
export async function saveDoc(id: string, doc: RsDocument, extra: { thumb?: string; touch?: boolean } = {}) {
  await idb('docs', 'readwrite', (s) => s.put(doc, docKey(id))).catch(() => undefined);
  await hooks.docChanged?.(id);
  await updateLibrary((l) => {
    const m = l.docs.find((d) => d.id === id);
    if (!m) return;
    m.name = doc.name;
    Object.assign(m, tabCounts(doc));
    if (extra.touch !== false) m.modified = Date.now();
    if (extra.thumb) m.thumb = extra.thumb;
  });
}

export async function setThumb(id: string, thumb: string) {
  await updateLibrary((l) => {
    const m = l.docs.find((d) => d.id === id);
    if (m) m.thumb = thumb;
  });
}

/** Add a document to the library, in a folder. Returns its id. */
export async function createDoc(doc: RsDocument, folder: string | null): Promise<string> {
  const id = uid('doc');
  const now = Date.now();
  await idb('docs', 'readwrite', (s) => s.put(doc, docKey(id)));
  await updateLibrary((l) => {
    l.docs.push({ id, name: doc.name, folder, created: now, modified: now, ...tabCounts(doc) });
  });
  return id;
}

export async function markOpened(id: string) {
  await updateLibrary((l) => {
    const m = l.docs.find((d) => d.id === id);
    if (m) m.opened = Date.now();
  });
}

export async function renameDoc(id: string, name: string) {
  const doc = await loadDoc(id);
  if (doc) {
    await idb('docs', 'readwrite', (s) => s.put({ ...doc, name }, docKey(id))).catch(() => undefined);
    await hooks.docChanged?.(id);
  }
  await updateLibrary((l) => {
    const m = l.docs.find((d) => d.id === id);
    if (m) m.name = name;
  });
}

export async function duplicateDoc(id: string): Promise<string | null> {
  const doc = await loadDoc(id);
  const lib = await loadLibrary();
  const meta = lib.docs.find((d) => d.id === id);
  if (!doc || !meta) return null;
  const names = lib.docs.map((d) => d.name);
  let name = `${meta.name} - Copy`;
  for (let n = 2; names.includes(name); n++) name = `${meta.name} - Copy ${n}`;
  const nid = await createDoc({ ...doc, name }, meta.folder);
  if (meta.thumb) await setThumb(nid, meta.thumb);
  return nid;
}

/** Everything inside a folder, at any depth (the folder itself included). */
export function folderAndBelow(lib: Library, id: string): Set<string> {
  const out = new Set([id]);
  for (let grew = true; grew; ) {
    grew = false;
    for (const f of lib.folders) if (f.parent && out.has(f.parent) && !out.has(f.id)) (out.add(f.id), (grew = true));
  }
  return out;
}

export function folderPath(lib: Library, id: string | null): Folder[] {
  const path: Folder[] = [];
  for (let f = lib.folders.find((x) => x.id === id); f; f = lib.folders.find((x) => x.id === f!.parent)) {
    path.unshift(f);
    if (path.length > 50) break;
  }
  return path;
}

/** Delete documents for good, and any imported STEP data no other document still uses. */
export async function deleteForever(ids: string[], fromServer = false) {
  const gone = new Set(ids);
  const lib = await loadLibrary();
  const dropImports = new Set<string>();
  const used = async (id: string) => [await localDoc(id), ...(await listVersions(id)).map((v) => v.doc)].flatMap((d) => d?.imports.map((f) => f.id) ?? []);
  for (const id of ids) (await used(id)).forEach((f) => dropImports.add(f));
  for (const d of lib.docs) {
    if (gone.has(d.id) || !dropImports.size) continue;
    (await used(d.id)).forEach((f) => dropImports.delete(f));
  }
  for (const id of ids) {
    await idb('docs', 'readwrite', (s) => s.delete(docKey(id))).catch(() => undefined);
    await setVersions(id, [], true);
    forgetVersions(id);
  }
  for (const f of dropImports) {
    await idb('imports', 'readwrite', (s) => s.delete(f)).catch(() => undefined);
    await idb('steps', 'readwrite', (s) => s.delete(f)).catch(() => undefined);
  }
  await updateLibrary((l) => {
    l.docs = l.docs.filter((d) => !gone.has(d.id));
  }, fromServer);
}
