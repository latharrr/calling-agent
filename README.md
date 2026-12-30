# GradGlobe calling agent

A voice agent that talks to study-abroad enquiries by phone or in a browser. Speech in,
speech out, a Claude model in the middle, and a system prompt plus knowledge base that keep
the agent to the facts it is allowed to state. It is built as a qualifier: it finds out what
the caller wants and hands that to a human counsellor.

## How it works

```
caller (browser mic or phone)  ->  bridge.js  ->  Sarvam streaming STT  ->  Claude  ->  Sarvam streaming TTS  ->  caller
```

- **Browser path** (`/voice?fmt=web`): the page captures 16 kHz PCM16 and streams it up. The
  reply comes back as mu-law 8 kHz chunks that the page plays from a queue, tagged with a turn
  id so a barge-in can drop the rest of the previous reply.
- **Phone path** (`/plivo/answer` + `/plivo/stream`): Plivo Audio Streaming sends base64 mu-law
  8 kHz frames and expects `playAudio` back in the same format, so nothing is transcoded
  anywhere in the chain.

Both paths share the same STT, model call and TTS code. One long-lived Sarvam TTS socket is
kept per call and reused across turns; the end of a spoken turn is detected by a short quiet
gap in the returning audio, not by the socket's completion event (that event only arrives after
the whole text is spoken, and on a fresh socket it can be very late or never, which stalls the
call).

## Layout

```
bridge.js                     server: http + websocket routing, STT/LLM/TTS glue, caps, kill switch
public/index.html             the public page
public/app.js                 page client: mic capture, playback queue, turn ids
prompt.example.txt            shape of the system prompt; the real prompt.txt is not committed
.env.example                  every environment variable, names and defaults, no values
package.json                  one dependency: ws
deploy/nginx-call.143.lat.conf   nginx site: tls, websocket upgrade, buffering off, 600s timeouts
deploy/install.sh             npm install, pm2 start, health check
dial.js                       place one outbound call through Plivo onto the same phone path
```

## Run it

```bash
npm install ws
cp .env.example .env          # then fill SARVAM_KEY and ANTHROPIC_KEY
cp prompt.example.txt prompt.txt   # then put the real system prompt + knowledge base in it
node bridge.js                # or: bash deploy/install.sh
curl localhost:3212/api/health
```

The bridge reads `.env` from its own directory if present; variables already set in the
environment win. Behind nginx, the site needs the websocket upgrade headers and buffering off
(see `deploy/nginx-call.143.lat.conf`), otherwise audio arrives in bursts and the caller hears
choppy speech.

## Environment variables

Names only. Nothing here has a default secret.

| variable | required | what it does | default in code |
| --- | --- | --- | --- |
| `SARVAM_KEY` | yes | Sarvam API key, used for both STT and TTS | none |
| `ANTHROPIC_KEY` | yes | Anthropic API key, writes the replies | none |
| `LLM_MODEL` | no | model that writes the replies | `claude-haiku-5-5` |
| `MAX_TOKENS` | no | cap on a spoken reply | `140` |
| `PORT` | no | http/ws port | `3212` |
| `SESSION_MS` | no | longest a single call can run | `1800000` (30 min) |
| `MAX_LIVE` | no | most concurrent calls accepted | `25` |
| `PER_IP` | no | unused, kept for compatibility; no per-caller limit is applied | `3` |
| `KILL_FILE` | no | if this path exists, the page answers 503 and calls are refused | `/srv/gradglobe-call/KILL` |
| `TTS_MODEL` | no | Sarvam TTS model | `bulbul:v3` in code, `bulbul:v4-flash` in the live deploy |
| `TTS_SPEAKER` | no | Sarvam voice | `priya` in code, `simran_enhi_customer` in the live deploy |
| `SILENCE_MS` | no | how long a pause ends the caller's turn | `300` |
| `VAD_THRESHOLD` | no | voice-activity sensitivity on the STT stream | `0.25` |
| `OPENING` | no | first line spoken when a call connects | built-in greeting |
| `PLIVO_AUTH_ID` | for dialling | Plivo console Auth ID, used by `dial.js` | none |
| `PLIVO_AUTH_TOKEN` | for dialling | Plivo console Auth Token, used by `dial.js` | none |
| `PLIVO_FROM` | for dialling | number with the application attached, E.164 without the plus | none |
| `ANSWER_URL` | no | where `dial.js` points the answer URL | `https://call.143.lat/plivo/answer` |

## Endpoints

| path | what it does |
| --- | --- |
| `GET /` , `GET /app.js` | the page and its client |
| `GET /api/health` | `{ok, live, caps}` |
| `POST /api/allow` | page asks permission to start; sets a session cookie, refuses when full |
| `WS /voice?fmt=web\|phone` | audio in and out; `web` is 16 kHz PCM16 up, mu-law down |
| `GET|POST /plivo/answer` | returns the `<Stream>` XML that points Plivo at the websocket |
| `WS /plivo/stream` | Plivo media events in, `playAudio` / `clearAudio` out |

## What is live, and what is not proven

Live and measured:

- The browser path on `https://call.143.lat`: real calls, real audio both ways, barge-in, echo
  guard, 30-minute session ceiling, kill switch.
- Speech-to-speech latency on that path, end of caller's speech to first audio out:
  **0.99–1.5 s**, of which about 90–300 ms is the STT final, 630–930 ms is the model's first
  token, and 200–250 ms is the first TTS chunk.
- Streaming settings in use: STT `saaras:v4` with codemix and VAD, 300 ms silence before the
  turn is finalised, model replies capped at 140 tokens and streamed, TTS `bulbul:v4-flash`
  with mu-law 8 kHz output so the phone path needs no transcoding.
- Both paths stream the reply into the voice while the model is still writing it, so the
  caller hears the first phrase instead of waiting for the whole answer. On the phone path
  that put speech end to first audio at **1.07-1.20 s** alone and 1.15-1.48 s with two calls
  running at once, of which 110-240 ms is the STT final, 600-900 ms the model's first token
  and 200-250 ms the first TTS chunk.

Not proven, and worth knowing before relying on it:

- **The Plivo phone path has never carried a real carrier call end to end.** The endpoints,
  the `<Stream>` XML, the media format and the barge-in path have been exercised against a
  local simulator that speaks Plivo's protocol, and audio comes back correctly (28 s of audio,
  26 `playAudio` frames, first audio within about a second of each reply). No real number has
  dialled in or been dialled yet: that needs a Plivo account in the India region, KYC, a
  number, and an application pointed at `/plivo/answer`.
- Outbound dialling is `dial.js`: it asks Plivo to call a number and point the answer URL at
  `/plivo/answer`, so the agent talks through the same path as an inbound call. It has not
  placed a real call yet, and nothing schedules or retries dials: one number per run.
- There is no per-caller rate limit by design; the only ceilings are 25 concurrent calls and
  30 minutes per call. A stuck caller can hold a line for the full 30 minutes.
- Phone-path latency has been measured only against the Plivo-protocol simulator, not on a
  real carrier call. The pipeline after the first media frame is the same code as the browser
  path, so the expectation is that it matches, but that is an expectation.
- The Fish Audio agent this was ported from cannot be used as the voice here: those API keys
  are agent-scoped and the text-to-speech endpoint answers 403.

## Notes

- Replies are short on purpose: the model is told to answer in a sentence or two and ask one
  question at a time, and `MAX_TOKENS` enforces it.
- A transcript that arrives while the agent is speaking is queued, not dropped.
- If a turn produces no audio, the server logs it and the caller gets a prompt rather than
  silence.
