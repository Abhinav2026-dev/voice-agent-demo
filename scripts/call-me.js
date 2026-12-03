// Places ONE test phone call from your ElevenLabs agent, through the Twilio number you imported.
//
//   node scripts/call-me.js list                  shows your imported numbers and their IDs
//   node scripts/call-me.js call +14155550123     calls that number (E.164 format)
//
// Only call numbers you own or have explicit permission to call.
// Needs in .env: ELEVENLABS_API_KEY, ELEVENLABS_AGENT_ID, ELEVENLABS_PHONE_NUMBER_ID
require('dotenv/config');
const { ElevenLabsClient } = require('@elevenlabs/elevenlabs-js');

const { ELEVENLABS_API_KEY, ELEVENLABS_AGENT_ID, ELEVENLABS_PHONE_NUMBER_ID, ELEVENLABS_BASE_URL } = process.env;
const [command, toNumber] = process.argv.slice(2);

if (!ELEVENLABS_API_KEY) fail('Set ELEVENLABS_API_KEY in .env first.');
const client = new ElevenLabsClient({ apiKey: ELEVENLABS_API_KEY, ...(ELEVENLABS_BASE_URL && { baseUrl: ELEVENLABS_BASE_URL }) });

// Sample values for every variable the prompt uses. Replace with your own, or set CALL_VARS in .env as JSON.
const sampleVars = {
  client_name: 'BrightPath Data', campaign_name: 'AI and Data Readiness',
  first_name: 'Alex', last_name: 'Morgan', company: 'Acme Corp',
  survey_context: [
    '- Is Data Quality holding back any of your Data Initiatives?: Yes, and it has delayed several projects.',
    '- What is your timeline for executing on this AI Strategy?: Within 6 months',
    '- How do you plan to measure ROI as you deliver on your AI Strategy?: Cost Savings',
  ].join('\n'),
};

function fail(message) { console.error(message); process.exit(1); }

(async () => {
  try {
    if (command === 'list') {
      const numbers = await client.conversationalAi.phoneNumbers.list();
      if (!numbers.length) fail('No phone numbers imported yet. Import one in the ElevenAgents Phone Numbers tab.');
      for (const n of numbers) {
        console.log(`${n.label} | ${n.phoneNumber} | id: ${n.phoneNumberId} | inbound: ${n.supportsInbound} | outbound: ${n.supportsOutbound}`);
      }
    } else if (command === 'call') {
      if (!/^\+[1-9]\d{7,14}$/.test(toNumber || '')) fail('Give the number in international format, for example +14155550123.');
      if (!ELEVENLABS_AGENT_ID || !ELEVENLABS_PHONE_NUMBER_ID) fail('Set ELEVENLABS_AGENT_ID and ELEVENLABS_PHONE_NUMBER_ID in .env. Run "list" to find the number ID.');
      const dynamicVariables = process.env.CALL_VARS ? JSON.parse(process.env.CALL_VARS) : sampleVars;
      const res = await client.conversationalAi.twilio.outboundCall({
        agentId: ELEVENLABS_AGENT_ID,
        agentPhoneNumberId: ELEVENLABS_PHONE_NUMBER_ID,
        toNumber,
        callRecordingEnabled: false,   // avoid a second, Twilio-side recording while testing
        conversationInitiationClientData: { dynamicVariables },
        telephonyCallConfig: { ringingTimeoutSecs: 25 },
      });
      console.log('Result:', res);
      console.log('Open Conversations in ElevenLabs to follow the call and read the transcript.');
    } else {
      fail('Usage: node scripts/call-me.js list | call +14155550123');
    }
  } catch (err) {
    console.error('Request failed:', err.statusCode ?? '', err.message);
    if (err.body) console.error(JSON.stringify(err.body));
    process.exit(1);
  }
})();
