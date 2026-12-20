import type { MeshPart } from '../kernel/types';
import { idb } from './idb.js';

/**
 * Browser persistence in IndexedDB (no 5 MB localStorage cap, so imported STEP meshes fit).
 * Store "docs" holds the documents library and each document (see library.ts), "imports" the meshes per imported file and
 * "steps" the STEP bytes (so Part Studio Import features can rebuild after a reload). See idb.js.
 */
const tx = idb;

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

/** Keep an imported file's STEP bytes, for Part Studio Import features. */
export function storeStepBytes(fileId: string, bytes: ArrayBuffer) {
  return tx('steps', 'readwrite', (s) => s.put(bytes, fileId)).catch(() => undefined);
}
