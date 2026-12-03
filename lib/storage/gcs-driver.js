// Storage driver: Google Cloud Storage. Same key scheme as the local driver
// ("<conversation_id>/conversation.json", "<conversation_id>/audio.mp3"), so switching
// STORAGE_DRIVER from "local" to "gcs" needs no change to the data layout or the routes.
//
// Requires the optional dependency @google-cloud/storage (not installed until this
// driver is actually used) and either GCS_KEY_FILE or Application Default Credentials.

function createGcsDriver({ bucketName, keyFilename, prefix }) {
  if (!bucketName) throw new Error('STORAGE_DRIVER=gcs requires GCS_BUCKET to be set');
  // Optional folder inside the bucket (e.g. "voice_agent"). Added to every key, so callers never see it.
  const cleanPrefix = (prefix || '').replace(/^\/+|\/+$/g, '');
  const full = (key) => (cleanPrefix ? `${cleanPrefix}/${key}` : key);

  let bucket;
  function getBucket() {
    if (!bucket) {
      // eslint-disable-next-line global-require
      const { Storage } = require('@google-cloud/storage');
      const storage = new Storage(keyFilename ? { keyFilename } : {});
      bucket = storage.bucket(bucketName);
    }
    return bucket;
  }

  return {
    kind: 'gcs',

    async putObject(key, buffer) {
      await getBucket().file(full(key)).save(buffer, { resumable: false });
    },

    async getObject(key) {
      try {
        const [buf] = await getBucket().file(full(key)).download();
        return buf;
      } catch (err) {
        if (err.code === 404) return null;
        throw err;
      }
    },

    async exists(key) {
      const [ok] = await getBucket().file(full(key)).exists();
      return ok;
    },

    getReadStream(key) {
      return getBucket().file(full(key)).createReadStream();
    },

    // Keys under a prefix (e.g. "callbacks/"), returned without the GCS_PREFIX folder.
    async listKeys(keyPrefix) {
      const [files] = await getBucket().getFiles({ prefix: full(keyPrefix) });
      const strip = cleanPrefix ? cleanPrefix.length + 1 : 0;
      return files.map((f) => f.name.slice(strip));
    },

    // No local file for a bucket object, so there is no sendFile fast path.
    getLocalPath() {
      return null;
    },

    async getSignedUrl(key, { expiresInSeconds = 300 } = {}) {
      const [url] = await getBucket().file(full(key)).getSignedUrl({
        action: 'read',
        expires: Date.now() + expiresInSeconds * 1000,
      });
      return url;
    },
  };
}

module.exports = { createGcsDriver };
