# Voice agent demo (ElevenLabs)

One button talks to your ElevenLabs agent in the browser. After the call, the page shows the summary,
recording and transcript.

## Run it

1. Install Node 18 or newer, then in this folder run `npm install`.
2. Copy `.env.example` to `.env` and set `ELEVENLABS_AGENT_ID` (the `agent_...` part of the ElevenLabs address bar).
3. Run `npm start` and open http://localhost:3000.

With only the agent ID, the agent must be public (turn authentication off in its Security tab).
The call works, and the call button shows live text. For results after the call, add one of the options below.

## Get the summary, recording and transcript after the call

**Option A: pull from the API (easiest, no public URL).**
Put your ElevenLabs API key in `.env` as `ELEVENLABS_API_KEY`, then restart.
The server fetches the finished conversation from ElevenLabs when the page asks.
With a key, the server also hands the browser a short-lived call token, so the agent can stay private
(turn authentication on in the Security tab).

**Option B: webhook (this is what production would use).**
1. Start a tunnel so ElevenLabs can reach your machine, for example `ngrok http 3000`.
2. In ElevenLabs, open the ElevenAgents settings page and create a post-call webhook with the URL
   `https://YOUR-TUNNEL-URL/api/elevenlabs/webhook`. Copy the secret it shows into `.env` as
   `ELEVENLABS_WEBHOOK_SECRET`, then restart.
3. Turn on "Send audio data" for the webhook if you want recordings.

Results are saved under `data/<conversation_id>/`. Each webhook is verified with the secret before it is trusted.

## Try the results card without a call

With the server running and the webhook secret set:

    node scripts/simulate-webhook.js conv_test123456

Then open http://localhost:3000/api/conversations/conv_test123456 to see the saved data.

## Safety notes

- `MAX_SECONDS` in `public/index.html` ends every call after 4 minutes.
- `SESSIONS_PER_MINUTE` in `.env` limits call attempts per visitor.
- Keep `.env` private. The API key never reaches the browser.
- A public agent can be used by anyone with its ID, so do not share the page while it runs.
- This is a demo. Before production, pin the SDK version, add real sign-in or one-time links, set a data
  retention period, and get legal sign-off on the AI disclosure and recording message.

## "Call me now" prototype (AI phones the prospect)

A prospect asks for a call on `/callback.html`, ticks a consent box, and the agent phones them.
Requests are stored in `data/callbacks.json`, which is a local prototype store, not a production database.

### Run it safely: fake mode first
1. Keep `CALLBACK_MODE=fake` in `.env`. Nothing is dialed; the status is simulated.
2. Start the server (`node server.lean.js`) and open http://localhost:3000/callback.html.
3. Tick the consent box, enter a US-style number such as `(415) 555-0142`, and click "Call me now".
   Watch the status move from dialing to ringing to in call to finished.
4. Open `data/callbacks.json` to see the saved consent evidence.

### Then a real test call to your own phone
1. Import your Twilio number in ElevenLabs (Phone Numbers tab) and run `node scripts/call-me.js list` to find its ID.
2. In `.env` set `CALLBACK_MODE=test`, `ELEVENLABS_PHONE_NUMBER_ID`, `ELEVENLABS_AGENT_ID`,
   `ELEVENLABS_API_KEY`, and `TEST_ALLOWLIST=+1YOURNUMBER` (your own phone, E.164 format).
3. Restart the server, open `/callback.html`, and request a call to that number.
   In test mode, any number that is not in `TEST_ALLOWLIST` is refused.

### Checks the service makes before dialing
consent ticked and wording version matches; valid number; US or Canada only (allowlisted test numbers exempt);
suppression list (`data/suppression.txt`, one +E.164 number per line); optional calling window (`CALL_HOURS`);
per-IP limit and a per-number cooldown.

### Live transcript in the admin dashboard (during the call)

While a call is in progress, the admin client's call drawer shows what both sides are saying, word by word.

How it works: the ElevenLabs agent still runs the call. When the status poller sees the prospect answer,
the server asks Twilio to transcribe that call (Twilio Real-Time Transcription, started by REST with the
call's `callSid`). Twilio posts each line to `/api/twilio/transcription-events`; the server checks
Twilio's signature, then pushes the line to the admin client over the WebSocket at `/ws/live-transcripts`.
After the call, ElevenLabs' own transcript replaces the live one in the drawer.

To turn it on:
1. Start a tunnel to this server, for example `ngrok http 3000`.
2. Set `PUBLIC_BASE_URL` in `.env` to the tunnel's https address (no trailing slash). Twilio credentials must be set too.
3. Restart. The startup log shows where Twilio will post. Open a call in the admin client while it is in progress.

Notes:
- Two modes, set with `LIVE_TRANSCRIPTION_PARTIAL_RESULTS`. `true` (default) shows words as they are spoken;
  Twilio then sends about 10 requests per second per call. `false` shows one message per finished line, about
  10 requests for a one-minute call. Use `false` behind a free ngrok tunnel: it rejects the word-by-word requests
  after roughly 100 (about 10 seconds into the call) and the transcript stops. The startup log shows the mode.
- Twilio bills real-time transcription per minute, on top of the call.
- Transcription starts on the first status check after pickup, so the first second or two of the agent's
  greeting can be missed. Lower `LIVE_STATUS_POLL_INTERVAL_SECS` to shorten that.
- Live lines are kept in memory only (15 minutes after the call). A restart mid-call loses earlier lines.
- The WebSocket only accepts the `ADMIN_CLIENT_ORIGIN` origin. It has no sign-in, like the rest of the admin API.

### Running it on Google Cloud

The server keeps live transcripts, the admin WebSockets and the call records it is working on in memory,
so it must run as exactly one instance. On Cloud Run:
- `--max-instances=1 --min-instances=1`. With more than one instance, Twilio's transcript callbacks and the
  admin browser's WebSocket can reach different instances, and the browser never sees the lines.
- `--no-cpu-throttling` (CPU always allocated). The Twilio status check that starts transcription after pickup
  runs on a timer between requests; with CPU only during requests it stalls.
- `--timeout=3600`. Cloud Run closes WebSockets at the request timeout; the admin client reconnects by itself.
- Node.js 22 or newer: `@google-cloud/storage` 9 requires it.
- `STORAGE_DRIVER=gcs` with `GCS_BUCKET` (and optional `GCS_PREFIX`), because the container's disk is temporary.
- `PUBLIC_BASE_URL` = the service's own https address. `ADMIN_CLIENT_ORIGIN` = the deployed admin client's exact
  origin (the WebSocket and CORS refuse any other). In the admin client, `NEXT_PUBLIC_API_BASE_URL` = the
  service's https address; the WebSocket then uses `wss://`.

On a VM (Compute Engine), only the last three points apply.

### Known gaps (do not skip before any live use)
- The consent wording is a DRAFT. Legal must write and approve it.
- There is no "live" mode on purpose.
- The calling window uses one time zone for everyone; real use needs the prospect's own time.
- No proof that the number belongs to the person asking (for example a verification code).
- No voicemail or answering-machine handling yet, and no webhook for call-failure events.
- Status names from ElevenLabs are read from its API and should be checked on a real call.
- `data/` holds phone numbers and consent records: keep it out of Git and delete it when testing ends.
