import type { MeshPart } from '../kernel/types';
import { normalizeDocument, type RsDocument } from './document';

/**
 * Browser persistence in IndexedDB (no 5 MB localStorage cap, so imported STEP meshes fit).
 * Store "docs" holds the current document JSON; store "imports" holds meshes per imported file.
 */
const DB = 'robshape';
let dbp: Promise<IDBDatabase> | null = null;

function db() {
  dbp ??= new Promise((resolve, reject) => {
    const req = indexedDB.open(DB, 1);
    req.onupgradeneeded = () => {
      req.result.createObjectStore('docs');
      req.result.createObjectStore('imports');
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbp;
}

async function tx<T>(store: string, mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const d = await db();
  return new Promise<T>((resolve, reject) => {
    const req = fn(d.transaction(store, mode).objectStore(store));
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export async function loadDocument(): Promise<RsDocument | null> {
  try {
    const raw = await tx('docs', 'readonly', (s) => s.get('current'));
    return raw ? normalizeDocument(raw) : null;
  } catch {
    return null;
  }
}

export function saveDocument(doc: RsDocument) {
  return tx('docs', 'readwrite', (s) => s.put(doc, 'current')).catch(() => undefined);
}

// ---- imported meshes, cached in memory once loaded ----
const meshes = new Map<string, MeshPart[]>();
const loading = new Map<string, Promise<MeshPart[] | null>>();
const listeners = new Set<() => void>();
export const onImportsChanged = (fn: () => void) => (listeners.add(fn), () => void listeners.delete(fn));
const notify = () => listeners.forEach((l) => l());

export function importedMeshes(fileId: string): MeshPart[] | null {
  const hit = meshes.get(fileId);
  if (hit) return hit;
  if (!loading.has(fileId)) {
    loading.set(
      fileId,
      tx<MeshPart[] | undefined>('imports', 'readonly', (s) => s.get(fileId))
        .then((parts) => {
          if (parts) meshes.set(fileId, parts);
          notify();
          return parts ?? null;
        })
        .catch(() => null),
    );
  }
  return null;
}

export async function storeImport(fileId: string, parts: MeshPart[]) {
  meshes.set(fileId, parts);
  notify();
  await tx('imports', 'readwrite', (s) => s.put(parts, fileId)).catch(() => undefined);
}
