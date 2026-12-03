// Pulls a conversation's real content (transcript/audio) straight from the ElevenLabs REST API.
// Used by lib/calls.js as a fallback when the post-call webhook has not (or cannot) arrive —
// e.g. no public URL/tunnel for ElevenLabs to deliver to. Call *status* is no longer this
// module's concern: see lib/live-status-poller.js, which uses Twilio for that instead, because
// a declined/no-answer call can leave this API's own status at "initiated" forever.
const API = 'https://api.elevenlabs.io';

// Still talking, or the call ended and ElevenLabs is still writing the summary.
const IN_FLIGHT_STATUSES = new Set(['in-progress', 'processing']);

// True once a conversation will not change any more, so it is safe to show and to cache.
// A call that never connected (declined/no-answer/busy) can sit at status "initiated" forever,
// even though metadata.phone_call.call_result already says what happened, so that counts.
// But call_result is also set to "answered" the moment the prospect picks up, while the
// conversation is still running: that one is NOT finished. Caching it would freeze the
// transcript at whatever had been said so far.
function isFinishedConversation(conv) {
  if (!conv) return false;
  if (conv.status === 'done' || conv.status === 'failed') return true;
  if (IN_FLIGHT_STATUSES.has(conv.status)) return false;
  const result = conv.metadata?.phone_call?.call_result;
  return Boolean(result) && result !== 'answered';
}

function createElevenLabsPuller({ apiKey }) {
  async function pullConversation(id) {
    if (!apiKey) return null;
    const r = await fetch(`${API}/v1/convai/conversations/${encodeURIComponent(id)}`, {
      headers: { 'xi-api-key': apiKey },
    });
    if (!r.ok) return null;
    const conv = await r.json();
    return isFinishedConversation(conv) ? conv : null;
  }

  async function pullAudio(id) {
    if (!apiKey) return null;
    const r = await fetch(`${API}/v1/convai/conversations/${encodeURIComponent(id)}/audio`, {
      headers: { 'xi-api-key': apiKey },
    });
    if (!r.ok) return null;
    return Buffer.from(await r.arrayBuffer());
  }

  return { pullConversation, pullAudio };
}

module.exports = { createElevenLabsPuller, isFinishedConversation };
