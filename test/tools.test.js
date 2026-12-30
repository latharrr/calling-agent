const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const { world, until, sleep, openingDone } = require('./fakes');

const india = ms => new Date(Date.now() + ms + 5.5 * 3600000).toISOString().slice(0, 16);
// Uses the tool on the first request and talks on the later ones.
const once = (...tools) => (b, n) => n === 1 ? { text: 'Sure, one moment.', tools } : { text: 'All done.' };
const results = w => w.requests[w.requests.length - 1].body.messages.flatMap(m => Array.isArray(m.content) ? m.content : []).filter(b => b.type === 'tool_result');

describe('tools', { concurrency: 4 }, () => {
  test('a lead and a callback are saved, summarised and sent to the webhook', async t => {
    const w = await world(t, { claude: once(['save_lead', { name: 'Asha', country: 'Germany', notes: 'nursing' }], ['book_callback', { time: india(86400000), reason: 'fees' }]), env: { WEBHOOK_SECRET: 'k' } });
    w.env.WEBHOOK_URL = w.env.ANTHROPIC_URL + '/hook'; w.child.kill(); await w.start();
    const c = await w.phone(); await openingDone(w, c);
    w.caller('I am Asha, nursing in Germany, call me tomorrow');
    await until(() => w.requests.length === 2, 'the second request');
    assert.deepEqual(results(w).map(r => r.is_error), [false, false]);
    assert.equal(w.events('lead')[0].phone, '919812345678'); assert.equal(w.events('callback')[0].phone, '919812345678');
    c.ws.close();
    const hook = await until(() => w.hooks[0], 'the webhook');
    assert.equal(hook.body.lead.name, 'Asha'); assert.equal(hook.body.notes.interest, 'warm'); assert.ok(hook.body.callback.time);
    assert.equal(hook.signature, 'sha256=' + crypto.createHmac('sha256', 'k').update(hook.raw).digest('hex'));
  });
  test('a callback in the past, or with no number to call, is refused', async t => {
    const w = await world(t, { claude: (b, n) => n === 1 ? { text: 'Sure.', tools: [['book_callback', { time: india(-3600000), reason: 'x' }], ['book_callback', { time: india(86400000), reason: 'x' }], ['book_callback', { time: india(86400000), reason: 'x', phone: '98123' }]] } : { text: 'Which number?' } });
    const c = await w.browser(); await openingDone(w, c);
    w.caller('call me later please');
    await until(() => w.requests.length === 2, 'the second request');
    assert.deepEqual(results(w).map(r => r.is_error), [true, true, true]); assert.equal(w.events('callback').length, 0);
    assert.ok(!w.requests[0].body.tools.some(x => /transfer|do_not_call/.test(x.name)));
  });
  test('do not call is saved and the call ends', async t => {
    const w = await world(t, { claude: once(['do_not_call', {}]) });
    const c = await w.phone(); await openingDone(w, c);
    w.caller('never call me again');
    await until(() => c.closed, 'the call to end');
    assert.equal(w.events('dnc')[0].phone, '919812345678'); assert.equal(w.events('call')[0].outcome, 'do_not_call');
  });
  test('the goodbye is heard before the line drops', async t => {
    const w = await world(t, { claude: () => ({ text: 'Goodbye and good luck.', tools: [['end_call', { outcome: 'qualified' }]] }) });
    const c = await w.phone(); await openingDone(w, c);
    w.caller('that is all thank you');
    await until(() => c.closed, 'the call to end');
    assert.equal(c.of('checkpoint').length, 2); assert.equal(w.requests.length, 1);
    assert.match((await w.plivo('/plivo/next/' + c.token)).text, /<Hangup\/>/);
  });
  test('a caller who speaks over the goodbye keeps the call', async t => {
    const w = await world(t, { bytesPerChar: 500, claude: (b, n) => n === 1 ? { text: 'Thank you so much for your time today, goodbye and good luck.', tools: [['end_call', { outcome: 'other' }]] } : { text: 'Of course.' } });
    const c = await w.phone(); await openingDone(w, c);
    w.caller('that is all thank you');
    const before = c.of('playAudio').length; await until(() => c.of('playAudio').length > before, 'the goodbye');
    w.caller('wait one more question');
    await until(() => w.requests.length === 2, 'the answer'); await sleep(2500);
    assert.equal(c.closed, null);
    const m = w.requests[1].body.messages, i = m.findIndex(x => Array.isArray(x.content) && x.content.some(b => b.type === 'tool_use'));
    assert.equal(m[i + 1].content[0].type, 'tool_result');
  });
  test('a transfer dials the person, and a missed transfer becomes a callback', async t => {
    const w = await world(t, { env: { HUMAN_NUMBER: '+919800000001', PLIVO_FROM: '918000000000' }, claude: once(['transfer_to_human', { reason: 'fees' }]) });
    const c = await w.phone(); await openingDone(w, c);
    w.caller('let me talk to a person');
    await until(() => c.closed, 'the stream to close');
    assert.match((await w.plivo('/plivo/next/' + c.token)).text, /<Dial .*callerId="918000000000".*<Number>919800000001</s);
    assert.match((await w.plivo('/plivo/transferred/' + c.token, { DialStatus: 'no-answer' })).text, /call you back/);
    assert.equal(w.events('callback')[0].phone, '919812345678');
  });
  test('an outbound call knows who it is calling', async t => {
    const w = await world(t);
    require('fs').appendFileSync(w.dir + '/events.jsonl', JSON.stringify({ at: new Date().toISOString(), type: 'dial', id: 'd1', phone: '919811111111', name: 'Ravi' }) + '\n');
    const c = await w.phone({ Direction: 'outbound', From: '918000000000', To: '919811111111' }, '/plivo/answer?d=d1'); await openingDone(w, c);
    w.caller('yes speaking who is this'); await until(() => w.requests.length, 'a reply');
    assert.match(JSON.stringify(w.requests[0].body.messages[0]), /You called them.*Ravi/);
    await w.plivo('/plivo/hangup?d=d1', { CallStatus: 'completed', Duration: '30' });
    assert.equal(w.events('hangup')[0].status, 'completed');
  });
  test('a restart still writes the record', async t => {
    const w = await world(t);
    await w.phone(); await sleep(200); w.child.kill('SIGTERM');
    await until(() => w.events('call').length, 'the record');
    assert.equal(w.events('call')[0].outcome, 'restart');
  });
});
