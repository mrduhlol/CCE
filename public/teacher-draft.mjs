const databaseName = 'cce-teacher-drafts';
const storeName = 'drafts';
const defaultMaxAgeMs = 24 * 60 * 60 * 1000;

export function draftKey(accountId, sessionId) {
  return `${accountId}:${sessionId}`;
}

function openDatabase() {
  return new Promise((resolve, reject) => {
    const indexedDB = globalThis.indexedDB;
    if (!indexedDB) {
      resolve(null);
      return;
    }

    const request = indexedDB.open(databaseName, 1);
    request.onupgradeneeded = () => {
      request.result.createObjectStore(storeName, { keyPath: 'key' });
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
    request.onblocked = () => {
      request.onsuccess = () => request.result.close();
      resolve(null);
    };
  });
}

async function withDraftStore(fallback, run) {
  let database;
  try {
    database = await openDatabase();
    if (!database) return fallback;

    return await new Promise(resolve => {
      const transaction = database.transaction(storeName, 'readwrite');
      let result = fallback;
      transaction.oncomplete = () => resolve(result);
      transaction.onabort = transaction.onerror = () => resolve(fallback);
      run(transaction.objectStore(storeName), value => { result = value; });
    });
  } catch {
    return fallback;
  } finally {
    database?.close();
  }
}

function isExpired(savedAt, maxAgeMs, now) {
  return !Number.isFinite(savedAt) || now - savedAt >= maxAgeMs;
}

export function saveLocalDraft(accountId, sessionId, payload) {
  return withDraftStore(false, (store, setResult) => {
    const { baseVersion, marks, review, annotations, savedAt = Date.now() } = payload;
    const key = draftKey(accountId, sessionId);
    store.put({ key, baseVersion, marks, review, annotations, savedAt });
    setResult(true);
  });
}

export function loadLocalDraft(accountId, sessionId, { maxAgeMs = defaultMaxAgeMs, now = Date.now() } = {}) {
  return withDraftStore(null, (store, setResult) => {
    const key = draftKey(accountId, sessionId);
    const request = store.get(key);
    request.onsuccess = () => {
      if (!request.result) return;

      const { baseVersion, marks, review, annotations, savedAt } = request.result;
      if (isExpired(savedAt, maxAgeMs, now)) {
        store.delete(key);
        return;
      }
      setResult({ baseVersion, marks, review, annotations, savedAt });
    };
  });
}

export function clearLocalDraft(accountId, sessionId) {
  return withDraftStore(undefined, store => {
    store.delete(draftKey(accountId, sessionId));
  });
}

export function pruneExpiredDrafts({ maxAgeMs = defaultMaxAgeMs, now = Date.now() } = {}) {
  return withDraftStore(undefined, store => {
    const request = store.openCursor();
    request.onsuccess = () => {
      const cursor = request.result;
      if (!cursor) return;

      if (isExpired(cursor.value.savedAt, maxAgeMs, now)) cursor.delete();
      cursor.continue();
    };
  });
}
