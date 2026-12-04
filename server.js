// Demo backend for an ElevenLabs voice agent.
//  - Serves the demo page from ./public
//  - GET  /api/session                     -> credentials the browser needs to start a call
//  - POST /api/elevenlabs/webhook          -> receives post-call transcript, summary and audio (signed)
//  - GET  /api/conversations/:id           -> transcript, summary and extracted fields for the page
//  - GET  /api/conversations/:id/audio     -> the call recording (MP3)
//  - POST /api/twilio/transcription-events -> Twilio live transcription callbacks (signed)
//  - WS   /ws/live-transcripts             -> pushes those live transcripts to the admin client
//
// Results arrive two ways: the webhook pushes them (preferred), and if ELEVENLABS_API_KEY is set
// the server can also pull them from the ElevenLabs API, so the demo works without a public URL.

require('dotenv/config')
const express = require('express')
const path = require('node:path')
const { createCallbackRouter } = require('./routes/callback.js')
const { createAdminRouter } = require('./routes/admin.js')
const { createAdminAuth } = require('./lib/admin-auth.js')
const {
  createStorage,
  conversationKey,
  audioKey
} = require('./lib/storage/index.js')
const { createStore } = require('./lib/store.js')
const { createGcsStore } = require('./lib/store-gcs.js')
const {
  hasRealTranscript,
  setConversationFlags
} = require('./lib/call-flags.js')
const { createElevenLabsPuller } = require('./lib/elevenlabs-pull.js')
const { createLiveStatusPoller } = require('./lib/live-status-poller.js')
const {
  createTwilioClient,
  isValidTwilioSignature
} = require('./lib/twilio.js')
const { createLiveTranscripts } = require('./lib/live-transcripts.js')
const { attachLiveTranscriptSocket } = require('./lib/live-transcript-ws.js')
const { ElevenLabsClient } = require('@elevenlabs/elevenlabs-js')

// __dirname is a built-in in CommonJS, unlike in ES Modules.
const PORT = Number(process.env.PORT) || 3000
const AGENT_ID = process.env.ELEVENLABS_AGENT_ID
const API_KEY = process.env.ELEVENLABS_API_KEY
const WEBHOOK_SECRET = process.env.ELEVENLABS_WEBHOOK_SECRET
const SESSIONS_PER_MINUTE = Number(process.env.SESSIONS_PER_MINUTE) || 6
const DATA_DIR = path.join(__dirname, 'data')
const API = 'https://api.elevenlabs.io'
// Conversation IDs look like conv_xxxx. Anything else is rejected, which also blocks path tricks.
const ID_RE = /^[A-Za-z0-9_-]{6,100}$/

// The SDK is only used here to verify webhook signatures, which makes no network call.
// It insists on a key at startup, so a placeholder keeps the server runnable without one.
const elevenlabs = new ElevenLabsClient({ apiKey: API_KEY || 'not-set' })
const storage = createStorage({ dataDir: DATA_DIR })
// One shared store for "call me now" requests, so the callback flow and the admin API
// never read through two separate in-memory caches of the same callbacks.json file.
const callbackStore =
  storage.kind === 'gcs'
    ? createGcsStore(storage)
    : createStore(path.join(DATA_DIR, 'callbacks.json'))
const elevenlabsPuller = createElevenLabsPuller({ apiKey: API_KEY })
const TWILIO_ACCOUNT_SID = process.env.TWILIO_ACCOUNT_SID
const TWILIO_AUTH_TOKEN = process.env.TWILIO_AUTH_TOKEN
const twilio =
  TWILIO_ACCOUNT_SID && TWILIO_AUTH_TOKEN
    ? createTwilioClient({
        accountSid: TWILIO_ACCOUNT_SID,
        authToken: TWILIO_AUTH_TOKEN
      })
    : null
// Live transcription needs a public HTTPS address Twilio can POST to (e.g. an ngrok tunnel).
// Without PUBLIC_BASE_URL (or Twilio credentials) it stays off and nothing is billed for it.
const PUBLIC_BASE_URL = String(process.env.PUBLIC_BASE_URL || '').replace(
  /\/+$/,
  ''
)
const TRANSCRIPTION_CALLBACK_PATH = '/api/twilio/transcription-events'
const transcriptionCallbackUrl = PUBLIC_BASE_URL
  ? `${PUBLIC_BASE_URL}${TRANSCRIPTION_CALLBACK_PATH}`
  : null
const liveTranscripts = createLiveTranscripts({
  store: callbackStore,
  twilio,
  statusCallbackUrl: transcriptionCallbackUrl,
  languageCode: process.env.LIVE_TRANSCRIPTION_LANGUAGE || 'en-US',
  engine: process.env.LIVE_TRANSCRIPTION_ENGINE || undefined,
  speechModel: process.env.LIVE_TRANSCRIPTION_SPEECH_MODEL || undefined,
  // Word by word (default): Twilio sends ~10 requests/second per call while someone talks, which
  // needs a public server without request limits (e.g. on GCP). LIVE_TRANSCRIPTION_PARTIAL_RESULTS=false
  // sends one message per finished line instead: use it behind a free ngrok tunnel, which rejects
  // the word-by-word requests after ~100 (about 10 seconds into a call).
  partialResults: !/^(0|false|no|off)$/i.test(
    String(process.env.LIVE_TRANSCRIPTION_PARTIAL_RESULTS || '').trim()
  )
})
const liveStatusPoller = createLiveStatusPoller({
  store: callbackStore,
  twilio,
  liveTranscripts
})
const app = express()

// ---------- helpers ----------

async function readLocalConversation (id) {
  const raw = await storage.getObject(conversationKey(id))
  if (!raw) return null
  try {
    const event = JSON.parse(raw.toString('utf8'))
    return event.data || null
  } catch {
    return null
  }
}

// Pull a finished conversation from ElevenLabs (used when the webhook has not arrived).
async function pullRemoteConversation (id) {
  return elevenlabsPuller.pullConversation(id)
}

// A flag that fails to save must not fail the webhook: the admin list falls back to checking storage.
const markFlags = (id, flags) =>
  setConversationFlags(callbackStore, id, flags).catch(err =>
    console.warn(`[flags] could not save for ${id}:`, err.message)
  )

// Download the recording from ElevenLabs into storage, then serve it from there.
async function pullRemoteAudio (id) {
  const buf = await elevenlabsPuller.pullAudio(id)
  if (!buf) return false
  await storage.putObject(audioKey(id), buf)
  await markFlags(id, { hasAudio: true })
  return true
}

async function handleWebhookEvent (event) {
  const data = event.data || {}
  const id = data.conversation_id
  if (!ID_RE.test(id || '')) return

  if (event.type === 'post_call_transcription') {
    await storage.putObject(
      conversationKey(id),
      Buffer.from(JSON.stringify(event, null, 2))
    )
    await markFlags(id, { hasTranscript: hasRealTranscript(data) })
    console.log(`[webhook] transcript saved for ${id}`)
  } else if (event.type === 'post_call_audio') {
    // Audio webhooks carry only the audio, as base64 MP3. Match it to the transcript by conversation ID.
    await storage.putObject(
      audioKey(id),
      Buffer.from(data.full_audio, 'base64')
    )
    await markFlags(id, { hasAudio: true })
    console.log(`[webhook] audio saved for ${id}`)
  } else {
    console.log(`[webhook] ignored event type ${event.type}`)
  }
}

// Very small in-memory limiter so a leaked demo URL cannot run up minutes quickly.
const hits = new Map()
function sessionLimiter (req, res, next) {
  const now = Date.now()
  const recent = (hits.get(req.ip) || []).filter(t => now - t < 60_000)
  if (recent.length >= SESSIONS_PER_MINUTE) {
    return res
      .status(429)
      .json({ error: 'Too many call attempts. Please wait a minute.' })
  }
  recent.push(now)
  hits.set(req.ip, recent)
  next()
}

// ---------- CORS for the admin client (Next.js app on a different origin) ----------
const adminClientOrigins = new Set([
  process.env.ADMIN_CLIENT_ORIGIN || 'http://localhost:3001',
  'https://voice-agent-client-dev-657202464084.us-central1.run.app'
])
app.use(['/api/admin', '/api/conversations'], (req, res, next) => {
  res.vary('Origin')
  const origin = req.get('Origin')
  if (!adminClientOrigins.has(origin)) return next()

  res.set('Access-Control-Allow-Origin', origin)
  res.set('Access-Control-Expose-Headers', 'X-Total-Count')
  if (req.method === 'OPTIONS' && req.get('Access-Control-Request-Method')) {
    res.set('Access-Control-Allow-Methods', 'GET, HEAD, POST')
    res.set('Access-Control-Allow-Headers', 'Content-Type, Authorization')
    return res.sendStatus(204)
  }
  next()
})

// ---------- webhook (must see the RAW body, so it is registered before any JSON parser) ----------

app.post(
  '/api/elevenlabs/webhook',
  express.raw({ type: '*/*', limit: '200mb' }),
  async (req, res) => {
    const rawBody = Buffer.isBuffer(req.body) ? req.body.toString('utf8') : ''
    let event
    try {
      event = await elevenlabs.webhooks.constructEvent(
        rawBody,
        req.get('elevenlabs-signature'),
        WEBHOOK_SECRET
      )
    } catch (err) {
      console.warn(`[webhook] rejected: ${err.message}`)
      return res.status(401).json({ error: 'invalid signature' })
    }
    try {
      await handleWebhookEvent(event)
      res.status(200).json({ ok: true }) // a 200 tells ElevenLabs the delivery worked
    } catch (err) {
      console.error('[webhook] failed to save', err)
      res.status(500).json({ error: 'could not save' }) // ElevenLabs may retry
    }
  }
)

// ---------- Twilio live transcription callbacks (see lib/live-transcripts.js) ----------
// Twilio signs each request against the exact URL we gave it, so verify against that URL,
// not one rebuilt from this request (a tunnel changes host and protocol on the way in).

app.post(
  TRANSCRIPTION_CALLBACK_PATH,
  express.urlencoded({ extended: false, limit: '64kb' }),
  async (req, res) => {
    const params = req.body || {}
    const signed = isValidTwilioSignature({
      authToken: TWILIO_AUTH_TOKEN,
      url: transcriptionCallbackUrl,
      params,
      signature: req.get('x-twilio-signature')
    })
    if (!signed) {
      console.warn(
        '[live-transcript] rejected callback: missing or invalid Twilio signature (check PUBLIC_BASE_URL matches the tunnel exactly)'
      )
      return res.status(403).end()
    }
    try {
      await liveTranscripts.handleEvent(params)
    } catch (err) {
      console.error('[live-transcript] failed to handle event:', err.message)
    }
    res.status(204).end() // always acknowledge a verified event, so Twilio does not log it as failed
  }
)

// ---------- API for the demo page ----------

// A synchronous read here, since CommonJS does not support top-level await.
const campaign = JSON.parse(
  require('node:fs').readFileSync(
    path.join(__dirname, 'config', 'campaign.json'),
    'utf8'
  )
)

app.get('/api/session', sessionLimiter, async (_req, res) => {
  if (!AGENT_ID) {
    return res.status(500).json({
      error: 'Set ELEVENLABS_AGENT_ID in the .env file and restart the server.'
    })
  }
  // Preferred: a short-lived token, so the page never needs the agent to be public.
  if (API_KEY) {
    try {
      const r = await fetch(
        `${API}/v1/convai/conversation/token?agent_id=${encodeURIComponent(
          AGENT_ID
        )}`,
        {
          headers: { 'xi-api-key': API_KEY }
        }
      )
      if (r.ok) {
        const body = await r.json()
        return res.json({
          mode: 'token',
          conversationToken: body.token,
          dynamicVariables: campaign.variables
        })
      }
      console.warn(
        `[session] token request failed with ${r.status}; falling back to the public agent ID`
      )
    } catch (err) {
      console.warn('[session] token request error', err.message)
    }
  }
  // Fallback: a public agent can start with just its ID.
  res.json({
    mode: 'public',
    agentId: AGENT_ID,
    dynamicVariables: campaign.variables
  })
})

app.get('/api/conversations/:id', async (req, res) => {
  const { id } = req.params
  if (!ID_RE.test(id))
    return res.status(400).json({ error: 'bad conversation id' })

  let conv = await readLocalConversation(id)
  let source = 'webhook'
  if (!conv) {
    conv = await pullRemoteConversation(id)
    source = 'api'
  }
  if (!conv) return res.json({ ready: false })

  const localAudio = await storage.exists(audioKey(id))
  res.json({
    ready: true,
    source,
    status: conv.status,
    summary: conv.analysis?.transcript_summary ?? null,
    callSuccessful: conv.analysis?.call_successful ?? null,
    durationSecs: conv.metadata?.call_duration_secs ?? null,
    dataCollection: conv.analysis?.data_collection_results ?? {},
    // Transcript turns that are tool calls have no message, so they are skipped.
    transcript: (conv.transcript || [])
      .filter(t => t.message)
      .map(t => ({
        role: t.role,
        message: t.message,
        at: t.time_in_call_secs
      })),
    hasAudio: Boolean(conv.has_audio ?? localAudio),
    audioReady: localAudio || Boolean(API_KEY && conv.has_audio)
  })
})

app.get('/api/conversations/:id/audio', async (req, res) => {
  const { id } = req.params
  if (!ID_RE.test(id)) return res.status(400).end()
  const key = audioKey(id)
  if (!(await storage.exists(key))) await pullRemoteAudio(id)
  if (!(await storage.exists(key)))
    return res.status(404).json({ error: 'recording not available yet' })

  res.type('audio/mpeg')
  const localPath = storage.getLocalPath(key)
  if (localPath) return res.sendFile(localPath) // local disk: sendFile supports seeking
  storage.getReadStream(key).pipe(res) // bucket drivers: stream it through
})

// "Call me now" prototype (see routes/callback.js). JSON parsing applies only to this path.
app.use(
  '/api/callback',
  express.json({
    limit: '1mb',
    verify: (req, _res, buf) => { req.rawBody = buf } // Typeform signature check needs the exact bytes
  }),
  createCallbackRouter({ dataDir: DATA_DIR, campaign, store: callbackStore })
)

// Internal admin API for the "Completed Calls" / "Active Calls" page (see routes/admin.js).
const adminAuth = createAdminAuth({
  storage,
  secret: process.env.ADMIN_JWT_SECRET,
  ttl: process.env.ADMIN_JWT_TTL || '8h',
  credentialsKey: process.env.ADMIN_CREDENTIALS_KEY || 'admin/credentials.json'
})
// Same in-memory limiter style as sessionLimiter, per IP, for the login route only.
const LOGINS_PER_MINUTE = Number(process.env.LOGINS_PER_MINUTE) || 10
const loginHits = new Map()
function loginLimiter (req, res, next) {
  const now = Date.now()
  const recent = (loginHits.get(req.ip) || []).filter(t => now - t < 60_000)
  if (recent.length >= LOGINS_PER_MINUTE) {
    return res.status(429).json({
      error: 'too_many_attempts',
      message: 'Too many sign-in attempts. Please wait a minute.'
    })
  }
  recent.push(now)
  loginHits.set(req.ip, recent)
  next()
}
app.use(
  '/api/admin',
  express.json({ limit: '10kb' }),
  createAdminRouter({
    store: callbackStore,
    storage,
    elevenlabsPuller,
    twilio,
    auth: adminAuth,
    loginLimiter
  })
)

app.use(express.static(path.join(__dirname, 'public')))

// Keeps "requested"/"dialing"/"ringing"/"in_call" moving and resolves each call to its real
// outcome, using Twilio as the source of truth (see lib/live-status-poller.js for why).
const LIVE_STATUS_POLL_INTERVAL_SECS =
  Number(process.env.LIVE_STATUS_POLL_INTERVAL_SECS) || 3
setInterval(() => {
  liveStatusPoller
    .pollOnce()
    .catch(err => console.error('[live-status] poll error:', err.message))
}, LIVE_STATUS_POLL_INTERVAL_SECS * 1000)

const server = app.listen(PORT, () => {
  console.log(`Demo running at http://localhost:${PORT}`)
  console.log(`  storage driver: ${storage.kind}`)
  console.log(
    `  live transcripts: ws://localhost:${PORT}${liveSocket.path}` +
      (liveTranscripts.enabled
        ? ` (Twilio posts to ${transcriptionCallbackUrl}; ${
            liveTranscripts.partialResults
              ? 'word by word'
              : 'finished lines only'
          })`
        : ' (off: set PUBLIC_BASE_URL and Twilio credentials)')
  )
  callbackStore
    .all()
    .then(rows => console.log(`  callbacks loaded: ${rows.length}`))
    .catch(err =>
      console.error('  ! could not load callbacks from storage:', err.message)
    )
  if (!AGENT_ID) console.warn('  ! ELEVENLABS_AGENT_ID is not set')
  if (!WEBHOOK_SECRET)
    console.warn(
      '  ! ELEVENLABS_WEBHOOK_SECRET is not set: webhooks will be rejected'
    )
  if (!API_KEY)
    console.warn(
      '  ! ELEVENLABS_API_KEY is not set: no token flow, no transcript/audio pull fallback'
    )
  if (!twilio)
    console.warn(
      '  ! TWILIO_ACCOUNT_SID/TWILIO_AUTH_TOKEN are not set: the admin "End Call" button and live call status updates will not work'
    )
  if (twilio && !PUBLIC_BASE_URL)
    console.warn(
      '  ! PUBLIC_BASE_URL is not set: no live transcript during calls (Twilio needs a public URL to post to)'
    )
})

const liveSocket = attachLiveTranscriptSocket({
  server,
  liveTranscripts,
  store: callbackStore,
  allowedOrigins: adminClientOrigins
})
