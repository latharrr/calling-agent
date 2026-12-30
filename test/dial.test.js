const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
process.env.ENV_FILE = '/nonexistent';
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'dial-'));
const { parseCsv, blocked, inHours } = require('../dial');
const { stats } = require('../stats');
const { signature } = require('../plivo');
const { callbackProblem } = require('../tools');
const store = require('../store');
const { world } = require('./fakes');
test.after(() => fs.rmSync(process.env.DATA_DIR, { recursive: true, force: true }));

test('CSV with quotes, commas, a BOM and Windows line ends', () => {
  assert.deepEqual(parseCsv('\uFEFFPhone,Name,consent\r\n98123 45678,"Rao, ""A""",yes\r\n\r\n'), [{ phone: '98123 45678', name: 'Rao, "A"', consent: 'yes' }]);
  assert.throws(() => parseCsv('a,b\n"x,y\n'));
});
test('phone numbers', () => {
  for (const p of ['9812345678', '09812345678', '+91 98123-45678', '919812345678']) assert.equal(store.phone(p), '919812345678');
  assert.equal(store.phone('+14155551234'), '14155551234');
  for (const p of ['', '12345', '+91 98123', 'abc']) assert.equal(store.phone(p), null);
});
test('who may be called, and when', () => {
  const lead = { phone: '919812345678', consent: 'yes' }, now = Date.parse('2026-01-02T06:00:00Z');
  const dial = (id, at) => ({ type: 'dial', id, phone: lead.phone, at }), end = (id, status) => ({ type: 'hangup', id, status });
  assert.equal(blocked(lead, [], now), null);
  assert.equal(blocked({ phone: null, consent: 'yes' }, []), 'not a phone number');
  assert.equal(blocked({ phone: lead.phone, consent: '' }, []), 'no consent');
  assert.equal(blocked(lead, [{ type: 'dnc', phone: lead.phone }]), 'asked not to be called');
  assert.equal(blocked(lead, [dial('a', '2026-01-01T06:00:00Z'), end('a', 'completed')], now), 'already reached');
  assert.equal(blocked(lead, [dial('a', '2026-01-01T06:00:00Z'), end('a', 'busy')], now), null);
  assert.equal(blocked(lead, [dial('a', '2026-01-01T06:00:00Z'), { type: 'call', direction: 'outbound', phone: lead.phone, callerTurns: 2 }], now), 'already reached');
  assert.match(blocked(lead, [dial('a', '2026-01-02T05:00:00Z'), end('a', 'busy')], now), /retry due/);
  assert.match(blocked(lead, ['a', 'b', 'c'].map(i => dial(i, '2026-01-01T06:00:00Z')), now), /tried 3/);
  assert.deepEqual(['T09:59', 'T10:00', 'T18:59', 'T19:00'].map(x => inHours('2026-01-01' + x)), [false, true, true, false]);
});
test('callback times', () => {
  const day = store.india(new Date(Date.now() + 86400000)).slice(0, 10);
  assert.equal(callbackProblem(day + 'T11:00'), null);
  for (const bad of ['tomorrow', day + 'T25:00', '2027-02-30T11:00', '2020-01-01T11:00', day + 'T21:00', '2099-01-01T11:00']) assert.ok(callbackProblem(bad), bad);
});
// Expected strings were checked against Plivo's own Node SDK.
test('Plivo signature', () => {
  const sign = s => require('crypto').createHmac('sha256', 'tok').update(s + '.n1').digest('base64');
  const body = new URLSearchParams({ CallUUID: 'u1', From: '91 98', To: '91', A: '' }), none = new URLSearchParams();
  assert.equal(signature('POST', 'https://x.in/plivo/answer', body, 'n1', 'tok'), sign('https://x.in/plivo/answer?ACallUUIDu1From91 98To91'));
  assert.equal(signature('POST', 'https://x.in/plivo/answer?d=9&b=a%20c', body, 'n1', 'tok'), sign('https://x.in/plivo/answer?b=a c&d=9.ACallUUIDu1From91 98To91'));
  assert.equal(signature('GET', 'https://x.in/plivo/answer?d=9', none, 'n1', 'tok'), sign('https://x.in/plivo/answer?d=9'));
  assert.equal(signature('POST', 'https://x.in/plivo/answer', none, 'n1', 'tok'), sign('https://x.in/plivo/answer'));
});
test('stats', () => {
  const at = '2026-01-02T00:00:00Z', usage = { input: 1, cached: 2, output: 3 };
  const call = (id, latencies, outcome) => ({ at, type: 'call', call: id, seconds: 30, callerTurns: latencies.length, interruptions: 1, latencies, usage, outcome });
  const s = stats([call('a', [900, 1100], 'qualified'), call('b', [], 'no_response'), { at, type: 'callback', call: 'a' }, { at, type: 'callback', call: 'old' }], 0);
  assert.deepEqual([s.calls, s.caller_spoke, s.callbacks_booked, s.minutes, s.reply_delay_ms.half_under], [2, 1, 1, 1, 1100]);
});
test('a list run calls each person once and waits for the result', async t => {
  const w = await world(t, { env: { PLIVO_AUTH_ID: 'id', PLIVO_FROM: '918000000000' } });
  const csv = path.join(w.dir, 'leads.csv');
  fs.writeFileSync(csv, 'phone,name,consent\n9812345678,Asha,yes\n+919812345678,Asha,yes\n9811111111,Ravi,no\n');
  const run = new Promise(r => execFile(process.execPath, [path.join(__dirname, '..', 'dial.js'), csv], { env: w.env }, (e, out, err) => r({ code: e ? e.code : 0, out: out + err })));
  while (!w.dials.length) await new Promise(r => setTimeout(r, 20));
  assert.equal(w.dials[0].to, '919812345678');
  await w.plivo(new URL(w.dials[0].hangup_url).pathname + new URL(w.dials[0].hangup_url).search, { CallStatus: 'no-answer' });
  const { code, out } = await run;
  assert.equal(code, 0, out); assert.equal(w.dials.length, 1);
  assert.match(out, /no-answer/); assert.match(out, /skipped: no consent/); assert.doesNotMatch(out, /9812345678/);
});
