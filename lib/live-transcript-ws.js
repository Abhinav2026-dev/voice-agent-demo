// WebSocket endpoint that pushes live call transcripts (lib/live-transcripts.js) to the admin
// dashboard (voice-agent-client).
//
//   ws(s)://<server>/ws/live-transcripts
//
// Browser -> server:  { "type": "subscribe",   "callId": "<call record id>" }
//                     { "type": "unsubscribe", "callId": "<call record id>" }
// Server -> browser:  { "type": "snapshot", callId, state, error, segments, partials }   on subscribe
//                     { "type": "segment",  callId, segment: { id, role, text, at, confidence } }
//                     { "type": "partial",  callId, role, text }      ("" clears it)
//                     { "type": "state",    callId, state, error }    starting | live | stopped | error
//                     { "type": "error",    message }
//                     { "type": "ping" }                             every 30 s, so the browser can tell
//                                                                    a live connection from a dead one
//
// Browsers do not apply CORS to WebSockets, so the Origin header is checked here instead.
// Like the rest of the admin API, this has no sign-in yet: add real auth before production.
const { WebSocketServer, WebSocket } = require('ws');

const PATH = '/ws/live-transcripts';
const CALL_ID_RE = /^[A-Za-z0-9_-]{6,100}$/;
const MAX_SUBSCRIPTIONS_PER_SOCKET = 20;
const HEARTBEAT_MS = 30_000;

function attachLiveTranscriptSocket({ server, liveTranscripts, store, allowedOrigins }) {
  const wss = new WebSocketServer({ noServer: true, maxPayload: 4 * 1024 });
  const watchers = new Map(); // call id -> Set of sockets

  const send = (ws, message) => {
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(message));
  };

  function unwatch(ws, callId) {
    const set = watchers.get(callId);
    if (!set) return;
    set.delete(ws);
    if (!set.size) watchers.delete(callId);
    ws.subscriptions.delete(callId);
  }

  // Node's HTTP server removes its own socket error handler before 'upgrade', so without this a
  // client resetting the connection while it is refused would be an unhandled 'error' (a crash).
  const ignoreSocketError = () => {};

  server.on('upgrade', (req, socket, head) => {
    socket.on('error', ignoreSocketError);
    // An absolute-form target ("GET http://[/ HTTP/1.1") makes new URL() throw. Uncaught here,
    // that would crash the whole server from a single request, so refuse it instead.
    let pathname;
    try {
      ({ pathname } = new URL(req.url, 'http://localhost'));
    } catch {
      socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    if (pathname !== PATH) {
      socket.destroy();
      return;
    }
    if (!allowedOrigins.has(req.headers.origin)) {
      console.warn(`[live-ws] refused connection from origin ${req.headers.origin || '(none)'}`);
      socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    socket.removeListener('error', ignoreSocketError); // ws attaches its own handler from here on
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
  });

  wss.on('connection', (ws) => {
    ws.isAlive = true;
    ws.subscriptions = new Set();
    ws.on('pong', () => { ws.isAlive = true; });
    ws.on('error', (err) => console.warn('[live-ws] socket error:', err.message));
    ws.on('close', () => {
      for (const callId of [...ws.subscriptions]) unwatch(ws, callId);
    });

    ws.on('message', async (raw) => {
      let msg;
      try { msg = JSON.parse(raw.toString('utf8')); } catch { return send(ws, { type: 'error', message: 'Messages must be JSON.' }); }
      const callId = String(msg?.callId || '');
      if (!CALL_ID_RE.test(callId)) return send(ws, { type: 'error', message: 'Unknown call.' });

      if (msg.type === 'unsubscribe') return unwatch(ws, callId);
      if (msg.type !== 'subscribe') return send(ws, { type: 'error', message: 'Unknown message type.' });

      if (!ws.subscriptions.has(callId) && ws.subscriptions.size >= MAX_SUBSCRIPTIONS_PER_SOCKET) {
        return send(ws, { type: 'error', message: 'Too many calls watched on one connection.' });
      }
      // The GCS store rejects when reading the bucket fails. This handler is async, so a rejection
      // here would be unhandled and stop the whole server: answer this browser with an error instead.
      let record;
      try {
        record = await store.get(callId);
      } catch (err) {
        console.warn(`[live-ws] could not look up call ${callId}:`, err.message);
        return send(ws, { type: 'error', message: 'Could not load this call. Try again shortly.' });
      }
      if (!record) return send(ws, { type: 'error', message: 'Unknown call.' });

      ws.subscriptions.add(callId);
      if (!watchers.has(callId)) watchers.set(callId, new Set());
      watchers.get(callId).add(ws);
      send(ws, { type: 'snapshot', callId, ...liveTranscripts.snapshot(callId) });
    });
  });

  liveTranscripts.onMessage((callId, message) => {
    for (const ws of watchers.get(callId) || []) send(ws, message);
  });

  // Drop connections that stopped answering (laptop asleep, network gone), so they do not pile up.
  // The JSON "ping" is for the browser, which cannot see protocol-level pings: it reconnects
  // when nothing at all has arrived for a while, instead of showing a dead connection as live.
  const heartbeat = setInterval(() => {
    for (const ws of wss.clients) {
      if (!ws.isAlive) { ws.terminate(); continue; }
      ws.isAlive = false;
      ws.ping();
      send(ws, { type: 'ping' });
    }
  }, HEARTBEAT_MS);
  heartbeat.unref?.();

  return {
    path: PATH,
    close() {
      clearInterval(heartbeat);
      for (const ws of wss.clients) ws.terminate();
      wss.close();
    },
  };
}

module.exports = { attachLiveTranscriptSocket };
