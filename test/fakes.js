// Stand-ins for Sarvam, Claude, Plivo's API and the webhook, plus the real bridge running against them.
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { WebSocketServer, WebSocket } = require('ws');
const { signature } = require('../plivo');

const sleep = ms => new Promise(r => setTimeout(r, ms));
async function until(check, what, ms = 8000) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(15)) { const v = check(); if (v) return v; }
  throw new Error('timed out waiting for ' + what);
}

async function world(t, { env = {}, claude = () => ({ text: 'Okay.' }), bytesPerChar = 80 } = {}) {
  const w = { requests: [], hooks: [], dials: [], stt: [], tts: [], mute: false, log: '' };

  const api = http.createServer(async (req, res) => {
    let raw = ''; for await (const c of req) raw += c;
    if (req.url.startsWith('/hook')) { w.hooks.push({ body: JSON.parse(raw), raw, signature: req.headers['x-signature'] }); return res.end('ok'); }
    if (req.url.startsWith('/v1/Account')) { w.dials.push(JSON.parse(raw)); res.statusCode = w.dialStatus || 201; return res.end('{}'); }
    const body = JSON.parse(raw);
    if (!body.stream) {
      const text = JSON.stringify({ summary: 'S', interest: 'warm', next_step: 'Call back' });
      res.setHeader('content-type', 'application/json');
      return res.end(JSON.stringify({ id: 'm', type: 'message', role: 'assistant', model: 'x', content: [{ type: 'text', text }], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } }));
    }
    const seen = { body, aborted: false };
    w.requests.push(seen);
    res.on('close', () => { if (!res.writableEnded) seen.aborted = true; });
    const a = claude(body, w.requests.length);
    if (a.status) { res.statusCode = a.status; res.setHeader('content-type', 'application/json'); return res.end('{"type":"error","error":{"type":"api_error","message":"x"}}'); }
    if (a.wait) await new Promise(r => setTimeout(r, a.wait).unref());   // must not hold the test process open
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const ev = (type, d) => res.write('event: ' + type + '\ndata: ' + JSON.stringify(Object.assign({ type }, d)) + '\n\n');
    ev('message_start', { message: { id: 'm', type: 'message', role: 'assistant', model: 'x', content: [], stop_reason: null, usage: { input_tokens: 10, output_tokens: 1 } } });
    let index = 0;
    if (a.text) {
      ev('content_block_start', { index, content_block: { type: 'text', text: '' } });
      for (const word of a.text.match(/\S+\s*/g)) { ev('content_block_delta', { index, delta: { type: 'text_delta', text: word } }); if (a.pace) await sleep(a.pace); }
      ev('content_block_stop', { index: index++ });
    }
    for (const [name, input] of a.tools || []) {
      ev('content_block_start', { index, content_block: { type: 'tool_use', id: 'tu' + w.requests.length + index, name, input: {} } });
      ev('content_block_delta', { index, delta: { type: 'input_json_delta', partial_json: JSON.stringify(input) } });
      ev('content_block_stop', { index: index++ });
    }
    ev('message_delta', { delta: { stop_reason: a.stop || (a.tools ? 'tool_use' : 'end_turn') }, usage: { output_tokens: 5 } });
    ev('message_stop', {}); res.end();
  });
  const sarvam = new WebSocketServer({ server: api });
  sarvam.on('connection', (ws, req) => {
    if (req.url.includes('speech-to-text')) { ws.query = new URL(req.url, 'http://x').searchParams; ws.bytes = 0; ws.on('message', d => { ws.bytes += d.length; }); w.stt.push(ws); return ws.send('{"event":"session.begin"}'); }
    const s = { ws, said: [] }; w.tts.push(s);
    ws.on('message', d => {
      const m = JSON.parse(d);
      if (m.type !== 'text') return;
      s.said.push(m.data.text);
      if (!w.mute) setTimeout(() => ws.readyState === 1 && ws.send(JSON.stringify({ type: 'audio', data: { audio: Buffer.from(m.data.text.repeat(bytesPerChar)).toString('base64') } })), 20);
    });
  });
  await new Promise(r => api.listen(0, '127.0.0.1', r));
  const base = '127.0.0.1:' + api.address().port;

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'calls-'));
  w.dir = dir;
  w.env = Object.assign({
    PATH: process.env.PATH, ENV_FILE: '/nonexistent', SARVAM_KEY: 's', ANTHROPIC_KEY: 'a', SARVAM_URL: 'ws://' + base, ANTHROPIC_URL: 'http://' + base, PLIVO_URL: 'http://' + base,
    PORT: '0', DATA_DIR: dir, KILL_FILE: path.join(dir, 'KILL'), PUBLIC_URL: 'https://x.test', OPENING: 'Hello there.', PLIVO_AUTH_TOKEN: 'tok', CALL_HOURS: '0-24'
  }, env);
  w.start = async () => {
    w.child = spawn(process.execPath, [path.join(__dirname, '..', 'bridge.js')], { env: w.env });
    let out = ''; const add = d => { out += d; w.log += d; };
    w.child.stdout.on('data', add); w.child.stderr.on('data', add);
    w.port = (await until(() => /127\.0\.0\.1:(\d+)/.exec(out), 'the bridge to start: ' + out))[1];
    w.url = 'http://127.0.0.1:' + w.port;
  };
  w.events = type => { const f = path.join(dir, 'events.jsonl'); return fs.existsSync(f) ? fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)).filter(e => !type || e.type === type) : []; };
  w.hear = (event, text) => w.stt[w.stt.length - 1].send(JSON.stringify(Object.assign({ event }, text ? { text } : {})));
  w.caller = text => { w.hear('vad.speech_start'); w.hear('vad.speech_end'); w.hear('transcript.final', text); };
  w.live = async () => (await (await fetch(w.url + '/api/health')).json()).live;

  const socket = (url, headers) => {
    const ws = new WebSocket(url.replace('http', 'ws'), { headers });
    const c = { ws, got: [], closed: null, of: type => c.got.filter(m => (m.type || m.event) === type) };
    ws.on('message', d => c.got.push(JSON.parse(d)));
    ws.on('close', code => { c.closed = code; });
    ws.on('error', () => {});
    return c;
  };
  w.socket = socket;
  w.allow = async (headers = {}) => { const r = await fetch(w.url + '/api/allow', { method: 'POST', headers }); return { status: r.status, cookie: (r.headers.get('set-cookie') || '').split(';')[0] }; };
  // Plays instantly, as if the caller heard everything the moment it was marked.
  w.browser = async () => { const { cookie } = await w.allow(); const c = socket(w.url + '/voice?fmt=web', { cookie }); c.ws.on('message', d => { const m = JSON.parse(d); if (m.type === 'mark') c.ws.send(JSON.stringify({ type: 'played', turn: m.turn })); }); return c; };
  w.plivo = async (p, params = {}, token = 'tok') => {
    const body = new URLSearchParams(params);
    const r = await fetch(w.url + p, { method: 'POST', body, headers: { 'x-plivo-signature-v3-nonce': 'n', 'x-plivo-signature-v3': signature('POST', 'https://x.test' + p, body, 'n', token) } });
    return { status: r.status, text: await r.text() };
  };
  w.phone = async (params = {}, p = '/plivo/answer') => {
    const { text } = await w.plivo(p, Object.assign({ CallUUID: 'u', From: '919812345678', To: '918000000000', Direction: 'inbound' }, params));
    const token = /plivo\/stream\/(\w+)/.exec(text)[1];
    const c = socket(w.url + '/plivo/stream/' + token);
    c.token = token;
    c.ws.on('open', () => c.ws.send(JSON.stringify({ event: 'start', start: { streamId: 's1', callId: 'u' } })));
    c.ws.on('message', d => { const m = JSON.parse(d); if (m.event === 'checkpoint') c.ws.send(JSON.stringify({ event: 'playedStream', name: m.name })); });
    await until(() => w.stt.length, 'speech recognition');
    return c;
  };
  t.after(() => { if (w.child) w.child.kill('SIGKILL'); sarvam.clients.forEach(c => c.terminate()); api.closeAllConnections(); api.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  await w.start();
  return w;
}
// Waits until the opening line has finished, so the caller's words count as an answer.
const openingDone = (w, c) => until(() => c.of('mark').length || c.of('checkpoint').length, 'the opening to finish').then(() => sleep(60));
module.exports = { world, until, sleep, openingDone };
