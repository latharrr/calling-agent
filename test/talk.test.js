const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const { world, until, sleep, openingDone } = require('./fakes');

const LONG = 'word word word word word word word. '.repeat(8).trim();
const says = m => typeof m.content === 'string' ? m.content : m.content.map(b => b.text || '').join('');
const lastBody = w => w.requests[w.requests.length - 1].body;

describe('conversation', { concurrency: 4 }, () => {
  test('interrupting stops the model, the voice and the old audio', async t => {
    const w = await world(t, { bytesPerChar: 500, claude: (b, n) => n === 1 ? { text: LONG, pace: 30 } : { text: 'New answer now.' } });
    const c = await w.phone(); await openingDone(w, c);
    w.caller('tell me about canada please');
    const before = c.of('playAudio').length;
    await until(() => c.of('playAudio').length > before + 2, 'the reply');
    w.hear('vad.speech_start'); w.hear('transcript.partial', 'wait what about');
    await until(() => c.of('clearAudio').length, 'the interruption');
    const at = c.got.findIndex(m => m.event === 'clearAudio');
    await sleep(500);
    assert.equal(c.got.slice(at).filter(m => m.event === 'playAudio').length, 0, 'old audio after the interruption');
    assert.equal(w.requests[0].aborted, true);
    w.hear('vad.speech_end'); w.hear('transcript.final', 'wait what about germany');
    await until(() => w.requests.length === 2, 'the new reply');
    const heard = says(lastBody(w).messages.find((m, i) => i > 1 && m.role === 'assistant'));
    assert.ok(heard.length > 0 && heard.length < LONG.length / 2, 'history holds what was heard, got ' + heard.length);
  });
  test('a nod or background noise does not interrupt', async t => {
    const w = await world(t, { bytesPerChar: 500, claude: () => ({ text: LONG }) });
    const c = await w.phone(); await openingDone(w, c);
    w.caller('tell me about canada please');
    const before = c.of('playAudio').length;
    await until(() => c.of('playAudio').length > before, 'the reply');
    w.hear('vad.speech_start'); w.hear('vad.speech_end');
    w.hear('transcript.partial', 'haan ji'); w.hear('transcript.final', 'haan ji');
    await sleep(300);
    assert.equal(c.of('clearAudio').length, 0);
    assert.equal(w.requests.length, 1);
  });
  test('the agent does not answer its own echo', async t => {
    const w = await world(t, { bytesPerChar: 500, claude: () => ({ text: 'Canada has two main intakes and many public universities to choose from.' }) });
    const c = await w.phone(); await openingDone(w, c);
    w.caller('tell me about canada please');
    const before = c.of('playAudio').length;
    await until(() => c.of('playAudio').length > before, 'the reply');
    w.hear('transcript.partial', 'two main intakes'); w.hear('transcript.final', 'has two main intakes and many public');
    await sleep(300);
    assert.equal(w.requests.length, 1); assert.equal(c.of('clearAudio').length, 0);
  });
  test('"haan" after a question is an answer', async t => {
    const w = await world(t);
    const c = await w.phone(); await openingDone(w, c);
    w.caller('haan ji');
    await until(() => w.requests.length, 'a reply');
  });
  test('someone who goes on after a short pause gets one answer to all of it', async t => {
    const w = await world(t, { claude: () => ({ text: 'Sure.', wait: 400 }) });
    const c = await w.phone(); await openingDone(w, c);
    w.caller('I want to study'); await sleep(150); w.caller('nursing in Germany');
    await until(() => w.requests.length === 2, 'the second request');
    await sleep(600);
    assert.equal(w.requests.length, 2); assert.equal(w.requests[0].aborted, true);
    assert.deepEqual(lastBody(w).messages.slice(-2).map(says), ['I want to study', 'nursing in Germany']);
  });
  test('the opening is always heard in full, and early words are answered after it', async t => {
    const w = await world(t, { env: { OPENING: 'This is an AI assistant and we keep a record.' }, bytesPerChar: 300 });
    const c = await w.phone();
    await until(() => c.of('playAudio').length, 'the opening');
    w.hear('transcript.partial', 'who is this'); w.caller('who is this calling');
    await sleep(300);
    assert.equal(c.of('clearAudio').length, 0); assert.equal(w.requests.length, 0);
    await until(() => w.requests.length === 1, 'the answer');
  });
  test('a caller who talks for a long time is not asked if they are there', async t => {
    const w = await world(t, { env: { IDLE_MS: '1200', REPROMPT: 'Still there?' } });
    const c = await w.phone(); await openingDone(w, c);
    w.hear('vad.speech_start');
    for (let i = 0; i < 12; i++) { w.hear('transcript.partial', 'so what I was thinking ' + i); await sleep(250); }
    assert.ok(!w.tts.flatMap(s => s.said).join('').includes('Still there?'));
  });
  test('a silent line is prompted twice, then ended', async t => {
    const w = await world(t, { env: { IDLE_MS: '400', PROMPT_GAP_MS: '400', REPROMPT: 'Still there?' } });
    const c = await w.phone();
    await until(() => c.closed, 'the call to end', 20000);
    assert.equal(w.tts.flatMap(s => s.said).join('').split('Still there?').length - 1, 2);
    assert.equal(w.events('call')[0].outcome, 'no_response');
  });
  test('the silence prompt matches the caller\'s language and keeps its distance', async t => {
    const w = await world(t, { env: { IDLE_MS: '400', PROMPT_GAP_MS: '60000', REPROMPT: 'Still there?', REPROMPT_HINGLISH: 'Aap wahan hain?' } });
    const c = await w.phone(); await openingDone(w, c);
    w.caller('mujhe Germany jana hai');
    const spoken = () => w.tts.flatMap(s => s.said).join('');
    await until(() => spoken().includes('Aap wahan hain?'), 'the prompt');
    await sleep(3000);
    assert.equal(spoken().split('Aap wahan hain?').length, 2, 'a second prompt came too soon'); assert.ok(!spoken().includes('Still there?'));
  });
  test('the phone waits longer than the browser for the end of a turn', async t => {
    const w = await world(t);
    await w.phone(); await w.browser(); await until(() => w.stt.length === 2, 'both calls');
    assert.deepEqual(w.stt.map(s => s.query.get('silence_duration_ms')), ['500', '300']);
  });
  test('a recogniser that goes quiet while audio arrives is logged', async t => {
    const w = await world(t, { env: { IDLE_MS: '60000' } });
    const c = await w.phone(); await openingDone(w, c);
    const feed = setInterval(() => c.ws.send(JSON.stringify({ event: 'media', media: { payload: Buffer.alloc(160).toString('base64') } })), 200);
    t.after(() => clearInterval(feed));
    await until(() => /STT QUIET/.test(w.log), 'the warning', 14000);
  });
  test('a model that fails or hangs gets a spoken apology, and the call goes on', async t => {
    const w = await world(t, { env: { LLM_TIMEOUT_MS: '500' }, claude: (b, n) => n === 1 ? { status: 400 } : n === 2 ? { wait: 60000 } : { text: 'Back again.' } });
    const c = await w.phone(); await openingDone(w, c);
    const spoken = () => w.tts.flatMap(s => s.said).join('');
    w.caller('first question here'); await until(() => spoken().includes('say it again'), 'the apology');
    await until(() => c.of('checkpoint').length === 2, 'it to finish'); await sleep(60);
    w.caller('second question here'); await until(() => spoken().split('say it again').length === 3, 'the second apology');
    await until(() => c.of('checkpoint').length === 3, 'it to finish'); await sleep(60);
    w.caller('third question here'); await until(() => spoken().includes('Back again'), 'the answer');
  });
  test('speech recognition reconnects and keeps the audio', async t => {
    const w = await world(t);
    const c = await w.phone(); await openingDone(w, c);
    w.stt[0].terminate(); await sleep(50);
    c.ws.send(JSON.stringify({ event: 'media', media: { payload: Buffer.alloc(160).toString('base64') } }));
    await until(() => w.stt.length === 2 && w.stt[1].bytes === 160, 'the audio on a new connection');
    w.caller('are you there now'); await until(() => w.requests.length, 'a reply');
  });
  test('a rejected key ends the call politely instead of leaving silence', async t => {
    const w = await world(t);
    const c = await w.phone(); await openingDone(w, c);
    w.stt[0].send('{"event":"error","code":"invalid_subscription_key","is_fatal":true}'); w.stt[0].close(1003);
    await until(() => c.closed, 'the call to end');
    assert.equal(w.events('call')[0].outcome, 'technical_problem'); assert.equal(w.stt.length, 1);
  });
  test('a voice that makes no sound is tried again on a new connection', async t => {
    const w = await world(t);
    const c = await w.phone(); await openingDone(w, c);
    w.mute = true; w.caller('hello can you hear me');
    await until(() => w.requests.length, 'a reply'); await sleep(300); w.mute = false;
    const before = c.of('playAudio').length;
    await until(() => c.of('playAudio').length > before, 'the voice', 9000);
  });
  test('each request keeps thinking off and the earlier messages unchanged', async t => {
    const w = await world(t, { claude: () => ({ text: 'Which country do you like?' }) });
    const c = await w.phone(); await openingDone(w, c);
    w.caller('I want to study abroad'); await until(() => c.of('checkpoint').length === 2, 'reply one'); await sleep(60);
    w.caller('maybe to Germany'); await until(() => w.requests.length === 2, 'reply two');
    const [a, b] = w.requests.map(r => r.body);
    assert.deepEqual(a.thinking, { type: 'disabled' }); assert.equal(a.messages[0].role, 'user');
    assert.deepEqual([a.system, a.tools], [b.system, b.tools]);
    assert.deepEqual(a.messages.map(says), b.messages.slice(0, a.messages.length).map(says));
    assert.equal(w.stt[0].query.get('stream_type'), 'fast');
  });
  test('every word of a long reply is spoken', async t => {
    const long = 'Canada is a good fit for your profile and most students take a two year course. The tuition is between fifteen and twenty five lakh a year. You will also need an IELTS score of six point five. I have booked your callback for tomorrow at four in the evening with our counsellor.';
    const w = await world(t, { claude: () => ({ text: long }) });
    const c = await w.phone(); await openingDone(w, c);
    const said = () => w.tts.flatMap(s => s.said).join('');
    w.caller('tell me about canada please');
    await until(() => said().includes('our counsellor.'), 'the end of the reply');
    assert.ok(said().includes(long), said());
  });
  test('a thank-you keeps the line open and a goodbye closes it', async t => {
    const w = await world(t, { claude: (b, n) => ({ text: n === 1 ? 'Shukriya Rahul.' : 'Okay Rahul, bye!' }) });
    const c = await w.phone(); await openingDone(w, c);
    w.caller('my name is rahul');
    await until(() => w.requests.length === 1, 'the thank-you'); await sleep(1500);
    assert.equal(w.events('call').length, 0, 'hung up on a thank-you');
    w.caller('that is all from my side');
    await until(() => w.events('call').length, 'the hangup');
    assert.equal(w.events('call')[0].outcome, 'agent_goodbye');
  });
  test('after a silence the last question is asked again', async t => {
    const w = await world(t, { env: { IDLE_MS: '400', PROMPT_GAP_MS: '60000', REPROMPT: 'Take your time.', OPENING: 'Hi, I am an AI assistant. Which country would you like to study in?' } });
    const c = await w.phone(); await openingDone(w, c);
    await until(() => w.tts.flatMap(s => s.said).join('').includes('Take your time. Which country would you like to study in?'), 'the question again');
  });
});
