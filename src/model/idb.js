// The app's IndexedDB database, shared by the page (store.ts) and the kernel worker.
//   docs     the documents library index ("library") and each document ("doc:<id>"), see library.ts
//   imports  meshed parts per imported file
//   steps    the original STEP bytes per imported file (Part Studio Import features rebuild from them)
const NAME = 'robshape';
const VERSION = 2;
let dbp = null;

export function openDb() {
  dbp ??= new Promise((resolve, reject) => {
    const req = indexedDB.open(NAME, VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      for (const s of ['docs', 'imports', 'steps']) if (!db.objectStoreNames.contains(s)) db.createObjectStore(s);
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbp;
}

export async function idb(store, mode, fn) {
  const d = await openDb();
  return new Promise((resolve, reject) => {
    const req = fn(d.transaction(store, mode).objectStore(store));
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}
