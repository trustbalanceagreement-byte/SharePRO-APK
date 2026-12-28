const CACHE_NAME = 'sharepro-shell-v2';
const DB_NAME = 'sharepro-share-target';
const STORE_NAME = 'incoming';
const RECORD_KEY = 'pending-files';

function openShareDb() {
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

async function storeSharedFiles(files) {
  const db = await openShareDb();
  try {
    await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      tx.objectStore(STORE_NAME).put(files, RECORD_KEY);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}

self.addEventListener('install', () => {
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  const url = new URL(req.url);

  // Intercept OS Share Sheet POST uploads into SharePro
  if (req.method === 'POST' && url.origin === self.location.origin && url.searchParams.get('shared') === '1') {
    event.respondWith(
      (async () => {
        try {
          const formData = await req.formData();
          const entries = formData.getAll('files');
          const files = entries.filter((entry) => entry && typeof entry !== 'string' && typeof entry.size === 'number');
          if (files.length > 0) {
            await storeSharedFiles(files);
          }
        } catch {
          // Ignore malformed share payloads and still open the app cleanly
        }
        return Response.redirect('/?shared=1', 303);
      })()
    );
    return;
  }

  // Never intercept non-GET or cross-origin traffic (Firestore, STUN, fonts)
  if (req.method !== 'GET' || url.origin !== self.location.origin) {
    return;
  }

  // Network-first navigation fallback for offline shell support
  if (req.mode === 'navigate') {
    event.respondWith(
      fetch(req)
        .then((response) => {
          if (response.ok) {
            const copy = response.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(req, copy)).catch(() => {});
          }
          return response;
        })
        .catch(() => caches.match(req).then((cached) => cached || caches.match('/')))
    );
  }
});
