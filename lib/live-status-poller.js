// Keeps "call me now" records moving through requested/dialing/ringing/in_call, and resolves
// them to a final outcome, using Twilio (not ElevenLabs) as the source of truth.
//
// Why Twilio and not ElevenLabs: ElevenLabs can leave a conversation that never connected
// (declined/canceled before pickup) permanently at status "initiated" with no call_result at
// all — not delayed, never populated. Twilio, by contrast, reports the real outcome of the
// phone call itself immediately and unambiguously. ElevenLabs is still used (via the webhook,
// and lib/elevenlabs-pull.js as a fallback) for the actual transcript/summary/audio content,
// which is a separate concern from "what happened to the call."
const LIVE_STATUSES = new Set(['requested', 'dialing', 'ringing', 'in_call']);

// Twilio's own call statuses, mapped to ours.
const STATUS_MAP = {
  queued: 'dialing',
  ringing: 'ringing',
  'in-progress': 'in_call',
  // "completed" is handled specially below (see classify()) because a call that was answered
  // for only a moment and then dropped still reports as "completed" with ~0 duration.
  'no-answer': 'declined',
  busy: 'declined',
  canceled: 'declined',
  failed: 'declined',
};

// A real conversation needs more than a token amount of connected time; anything at or under
// this is treated as a decline rather than a completion, even though Twilio calls it "completed".
const MIN_COMPLETED_DURATION_SECS = 1;

function classify({ status, durationSecs }) {
  if (status === 'completed') {
    return durationSecs > MIN_COMPLETED_DURATION_SECS
      ? { status: 'completed', declineReason: null }
      : { status: 'declined', declineReason: 'completed' }; // answered then dropped almost instantly
  }
  const mapped = STATUS_MAP[status];
  if (!mapped) return null; // unrecognized Twilio status: leave the record alone
  return { status: mapped, declineReason: mapped === 'declined' ? status : null };
}

function setStatus(record, status, extra = {}) {
  if (record.status === status) return false;
  record.status = status;
  Object.assign(record, extra);
  record.history.push({ status, at: new Date().toISOString(), ...extra });
  return true;
}

// liveTranscripts (optional, lib/live-transcripts.js): told when a call is in progress, so it
// can start Twilio's live transcription, and when the call has ended.
function createLiveStatusPoller({ store, twilio, liveTranscripts }) {
  // Fake-mode records (and any real one still missing a callSid) have nothing in Twilio to
  // check yet; they already simulate/await their own progression elsewhere.
  async function checkOne(record) {
    if (!record.callSid) {
      // Twilio never created the call. After 2 minutes, stop showing it as live.
      const ageSecs = (Date.now() - Date.parse(record.createdAt)) / 1000;
      if (record.mode !== 'fake' && ageSecs > 120 && setStatus(record, 'failed', { error: 'not_created' })) {
        await store.put(record).catch((err) => console.warn(`[live-status] ${record.id}:`, err.message));
        console.log(`[live-status] ${record.id}: -> failed (no Twilio call created)`);
        liveTranscripts?.callEnded(record.id);
      }
      return;
    }
    try {
      const call = await twilio.getCallStatus(record.callSid);
      if (!call) return;
      const outcome = classify(call);
      if (!outcome) return;
      const changed = setStatus(record, outcome.status, {
        declineReason: outcome.declineReason,
        durationSecs: call.durationSecs,
      });
      if (changed) {
        // The record in memory is already current and is what this server uses. A failed save
        // (the GCS store throws on one) is logged, but must not stop the live transcript from
        // hearing that the call ended; the next save of this record writes the status too.
        await store.put(record).catch((err) => console.warn(`[live-status] ${record.id}: could not save status ${record.status}:`, err.message));
        console.log(`[live-status] ${record.id}: -> ${outcome.status}${outcome.declineReason ? ` (${outcome.declineReason})` : ''} twilio=${call.status} duration=${call.durationSecs ?? 0}s callSid=${record.callSid}`);
        if (!LIVE_STATUSES.has(record.status)) liveTranscripts?.callEnded(record.id);
      }
      // Every pass, not only on the change: start() is idempotent, and this way a failed
      // start is retried and a call already in progress after a server restart is covered.
      if (record.status === 'in_call') await liveTranscripts?.start(record);
    } catch (err) {
      console.warn(`[live-status] check failed for ${record.id} callSid=${record.callSid}:`, err.message);
    }
  }

  async function pollOnce() {
    if (!twilio) return;
    const live = (await store.all()).filter((r) => LIVE_STATUSES.has(r.status));
    await Promise.all(live.map(checkOne));
  }

  return { pollOnce };
}

module.exports = { createLiveStatusPoller };
