// Opslag op het apparaat. IndexedDB in de browser/app, in het geheugen voor tests.

export const STORES = {
  meta: null, // sleutel/waarde (account, apparaat, klok)
  people: 'id', // contacten en groepsleden
  chats: 'id', // gesprekken (overzicht)
  messages: 'id', // berichten (index: chat)
  groups: 'id',
  invites: 'token',
  outbox: 'key', // nog te bezorgen enveloppen (autoIncrement)
  seen: 'id', // al verwerkte gebeurtenissen (tegen dubbel verwerken)
};

const NAMES = Object.keys(STORES);

export class MemoryBackend {
  constructor() {
    this.data = Object.fromEntries(NAMES.map((s) => [s, new Map()]));
    this.seq = 0;
  }
  async get(store, key) {
    const v = this.data[store].get(key);
    return v === undefined ? undefined : structuredClone(v);
  }
  async put(store, value, key) {
    const k = key ?? value[STORES[store]];
    this.data[store].set(k, structuredClone(value));
  }
  async add(store, value) {
    const key = ++this.seq;
    this.data[store].set(key, { ...structuredClone(value), key });
    return key;
  }
  async del(store, key) {
    this.data[store].delete(key);
  }
  async all(store) {
    return [...this.data[store].values()].map((v) => structuredClone(v));
  }
  async allWhere(store, field, value) {
    return (await this.all(store)).filter((v) => v[field] === value);
  }
  async clearAll() {
    for (const s of NAMES) this.data[s].clear();
  }
}

export class IdbBackend {
  static open(name = 'chatkluis') {
    return new Promise((resolve, reject) => {
      const req = indexedDB.open(name, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        for (const [s, keyPath] of Object.entries(STORES)) {
          if (s === 'meta') db.createObjectStore(s);
          else if (s === 'outbox') db.createObjectStore(s, { keyPath, autoIncrement: true });
          else {
            const os = db.createObjectStore(s, { keyPath });
            if (s === 'messages') os.createIndex('chat', 'chat');
          }
        }
      };
      req.onsuccess = () => resolve(new IdbBackend(req.result));
      req.onerror = () => reject(req.error);
    });
  }

  constructor(db) {
    this.db = db;
  }

  _req(store, mode, fn) {
    return new Promise((resolve, reject) => {
      const tx = this.db.transaction(store, mode);
      const r = fn(tx.objectStore(store));
      tx.oncomplete = () => resolve(r?.result);
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
  }

  get(store, key) {
    return this._req(store, 'readonly', (s) => s.get(key));
  }
  put(store, value, key) {
    return this._req(store, 'readwrite', (s) => (store === 'meta' ? s.put(value, key) : s.put(value)));
  }
  add(store, value) {
    return this._req(store, 'readwrite', (s) => s.add(value));
  }
  del(store, key) {
    return this._req(store, 'readwrite', (s) => s.delete(key));
  }
  all(store) {
    return this._req(store, 'readonly', (s) => s.getAll());
  }
  allWhere(store, field, value) {
    return this._req(store, 'readonly', (s) => s.index(field).getAll(value));
  }
  clearAll() {
    return new Promise((resolve, reject) => {
      const tx = this.db.transaction(NAMES, 'readwrite');
      for (const s of NAMES) tx.objectStore(s).clear();
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  }
}
