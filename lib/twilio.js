// Minimal wrapper around the Twilio REST calls this app needs: no SDK dependency, just
// authenticated requests against a call by its callSid.
const crypto = require('node:crypto');

const API = 'https://api.twilio.com/2010-04-01';

// Twilio signs every request it sends us: HMAC-SHA1 (keyed with the auth token) over the exact
// URL it was given, followed by each POST parameter's name and value, sorted by name.
// https://www.twilio.com/docs/usage/security#validating-requests
function isValidTwilioSignature({ authToken, url, params, signature }) {
  if (!authToken || !url || !signature) return false;
  const data = Object.keys(params || {})
    .sort()
    .reduce((acc, key) => acc + key + params[key], url);
  const expected = crypto.createHmac('sha1', authToken).update(Buffer.from(data, 'utf8')).digest('base64');
  const a = Buffer.from(expected);
  const b = Buffer.from(String(signature));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function createTwilioClient({ accountSid, authToken }) {
  const auth = Buffer.from(`${accountSid}:${authToken}`).toString('base64');
  const callUrl = (callSid, sub = '') =>
    `${API}/Accounts/${encodeURIComponent(accountSid)}/Calls/${encodeURIComponent(callSid)}${sub}.json`;

  async function post(url, params) {
    const r = await fetch(url, {
      method: 'POST',
      headers: {
        Authorization: `Basic ${auth}`,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams(params).toString(),
    });
    const body = await r.json().catch(() => ({}));
    if (!r.ok) {
      // Twilio errors carry a numeric code (e.g. 21220 "call is not in-progress"); keep it.
      const err = new Error(`Twilio ${r.status}${body.code ? ` (${body.code})` : ''}: ${String(body.message || '').slice(0, 200)}`);
      err.twilioCode = body.code;
      throw err;
    }
    return body;
  }

  // status: "completed" hangs up a call already in progress; "canceled" is for one still
  // queued/ringing. See routes/admin.js for which one a given call record needs.
  async function endCall(callSid, status) {
    return post(callUrl(callSid), { Status: status });
  }

  // Twilio is the authoritative, immediate source for what actually happened to a call —
  // unlike ElevenLabs, which can leave a pre-connect decline/cancel with no outcome at all.
  // Returns { status, durationSecs } or null if the call can't be found.
  async function getCallStatus(callSid) {
    const r = await fetch(callUrl(callSid), { headers: { Authorization: `Basic ${auth}` } });
    if (!r.ok) return null;
    const c = await r.json();
    return { status: c.status, durationSecs: Number(c.duration) || 0 };
  }

  // Starts Twilio Real-Time Transcription on a call that is already in progress. Twilio forks
  // the call audio to its own speech-to-text and POSTs every utterance to statusCallbackUrl.
  // This works alongside the ElevenLabs agent's media stream; it does not touch the agent.
  // https://www.twilio.com/docs/voice/api/realtime-transcription-resource
  // partialResults: true sends word-by-word updates while someone is talking, about 10 requests
  // per second; false sends one request per finished line. See LIVE_TRANSCRIPTION_PARTIAL_RESULTS.
  async function startTranscription(callSid, { name, statusCallbackUrl, languageCode, engine, speechModel, partialResults }) {
    const params = {
      Name: name,
      Track: 'both_tracks',
      StatusCallbackUrl: statusCallbackUrl,
      StatusCallbackMethod: 'POST',
      PartialResults: partialResults ? 'true' : 'false',
      InboundTrackLabel: 'prospect',
      OutboundTrackLabel: 'agent',
    };
    if (languageCode) params.LanguageCode = languageCode;
    if (engine) params.TranscriptionEngine = engine;
    if (speechModel) params.SpeechModel = speechModel;
    const t = await post(callUrl(callSid, '/Transcriptions'), params);
    return { sid: t.sid, status: t.status };
  }

  return { endCall, getCallStatus, startTranscription };
}

module.exports = { createTwilioClient, isValidTwilioSignature };
