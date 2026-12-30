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
