const DB_NAME = 'so-vay-no-db';
const DB_VERSION = 1;
const STORE_META = 'meta';
const STORE_VAULT = 'vault';
const STORE_KEYS = 'keys';

function openDB() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_META)) db.createObjectStore(STORE_META);
      if (!db.objectStoreNames.contains(STORE_VAULT)) db.createObjectStore(STORE_VAULT);
      if (!db.objectStoreNames.contains(STORE_KEYS)) db.createObjectStore(STORE_KEYS);
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function idbGet(storeName, key) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, 'readonly');
    const req = tx.objectStore(storeName).get(key);
    req.onsuccess = () => resolve(req.result ?? null);
    req.onerror = () => reject(req.error);
  });
}

async function idbSet(storeName, key, value) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, 'readwrite');
    tx.objectStore(storeName).put(value, key);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

async function idbDelete(storeName, key) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, 'readwrite');
    tx.objectStore(storeName).delete(key);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

export const Storage = {
  async getMeta() {
    return idbGet(STORE_META, 'config');
  },
  async saveMeta(meta) {
    return idbSet(STORE_META, 'config', meta);
  },
  async getVaultCipher() {
    return idbGet(STORE_VAULT, 'payload');
  },
  async saveVaultCipher(payload) {
    return idbSet(STORE_VAULT, 'payload', payload);
  },
  async getDeviceWrapKey() {
    return idbGet(STORE_KEYS, 'faceid_wrap_key');
  },
  async saveDeviceWrapKey(cryptoKey) {
    return idbSet(STORE_KEYS, 'faceid_wrap_key', cryptoKey);
  },
  async deleteDeviceWrapKey() {
    return idbDelete(STORE_KEYS, 'faceid_wrap_key');
  },
  async clearAll() {
    const db = await openDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction([STORE_META, STORE_VAULT, STORE_KEYS], 'readwrite');
      tx.objectStore(STORE_META).clear();
      tx.objectStore(STORE_VAULT).clear();
      tx.objectStore(STORE_KEYS).clear();
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  }
};
