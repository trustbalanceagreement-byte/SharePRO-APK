const DB_NAME = 'sharepro-share-target';
const STORE_NAME = 'incoming';
const RECORD_KEY = 'pending-files';

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export async function consumePendingSharedFiles(): Promise<File[]> {
  if (typeof indexedDB === 'undefined') return [];
  let db: IDBDatabase | null = null;
  try {
    db = await openDb();
    const files = await new Promise<File[]>((resolve, reject) => {
      const tx = db!.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      const getReq = store.get(RECORD_KEY);
      getReq.onsuccess = () => {
        const result = getReq.result;
        store.delete(RECORD_KEY);
        if (Array.isArray(result)) {
          resolve(result.filter((item): item is File => item instanceof Blob));
        } else {
          resolve([]);
        }
      };
      getReq.onerror = () => reject(getReq.error);
    });
    return files;
  } catch {
    return [];
  } finally {
    db?.close();
  }
}
