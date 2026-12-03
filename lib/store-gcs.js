// Callback store on top of the storage driver: one object per callback ("callbacks/<id>.json"),
// all loaded into memory on first use. Single-instance only: the in-memory copy is the source
// of truth while the server runs, and every put() is written to the bucket before it returns.
const key = (id) => `callbacks/${id}.json`;

function createGcsStore(storage) {
  let cache = null;
  let loading = null;
  let queue = Promise.resolve(); // writes go one at a time, so two saves of one record cannot cross

  function load() {
    if (cache) return Promise.resolve(cache);
    if (!loading) {
      loading = (async () => {
        const keys = (await storage.listKeys('callbacks/')).filter((k) => k.endsWith('.json'));
        const loaded = {};
        await Promise.all(keys.map(async (k) => {
          const buf = await storage.getObject(k);
          if (!buf) return;
          try {
            const record = JSON.parse(buf.toString('utf8'));
            loaded[record.id] = record;
          } catch {
            console.warn(`[store] skipped unreadable callback object ${k}`);
          }
        }));
        cache = loaded;
        return cache;
      })().catch((err) => { loading = null; throw err; }); // allow a retry after a failed load
    }
    return loading;
  }

  return {
    async get(id) { return (await load())[id] ?? null; },
    async all() { return Object.values(await load()); },
    async put(record) {
      (await load())[record.id] = record;
      const body = Buffer.from(JSON.stringify(record, null, 2));
      const write = queue.then(() => storage.putObject(key(record.id), body));
      queue = write.catch(() => {});
      try {
        await write;
      } catch (err) {
        console.error(`[store] save failed for ${record.id}:`, err.message);
        throw err; // unlike the JSON-file store, a failed save is not hidden
      }
      return record;
    },
  };
}

module.exports = { createGcsStore };
