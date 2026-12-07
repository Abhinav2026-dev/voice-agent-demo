// Joins "call me now" requests (lib/store.js, callbacks.json) with their conversation
// result (lib/storage) into one "call" record for the admin API. Two shapes:
//   list()    -> summaries, for the Completed Calls / Active Calls table
//   getById() -> one call's full detail: transcript, summary, data collection, audio flag
const { conversationKey, audioKey } = require('./storage/index.js');
const { isFinishedConversation } = require('./elevenlabs-pull.js');
const { hasRealTranscript, setConversationFlags } = require('./call-flags.js');

// Buckets the fine-grained callback statuses (see lib/live-status-poller.js) into tabs.
const STATUS_GROUPS = {
  completed: new Set(['completed']),
  active: new Set(['requested', 'dialing', 'ringing', 'in_call']),
  declined: new Set(['declined', 'failed']), // "failed": the call was never placed (see live-status-poller.js)
};

// Plain-language reason for a call that was never placed (status "failed"), from the saved
// error code plus the message Twilio/ElevenLabs gave, when there was one.
function failureReason(record) {
  if (record.status !== 'failed') return null;
  const code = String(record.error || '');
  let text;
  if (code === 'dial_failed not_created') text = 'Twilio refused to place the call';
  else if (code.startsWith('dial_failed')) text = `The call request to ElevenLabs failed${code.slice(11) ? ` (${code.slice(11).trim()})` : ''}`;
  else if (code === 'not_created') text = 'No call was ever created, so it never rang';
  else if (code === 'timeout_no_response') text = 'No status update came back in time';
  else text = 'The call was never placed';
  return text;
}

// The provider's own message, without API jargon ("HTTP 400 error: Unable to create record:").
// The untouched message stays in the server log and on the record (errorDetail).
function failureDetail(record) {
  if (record.status !== 'failed' || !record.errorDetail) return null;
  const cleaned = String(record.errorDetail)
    .replace(/^HTTP \d+ error:\s*/i, '')
    .replace(/^Unable to create record:\s*/i, '')
    .trim();
  return cleaned || null;
}

function toSummary(record, { hasTranscript, hasAudio }) {
  return {
    id: record.id,
    conversationId: record.conversationId,
    firstName: record.firstName || null,
    lastName: record.lastName || null,
    company: record.company || null,
    phone: record.phone,    // full number here: this is the internal admin dashboard, not the public API
    status: record.status,
    // Twilio's specific reason when status is "declined": no-answer/busy/canceled/failed/completed
    // (the last one meaning "Twilio called it completed, but it was too short to be real").
    declineReason: record.declineReason || null,
    failureReason: failureReason(record),
    failureDetail: failureDetail(record),
    endedByAdmin: Boolean(record.endedByAdmin),
    createdAt: record.createdAt,
    completedAt: record.history?.find((h) => h.status === 'completed')?.at ?? null,
    hasTranscript,
    hasAudio,
  };
}

// ElevenLabs keys results by internal item id (aitem_...); the readable name sits inside each result.
function namedResults(results) {
  return Object.entries(results || {}).map(([key, r]) => ({
    name: String(r?.name || r?.criteria_id || key).trim(),
    value: r?.value ?? r?.result ?? null,
    rationale: r?.rationale || null,
  }));
}

// Search runs on the server, before paging, so it finds calls on every page, not just the one on screen.
function matches(record, needle) {
  return [record.firstName, record.lastName, record.company, record.email, record.phone]
    .some((v) => String(v || '').toLowerCase().includes(needle));
}

function filterRecords(all, { status, q }) {
  const group = status && STATUS_GROUPS[status];
  const needle = String(q || '').trim().toLowerCase();
  return all
    .filter((r) => (!group || group.has(r.status)) && (!needle || matches(r, needle)))
    .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
}

function createCallsService({ store, storage, elevenlabsPuller }) {
  async function readLocalConversation(conversationId) {
    const raw = await storage.getObject(conversationKey(conversationId));
    if (!raw) return null;
    try {
      return JSON.parse(raw.toString('utf8')).data || null;
    } catch {
      return null;
    }
  }

  async function availability(record) {
    const id = record.conversationId;
    if (!id) return { hasTranscript: false, hasAudio: false };
    // A flag already set to true is trusted. Only what is still missing is checked in storage,
    // and a newly found "true" is saved on the record so the next list skips the check.
    const [hasTranscript, hasAudio] = await Promise.all([
      record.hasTranscript === true ? true : readLocalConversation(id).then(hasRealTranscript),
      record.hasAudio === true ? true : storage.exists(audioKey(id)),
    ]);
    await setConversationFlags(store, id, { hasTranscript, hasAudio })
      .catch((err) => console.warn('[calls] could not save flags:', err.message));
    return { hasTranscript, hasAudio };
  }

  async function readConversation(conversationId) {
    const local = await readLocalConversation(conversationId);
    // A cached copy that was saved mid-call (by an older version of this code) is stale:
    // ignore it and pull again, so it is replaced by the finished conversation.
    if (local && isFinishedConversation(local)) return local;
    // Not cached locally yet: fall back to pulling it from ElevenLabs directly, the same way
    // server.js's /api/conversations/:id route does when the webhook has not arrived. Cache it
    // in the same shape a webhook delivery would have used, so the next read is local.
    if (!elevenlabsPuller) return null;
    const conv = await elevenlabsPuller.pullConversation(conversationId);
    if (!conv) return null;
    const event = { type: 'post_call_transcription', data: conv };
    await storage.putObject(conversationKey(conversationId), Buffer.from(JSON.stringify(event, null, 2)));
    await setConversationFlags(store, conversationId, { hasTranscript: hasRealTranscript(conv) });
    return conv;
  }

  async function ensureAudio(conversationId) {
    if (await storage.exists(audioKey(conversationId))) return true;
    if (!elevenlabsPuller) return false;
    const buf = await elevenlabsPuller.pullAudio(conversationId);
    if (!buf) return false;
    await storage.putObject(audioKey(conversationId), buf);
    await setConversationFlags(store, conversationId, { hasAudio: true });
    return true;
  }

  // limit/offset are optional: omit both to get every matching record (existing callers that
  // don't paginate keep working). total is always the full count, before slicing, so a caller
  // can compute how many pages exist. Sorting and slicing happen on the raw records, before the
  // per-row availability() lookups (file reads), so a page only pays that I/O for rows it
  // actually returns, not for every record that matched the status filter.
  async function list({ status, q, limit, offset } = {}) {
    const filtered = filterRecords(await store.all(), { status, q });
    const total = filtered.length;
    const page = typeof limit === 'number' ? filtered.slice(offset || 0, (offset || 0) + limit) : filtered;

    const rows = await Promise.all(
      page.map(async (record) => toSummary(record, await availability(record))),
    );
    return { rows, total };
  }

  async function getById(id) {
    const record = await store.get(id);
    if (!record) return null;

    // While the call is still live there is no finished transcript or recording to fetch:
    // the admin client polls this every few seconds during a call and shows the live
    // transcript (lib/live-transcripts.js) instead, so skip ElevenLabs until the call ends.
    const convId = STATUS_GROUPS.active.has(record.status) ? null : record.conversationId;
    const conversation = convId ? await readConversation(convId) : null;
    const hasAudio = convId ? await ensureAudio(convId) : false;

    return {
      ...toSummary(record, { hasTranscript: hasRealTranscript(conversation), hasAudio }),
      summary: conversation?.analysis?.transcript_summary ?? null,
      callSuccessful: conversation?.analysis?.call_successful ?? null,
      durationSecs: conversation?.metadata?.call_duration_secs ?? null,
      lastName: record.lastName || null,
      company: record.company || null,
      email: record.email || null,
      survey: record.survey || [],
      collectedData: namedResults(conversation?.analysis?.data_collection_results),
      evaluation: namedResults(conversation?.analysis?.evaluation_criteria_results),
      // Transcript turns that are tool calls have no message, so they are skipped.
      transcript: (conversation?.transcript || [])
        .filter((t) => t.message)
        .map((t) => ({ role: t.role, message: t.message, at: t.time_in_call_secs })),
    };
  }

  // Every matching call with prospect details and the call's analysis, for the CSV export.
  // Local cache only, so an export never triggers one ElevenLabs request per row.
  async function exportRows({ status, q } = {}) {
    const records = filterRecords(await store.all(), { status, q });
    return Promise.all(records.map(async (record) => {
      const convId = record.conversationId;
      const conversation = convId ? await readLocalConversation(convId) : null;
      const hasAudio = convId ? await storage.exists(audioKey(convId)) : false;
      return {
        ...toSummary(record, { hasTranscript: hasRealTranscript(conversation), hasAudio }),
        email: record.email || null,
        durationSecs: conversation?.metadata?.call_duration_secs ?? null,
        callSuccessful: conversation?.analysis?.call_successful ?? null,
        summary: conversation?.analysis?.transcript_summary ?? null,
        survey: record.survey || [],
        collectedData: namedResults(conversation?.analysis?.data_collection_results),
        evaluation: namedResults(conversation?.analysis?.evaluation_criteria_results),
      };
    }));
  }

  return { list, getById, exportRows };
}

module.exports = { createCallsService };
