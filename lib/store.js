// A tiny JSON-file store for callback requests. Good for a prototype, not for production.
// Writes are queued and atomic, so two requests cannot corrupt the file.
const fs = require('node:fs/promises');
const path = require('node:path');

function createStore(file) {
  let cache = null;
  let queue = Promise.resolve();

  async function load() {
    if (cache) return cache;
    try { cache = JSON.parse(await fs.readFile(file, 'utf8')); } catch { cache = {}; }
    return cache;
  }

  function save() {
    queue = queue
      .then(async () => {
        await fs.mkdir(path.dirname(file), { recursive: true });
        const tmp = file + '.tmp';
        await fs.writeFile(tmp, JSON.stringify(cache, null, 2));
        await fs.rename(tmp, file);
      })
      .catch((err) => console.error('[store] save failed:', err.message));
    return queue;
  }

  return {
    async get(id) { return (await load())[id] ?? null; },
    async all() { return Object.values(await load()); },
    async put(record) { (await load())[record.id] = record; await save(); return record; },
  };
}

module.exports = { createStore };
