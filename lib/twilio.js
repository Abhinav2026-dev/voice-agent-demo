// Minimal wrapper around the Twilio REST calls this app needs: no SDK dependency, just
// authenticated requests against a call by its callSid.
function createTwilioClient({ accountSid, authToken }) {
  const auth = Buffer.from(`${accountSid}:${authToken}`).toString('base64');
  const callUrl = (callSid) =>
    `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(accountSid)}/Calls/${encodeURIComponent(callSid)}.json`;

  // status: "completed" hangs up a call already in progress; "canceled" is for one still
  // queued/ringing. See routes/admin.js for which one a given call record needs.
  async function endCall(callSid, status) {
    const r = await fetch(callUrl(callSid), {
      method: 'POST',
      headers: {
        Authorization: `Basic ${auth}`,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams({ Status: status }).toString(),
    });
    if (!r.ok) {
      const text = await r.text().catch(() => '');
      throw new Error(`Twilio end-call failed: ${r.status} ${text.slice(0, 200)}`);
    }
    return r.json();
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

  return { endCall, getCallStatus };
}

module.exports = { createTwilioClient };
