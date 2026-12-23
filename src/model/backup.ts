import { useEffect, useState } from 'react';
import { idb } from './idb.js';
import { folderPath, loadDoc, loadLibrary, type DocMeta } from './library';
import { docFileName, writeDocFile } from './docFile';
import { listVersions } from './versions';

/**
 * Automatic backups into a folder on the computer (File System Access API: Chrome and Edge).
 *
 * The folder's handle is kept in IndexedDB ("docs" store, key "backup"), so it survives reloads.
 * Each time a document is saved it is written, a few seconds later, as
 *   <folder>/<Document name>.robshape                    always the latest
 *   <folder>/History/<Document name> <YYYY-MM-DD>.robshape   one copy per day it changed
 * Browsers ask again for write access after a restart; the app shows "Backup paused" until you click to allow it.
 */

interface PermissionHandle {
  queryPermission(o: { mode: 'readwrite' }): Promise<PermissionState>;
  requestPermission(o: { mode: 'readwrite' }): Promise<PermissionState>;
}
type DirHandle = FileSystemDirectoryHandle & PermissionHandle;
type Picker = (o?: { id?: string; mode?: 'readwrite'; startIn?: string }) => Promise<DirHandle>;

interface Saved {
  handle: DirHandle;
  last?: number;
}

export type BackupStatus =
  | { state: 'unsupported' }
  | { state: 'off' }
  | { state: 'paused'; folder: string; last?: number }
  | { state: 'on'; folder: string; last?: number; busy?: boolean }
  | { state: 'error'; folder: string; last?: number; error: string };

const KEY = 'backup';
const DELAY = 5000;

export const backupSupported = () => typeof window !== 'undefined' && 'showDirectoryPicker' in window;

let saved: Saved | null = null;
let status: BackupStatus = backupSupported() ? { state: 'off' } : { state: 'unsupported' };
let loaded: Promise<void> | null = null;
const listeners = new Set<(s: BackupStatus) => void>();
const pending = new Set<string>();
let timer: ReturnType<typeof setTimeout> | null = null;

function set(s: BackupStatus) {
  status = s;
  listeners.forEach((l) => l(s));
}

async function refresh() {
  if (!backupSupported()) return set({ state: 'unsupported' });
  if (!saved) return set({ state: 'off' });
  const folder = saved.handle.name;
  const perm = await saved.handle.queryPermission({ mode: 'readwrite' }).catch(() => 'denied' as PermissionState);
  set(perm === 'granted' ? { state: 'on', folder, last: saved.last } : { state: 'paused', folder, last: saved.last });
}

function load() {
  loaded ??= (async () => {
    saved = (await idb<Saved | undefined>('docs', 'readonly', (s) => s.get(KEY)).catch(() => undefined)) ?? null;
    await refresh();
  })();
  return loaded;
}

const persist = () => idb('docs', 'readwrite', (s) => s.put(saved, KEY)).catch(() => undefined);

export function useBackupStatus(): BackupStatus {
  const [s, setS] = useState(status);
  useEffect(() => {
    listeners.add(setS);
    load().then(() => setS(status));
    return () => void listeners.delete(setS);
  }, []);
  return s;
}

/** Pick the backup folder (needs a click). Backs up every document straight away. */
export async function chooseBackupFolder(): Promise<boolean> {
  if (!backupSupported()) return false;
  const pick = (window as unknown as { showDirectoryPicker: Picker }).showDirectoryPicker;
  let handle: DirHandle;
  try {
    handle = await pick({ id: 'robshape-backup', mode: 'readwrite', startIn: 'documents' });
  } catch {
    return false; // cancelled
  }
  saved = { handle };
  await persist();
  await refresh();
  await backupAll();
  return true;
}

/** After a browser restart: ask for write access again (needs a click), then catch up. */
export async function resumeBackups(): Promise<boolean> {
  await load();
  if (!saved) return false;
  const perm = await saved.handle.requestPermission({ mode: 'readwrite' }).catch(() => 'denied' as PermissionState);
  await refresh();
  if (perm !== 'granted') return false;
  await backupAll();
  return true;
}

export async function turnOffBackups() {
  saved = null;
  pending.clear();
  await idb('docs', 'readwrite', (s) => s.delete(KEY)).catch(() => undefined);
  await refresh();
}

/** A document changed: back it up a few seconds later (changes in between are batched). */
export function scheduleBackup(docId: string) {
  pending.add(docId);
  if (timer) clearTimeout(timer);
  timer = setTimeout(flushBackups, DELAY);
}

/** Write any waiting backups now (also run when the page is hidden). */
export async function flushBackups() {
  if (timer) clearTimeout(timer);
  timer = null;
  await load();
  if (status.state !== 'on' || !pending.size) return;
  const ids = [...pending];
  pending.clear();
  await writeBackups(ids);
}

/** Back up every document in the library that is not in the trash. */
export async function backupAll() {
  await load();
  if (status.state !== 'on') return;
  const lib = await loadLibrary();
  await writeBackups(lib.docs.filter((d) => !d.trashed).map((d) => d.id));
}

if (typeof document !== 'undefined') {
  document.addEventListener('visibilitychange', () => document.visibilityState === 'hidden' && void flushBackups());
}

/** File names for the documents being written: the document name, plus a short id when two share it. */
function namesFor(docs: DocMeta[]) {
  const count = new Map<string, number>();
  for (const d of docs) if (!d.trashed) count.set(docFileName(d.name).toLowerCase(), (count.get(docFileName(d.name).toLowerCase()) ?? 0) + 1);
  return (d: DocMeta) => {
    const base = docFileName(d.name);
    return (count.get(base.toLowerCase()) ?? 0) > 1 ? base.replace(/\.robshape$/, ` (${d.id.slice(-4)}).robshape`) : base;
  };
}

const day = (t: number) => {
  const d = new Date(t);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

async function writeFile(dir: FileSystemDirectoryHandle, name: string, blob: Blob) {
  const fh = await dir.getFileHandle(name, { create: true });
  const w = await fh.createWritable();
  await w.write(blob);
  await w.close();
}

async function writeBackups(ids: string[]) {
  if (!saved || status.state !== 'on') return;
  const folder = saved.handle.name;
  set({ state: 'on', folder, last: saved.last, busy: true });
  try {
    const lib = await loadLibrary();
    const nameOf = namesFor(lib.docs);
    const history = await saved.handle.getDirectoryHandle('History', { create: true });
    const now = Date.now();
    for (const id of ids) {
      const meta = lib.docs.find((d) => d.id === id);
      const doc = await loadDoc(id);
      if (!meta || !doc || meta.trashed) continue;
      const blob = await writeDocFile(doc, await listVersions(id), folderPath(lib, meta.folder).map((f) => f.name));
      const name = nameOf(meta);
      await writeFile(saved.handle, name, blob);
      await writeFile(history, name.replace(/\.robshape$/, ` ${day(now)}.robshape`), blob);
    }
    saved.last = now;
    await persist();
    set({ state: 'on', folder, last: now });
  } catch (err) {
    ids.forEach((id) => pending.add(id)); // try again on the next change
    const perm = await saved.handle.queryPermission({ mode: 'readwrite' }).catch(() => 'denied' as PermissionState);
    if (perm !== 'granted') set({ state: 'paused', folder, last: saved.last });
    else set({ state: 'error', folder, last: saved.last, error: err instanceof Error ? err.message : String(err) });
  }
}

export function agoText(t?: number) {
  if (!t) return 'not yet';
  const s = Math.round((Date.now() - t) / 1000);
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return new Date(t).toLocaleDateString();
}
