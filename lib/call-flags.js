// Marks a callback record when its transcript/audio lands in storage, so the admin list can
// read two booleans instead of hitting the bucket once per row.

// A conversation object can exist (ElevenLabs resolved the call to e.g. "no_answer") while holding
// no conversation, only an empty transcript. Check the content, not presence.
function hasRealTranscript(conversation) {
  return Boolean(conversation?.transcript?.some((t) => t.message));
}

// Only ever sets a flag to true. Does nothing if no callback has this conversation id.
async function setConversationFlags(store, conversationId, flags) {
  if (!conversationId) return;
  const record = (await store.all()).find((r) => r.conversationId === conversationId);
  if (!record) return;
  let changed = false;
  for (const [name, value] of Object.entries(flags)) {
    if (value && record[name] !== true) { record[name] = true; changed = true; }
  }
  if (changed) await store.put(record);
}

module.exports = { hasRealTranscript, setConversationFlags };
