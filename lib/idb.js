// A tiny key-value store on IndexedDB, for data too big for localStorage:
// guests' per-second ride samples ("ride:<id>") and their uploaded plan files ("plan:<file name>").
const open = () => new Promise((ok, fail) => {
  const req = indexedDB.open('pixelpedal', 1);
  req.onupgradeneeded = () => req.result.createObjectStore('kv');
  req.onsuccess = () => ok(req.result);
  req.onerror = () => fail(req.error);
});
let db;
async function tx(mode, run) {
  db ??= open();
  const store = (await db).transaction('kv', mode).objectStore('kv');
  return new Promise((ok, fail) => { const req = run(store); req.onsuccess = () => ok(req.result); req.onerror = () => fail(req.error); });
}
export const get = key => tx('readonly', s => s.get(key));
export const set = (key, value) => tx('readwrite', s => s.put(value, key));
export const del = key => tx('readwrite', s => s.delete(key));
export const keys = async prefix => (await tx('readonly', s => s.getAllKeys())).filter(k => String(k).startsWith(prefix));
