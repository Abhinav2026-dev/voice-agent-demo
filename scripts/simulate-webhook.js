// Sends a FAKE, correctly signed post-call webhook to your local server, so you can see the
// "After the call" card without a tunnel or a real call.
//
// Usage: node scripts/simulate-webhook.js conv_test123456
require('dotenv/config');
const crypto = require('node:crypto');

const id = process.argv[2];
const secret = process.env.ELEVENLABS_WEBHOOK_SECRET;
const port = process.env.PORT || 3000;
if (!id || !secret) {
  console.error('Usage: node scripts/simulate-webhook.js <conversation_id>  (and set ELEVENLABS_WEBHOOK_SECRET in .env)');
  process.exit(1);
}

async function send(event) {
  const body = JSON.stringify(event);
  const t = Math.floor(Date.now() / 1000);
  const v0 = crypto.createHmac('sha256', secret).update(`${t}.${body}`).digest('hex');
  const res = await fetch(`http://localhost:${port}/api/elevenlabs/webhook`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'elevenlabs-signature': `t=${t},v0=${v0}` },
    body,
  });
  console.log(event.type, '->', res.status, await res.text());
}

(async () => {
  await send({
    type: 'post_call_transcription',
    event_timestamp: Math.floor(Date.now() / 1000),
    data: {
      agent_id: 'agent_fake', conversation_id: id, status: 'done', has_audio: true,
      transcript: [
        { role: 'agent', message: 'Hi, I am the AI assistant for BrightPath Data. This call may be recorded. How can I help you today?', time_in_call_secs: 0 },
        { role: 'user', message: 'What does BrightPath Data do?', time_in_call_secs: 4 },
        { role: 'agent', message: null, tool_calls: [{ tool_name: 'knowledge_base' }], time_in_call_secs: 6 },
        { role: 'agent', message: 'We clean, verify and enrich B2B contact data so sales teams reach the right people.', time_in_call_secs: 8 },
      ],
      metadata: { call_duration_secs: 102 },
      analysis: {
        call_successful: 'success',
        transcript_summary: 'FAKE TEST DATA. The caller asked what the company does and the assistant explained its data cleansing and enrichment services.',
        data_collection_results: { interested: { value: 'yes' }, main_pain_point: { value: 'Bounced emails' } },
      },
    },
  });

  // A tiny placeholder file that is not real audio, just to exercise the audio path.
  await send({
    type: 'post_call_audio',
    event_timestamp: Math.floor(Date.now() / 1000),
    data: { agent_id: 'agent_fake', conversation_id: id, full_audio: Buffer.from('not real audio').toString('base64') },
  });
})();
