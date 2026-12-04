// Internal admin API backing the "Completed Calls" / "Active Calls" page.
//
//   POST /api/admin/login              { username, password } -> { token, expiresIn }  (the only open route here)
//   Every route below needs  Authorization: Bearer <token>  (see lib/admin-auth.js).
//
//   GET  /api/admin/calls              list of calls, newest first (optional ?status=completed|active|failed,
//                                       ?limit=&?offset= to paginate; omit both for every matching call)
//   GET  /api/admin/calls/:id          one call's full detail: transcript, summary, data collection, audio flag
//   POST /api/admin/calls/:id/end      hang up a call that is currently ringing or in progress
//
// Response shapes follow the same convention the rest of this app's client code expects:
// a list returns a JSON array with the TOTAL matching count (not just this page's size) in the
// X-Total-Count header, a single resource returns one JSON object, and every error returns
// { error: <code>, message: <human text> }.

const express = require('express');
const { createCallsService } = require('../lib/calls.js');

// A call is still live if it hasn't reached one of these outcomes yet. See
// lib/live-status-poller.js for how a call resolves to "completed" vs "declined"
// (and the specific reason: no-answer/busy/canceled/failed/completed-too-short).
const FINISHED_STATUSES = new Set(['completed', 'declined']);

const DEFAULT_PAGE_SIZE = 25;
const MAX_PAGE_SIZE = 200;

function createAdminRouter({ store, storage, elevenlabsPuller, twilio, auth, loginLimiter }) {
  const calls = createCallsService({ store, storage, elevenlabsPuller });
  const router = express.Router();

  router.post('/login', loginLimiter, async (req, res) => {
    const { username, password } = req.body || {};
    if (typeof username !== 'string' || typeof password !== 'string' || !username || !password) {
      return res.status(400).json({ error: 'bad_request', message: 'Username and password are required.' });
    }
    const ok = await auth.verifyCredentials(username, password);
    if (ok === null) {
      return res.status(503).json({ error: 'auth_unavailable', message: 'Sign-in is temporarily unavailable.' });
    }
    if (!ok) {
      return res.status(401).json({ error: 'invalid_credentials', message: 'Incorrect username or password.' });
    }
    res.json(auth.signToken(username));
  });

  // Everything registered after this line requires a valid token.
  router.use(auth.requireAdminAuth);

  router.get('/calls', async (req, res) => {
    const { status } = req.query;
    const limit = Math.min(MAX_PAGE_SIZE, Math.max(1, Number(req.query.limit) || DEFAULT_PAGE_SIZE));
    const offset = Math.max(0, Number(req.query.offset) || 0);
    try {
      const { rows, total } = await calls.list({ status, q: req.query.q, limit, offset });
      res.set('X-Total-Count', String(total));
      res.json(rows);
    } catch (err) {
      console.error('[admin] list calls failed:', err.message);
      res.status(500).json({ error: 'list_failed', message: 'Could not load calls.' });
    }
  });

  // Registered before /calls/:id so "export" is never read as a call id.
  router.get('/calls/export', async (req, res) => {
    try {
      res.json(await calls.exportRows({ status: req.query.status, q: req.query.q }));
    } catch (err) {
      console.error('[admin] export calls failed:', err.message);
      res.status(500).json({ error: 'export_failed', message: 'Could not export calls.' });
    }
  });

  router.get('/calls/:id', async (req, res) => {
    try {
      const call = await calls.getById(req.params.id);
      if (!call) return res.status(404).json({ error: 'not_found', message: 'Call not found.' });
      res.json(call);
    } catch (err) {
      console.error('[admin] get call failed:', err.message);
      res.status(500).json({ error: 'get_failed', message: 'Could not load this call.' });
    }
  });

  router.post('/calls/:id/end', async (req, res) => {
    try {
      const record = await store.get(req.params.id);
      if (!record) return res.status(404).json({ error: 'not_found', message: 'Call not found.' });
      if (!record.callSid) {
        return res.status(409).json({ error: 'no_call_sid', message: 'This call has no live call to end.' });
      }
      if (FINISHED_STATUSES.has(record.status)) {
        return res.status(409).json({ error: 'already_finished', message: 'This call has already ended.' });
      }
      if (!twilio) {
        return res.status(500).json({ error: 'not_configured', message: 'Twilio is not configured on the server.' });
      }
      // "canceled" hangs up a call still ringing/queued; "completed" is for one already answered.
      const twilioStatus = record.status === 'in_call' ? 'completed' : 'canceled';
      await twilio.endCall(record.callSid, twilioStatus);
      // Tag it now so live-status-poller.js's next check (which decides the actual outcome
      // from Twilio) can still show this was admin-initiated, not a prospect decline.
      record.endedByAdmin = true;
      await store.put(record);
      res.json({ ok: true });
    } catch (err) {
      console.error('[admin] end call failed:', err.message);
      res.status(502).json({ error: 'end_call_failed', message: 'Could not end the call.' });
    }
  });

  return router;
}

module.exports = { createAdminRouter };
