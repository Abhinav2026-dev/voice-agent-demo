// Picks the storage driver by env, so the rest of the app only ever talks to this interface:
//   putObject(key, buffer)
//   getObject(key)            -> Buffer | null
//   exists(key)                -> boolean
//   getReadStream(key)          -> readable stream
//   getLocalPath(key)           -> string | null  (local-disk fast path for res.sendFile)
//   getSignedUrl(key, opts)     -> string | null  (bucket drivers only)
//
// STORAGE_DRIVER=local (default) keeps everything under ./data, exactly as before.
// STORAGE_DRIVER=gcs switches to a GCS bucket with no changes to the calling code.
const { createLocalDriver } = require('./local-driver.js')

function createStorage ({ dataDir } = {}) {
  const driver = (process.env.STORAGE_DRIVER || 'local').toLowerCase()

  if (driver === 'gcs') {
    // eslint-disable-next-line global-require
    const { createGcsDriver } = require('./gcs-driver.js')
    return createGcsDriver({
      bucketName: process.env.GCS_BUCKET,
      // keyFilename: process.env.GCS_KEY_FILE || undefined,
      prefix: process.env.GCS_PREFIX || undefined
    })
  }

  if (driver !== 'local') {
    throw new Error(
      `Unknown STORAGE_DRIVER "${driver}" (expected "local" or "gcs")`
    )
  }

  return createLocalDriver({ dataDir })
}

// Shared object-key scheme, so every caller addresses the same files the same way
// regardless of which driver is active.
const conversationKey = id => `${id}/conversation.json`
const audioKey = id => `${id}/audio.mp3`

module.exports = { createStorage, conversationKey, audioKey }
