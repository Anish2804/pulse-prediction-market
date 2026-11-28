/**
 * Minimal IndexedDB persistence (no dependency). The whole exchange state is stored as one
 * structured-cloned record, written at most every 2 seconds and on page hide.
 */
const DB = 'pulse';
const STORE = 'state';
const KEY = 'exchange-v2';

function open(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error('IndexedDB open failed'));
  });
}

async function tx<T>(mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await open();
  try {
    return await new Promise<T>((resolve, reject) => {
      const t = db.transaction(STORE, mode);
      const req = fn(t.objectStore(STORE));
      t.oncomplete = () => resolve(req.result);
      t.onerror = () => reject(t.error ?? new Error('IndexedDB transaction failed'));
      t.onabort = () => reject(t.error ?? new Error('IndexedDB transaction aborted'));
    });
  } finally {
    db.close();
  }
}

export const loadState = <T>() => tx<T | undefined>('readonly', (s) => s.get(KEY) as IDBRequest<T | undefined>);
export const saveState = (value: unknown) => tx('readwrite', (s) => s.put(value, KEY));
export const clearState = () => tx('readwrite', (s) => s.delete(KEY));
