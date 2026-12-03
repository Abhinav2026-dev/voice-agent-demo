// Live, in-call transcript for the admin dashboard, from Twilio Real-Time Transcription.
//
// Flow:
//   1. lib/live-status-poller.js sees a call reach "in_call" and calls start(record).
//   2. start() asks Twilio (REST, by the callSid we already store) to transcribe both sides.
//   3. Twilio POSTs each partial and final utterance to /api/twilio/transcription-events,
//      which server.js verifies and hands to handleEvent().
//   4. handleEvent() keeps the lines in memory and emits them to listeners; the WebSocket
//      server (lib/live-transcript-ws.js) forwards them to admin browsers watching that call.
//
// Why Twilio: calls are placed by ElevenLabs through our imported Twilio number, so ElevenLabs
// owns the call's media stream. Twilio can still fork the same call's audio to its own
// speech-to-text without touching the agent. ElevenLabs' own live feed (conversation
// monitoring) is an Enterprise-only feature.
//
// This is a live view only. ElevenLabs' post-call transcript stays the record of the call.
// Lines live in memory: a server restart mid-call loses what was heard before the restart.

// For an outbound call, Twilio's inbound track is the audio it receives from the prospect's
// phone; the outbound track is what it plays to them, which is the agent's voice.
const ROLE_BY_TRACK = { inbound_track: 'user', outbound_track: 'agent' };

const KEEP_AFTER_END_MS = 15 * 60_000; // so the drawer still shows the live text until ElevenLabs' transcript lands
const MAX_SEGMENTS = 2000;
const MAX_START_ATTEMPTS = 3;
const RETRY_AFTER_MS = 3000;

// With partial results, Twilio's default (Google) engine sends each in-progress line as two
// alternating events: the settled start of the sentence (Stability 0.9) and the still-changing
// tail (Stability 0.01). The text being spoken is the two joined. Engines that send no
// Stability (e.g. Deepgram) send the whole line each time, which is treated as settled.
const STABLE_AT = 0.5;

function parseTranscript(raw) {
  try {
    const d = JSON.parse(raw || '{}');
    return { text: String(d.transcript || '').trim(), confidence: typeof d.confidence === 'number' ? d.confidence : null };
  } catch {
    return { text: '', confidence: null };
  }
}

// partialResults: true = word by word (Twilio partial results), false = one message per finished line.
function createLiveTranscripts({ store, twilio, statusCallbackUrl, languageCode, engine, speechModel, partialResults = true }) {
  const enabled = Boolean(twilio && statusCallbackUrl);
  const sessions = new Map(); // call record id -> session
  const callIdBySid = new Map(); // Twilio callSid -> call record id
  const listeners = new Set();
  const inFlight = new Set(); // record ids with a start request already on the wire

  function emit(callId, message) {
    for (const fn of listeners) {
      try { fn(callId, message); } catch (err) { console.error('[live-transcript] listener failed:', err.message); }
    }
  }

  function getSession(callId, callSid) {
    let s = sessions.get(callId);
    if (!s) {
      s = {
        callId,
        state: 'starting', // starting | live | stopped | error
        error: null,
        attempts: 0,
        lastAttemptAt: 0,
        segments: [],
        partials: { agent: '', user: '' },
        tracks: {}, // per Twilio track: newest final, settled and unsettled partial (by SequenceId)
        cleanupTimer: null,
      };
      sessions.set(callId, s);
    }
    if (callSid) callIdBySid.set(callSid, callId);
    return s;
  }

  function setState(s, state, error = null) {
    if (s.state === state && s.error === error) return;
    s.state = state;
    s.error = error;
    emit(s.callId, { type: 'state', callId: s.callId, state, error });
  }

  // When the call is over, words still "being spoken" are stale. Drop them here and in every
  // browser watching; a final for that line can still arrive and is still added as a line.
  function clearPartials(s) {
    for (const t of Object.values(s.tracks)) {
      t.stable.text = '';
      t.unstable.text = '';
    }
    for (const role of Object.keys(s.partials)) {
      if (!s.partials[role]) continue;
      s.partials[role] = '';
      emit(s.callId, { type: 'partial', callId: s.callId, role, text: '' });
    }
  }

  // Forget a finished call's lines after a while, so memory does not grow with every call.
  function scheduleCleanup(callId) {
    const s = sessions.get(callId);
    if (!s || s.cleanupTimer) return;
    s.cleanupTimer = setTimeout(() => {
      sessions.delete(callId);
      for (const [sid, id] of callIdBySid) if (id === callId) callIdBySid.delete(sid);
    }, KEEP_AFTER_END_MS);
    s.cleanupTimer.unref?.();
  }

  // Called by the poller on every pass for a call that is in_call. Safe to call repeatedly:
  // it starts Twilio transcription once, and retries a failed start a few times only.
  async function start(record) {
    if (!enabled || !record?.callSid || record.status !== 'in_call') return;
    if (inFlight.has(record.id)) return;

    const s = getSession(record.id, record.callSid);
    // Already started (possibly before a server restart: Twilio keeps posting events, and
    // handleEvent() picks them up again by callSid).
    if (record.liveTranscriptionSid) {
      if (s.state === 'starting') setState(s, 'live');
      return;
    }
    if (s.state === 'error' && (s.attempts >= MAX_START_ATTEMPTS || Date.now() - s.lastAttemptAt < RETRY_AFTER_MS)) return;

    inFlight.add(record.id);
    s.attempts += 1;
    s.lastAttemptAt = Date.now();
    let t;
    try {
      t = await twilio.startTranscription(record.callSid, {
        name: `live-${record.id}`,
        statusCallbackUrl,
        languageCode,
        engine,
        speechModel,
        partialResults,
      });
    } catch (err) {
      console.warn(`[live-transcript] ${record.id}: start failed (attempt ${s.attempts}/${MAX_START_ATTEMPTS}):`, err.message);
      setState(s, 'error', 'Live transcription could not start for this call.');
      return;
    } finally {
      inFlight.delete(record.id);
    }
    record.liveTranscriptionSid = t.sid; // in memory first: a later start() sees it even if the save below fails
    console.log(`[live-transcript] ${record.id}: transcription ${t.sid} started`);
    if (s.state !== 'live') setState(s, 'live');
    // Saving the sid only stops a restarted server from starting a second transcription. A failed
    // save (the GCS store throws on one) must not report a transcription that is running as failed.
    await store.put(record).catch((err) => console.warn(`[live-transcript] ${record.id}: could not save the transcription sid:`, err.message));
  }

  // Called by the poller when a call reaches a final status.
  function callEnded(callId) {
    const s = sessions.get(callId);
    if (!s) return;
    clearPartials(s);
    if (s.state !== 'error') setState(s, 'stopped');
    scheduleCleanup(callId);
  }

  async function findCallId(callSid) {
    if (!callSid) return null;
    if (callIdBySid.has(callSid)) return callIdBySid.get(callSid);
    const record = (await store.all()).find((r) => r.callSid === callSid);
    return record ? record.id : null;
  }

  function addSegment(s, segment) {
    if (s.segments.some((x) => x.id === segment.id)) return false;
    // Each Twilio event is its own HTTP request, so they can arrive slightly out of order.
    let i = s.segments.length;
    while (i > 0 && s.segments[i - 1].at > segment.at) i -= 1;
    s.segments.splice(i, 0, segment);
    if (s.segments.length > MAX_SEGMENTS) s.segments.shift();
    return true;
  }

  // One verified Twilio status callback (form fields as Twilio sent them, all strings).
  async function handleEvent(p) {
    const callId = await findCallId(p.CallSid);
    if (!callId) return false; // not one of our calls, or already forgotten
    const s = getSession(callId, p.CallSid);

    // Events arrive out of order (each is its own HTTP request), so a late one must not undo a
    // later state: only a session that has not gone live yet is moved to "live" by them. A call
    // that has ended stays ended, and a Twilio error stays visible.
    switch (p.TranscriptionEvent) {
      case 'transcription-started':
        if (s.state === 'starting') setState(s, 'live');
        return true;

      case 'transcription-content': {
        const role = ROLE_BY_TRACK[p.Track];
        if (!role) return false;
        if (s.state === 'starting') setState(s, 'live');
        // Each event is its own HTTP request, so they arrive out of order; SequenceId says
        // which is newer. A late, older event must never overwrite a newer one.
        const seq = Number(p.SequenceId) || 0;
        const t = s.tracks[p.Track] || (s.tracks[p.Track] = { finalSeq: 0, stable: { seq: 0, text: '' }, unstable: { seq: 0, text: '' } });
        const { text, confidence } = parseTranscript(p.TranscriptionData);

        if (String(p.Final) === 'true') {
          const segment = { id: `${p.Track}:${seq}`, role, text, at: p.Timestamp || new Date().toISOString(), confidence };
          if (text && addSegment(s, segment)) emit(callId, { type: 'segment', callId, segment });
          t.finalSeq = Math.max(t.finalSeq, seq);
          // The line is done: drop its partial, unless the next line has already started.
          if (seq > t.stable.seq) t.stable = { seq, text: '' };
          if (seq > t.unstable.seq) t.unstable = { seq, text: '' };
        } else {
          if (s.state === 'stopped') return true; // the call is over: words "being spoken" are stale
          if (seq <= t.finalSeq) return true; // belongs to a line that is already final
          const stability = p.Stability === undefined || p.Stability === '' ? 1 : Number(p.Stability);
          if (stability >= STABLE_AT) {
            if (seq <= t.stable.seq) return true;
            t.stable = { seq, text };
            if (t.unstable.seq < seq) t.unstable = { seq, text: '' }; // its tail comes next
          } else {
            if (seq <= t.unstable.seq || seq <= t.stable.seq) return true;
            t.unstable = { seq, text };
          }
        }

        const partial = [t.stable.text, t.unstable.text].filter(Boolean).join(' ');
        if (partial !== s.partials[role]) {
          s.partials[role] = partial;
          emit(callId, { type: 'partial', callId, role, text: partial });
        }
        return true;
      }

      case 'transcription-stopped':
        clearPartials(s);
        if (s.state !== 'error') setState(s, 'stopped');
        scheduleCleanup(callId);
        return true;

      case 'transcription-error':
        console.warn(`[live-transcript] ${callId}: Twilio error ${p.TranscriptionErrorCode || ''} ${p.TranscriptionError || ''}`.trim());
        setState(s, 'error', 'Live transcription stopped because of a Twilio error.');
        return true;

      default:
        return false;
    }
  }

  // What a browser needs when it starts watching a call (and again after reconnecting).
  function snapshot(callId) {
    const s = sessions.get(callId);
    if (!enabled) return { state: 'disabled', error: null, segments: [], partials: { agent: '', user: '' } };
    if (!s) return { state: 'idle', error: null, segments: [], partials: { agent: '', user: '' } };
    return { state: s.state, error: s.error, segments: s.segments, partials: s.partials };
  }

  function onMessage(fn) {
    listeners.add(fn);
    return () => listeners.delete(fn);
  }

  return { enabled, partialResults, start, callEnded, handleEvent, snapshot, onMessage };
}

module.exports = { createLiveTranscripts };
