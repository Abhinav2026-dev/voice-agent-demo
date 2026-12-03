// Lean demo server: only what is needed with an API key and no webhook.
//  - GET /api/session                   -> a one-time call token (or the public agent ID)
//  - GET /api/conversations/:id         -> transcript, summary and details, fetched from ElevenLabs
//  - GET /api/conversations/:id/audio   -> the recording (downloaded from ElevenLabs, cached in ./data)

require('dotenv/config')
const express = require('express')
const fs = require('node:fs/promises')
const path = require('node:path')
const { createCallbackRouter } = require('./routes/callback.js')

// __dirname is a built-in in CommonJS, unlike in ES Modules.
const PORT = Number(process.env.PORT) || 3000
const AGENT_ID = process.env.ELEVENLABS_AGENT_ID
const API_KEY = process.env.ELEVENLABS_API_KEY
const SESSIONS_PER_MINUTE = Number(process.env.SESSIONS_PER_MINUTE) || 6
const DATA_DIR = path.join(__dirname, 'data')
const API = 'https://api.elevenlabs.io'
// Conversation IDs look like conv_xxxx. Anything else is rejected, which also blocks path tricks.
const ID_RE = /^[A-Za-z0-9_-]{6,100}$/

const app = express()
const convDir = id => path.join(DATA_DIR, id)
const exists = p =>
  fs.access(p).then(
    () => true,
    () => false
  )

// Ask ElevenLabs for a finished conversation. Returns null while it is still being processed.
async function pullConversation (id) {
  try {
    const r = await fetch(
      `${API}/v1/convai/conversations/${encodeURIComponent(id)}`,
      {
        headers: { 'xi-api-key': API_KEY }
      }
    )
    if (!r.ok) {
      console.warn(
        `[api] conversation ${id} -> ${r.status} ${(await r.text()).slice(
          0,
          200
        )}`
      )
      return null
    }
    const conv = await r.json()
    return conv.status === 'done' ? conv : null
  } catch (err) {
    console.warn('[api] conversation request error:', err.message)
    return null
  }
}

// Download the recording from ElevenLabs into ./data/<id>/audio.mp3, so it can be served with seeking.
async function pullAudio (id) {
  try {
    const r = await fetch(
      `${API}/v1/convai/conversations/${encodeURIComponent(id)}/audio`,
      {
        headers: { 'xi-api-key': API_KEY }
      }
    )
    if (!r.ok) {
      console.warn(
        `[api] audio ${id} -> ${r.status} ${(await r.text()).slice(0, 200)}`
      )
      return false
    }
    await fs.mkdir(convDir(id), { recursive: true })
    await fs.writeFile(
      path.join(convDir(id), 'audio.mp3'),
      Buffer.from(await r.arrayBuffer())
    )
    return true
  } catch (err) {
    console.warn('[api] audio request error:', err.message)
    return false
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

  const conv = await pullConversation(id)
  if (!conv) return res.json({ ready: false })

  res.json({
    ready: true,
    source: 'api',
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
    hasAudio: Boolean(conv.has_audio),
    audioReady: Boolean(conv.has_audio)
  })
})

app.get('/api/conversations/:id/audio', async (req, res) => {
  const { id } = req.params
  if (!ID_RE.test(id)) return res.status(400).end()
  const file = path.join(convDir(id), 'audio.mp3')
  if (!(await exists(file))) await pullAudio(id)
  if (!(await exists(file)))
    return res.status(404).json({ error: 'recording not available yet' })
  res.type('audio/mpeg').sendFile(file) // sendFile supports seeking
})

// "Call me now" prototype (see routes/callback.js). JSON parsing applies only to this path.
app.use(
  '/api/callback',
  express.json({ limit: '1mb' }),
  createCallbackRouter({ dataDir: DATA_DIR, campaign })
)

app.use(express.static(path.join(__dirname, 'public')))

app.listen(PORT, () => {
  console.log(`Demo running at http://localhost:${PORT}`)
  if (!AGENT_ID) console.warn('  ! ELEVENLABS_AGENT_ID is not set')
  if (!API_KEY)
    console.warn(
      '  ! ELEVENLABS_API_KEY is not set: no token flow and no results after the call'
    )
})
