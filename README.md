# GradGlobe calling agent

A voice agent that talks to study-abroad enquiries by phone or in a browser. It finds out what
the caller wants, saves the lead, books a callback or transfers to a person, and leaves a
summary for the counsellor. It understands English, Hindi and a mix of the two.

```
caller (browser or phone) -> bridge.js -> Sarvam speech to text -> Claude -> Sarvam text to speech -> caller
```

The browser and the phone run the same conversation code (`call.js`).

## Run it

Needs Node 22 or newer.

```bash
npm ci
cp .env.example .env               # fill SARVAM_KEY and ANTHROPIC_KEY
cp prompt.example.txt prompt.txt   # write the real prompt and knowledge base here
npm start                          # or: bash deploy/install.sh
npm test                           # no keys or network needed
```

`.env.example` lists every setting with its default. Behind nginx, the site needs the websocket
upgrade headers and buffering off (see `deploy/nginx-call.143.lat.conf`), or the audio is choppy.

## Files

| file | what it does |
| --- | --- |
| `bridge.js` | web server, websockets, Plivo webhooks, limits, summary and webhook after a call |
| `call.js` | one conversation: turns, interruptions, silence, ending |
| `brain.js` | Claude requests: replies and the call summary |
| `tools.js` | what the agent can do: save a lead, book a callback, transfer, do not call, end the call |
| `sarvam.js` | speech to text and text to speech, with reconnects |
| `plivo.js` | signature check, call XML, placing calls |
| `store.js` | call records on disk |
| `dial.js` | outbound calls |
| `stats.js` | results and reply speed |
| `public/` | the web page |

## Phone calls

1. Get a Plivo account in the India region, finish KYC and rent a number.
2. Set `PLIVO_AUTH_ID`, `PLIVO_AUTH_TOKEN`, `PLIVO_FROM` and `PUBLIC_URL`, then restart. The
   bridge refuses phone calls without the token.
3. In Plivo, point the number's application at `https://<your address>/plivo/answer`.
4. Set `HUMAN_NUMBER` if callers should be transferred to a person. If nobody answers the
   transfer, the caller is told so and a callback is saved.

Calling out:

```bash
DRY_RUN=1 node dial.js leads.csv   # shows who would be called
node dial.js leads.csv             # calls everyone who is due, then exits
node dial.js +919812345678         # one number you have permission to call
```

`leads.csv` needs the columns `phone`, `name`, `consent` and `interest`. Only rows with
`consent` set to `yes` are called. Nobody is called outside `CALL_HOURS`, after asking not to
be called, or again once they have been reached. Run the command again, by hand or from cron,
for the retries. Don't run two at once, or someone may be called twice.

India has rules for automated and marketing calls, including number series, consent and the
do-not-disturb register. This code does not check that register. Ask Plivo what applies to you
before calling a list.

## Records

- `data/events.jsonl`: calls, leads, callbacks, do-not-call requests and dials.
- `data/calls/<id>.json`: the transcript, deleted after `RETAIN_DAYS`.
- `WEBHOOK_URL` gets each finished call as JSON: outcome, lead, callback and summary.
- `node stats.js 7`: the last seven days.

These files hold names and phone numbers. They are readable only by the user running the server
and are ignored by git. Audio is not stored. Keep a backup of `events.jsonl`: it holds the
do-not-call list.

## Limits

| setting | limit |
| --- | --- |
| `MAX_LIVE` | calls at once, browser and phone together |
| `PER_IP` | browser calls at once from one network |
| `DAILY_MINUTES` | call minutes per day |
| `SESSION_MS` | length of one call |
| `KILL_FILE` | while this file exists, no new call starts |

## What has not been proven

- **This version has not carried a real phone call.** The phone path is tested against local stand-ins for
  Plivo, Sarvam and Claude. The signature check was compared with Plivo's own library.
- This version has not run against the live Sarvam and Claude services. The earlier version
  started answering 0.99 to 1.5 seconds after the caller stopped speaking in the browser.
  Measure again with `stats.js`.
- The words that count as a nod ("haan", "okay") and the echo check are first guesses. Listen
  to about 20 real calls and adjust them in `call.js`.

## What main actually is

`main` is the rebuild architecture (bridge.js + call.js + sarvam.js + brain.js + plivo.js +
tools.js + store.js + config.js) plus the choices that are running on the live server. If this
file and the server ever disagree, this file is wrong. The differences from the `rebuild`
branch, and why:

| setting | live value | why |
| --- | --- | --- |
| `PER_IP` | `0`, and the check is skipped when it is 0 | the owner asked for no per-caller rate limit; the only ceilings are 25 concurrent calls and 1440 minutes a day, which cannot refuse a normal day |
| `MAX_TOKENS` | `140`, plus `TOOL_HEADROOM` 180 for the request | a tool call needs room for its JSON; the rules in `brain.js` keep replies to one or two sentences, and everything the model writes is spoken |
| `QUIET_MS` | `700` (was 1500) | the pause after the last audio that ends a spoken turn; 1500 made the next turn feel late |
| `OPENING` | who she is, that she is an AI, then one question with examples. Set in `.env`, which wins over the default in `config.js` | the owner had the "written note" line removed: callers did not know what to say after it. Asked directly, she still says a written note may be kept |
| speech pieces | text goes to the voice a sentence at a time, the first piece at a comma if there is one | Sarvam's guide: a cut inside a sentence breaks the intonation |
| Hindi script | the rules ask for Hindi in Devanagari and English in Latin letters | Sarvam's guide: Hindi in Latin letters lowers the voice quality |
| `STORE_LEADS`, `STORE_TRANSCRIPTS` | `0` | until the client answers the consent question, no lead, transcript or call summary is written here. Phone numbers still are (call, dial, callback and do-not-call records need them), and so is the time and reason of a booked callback. `WEBHOOK_URL`, if set, still gets the lead and summary |
| `SILENCE_MS_PHONE` | `500` | the phone path gives the caller more room than the page (300); 350 was measured and gave nothing but more cut-offs |
| `STREAM` content type | `audio/x-l16;rate=16000`, and the bridge follows whatever `mediaFormat` Plivo actually sends | Plivo honours wideband; the bridge stays correct if it falls back to mu-law |
| voice sockets | a warm spare socket per call | an interruption moves to an already-open socket instead of paying for a connection |
| caller-talking hold | `600 ms` | the agent does not start talking over a caller who has begun again; 1500 held replies for seconds |
| dead voice | the call ends with `voice_unavailable` | a voice provider outage must not leave a caller on a silent line |
| callback | `book_callback` is required when a caller asks, with a `callback_requested` row if it still fails | the request must never exist only as a sentence in a summary |
| `STT_KEYTERMS` | 26 domain words in `.env` | names, countries, courses and tests the recogniser should expect |
| `STT QUIET` | logged when audio arrives but the recogniser says nothing for 10 s | the failure that made a call look like it had stopped listening |
| logging | per turn: turn number, word and character counts, timings, outcome. No transcript text | the server claims to write no student data, so the log must not contain their words |
| goodbye | the call ends once a real closing turn has been spoken: the last sentence is a farewell, short, and not a question | a passing "bye" or a plain "shukriya" must not hang up on people, and a real goodbye must not leave the line open |
| signature without a token | refused and logged loudly | failing closed is right for a phone line we control |
| student database | `CRM_ENABLED=0`, design in `docs/crm-integration.md`, mock at `tools/mock-crm.js` | built, off, and inert until the client gives an endpoint and answers consent |

### The risk we accepted, on the record

There is no per-caller limit, by the owner's explicit instruction. The consequences, so nobody
discovers them by bill:

- One visitor can open all 25 concurrent calls on their own and hold them for the full 30 minutes
  each. Twenty-five calls are 750 minutes of speech in, model, and speech out, all billable.
- `DAILY_MINUTES` (1440) is the only ceiling after that. It stops new calls once the day's minutes
  are used, but it does not stop a single caller from spending a large part of a day's minutes.
- Every simulated call in development also spends real money at Sarvam and Anthropic. Testing
  against the live pipeline is not free; an evening of it once exhausted the Sarvam balance and
  left the number silent until it was topped up.

If that becomes a problem, the smallest fix is a per-network cap that is high enough never to
touch a real caller (the code still supports `PER_IP`), or a prepaid balance alert with the
provider. Neither is switched on today.

The prompt (`prompt.txt`) is client content and is not in this repository. What changed in it
tonight is recorded in `docs/knowledge-base-changes.md`.

### The warm build, and the one switch that reverts it

`FRIENDLY_TONE=1` in `.env` turns on the whole warm build, and `FRIENDLY_TONE=0` puts back the
strict build that ran before it. `warm.sh on` and `warm.sh off` do the edit and the restart:

- the prompt: `prompt.friendly.txt` instead of `prompt.strict.txt` (warmer framing, several ways
  to ask each of the four questions, a reaction before each question)
- the voice: `ishita_enhi_companion` at temperature 0.85 instead of `simran_enhi_customer` at 0.6
  (bulbul has no emotion parameter; temperature, pitch, pace and loudness are the levers it does
  expose, and the persona name carries the style)
- backchannels: cached "हाँ", "अच्छा" and "हम्म" clips of about half a second, synthesised once at
  startup and replayed from memory. One plays inside a pause of a caller who has been talking for
  more than 2.2 seconds, never over her own voice, at most once per caller turn. A filler clip
  plays 650 ms into a reply that has no audio yet, so the thinking gap is filled rather than added to.

Neither prompt is in this repository: both are client content. The strict prompt's copy on the
server is `~/call-bridge/prompt.strict.txt`, and the pre-switch snapshot of the running build is
in `~/snapshot-strict-20261230/` on the VPS.
