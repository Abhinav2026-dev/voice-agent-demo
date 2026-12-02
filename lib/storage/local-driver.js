// Storage driver: local disk, keyed the same way objects would be keyed in a bucket
// (e.g. "<conversation_id>/conversation.json"). Good for a prototype, not for production.
const fs = require('node:fs/promises');
const fsSync = require('node:fs');
const path = require('node:path');

function createLocalDriver({ dataDir }) {
  const resolve = (key) => path.join(dataDir, key);

  return {
    kind: 'local',

    async putObject(key, buffer) {
      const file = resolve(key);
      await fs.mkdir(path.dirname(file), { recursive: true });
      await fs.writeFile(file, buffer);
    },

    async getObject(key) {
      try {
        return await fs.readFile(resolve(key));
      } catch {
        return null;
      }
    },

    async exists(key) {
      try {
        await fs.access(resolve(key));
        return true;
      } catch {
        return false;
      }
    },

    getReadStream(key) {
      return fsSync.createReadStream(resolve(key));
    },

    // Local-only fast path: lets the server use res.sendFile, which supports
    // HTTP Range requests (seeking) for free. Drivers without a local file
    // (e.g. GCS) simply do not implement this, and callers fall back to getReadStream.
    getLocalPath(key) {
      return resolve(key);
    },

    // No real signed URLs for local disk; callers must stream the file themselves.
    async getSignedUrl() {
      return null;
    },
  };
}

module.exports = { createLocalDriver };
