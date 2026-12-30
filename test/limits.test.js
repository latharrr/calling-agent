const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const net = require('net');
const { world, until, sleep, openingDone } = require('./fakes');

describe('limits and safety', { concurrency: 4 }, () => {
  test('a malformed address does not stop the server', async t => {
    const w = await world(t);
    for (const line of ['GET // HTTP/1.1', 'GET http://[ HTTP/1.1', 'OPTIONS * HTTP/1.1']) {
      await new Promise(r => { const s = net.connect(w.port, '127.0.0.1', () => s.write(line + '\r\nHost: x\r\nConnection: close\r\n\r\n')); s.on('data', () => {}); s.on('close', r); s.on('error', r); });
    }
    assert.equal(await w.live(), 0);
  });
  test('one permission starts one call', async t => {
    const w = await world(t);
    const { cookie } = await w.allow();
    const all = Array.from({ length: 5 }, () => w.socket(w.url + '/voice?fmt=web', { cookie }));
    await until(() => all.filter(c => c.closed).length === 4, 'four refusals');
    assert.equal(await w.live(), 1);
  });
  test('the line cap holds for both paths together', async t => {
    const w = await world(t, { env: { MAX_LIVE: '2', PER_IP: '9' } });
    const first = await w.allow(), late = await w.allow();
    w.socket(w.url + '/voice?fmt=web', { cookie: first.cookie });
    await w.phone();
    await until(() => w.stt.length === 2, 'two calls');
    const third = w.socket(w.url + '/voice?fmt=web', { cookie: late.cookie });
    await until(() => third.closed, 'the third call to be refused');
    assert.equal((await w.allow()).status, 503);
    assert.match((await w.plivo('/plivo/answer', { From: '919812345678' })).text, /busy.*<Hangup\/>/s);
    assert.equal(await w.live(), 2);
  });
  test('calls per network are capped, whatever X-Forwarded-For says', async t => {
    const w = await world(t, { env: { PER_IP: '1' } });
    await w.browser(); await until(() => w.stt.length, 'a call');
    assert.equal((await w.allow({ 'x-forwarded-for': '9.9.9.9' })).status, 429);
  });
  test('the daily minutes cap survives a restart', async t => {
    const w = await world(t, { env: { DAILY_MINUTES: '1' } });
    fs.appendFileSync(w.dir + '/events.jsonl', JSON.stringify({ at: new Date().toISOString(), type: 'call', seconds: 61 }) + '\n');
    w.child.kill(); await w.start();
    assert.equal((await w.allow()).status, 503);
  });
  test('the kill file stops new calls on both paths', async t => {
    const w = await world(t);
    fs.writeFileSync(w.dir + '/KILL', '');
    assert.equal((await w.allow()).status, 503);
    assert.doesNotMatch((await w.plivo('/plivo/answer', {})).text, /<Stream/);
  });
  test('Plivo routes refuse a wrong signature, and a stream token works once', async t => {
    const w = await world(t);
    assert.equal((await w.plivo('/plivo/answer', { a: '1' }, 'wrong')).status, 403);
    assert.equal((await fetch(w.url + '/plivo/answer', { method: 'POST' })).status, 403);
    const c = await w.phone();
    for (const token of ['guess', c.token, '']) {
      const s = w.socket(w.url + '/plivo/stream/' + token);
      await until(() => s.closed, 'the refusal');
      assert.equal(s.closed, 1008);
    }
    assert.equal(w.stt.length, 1);
  });
  test('a call ends at the time limit', async t => {
    const w = await world(t, { env: { SESSION_MS: '2500' } });
    const c = await w.phone();
    await until(() => c.closed, 'the call to end');
    assert.equal(w.events('call')[0].outcome, 'time_limit');
  });
  test('phone numbers and words stay out of the log; records are private', async t => {
    const w = await world(t);
    const c = await w.phone(); await openingDone(w, c);
    w.caller('my secret budget is nine lakh');
    await until(() => w.requests.length, 'a reply'); await sleep(200);
    c.ws.close(); await until(() => w.events('call').length, 'the record');
    assert.doesNotMatch(w.log, /9812345678|secret/);
    const file = w.dir + '/calls/' + w.events('call')[0].call + '.json';
    assert.match(fs.readFileSync(file, 'utf8'), /secret budget/);
    assert.equal(fs.statSync(file).mode & 0o77, 0);
  });
  test('with storage off, what a caller says is not on disk, but their callback request is', async t => {
    const w = await world(t, { env: { STORE_LEADS: '0', STORE_TRANSCRIPTS: '0' } });
    const c = await w.phone(); await openingDone(w, c);
    w.caller('please call me back, my secret budget is nine lakh');
    await until(() => w.requests.length, 'a reply'); await sleep(200);
    c.ws.close(); await until(() => w.events('callback_requested').length, 'the callback request');
    assert.equal(w.events('callback_requested')[0].phone, '919812345678');
    assert.equal(w.events('summary').length, 0);
    assert.doesNotMatch(fs.readFileSync(w.dir + '/events.jsonl', 'utf8'), /secret/);
    assert.deepEqual(fs.readdirSync(w.dir + '/calls'), []);
  });
  test('someone who asked for no more calls does not get a callback request', async t => {
    const w = await world(t, { claude: (b, n) => n === 1 ? { text: 'Sure.', tools: [['do_not_call', {}]] } : { text: 'Goodbye.' } });
    const c = await w.phone(); await openingDone(w, c);
    w.caller('never call me back');
    await until(() => w.hooks.length || w.events('summary').length, 'the end of the call'); await sleep(200);
    assert.equal(w.events('call')[0].outcome, 'do_not_call');
    assert.equal(w.events('callback_requested').length, 0);
  });
});
