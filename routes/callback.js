// "Call me now": a prospect asks for a call, and the AI agent phones them.
//
//   GET  /api/callback/config   what the page needs (consent wording and version)
//   POST /api/callback          ask for a call
//   GET  /api/callback/:id      follow the call's status
//
// MODES (CALLBACK_MODE in .env)
//   fake  nothing is dialed; the status is simulated. Safe for building the page.
//   test  a real call, but ONLY to numbers listed in TEST_ALLOWLIST.
// There is deliberately no "live" mode yet. It needs legal sign-off on the consent wording first.

const express = require('express');
const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const util = require('node:util');
const { ElevenLabsClient } = require('@elevenlabs/elevenlabs-js');
const { createStore } = require('../lib/store.js');
const { parsePhone, maskPhone } = require('../lib/phone.js');
const { withinCallingHours } = require('../lib/hours.js');

const clip = (s, n) => String(s ?? '').replace(/[^\p{L}\p{M}' -]/gu, '').replace(/\s+/g, ' ').trim().slice(0, n);

const STATUS_TEXT = {
  requested: 'We have your request.',
  dialing: 'Dialing your phone.',
  ringing: 'Your phone should ring now. Please answer it.',
  in_call: 'You are on the call.',
  completed: 'The call has ended. Thank you.',
  failed: 'We could not reach you.',
};

// Only these are implemented. Anything else (including "live") used to fall through to a
// real, unrestricted dial — add "live" here only once legal has signed off on the consent wording.
const SUPPORTED_MODES = new Set(['fake', 'test']);

function createCallbackRouter({ dataDir, campaign, store: injectedStore }) {
  const MODE = process.env.CALLBACK_MODE || 'fake';
  if (!SUPPORTED_MODES.has(MODE)) {
    throw new Error(
      `CALLBACK_MODE="${MODE}" is not supported (only "fake" or "test" are). Refusing to start: ` +
        'an unrecognized mode would otherwise fall through to a real, unrestricted dial.',
    );
  }
  const ALLOWLIST = new Set((process.env.TEST_ALLOWLIST || '').split(',').map((s) => s.trim()).filter(Boolean));
  const ALLOWED_PREFIXES = (process.env.ALLOWED_COUNTRY_CODES || '+1').split(',').map((s) => s.trim());
  const COOLDOWN_MIN = Number(process.env.PHONE_COOLDOWN_MINUTES ?? 5);
  const IP_LIMIT = Number(process.env.CALLBACKS_PER_IP_PER_10_MIN ?? 3);
  const RINGING_SECS = Number(process.env.RINGING_TIMEOUT_SECS ?? 25);
  // Safety net: a no-answer/stuck call may never get a final status from ElevenLabs, which
  // would otherwise block retries for the whole cooldown window. Default gives some buffer
  // past the ringing timeout for a normal "completed" status to still arrive in time.
  const STALE_SECS = Number(process.env.CALL_STALE_SECS ?? RINGING_SECS + 60);
  const CALL_HOURS = process.env.CALL_HOURS || '';          // for example 09:00-20:00; legal decides
  const CALL_TZ = process.env.CALL_TZ || 'America/New_York';
  const API_KEY = process.env.ELEVENLABS_API_KEY;
  const AGENT_ID = process.env.ELEVENLABS_AGENT_ID;
  const PHONE_ID = process.env.ELEVENLABS_PHONE_NUMBER_ID;
  const BASE_URL = process.env.ELEVENLABS_BASE_URL;         // tests only

  // DRAFT wording for the prototype. Legal must write and approve the real text before any live use.
  const CONSENT_VERSION = 'draft-2026-11-23';
  const CONSENT_TEXT =
    `By checking this box and providing my phone number, I agree to receive an automated call from ` +
    `${campaign.client_name}, using an AI-generated voice, at the number provided. ` +
    `Consent is not a condition of any purchase.`;

  // Shared with the admin API when provided, so both read the same in-memory cache of callbacks.json.
  const store = injectedStore || createStore(path.join(dataDir, 'callbacks.json'));
  const suppressionFile = path.join(dataDir, 'suppression.txt');
  const externalLogFile = path.join(dataDir, 'external-requests.jsonl');
  const router = express.Router();

  // Every POST body, verbatim, one JSON object per line. console.log truncates nested
  // objects/arrays by default, so this is the only place to see a full Typeform payload.
  async function logExternalRequest(req) {
    const line = JSON.stringify({ at: new Date().toISOString(), ip: req.ip, body: req.body }) + '\n';
    try {
      await fs.appendFile(externalLogFile, line);
    } catch (err) {
      console.error('[callback] failed to write external-requests.jsonl:', err.message);
    }
  }

  // Typeform's webhook body nests everything under form_response.answers[], keyed by field
  // ref rather than a plain "phone"/"firstName". Pull out just what this route needs.
  function extractTypeform(body) {
    const fr = body?.form_response;
    if (!fr || !Array.isArray(fr.answers)) return null;
    const fieldsByRef = Object.fromEntries((fr.definition?.fields || []).map((f) => [f.ref, f]));
    let phone, firstName;
    for (const a of fr.answers) {
      if (a.type === 'phone_number' && a.phone_number) phone = a.phone_number;
      if (a.type === 'text' && /first name/i.test(fieldsByRef[a.field?.ref]?.title || '')) firstName = a.text;
    }
    return { phone, firstName, formId: fr.form_id, responseToken: fr.token };
  }

  async function isSuppressed(e164) {
    try {
      const lines = (await fs.readFile(suppressionFile, 'utf8')).split('\n').map((l) => l.trim());
      return lines.some((l) => l && !l.startsWith('#') && l === e164);
    } catch { return false; }
  }

  function variablesFor(firstName) {
    const v = { ...campaign.variables, first_name: firstName || campaign.variables.first_name || 'there' };
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, String(x)]));
  }

  async function dial(record) {
    const client = new ElevenLabsClient({ apiKey: API_KEY, ...(BASE_URL && { baseUrl: BASE_URL }) });
    return client.conversationalAi.twilio.outboundCall({
      agentId: AGENT_ID,
      agentPhoneNumberId: PHONE_ID,
      toNumber: record.phone,
      callRecordingEnabled: false,
      conversationInitiationClientData: { userId: record.id, dynamicVariables: variablesFor(record.firstName) },
      telephonyCallConfig: { ringingTimeoutSecs: RINGING_SECS },
    });
  }

  function setStatus(record, status) {
    if (record.status === status) return false;
    record.status = status;
    record.history.push({ status, at: new Date().toISOString() });
    return true;
  }

  // Works out the current status. In fake mode it is simulated from the elapsed time.
  // In test mode it asks ElevenLabs. Their status names are my reading of the API: check them on a real call.
  async function refresh(record) {
    if (['completed', 'failed'].includes(record.status)) return record;

    const lastChange = record.history[record.history.length - 1]?.at ?? record.createdAt;
    const staleSecs = (Date.now() - Date.parse(lastChange)) / 1000;
    if (staleSecs > STALE_SECS) {
      record.error = 'timeout_no_response';
      if (setStatus(record, 'failed')) await store.put(record);
      return record;
    }

    let next = null;
    if (record.mode === 'fake') {
      const s = (Date.now() - Date.parse(record.createdAt)) / 1000;
      next = s < 2 ? 'dialing' : s < 5 ? 'ringing' : s < 10 ? 'in_call' : 'completed';
    } else if (record.conversationId && API_KEY) {
      try {
        const r = await fetch(`${BASE_URL || 'https://api.elevenlabs.io'}/v1/convai/conversations/${encodeURIComponent(record.conversationId)}`, {
          headers: { 'xi-api-key': API_KEY },
        });
        if (r.ok) {
          const c = await r.json();
          next = { initiated: 'ringing', 'in-progress': 'in_call', processing: 'completed', done: 'completed', failed: 'failed' }[c.status] || null;
        }
      } catch (err) { console.warn('[callback] status check failed:', err.message); }
    }
    if (next && setStatus(record, next)) await store.put(record);
    return record;
  }

  const publicView = (r) => ({
    id: r.id, status: r.status, message: STATUS_TEXT[r.status] || '', phone: maskPhone(r.phone),
    mode: r.mode, history: r.history,
  });

  router.get('/config', (_req, res) => {
    res.json({
      mode: MODE, clientName: campaign.client_name, consentVersion: CONSENT_VERSION, consentText: CONSENT_TEXT,
      draft: true, hours: CALL_HOURS || null,
    });
  });

  router.post('/', async (req, res) => {
    await logExternalRequest(req);               // full raw body, every field, to data/external-requests.jsonl

    const typeform = extractTypeform(req.body);
    // The browser checkbox flow sends plain {phone, firstName, consent, consentVersion} at the
    // top level; Typeform's webhook sends neither of those, so there's never a clash between them.
    const { phone, firstName, consent, consentVersion } = typeform || req.body || {};
    const consentSource = typeform ? 'typeform' : req.body?.consentSource;

    // Phone is masked in the console even though it isn't yet validated/E.164 — never log raw numbers.
    // depth: null stops nested objects/arrays (e.g. Typeform's answers[]) from being printed as "[Object]".
    console.log('[callback] incoming request:', util.inspect({ ...req.body, phone: maskPhone(phone) }, { depth: null }));

    // Browser checkbox flow still verifies consent + version. A request that omits them is
    // trusted as already-consented (e.g. captured on Typeform) — there's no auth on that path yet,
    // TODO: add CALLBACK_TRUSTED_KEY check before this is exposed beyond our own backend.
    const hasConsentFields = consent !== undefined || consentVersion !== undefined;
    if (hasConsentFields && (consent !== true || consentVersion !== CONSENT_VERSION)) {
      return res.status(400).json({ error: 'consent_required', message: 'Please tick the box to agree to the call.' });
    }
    const parsed = parsePhone(phone, ALLOWED_PREFIXES);
    if (!parsed.ok) {
      return res.status(400).json({ error: 'invalid_number', message: 'Please enter a valid US, Canadian, or Indian mobile number.' });
    }
    const e164 = parsed.e164;
    const allowlisted = ALLOWLIST.has(e164);

    if (MODE === 'test' && !allowlisted) {
      return res.status(403).json({ error: 'not_allowed_in_test_mode', message: 'In test mode, only approved test numbers can be called.' });
    }
    if (!parsed.allowedCountry && !allowlisted) {
      return res.status(400).json({ error: 'country_not_supported', message: 'We can only call numbers in the US and Canada.' });
    }
    if (await isSuppressed(e164)) {
      return res.status(403).json({ error: 'suppressed', message: 'We cannot call this number.' });
    }
    if (!withinCallingHours(new Date(), CALL_TZ, CALL_HOURS)) {
      return res.status(409).json({ error: 'outside_hours', message: `Calls are made between ${CALL_HOURS}. Please try again then.` });
    }

    const all = await store.all();
    const now = Date.now();
    const recentFromIp = all.filter((r) => r.ip === req.ip && now - Date.parse(r.createdAt) < 10 * 60_000);
    if (recentFromIp.length >= IP_LIMIT) {
      return res.status(429).json({ error: 'too_many_requests', message: 'Too many requests. Please wait a few minutes.' });
    }
    const windowRecords = all.filter((r) => r.phone === e164 && now - Date.parse(r.createdAt) < COOLDOWN_MIN * 60_000);
    // Resolve any stale "stuck" calls to failed before deciding whether this is a duplicate request.
    for (const r of windowRecords) await refresh(r);
    const duplicate = windowRecords.find((r) => r.status !== 'failed');
    if (duplicate) {
      return res.status(409).json({ error: 'already_requested', id: duplicate.id, message: 'A call to this number was just requested.' });
    }

    const record = {
      id: crypto.randomUUID(),
      createdAt: new Date(now).toISOString(),
      mode: MODE,
      phone: e164,
      firstName: clip(firstName, 40),
      status: 'requested',
      history: [{ status: 'requested', at: new Date(now).toISOString() }],
      // The evidence that the person agreed: what they saw, which version, when, and from where.
      consent: hasConsentFields
        ? { given: true, version: CONSENT_VERSION, text: CONSENT_TEXT, at: new Date(now).toISOString() }
        : {
            given: true, source: consentSource || 'external', note: 'Asserted by caller, not reverified here.',
            ...(typeform && { formId: typeform.formId, responseToken: typeform.responseToken }),
            at: new Date(now).toISOString(),
          },
      ip: req.ip,
      userAgent: String(req.get('user-agent') || '').slice(0, 200),
      conversationId: null,
      callSid: null,
      error: null,
    };

    if (MODE === 'fake') {
      setStatus(record, 'dialing');
      await store.put(record);
      console.log(`[callback] FAKE call requested for ${maskPhone(e164)} (${record.id})`);
      return res.status(202).json(publicView(record));
    }

    if (!API_KEY || !AGENT_ID || !PHONE_ID) {
      return res.status(500).json({ error: 'not_configured', message: 'The call service is not set up yet.' });
    }
    await store.put(record);
    try {
      const result = await dial(record);
      record.conversationId = result.conversationId ?? null;
      record.callSid = result.callSid ?? null;
      setStatus(record, 'dialing');
      await store.put(record);
      console.log(`[callback] dialing ${maskPhone(e164)} (${record.id}) conversation ${record.conversationId}`);
      return res.status(202).json(publicView(record));
    } catch (err) {
      console.error(`[callback] dial failed for ${maskPhone(e164)}:`, err.statusCode ?? '', err.message);
      record.error = `dial_failed ${err.statusCode ?? ''}`.trim();
      setStatus(record, 'failed');
      await store.put(record);
      return res.status(502).json({ error: 'dial_failed', message: 'We could not start the call. Please try again later.' });
    }
  });

  router.get('/:id', async (req, res) => {
    const record = await store.get(req.params.id);
    if (!record) return res.status(404).json({ error: 'not_found' });
    res.json(publicView(await refresh(record)));
  });

  return router;
}

module.exports = { createCallbackRouter };
