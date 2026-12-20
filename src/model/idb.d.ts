export function openDb(): Promise<IDBDatabase>;
export function idb<T>(store: 'docs' | 'imports' | 'steps', mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>): Promise<T>;
