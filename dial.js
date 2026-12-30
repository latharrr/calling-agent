// Place one outbound call through Plivo that lands on this bridge's phone path.
//
//   PLIVO_AUTH_ID=... PLIVO_AUTH_TOKEN=... PLIVO_FROM=918065585777 node dial.js +919812345678
//
// The call is answered by /plivo/answer, which returns the <Stream> XML, so the caller and the
// agent talk through exactly the same code path as an inbound call. DRY_RUN=1 prints the
// request instead of placing the call.
const AUTH_ID = process.env.PLIVO_AUTH_ID;
const TOKEN = process.env.PLIVO_AUTH_TOKEN;
const FROM = process.env.PLIVO_FROM;
const ANSWER_URL = process.env.ANSWER_URL || 'https://call.143.lat/plivo/answer';
const to = process.argv[2];

if (!AUTH_ID || !TOKEN || !FROM) { console.error('need PLIVO_AUTH_ID, PLIVO_AUTH_TOKEN, PLIVO_FROM'); process.exit(2); }
if (!to) { console.error('usage: node dial.js <destination in E.164>'); process.exit(2); }

const payload = { from: FROM, to, answer_url: ANSWER_URL, answer_method: 'POST' };
if (process.env.DRY_RUN === '1') { console.log(JSON.stringify({ url: 'https://api.plivo.com/v1/Account/<auth_id>/Call/', payload }, null, 2)); process.exit(0); }

fetch('https://api.plivo.com/v1/Account/' + encodeURIComponent(AUTH_ID) + '/Call/', {
  method: 'POST',
  headers: {
    Authorization: 'Basic ' + Buffer.from(AUTH_ID + ':' + TOKEN).toString('base64'),
    'Content-Type': 'application/json'
  },
  body: JSON.stringify(payload)
}).then(async r => {
  const body = await r.text();
  console.log(r.status, body);
  process.exit(r.ok ? 0 : 1);
}).catch(e => { console.error('dial failed', e.message); process.exit(1); });
