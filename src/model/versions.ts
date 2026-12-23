import { useEffect, useState } from 'react';
import { normalizeDocument, uid, type RsDocument } from './document';
import { idb } from './idb.js';
import { hooks } from './hooks';

/**
 * Named versions of a document, like Onshape's: a frozen copy you can go back to.
 * Kept in the IndexedDB "docs" store under "ver:<document id>", newest first, and written into
 * .robshape files and backups alongside the document.
 */

export interface Version {
  id: string;
  name: string;
  description?: string;
  created: number;
  /** made by the app (e.g. before a restore), not by you */
  auto?: boolean;
  thumb?: string;
  doc: RsDocument;
}

const key = (docId: string) => `ver:${docId}`;
const cache = new Map<string, Version[]>();
const listeners = new Map<string, Set<(v: Version[]) => void>>();

export async function listVersions(docId: string): Promise<Version[]> {
  const hit = cache.get(docId);
  if (hit) return hit;
  const raw = await idb<Version[] | undefined>('docs', 'readonly', (s) => s.get(key(docId))).catch(() => undefined);
  const list = (raw ?? []).map((v) => ({ ...v, doc: normalizeDocument(v.doc) }));
  cache.set(docId, list);
  return list;
}

/** Read the list from storage again next time. */
export const forgetVersions = (docId: string) => void cache.delete(docId);

/**
 * Replace a document's whole version list (used when a .robshape file brings its versions along).
 * fromServer: the list came from online saving, so it is not sent back there.
 */
export async function setVersions(docId: string, list: Version[], fromServer = false) {
  const sorted = [...list].sort((a, b) => b.created - a.created);
  cache.set(docId, sorted);
  listeners.get(docId)?.forEach((l) => l(sorted));
  if (sorted.length) await idb('docs', 'readwrite', (s) => s.put(sorted, key(docId))).catch(() => undefined);
  else await idb('docs', 'readwrite', (s) => s.delete(key(docId))).catch(() => undefined);
  if (!fromServer) await hooks.versionsChanged?.(docId);
}

/** Freeze the document as it is now under a name. */
export async function addVersion(docId: string, name: string, doc: RsDocument, extra: { description?: string; thumb?: string; auto?: boolean } = {}) {
  const v: Version = { id: uid('ver'), name, created: Date.now(), doc: structuredClone(doc), ...extra };
  await setVersions(docId, [v, ...(await listVersions(docId))]);
  return v;
}

export async function renameVersion(docId: string, verId: string, name: string) {
  await setVersions(docId, (await listVersions(docId)).map((v) => (v.id === verId ? { ...v, name } : v)));
}

export async function deleteVersion(docId: string, verId: string) {
  await setVersions(docId, (await listVersions(docId)).filter((v) => v.id !== verId));
}

/** The next free "V<n>" name. */
export function nextVersionName(list: Version[]) {
  let n = 1;
  for (const v of list) {
    const m = /^V(\d+)$/.exec(v.name);
    if (m) n = Math.max(n, Number(m[1]) + 1);
  }
  return `V${n}`;
}

export function useVersions(docId: string): Version[] | null {
  const [list, setList] = useState<Version[] | null>(cache.get(docId) ?? null);
  useEffect(() => {
    let set = listeners.get(docId);
    if (!set) listeners.set(docId, (set = new Set()));
    set.add(setList);
    listVersions(docId).then(setList);
    return () => void set!.delete(setList);
  }, [docId]);
  return list;
}
