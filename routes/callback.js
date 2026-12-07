// "Call me now": a prospect asks for a call, and the AI agent phones them.
//
//   GET  /api/callback/config   what the page needs (consent wording and version)
//   POST /api/callback          ask for a call
//   GET  /api/callback/:id      follow the call's status
//
// MODES (CALLBACK_MODE in .env)
//   fake  nothing is dialed; the status is simulated. Safe for building the page.
//   test  a real call, but ONLY to numbers listed in TEST_ALLOWLIST.
//   live  a real call to any valid number in ALLOWED_COUNTRY_CODES (POC).
//         Suppression, calling-window, per-IP and per-number checks still apply.

const express = require('express');
const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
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

// Only these are implemented. Anything else is refused at startup so a typo can never
// fall through to an unexpected dial.
const SUPPORTED_MODES = new Set(['fake', 'test', 'live']);

// Typeform signs every webhook: "Typeform-Signature: sha256=<base64 HMAC-SHA256 of the raw body>".
function isValidTypeformSignature(rawBody, header, secret) {
  if (!secret || !rawBody || !header) return false;
  const expected = 'sha256=' + crypto.createHmac('sha256', secret).update(rawBody).digest('base64');
  // Hash both sides so timingSafeEqual gets equal-length buffers and the comparison time reveals nothing.
  const a = crypto.createHash('sha256').update(String(header)).digest();
  const b = crypto.createHash('sha256').update(expected).digest();
  return crypto.timingSafeEqual(a, b);
}

function createCallbackRouter({ dataDir, campaign, store: injectedStore }) {
  const MODE = process.env.CALLBACK_MODE || 'fake';
  if (!SUPPORTED_MODES.has(MODE)) {
    throw new Error(
      `CALLBACK_MODE="${MODE}" is not supported (only "fake" or "test" are). Refusing to start: ` +
        'an unrecognized mode would otherwise fall through to a real, unrestricted dial.',
    );
  }
  const ALLOWLIST = new Set((process.env.TEST_ALLOWLIST || '').split(',').map((s) => s.trim()).filter(Boolean));
  const TYPEFORM_SECRET = process.env.TYPEFORM_SECRET;
  if (!TYPEFORM_SECRET) console.warn('[callback] TYPEFORM_SECRET is not set: every Typeform request will be rejected');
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

  // Form text goes into the agent's prompt: strip template/markup characters, flatten whitespace, cap length.
  const cleanText = (s, n) => String(s ?? '')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/[{}<>`[\]]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, n);

  // Anchored to the whole title so a question that merely mentions "organization" isn't taken as the company.
  const CONTACT_TITLES = {
    firstName: /^\s*first\s*name\s*\??\s*$/i,
    lastName: /^\s*(last\s*name|surname)\s*\??\s*$/i,
    company: /^\s*(company|organi[sz]ation)(\s*name)?\s*\??\s*$/i,
  };
  const PRIVATE_TITLES = /^\s*(address|street|city|state|zip|postal|country)\b/i;
  const CONNECT_TITLE = /how would you like to (connect|be contacted|hear from us)/i;
  const CALL_ME_CHOICE = /talk (with|to) (an? )?agent|call me/i;

  function answerValue(a, field) {
    switch (a.type) {
      case 'text': return a.text;
      case 'email': return a.email;
      case 'phone_number': return a.phone_number;
      case 'url': return a.url;
      case 'date': return a.date;
      case 'boolean': return a.boolean ? 'Yes' : 'No';
      case 'choice': return a.choice?.label ?? a.choice?.other;
      case 'choices': return [...(a.choices?.labels || []), a.choices?.other].filter(Boolean).join(', ');
      case 'number': {
        if (!['opinion_scale', 'rating'].includes(field?.type)) return String(a.number);
        const steps = field.properties?.steps;
        if (!steps) return `${a.number} (rating, scale not given)`;
        const max = field.type === 'rating' || field.properties.start_at_one ? steps : steps - 1;
        return `${a.number} out of ${max}`;
      }
      default:
        console.warn(`[callback] unhandled Typeform answer type "${a.type}", skipped`);
        return undefined;
    }
  }

  // Answers arrive in no guaranteed order and field refs differ per form, so each answer is
  // matched to its question by field id, and contact fields are recognized by title.
  function extractTypeform(body) {
    const fr = body?.form_response;
    if (!fr || !Array.isArray(fr.answers)) return null;
    const fields = new Map((fr.definition?.fields || []).map((f) => [f.id, f]));

    const out = { phone: null, email: null, firstName: null, lastName: null, company: null, wantsCall: null, survey: [] };
    for (const a of fr.answers) {
      const field = fields.get(a.field?.id);
      const title = field?.title || '';
      const value = answerValue(a, field);
      if (value == null || value === '') continue;

      if (a.type === 'phone_number') { out.phone = value; continue; }
      if (a.type === 'email') { out.email = value; continue; }
      const contact = Object.keys(CONTACT_TITLES).find((k) => CONTACT_TITLES[k].test(title));
      if (contact) { out[contact] = value; continue; }
      if (CONNECT_TITLE.test(title) || field?.choices?.some((c) => CALL_ME_CHOICE.test(c.label))) {
        out.wantsCall = CALL_ME_CHOICE.test(String(value));
        continue;
      }
      if (PRIVATE_TITLES.test(title)) continue;

      out.survey.push({ q: cleanText(title, 200), a: cleanText(value, 300) });
    }
    return {
      ...out, hidden: fr.hidden || {}, formId: fr.form_id, formTitle: fr.definition?.title,
      responseToken: fr.token, submittedAt: fr.submitted_at,
    };
  }

  // One "- question: answer" line per answer, capped so a long form can't bloat the prompt.
  function formatSurvey(survey) {
    const text = (survey || []).map(({ q, a }) => `- ${q}: ${a}`).join('\n');
    return text.length > 3000 ? `${text.slice(0, 3000)}\n- (more answers not shown)` : text;
  }

  async function isSuppressed(e164) {
    try {
      const lines = (await fs.readFile(suppressionFile, 'utf8')).split('\n').map((l) => l.trim());
      return lines.some((l) => l && !l.startsWith('#') && l === e164);
    } catch { return false; }
  }

  // Every variable the prompt and first message use must be sent, or the call can fail to start.
  function variablesFor(record) {
    const d = campaign.variables || {};
    const v = {
      client_name: campaign.client_name,
      campaign_name: campaign.campaign_name,
      first_name: record.firstName || d.first_name || 'there',
      last_name: record.lastName || d.last_name || 'unknown',
      company: record.company || d.company || 'unknown',
      survey_context: formatSurvey(record.survey) || d.survey_context || 'No survey answers are available for this caller.',
    };
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, String(x ?? '')]));
  }

  async function dial(record) {
    const client = new ElevenLabsClient({ apiKey: API_KEY, ...(BASE_URL && { baseUrl: BASE_URL }) });
    return client.conversationalAi.twilio.outboundCall({
      agentId: AGENT_ID,
      agentPhoneNumberId: PHONE_ID,
      toNumber: record.phone,
      callRecordingEnabled: false,
      conversationInitiationClientData: { userId: record.id, dynamicVariables: variablesFor(record) },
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
    // "declined" is final too (set from Twilio by lib/live-status-poller.js). ElevenLabs keeps an
    // unanswered call at "initiated" forever, so checking it here would turn declined back into ringing.
    if (['completed', 'failed', 'declined'].includes(record.status)) return record;

    const lastChange = record.history[record.history.length - 1]?.at ?? record.createdAt;
    const staleSecs = (Date.now() - Date.parse(lastChange)) / 1000;
    if (staleSecs > STALE_SECS) {
      record.error = 'timeout_no_response';
      const was = record.status;
      if (setStatus(record, 'failed')) {
        console.warn(`[callback] timeout id=${record.id} to=${maskPhone(record.phone)} ${was} -> failed: no status update for ${Math.round(staleSecs)}s (limit ${STALE_SECS}s) callSid=${record.callSid}`);
        await store.put(record);
      }
      return record;
    }

    let next = null;
    let elStatus = null; // what ElevenLabs reported, kept for the log line below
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
          elStatus = c.status;
          next = { initiated: 'ringing', 'in-progress': 'in_call', processing: 'completed', done: 'completed', failed: 'failed' }[c.status] || null;
          if (!next) console.warn(`[callback] id=${record.id}: unrecognized ElevenLabs status "${c.status}", status left as ${record.status}`);
        } else {
          console.warn(`[callback] id=${record.id}: ElevenLabs status check returned HTTP ${r.status}`);
        }
      } catch (err) { console.warn(`[callback] status check failed for ${record.id}:`, err.message); }
    }
    const before = record.status;
    if (next && setStatus(record, next)) {
      console.log(`[callback] status id=${record.id} to=${maskPhone(record.phone)} ${before} -> ${next} (source: ${elStatus ? `ElevenLabs "${elStatus}"` : record.mode === 'fake' ? 'fake mode' : 'unknown'})`);
      await store.put(record);
    }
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

  // A refused request is logged with its reason (phone masked), so "why wasn't this lead called?" is answerable from the logs.
  const refuse = (res, status, body, why) => {
    console.warn(`[callback] refused ${status} ${body.error}: ${why}`);
    return res.status(status).json(body);
  };

  router.post('/', async (req, res) => {
    const typeform = extractTypeform(req.body);
    // A Typeform payload is accepted only if Typeform signed it with our shared secret.
    if (typeform && !isValidTypeformSignature(req.rawBody, req.get('typeform-signature'), TYPEFORM_SECRET)) {
      console.warn('[callback] rejected Typeform request: missing or invalid signature');
      return res.status(401).json({ error: 'invalid_signature' });
    }
    await logExternalRequest(req);               // full raw body, every field, to data/external-requests.jsonl (accepted requests only)

    // Fail closed: a Typeform response is called only when the prospect clearly chose the call option.
    if (typeform && typeform.wantsCall !== true) {
      console.warn(`[callback] Typeform ${typeform.responseToken}: no call option chosen or recognized, skipped`);
      return res.status(200).json({ skipped: 'no_call_requested' });
    }
    // The browser checkbox flow sends plain {phone, firstName, consent, consentVersion} at the
    // top level; Typeform's webhook sends neither of those, so there's never a clash between them.
    const { phone, firstName, lastName, company, email, consent, consentVersion } = typeform || req.body || {};
    const consentSource = typeform ? 'typeform' : req.body?.consentSource;

    // Never log raw phone numbers or emails; Typeform bodies carry both inside answers[].
    console.log('[callback] incoming request:', typeform
      ? { source: 'typeform', formId: typeform.formId, token: typeform.responseToken, phone: maskPhone(phone), answers: typeform.survey.length }
      : { ...req.body, phone: maskPhone(phone) });

    // Browser checkbox flow still verifies consent + version. A request that omits them is
    // trusted as already-consented (e.g. captured on Typeform) — there's no auth on that path yet,
    // TODO: add CALLBACK_TRUSTED_KEY check before this is exposed beyond our own backend.
    const hasConsentFields = consent !== undefined || consentVersion !== undefined;
    if (hasConsentFields && (consent !== true || consentVersion !== CONSENT_VERSION)) {
      return refuse(res, 400, { error: 'consent_required', message: 'Please tick the box to agree to the call.' }, `consent missing or wrong version (ip=${req.ip})`);
    }
    const parsed = parsePhone(phone, ALLOWED_PREFIXES);
    if (!parsed.ok) {
      return refuse(res, 400, { error: 'invalid_number', message: 'Please enter a valid US, Canadian, or Indian mobile number.' }, `number could not be parsed (source=${typeform ? 'typeform' : 'browser'} ip=${req.ip})`);
    }
    const e164 = parsed.e164;
    const allowlisted = ALLOWLIST.has(e164);

    if (MODE === 'test' && !allowlisted) {
      return refuse(res, 403, { error: 'not_allowed_in_test_mode', message: 'In test mode, only approved test numbers can be called.' }, `${maskPhone(e164)} is not on TEST_ALLOWLIST`);
    }
    if (!parsed.allowedCountry && !allowlisted) {
      const names = ALLOWED_PREFIXES.map((p) => ({ '+1': 'the US and Canada', '+91': 'India' }[p] || p));
      return refuse(res, 400, { error: 'country_not_supported', message: `We can only call numbers in ${names.join(' or ')}.` }, `${maskPhone(e164)} is outside ALLOWED_COUNTRY_CODES`);
    }
    if (await isSuppressed(e164)) {
      return refuse(res, 403, { error: 'suppressed', message: 'We cannot call this number.' }, `${maskPhone(e164)} is on the suppression list`);
    }
    if (!withinCallingHours(new Date(), CALL_TZ, CALL_HOURS)) {
      return refuse(res, 409, { error: 'outside_hours', message: `Calls are made between ${CALL_HOURS}. Please try again then.` }, `${maskPhone(e164)} requested outside calling hours ${CALL_HOURS} ${CALL_TZ}`);
    }

    const all = await store.all();
    const now = Date.now();
    const recentFromIp = all.filter((r) => r.ip === req.ip && now - Date.parse(r.createdAt) < 10 * 60_000);
    if (!typeform && recentFromIp.length >= IP_LIMIT) {   // signed Typeform requests all come from Typeform's IPs
      return refuse(res, 429, { error: 'too_many_requests', message: 'Too many requests. Please wait a few minutes.' }, `ip ${req.ip} reached ${IP_LIMIT} requests in 10 minutes`);
    }
    const windowRecords = all.filter((r) => r.phone === e164 && now - Date.parse(r.createdAt) < COOLDOWN_MIN * 60_000);
    // Resolve any stale "stuck" calls to failed before deciding whether this is a duplicate request.
    for (const r of windowRecords) await refresh(r);
    const duplicate = windowRecords.find((r) => r.status !== 'failed');
    if (duplicate) {
      return refuse(res, 409, { error: 'already_requested', id: duplicate.id, message: 'A call to this number was just requested.' }, `${maskPhone(e164)} already has call ${duplicate.id} (status ${duplicate.status}) within the ${COOLDOWN_MIN} min cooldown`);
    }

    const record = {
      id: crypto.randomUUID(),
      createdAt: new Date(now).toISOString(),
      mode: MODE,
      phone: e164,
      firstName: clip(firstName, 40),
      lastName: clip(lastName, 40),
      company: cleanText(company, 80),
      email: email ? cleanText(email, 120) : null,
      survey: typeform?.survey || [],
      hidden: typeform?.hidden || null,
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
      return refuse(res, 500, { error: 'not_configured', message: 'The call service is not set up yet.' }, 'ELEVENLABS_API_KEY, ELEVENLABS_AGENT_ID or ELEVENLABS_PHONE_NUMBER_ID is missing');
    }
    await store.put(record);
    try {
      const result = await dial(record);
      // ElevenLabs can return normally even when Twilio refused to place the call.
      if (result.success === false) {
        throw Object.assign(new Error(result.message || 'call_not_created'), { statusCode: 'not_created' });
      }
      record.conversationId = result.conversationId ?? null;
      record.callSid = result.callSid ?? null;
      setStatus(record, 'dialing');
      await store.put(record);
      console.log(`[callback] dialing id=${record.id} to=${maskPhone(e164)} conversation=${record.conversationId} callSid=${record.callSid}`);
      return res.status(202).json(publicView(record));
    } catch (err) {
      // Full provider detail for debugging, with the phone number masked (the dashboard keeps the full text).
      const mask = (s) => String(s ?? '').split(e164).join(maskPhone(e164));
      const body = err.body ? mask(typeof err.body === 'string' ? err.body : JSON.stringify(err.body)).slice(0, 500) : '';
      console.error(
        `[callback] dial failed id=${record.id} to=${maskPhone(e164)} source=${typeform ? 'typeform' : 'browser'}` +
          ` status=${err.statusCode ?? 'n/a'} message="${mask(err.message)}"${body ? ` body=${body}` : ''}`
      );
      record.error = `dial_failed ${err.statusCode ?? ''}`.trim();
      record.errorDetail = String(err.message || '').slice(0, 300); // shown to admins on the dashboard
      setStatus(record, 'failed');
      await store.put(record);
      // Typeform resends webhooks that get an error, which would dial the same number again.
      // The failure is already on the record and the dashboard, so tell Typeform it was received.
      return res.status(typeform ? 200 : 502).json({ error: 'dial_failed', message: 'We could not start the call. Please try again later.' });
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
