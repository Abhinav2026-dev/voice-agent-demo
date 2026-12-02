// Pulls a conversation's real content (transcript/audio) straight from the ElevenLabs REST API.
// Used by lib/calls.js as a fallback when the post-call webhook has not (or cannot) arrive —
// e.g. no public URL/tunnel for ElevenLabs to deliver to. Call *status* is no longer this
// module's concern: see lib/live-status-poller.js, which uses Twilio for that instead, because
// a declined/no-answer call can leave this API's own status at "initiated" forever.
const API = 'https://api.elevenlabs.io';

function createElevenLabsPuller({ apiKey }) {
  async function pullConversation(id) {
    if (!apiKey) return null;
    const r = await fetch(`${API}/v1/convai/conversations/${encodeURIComponent(id)}`, {
      headers: { 'xi-api-key': apiKey },
    });
    if (!r.ok) return null;
    const conv = await r.json();
    // A call that never connected (declined/no-answer/busy) can sit at status "initiated"
    // forever — it never reaches "done" — even though ElevenLabs already knows the real
    // outcome via metadata.phone_call.call_result. Treat either signal as "resolved".
    const resolved = conv.status === 'done' || Boolean(conv.metadata?.phone_call?.call_result);
    return resolved ? conv : null;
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

module.exports = { createElevenLabsPuller };
