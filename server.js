// Demo backend for an ElevenLabs voice agent.
//  - Serves the demo page from ./public
//  - GET  /api/session                     -> credentials the browser needs to start a call
//  - POST /api/elevenlabs/webhook          -> receives post-call transcript, summary and audio (signed)
//  - GET  /api/conversations/:id           -> transcript, summary and extracted fields for the page
//  - GET  /api/conversations/:id/audio     -> the call recording (MP3)
//
// Results arrive two ways: the webhook pushes them (preferred), and if ELEVENLABS_API_KEY is set
// the server can also pull them from the ElevenLabs API, so the demo works without a public URL.

require('dotenv/config');
const express = require('express');
const fs = require('node:fs/promises');
const path = require('node:path');
const { createCallbackRouter } = require('./routes/callback.js');
const { ElevenLabsClient } = require('@elevenlabs/elevenlabs-js');

// __dirname is a built-in in CommonJS, unlike in ES Modules.
const PORT = Number(process.env.PORT) || 3000;
const AGENT_ID = process.env.ELEVENLABS_AGENT_ID;
const API_KEY = process.env.ELEVENLABS_API_KEY;
const WEBHOOK_SECRET = process.env.ELEVENLABS_WEBHOOK_SECRET;
const SESSIONS_PER_MINUTE = Number(process.env.SESSIONS_PER_MINUTE) || 6;
const DATA_DIR = path.join(__dirname, 'data');
const API = 'https://api.elevenlabs.io';
// Conversation IDs look like conv_xxxx. Anything else is rejected, which also blocks path tricks.
const ID_RE = /^[A-Za-z0-9_-]{6,100}$/;

// The SDK is only used here to verify webhook signatures, which makes no network call.
// It insists on a key at startup, so a placeholder keeps the server runnable without one.
const elevenlabs = new ElevenLabsClient({ apiKey: API_KEY || 'not-set' });
const app = express();

// ---------- helpers ----------

const convDir = (id) => path.join(DATA_DIR, id);
const exists = (p) => fs.access(p).then(() => true, () => false);

async function readLocalConversation(id) {
  try {
    const event = JSON.parse(await fs.readFile(path.join(convDir(id), 'conversation.json'), 'utf8'));
    return event.data || null;
  } catch {
    return null;
  }
}

// Pull a finished conversation from ElevenLabs (used when the webhook has not arrived).
async function pullRemoteConversation(id) {
  if (!API_KEY) return null;
  const r = await fetch(`${API}/v1/convai/conversations/${encodeURIComponent(id)}`, {
    headers: { 'xi-api-key': API_KEY },
  });
  if (!r.ok) return null;
  const conv = await r.json();
  return conv.status === 'done' ? conv : null; // still processing otherwise
}

// Download the recording from ElevenLabs into the local cache, then serve it from disk.
async function pullRemoteAudio(id) {
  if (!API_KEY) return false;
  const r = await fetch(`${API}/v1/convai/conversations/${encodeURIComponent(id)}/audio`, {
    headers: { 'xi-api-key': API_KEY },
  });
  if (!r.ok) return false;
  await fs.mkdir(convDir(id), { recursive: true });
  await fs.writeFile(path.join(convDir(id), 'audio.mp3'), Buffer.from(await r.arrayBuffer()));
  return true;
}

async function handleWebhookEvent(event) {
  const data = event.data || {};
  const id = data.conversation_id;
  if (!ID_RE.test(id || '')) return;
  await fs.mkdir(convDir(id), { recursive: true });

  if (event.type === 'post_call_transcription') {
    await fs.writeFile(path.join(convDir(id), 'conversation.json'), JSON.stringify(event, null, 2));
    console.log(`[webhook] transcript saved for ${id}`);
  } else if (event.type === 'post_call_audio') {
    // Audio webhooks carry only the audio, as base64 MP3. Match it to the transcript by conversation ID.
    await fs.writeFile(path.join(convDir(id), 'audio.mp3'), Buffer.from(data.full_audio, 'base64'));
    console.log(`[webhook] audio saved for ${id}`);
  } else {
    console.log(`[webhook] ignored event type ${event.type}`);
  }
}

// Very small in-memory limiter so a leaked demo URL cannot run up minutes quickly.
const hits = new Map();
function sessionLimiter(req, res, next) {
  const now = Date.now();
  const recent = (hits.get(req.ip) || []).filter((t) => now - t < 60_000);
  if (recent.length >= SESSIONS_PER_MINUTE) {
    return res.status(429).json({ error: 'Too many call attempts. Please wait a minute.' });
  }
  recent.push(now);
  hits.set(req.ip, recent);
  next();
}

// ---------- webhook (must see the RAW body, so it is registered before any JSON parser) ----------

app.post('/api/elevenlabs/webhook', express.raw({ type: '*/*', limit: '200mb' }), async (req, res) => {
  const rawBody = Buffer.isBuffer(req.body) ? req.body.toString('utf8') : '';
  let event;
  try {
    event = await elevenlabs.webhooks.constructEvent(rawBody, req.get('elevenlabs-signature'), WEBHOOK_SECRET);
  } catch (err) {
    console.warn(`[webhook] rejected: ${err.message}`);
    return res.status(401).json({ error: 'invalid signature' });
  }
  try {
    await handleWebhookEvent(event);
    res.status(200).json({ ok: true }); // a 200 tells ElevenLabs the delivery worked
  } catch (err) {
    console.error('[webhook] failed to save', err);
    res.status(500).json({ error: 'could not save' }); // ElevenLabs may retry
  }
});

// ---------- API for the demo page ----------

// A synchronous read here, since CommonJS does not support top-level await.
const campaign = JSON.parse(require('node:fs').readFileSync(path.join(__dirname, 'config', 'campaign.json'), 'utf8'));

app.get('/api/session', sessionLimiter, async (_req, res) => {
  if (!AGENT_ID) {
    return res.status(500).json({ error: 'Set ELEVENLABS_AGENT_ID in the .env file and restart the server.' });
  }
  // Preferred: a short-lived token, so the page never needs the agent to be public.
  if (API_KEY) {
    try {
      const r = await fetch(`${API}/v1/convai/conversation/token?agent_id=${encodeURIComponent(AGENT_ID)}`, {
        headers: { 'xi-api-key': API_KEY },
      });
      if (r.ok) {
        const body = await r.json();
        return res.json({ mode: 'token', conversationToken: body.token, dynamicVariables: campaign.variables });
      }
      console.warn(`[session] token request failed with ${r.status}; falling back to the public agent ID`);
    } catch (err) {
      console.warn('[session] token request error', err.message);
    }
  }
  // Fallback: a public agent can start with just its ID.
  res.json({ mode: 'public', agentId: AGENT_ID, dynamicVariables: campaign.variables });
});

app.get('/api/conversations/:id', async (req, res) => {
  const { id } = req.params;
  if (!ID_RE.test(id)) return res.status(400).json({ error: 'bad conversation id' });

  let conv = await readLocalConversation(id);
  let source = 'webhook';
  if (!conv) {
    conv = await pullRemoteConversation(id);
    source = 'api';
  }
  if (!conv) return res.json({ ready: false });

  const localAudio = await exists(path.join(convDir(id), 'audio.mp3'));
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
      .filter((t) => t.message)
      .map((t) => ({ role: t.role, message: t.message, at: t.time_in_call_secs })),
    hasAudio: Boolean(conv.has_audio ?? localAudio),
    audioReady: localAudio || Boolean(API_KEY && conv.has_audio),
  });
});

app.get('/api/conversations/:id/audio', async (req, res) => {
  const { id } = req.params;
  if (!ID_RE.test(id)) return res.status(400).end();
  const file = path.join(convDir(id), 'audio.mp3');
  if (!(await exists(file))) await pullRemoteAudio(id);
  if (!(await exists(file))) return res.status(404).json({ error: 'recording not available yet' });
  res.type('audio/mpeg').sendFile(file); // sendFile supports seeking
});

// "Call me now" prototype (see routes/callback.js). JSON parsing applies only to this path.
app.use('/api/callback', express.json({ limit: '10kb' }), createCallbackRouter({ dataDir: DATA_DIR, campaign }));

app.use(express.static(path.join(__dirname, 'public')));

app.listen(PORT, () => {
  console.log(`Demo running at http://localhost:${PORT}`);
  if (!AGENT_ID) console.warn('  ! ELEVENLABS_AGENT_ID is not set');
  if (!WEBHOOK_SECRET) console.warn('  ! ELEVENLABS_WEBHOOK_SECRET is not set: webhooks will be rejected');
  if (!API_KEY) console.warn('  ! ELEVENLABS_API_KEY is not set: no token flow and no pull fallback');
});
