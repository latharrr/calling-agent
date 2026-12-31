// The server: the web page, the browser audio socket, and Plivo's webhooks and audio socket.
// The conversation itself is in call.js.
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');
const cfg = require('./config');
const store = require('./store');
const plivo = require('./plivo');
const crm = require('./crm');
const brain = require('./brain');
const { startCall } = require('./call');
const backchannel = require('./backchannel');

for (const k of ['SARVAM_KEY', 'ANTHROPIC_KEY']) if (!cfg[k]) { console.error('missing ' + k + ', see .env.example'); process.exit(1); }

const live = new Map();       // call id -> { ip, startedAt, talk }
const leases = new Map();     // browser session -> when it expires
const sessions = new Map();   // one-time stream token -> phone call
const PAGE = { '/': ['index.html', 'text/html; charset=utf-8'], '/index.html': ['index.html', 'text/html; charset=utf-8'], '/app.js': ['app.js', 'application/javascript'] };

const killed = () => fs.existsSync(cfg.KILL_FILE);
// nginx sets X-Real-IP itself. X-Forwarded-For starts with whatever the visitor sent.
const clientIp = req => req.headers['x-real-ip'] || req.socket.remoteAddress || 'unknown';
const sid = req => (/(?:^|;\s*)gc_sid=([a-f0-9]{36})(?:;|$)/.exec(req.headers.cookie || '') || [])[1];
const parse = req => { try { return new URL('http://x' + req.url); } catch (e) { return null; } };

// ---------- limits ----------
let day = '', secondsToday = 0;
function minutesToday() {
  const today = store.india().slice(0, 10);
  if (day !== today) {
    day = today;
    secondsToday = store.events().filter(e => e.type === 'call' && store.india(new Date(e.at)).startsWith(today)).reduce((n, e) => n + e.seconds, 0);
  }
  let running = 0;
  for (const c of live.values()) running += (Date.now() - c.startedAt) / 1000;
  return (secondsToday + running) / 60;
}
// Why a new call can't start, or null.
function refusal(ip) {
  if (killed()) return { code: 503, error: 'paused', message: 'This line is switched off right now.' };
  if (live.size >= cfg.MAX_LIVE) return { code: 503, error: 'busy', message: 'All lines are busy right now. Try again in a minute.' };
  if (minutesToday() >= cfg.DAILY_MINUTES) return { code: 503, error: 'daily_limit', message: 'This line has reached its limit for today. Please try again tomorrow.' };
  if (cfg.PER_IP > 0 && ip && [...live.values()].filter(c => c.ip === ip).length >= cfg.PER_IP) return { code: 429, error: 'too_many', message: 'Too many calls are open from your network. End one and try again.' };
  return null;
}

function begin(ip, options) {
  const id = crypto.randomBytes(12).toString('hex');
  const entry = { ip, startedAt: Date.now() };
  live.set(id, entry);
  entry.talk = startCall(Object.assign({ id, onClose: result => { live.delete(id); secondsToday += result.call.seconds; afterCall(result); } }, options));
  // Who is calling, fetched while the greeting plays. A late or failed lookup is simply not used.
  if (options.phone && crm.on()) {
    crm.lookup(options.phone).then(student => { if (student) entry.talk.setKnown(student); }).catch(() => {});
  }
  return entry.talk;
}

// ---------- after the call ----------
let stopping = false;
async function afterCall({ call, transcript, lead, callback }) {
  if (stopping) return;
  let notes = null;
  if (call.callerTurns) {
    try {
      notes = (await brain.summarise(transcript)).notes;
      store.record('summary', Object.assign({ call: call.call }, notes));
    } catch (e) { console.error('[' + call.call.slice(0, 8) + '] no summary:', e.message); }
  }
  // A lead the conversation produced but no tool saved: the summary already read the whole call,
  // so the fields it found become the lead. STORE_LEADS still decides whether it reaches the disk.
  if (!lead && notes) {
    const found = {};
    for (const k of ['course', 'country', 'intake', 'english_test']) {
      if (typeof notes[k] === 'string' && notes[k].trim()) found[k] = notes[k].trim();
    }
    if (Object.keys(found).length) {
      lead = Object.assign({ source: 'summary' }, found);
      store.record('lead', { call: call.call, phone: call.phone, lead });
      console.log('[' + call.call.slice(0, 8) + '] lead recovered from the summary: ' + Object.keys(found).join(', '));
    }
  }
  if (call.callback_asked && !callback && call.outcome !== 'do_not_call') {
    store.record('callback_requested', { call: call.call, phone: (lead && lead.phone) || call.phone });
    console.log('[' + call.call.slice(0, 8) + '] caller asked for a callback and none was booked; number recorded for the counsellor');
  }
  const payload = {
    event: 'call_ended', id: call.call, channel: call.channel, direction: call.direction, phone: (lead && lead.phone) || call.phone,
    started_at: call.startedAt, seconds: call.seconds, outcome: call.outcome, lead, callback, notes
  };
  // Their database first (it is the system of record), then the counsellor. Neither can fail a call.
  const saved = await crm.save(payload);
  if (saved && saved.ok === false) store.record('crm_write_failed', { call: call.call, problem: saved.problem });
  const told = await crm.notify(payload);
  if (told && told.ok === false) store.record('crm_notify_failed', { call: call.call, problem: told.problem });
  await notify(payload);
  await noteOwner(payload);
}

// The owner hears about every call on his own phone. The note is built from the conversation while
// it is in memory and is not stored with the transcript; until a channel is configured it waits in
// a single file that is overwritten by the next call.
const OWNER_OUTCOME = {
  qualified: 'lead ban gaya', callback_booked: 'callback book hua', not_interested: 'interest nahi tha',
  wrong_number: 'galat number', do_not_call: 'call na karne ko bola', caller_left: 'caller ne khud kaat diya',
  no_response: 'koi jawab nahi mila', time_limit: 'time limit', voice_unavailable: 'voice fail ho gayi',
  technical_problem: 'technical dikkat', agent_goodbye: 'normal goodbye', restart: 'deploy ke waqt band hui', other: 'samajh nahi aaya'
};
async function noteOwner(payload) {
  const n = payload.notes || {};
  const mins = Math.floor((payload.seconds || 0) / 60), secs = (payload.seconds || 0) % 60;
  const lines = [
    'GradGlobe call · ' + (payload.direction === 'outbound' ? 'outbound' : 'inbound') + ' · ' +
      (mins ? mins + 'm ' : '') + secs + 's · ' + (payload.phone || 'unknown number'),
    n.owner_note ? n.owner_note.trim() : (n.summary || 'Call ke baare mein kuch nahi mila.'),
    'Kaisi gayi: ' + (OWNER_OUTCOME[payload.outcome] || payload.outcome) +
      ' · callback: ' + (payload.callback && payload.callback.time ? payload.callback.time : 'nahi') +
      ' · interest: ' + (n.interest || 'unknown')
  ];
  const text = lines.join('\n').slice(0, 900);
  store.record('owner_note', { call: payload.id });   // that it happened, not what it said
  const to = (cfg.OWNER_SMS_TO || '').replace(/\D/g, '');
  if (to && cfg.PLIVO_FROM && cfg.PLIVO_AUTH_ID) {
    try {
      const r = await fetch(cfg.PLIVO_URL + '/v1/Account/' + cfg.PLIVO_AUTH_ID + '/Message/', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Basic ' + Buffer.from(cfg.PLIVO_AUTH_ID + ':' + cfg.PLIVO_AUTH_TOKEN).toString('base64') },
        body: JSON.stringify({ src: cfg.PLIVO_FROM, dst: to, text }),
        signal: AbortSignal.timeout(10000)
      });
      if (r.ok) { console.log('[' + payload.id.slice(0, 8) + '] owner note sent by SMS'); return; }
      console.error('[' + payload.id.slice(0, 8) + '] owner SMS failed: HTTP ' + r.status + ' ' + (await r.text()).slice(0, 120));
    } catch (e) { console.error('[' + payload.id.slice(0, 8) + '] owner SMS failed:', e.message); }
  }
  // A small ring of undelivered notes: the owner's channel is not wired yet, so the agent that
  // reports to him picks these up. Ten at most, oldest dropped.
  const file = path.join(cfg.DATA_DIR, 'notes.json');
  let queue = [];
  try { queue = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { queue = []; }
  if (!Array.isArray(queue)) queue = [];
  queue.push({ at: new Date().toISOString(), call: payload.id, to: to || null, text });
  fs.writeFileSync(file, JSON.stringify(queue.slice(-10), null, 1), { mode: 0o600 });
  console.log('[' + payload.id.slice(0, 8) + '] owner note ready (' + text.length + ' chars, ' + Math.min(queue.length, 10) + ' waiting)');
}
async function notify(payload) {
  if (!cfg.WEBHOOK_URL) return;
  const body = JSON.stringify(payload);
  const headers = { 'Content-Type': 'application/json' };
  if (cfg.WEBHOOK_SECRET) headers['X-Signature'] = 'sha256=' + crypto.createHmac('sha256', cfg.WEBHOOK_SECRET).update(body).digest('hex');
  let problem;
  for (const wait of [0, 2000, 10000]) {
    if (wait) await new Promise(r => setTimeout(r, wait));
    try {
      const r = await fetch(cfg.WEBHOOK_URL, { method: 'POST', headers, body, signal: AbortSignal.timeout(10000) });
      if (r.ok) return;
      problem = 'HTTP ' + r.status;
    } catch (e) { problem = e.message; }
  }
  console.error('[' + payload.id.slice(0, 8) + '] webhook failed:', problem);
  store.record('webhook_failed', { call: payload.id, problem });
}

// ---------- http ----------
function send(res, code, body, type = 'application/json') {
  res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store' });
  res.end(typeof body === 'string' ? body : JSON.stringify(body));
}
async function readBody(req) {
  let size = 0; const parts = [];
  for await (const c of req) { size += c.length; if (size > 65536) return null; parts.push(c); }
  return new URLSearchParams(Buffer.concat(parts).toString());
}

async function onRequest(req, res) {
  const url = parse(req);
  if (!url) return send(res, 400, { error: 'bad_request' });
  const p = url.pathname;
  if (req.method === 'GET' && PAGE[p]) {
    if (p !== '/app.js' && killed()) return send(res, 503, '<h1>Paused</h1><p>This page is switched off right now.</p>', 'text/html');
    return send(res, 200, fs.readFileSync(path.join(__dirname, 'public', PAGE[p][0]), 'utf8'), PAGE[p][1]);
  }
  if (req.method === 'GET' && p === '/api/health') {
    return send(res, 200, { ok: !killed(), live: live.size, phone: Boolean(cfg.PLIVO_AUTH_TOKEN), caps: { seconds: cfg.SESSION_MS / 1000, globalLive: cfg.MAX_LIVE } });
  }
  if (req.method === 'POST' && p === '/api/allow') {
    const no = refusal(clientIp(req));
    if (no) return send(res, no.code, { error: no.error, message: no.message });
    const id = sid(req) || crypto.randomBytes(18).toString('hex');
    res.setHeader('Set-Cookie', 'gc_sid=' + id + '; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=7200');
    leases.set(id, Date.now() + 600000);
    return send(res, 200, { ok: true, seconds: cfg.SESSION_MS / 1000 });
  }
  if ((req.method === 'GET' || req.method === 'POST') && p.startsWith('/plivo/')) return onPlivo(req, res, url);
  send(res, 404, { error: 'not_found' });
}

async function onPlivo(req, res, url) {
  const body = req.method === 'POST' ? await readBody(req) : new URLSearchParams();
  if (!body) return send(res, 413, { error: 'too_large' });
  if (!plivo.isFromPlivo(req, body)) { console.error('[plivo] refused: bad signature'); return send(res, 403, { error: 'bad_signature' }); }
  const field = k => body.get(k) || url.searchParams.get(k) || '';
  const answer = xml => send(res, 200, xml, 'application/xml');
  const [, , action, token] = url.pathname.split('/');
  const dialId = url.searchParams.get('d');

  if (action === 'answer') {
    const no = refusal();
    if (no) return answer(plivo.sayAndHangUp(no.message));
    const known = dialId && store.events().find(e => e.type === 'dial' && e.id === dialId);
    const direction = known || field('Direction') === 'outbound' ? 'outbound' : 'inbound';
    const key = crypto.randomBytes(24).toString('hex');
    sessions.set(key, { at: Date.now(), used: false, transfer: false, direction, known, phone: known ? known.phone : store.phone('+' + field(direction === 'outbound' ? 'To' : 'From').replace(/\D/g, '')) });
    return answer(plivo.streamXml(key));
  }
  if (action === 'hangup') {
    if (dialId) store.record('hangup', { id: dialId, status: field('CallStatus'), cause: field('HangupCauseName') || field('HangupCause'), seconds: Number(field('Duration')) || 0 });
    return answer(plivo.HANGUP);
  }
  const session = sessions.get(token);
  if (action === 'next') return answer(session && session.transfer ? plivo.transferXml(token) : plivo.HANGUP);
  if (action === 'transferred') {
    if (field('DialStatus') === 'completed') return answer(plivo.HANGUP);
    const missed = { call: (session && session.call) || token, phone: session && session.phone, time: null, reason: 'Asked for a person, transfer not answered' };
    store.record('callback', missed);
    notify({ event: 'transfer_missed', id: missed.call, phone: missed.phone, reason: missed.reason });
    return answer(plivo.sayAndHangUp('Sorry, nobody is free right now. A counsellor will call you back. Goodbye.'));
  }
  send(res, 404, { error: 'not_found' });
}

const server = http.createServer((req, res) => onRequest(req, res).catch(e => {
  console.error('request failed', e.message);
  if (!res.headersSent) send(res, 500, { error: 'server' }); else res.end();
}));

// ---------- audio sockets ----------
const wss = new WebSocketServer({ server, maxPayload: 262144 });
wss.on('connection', (sock, req) => {
  sock.on('error', () => sock.close());
  const url = parse(req);
  if (url && url.pathname === '/voice') return onBrowser(sock, req, url);
  if (url && url.pathname.startsWith('/plivo/stream/')) return onPhone(sock, url.pathname.split('/')[3]);
  sock.close(1008, 'bad_path');
});
const sender = sock => m => { if (sock.readyState === 1) sock.send(JSON.stringify(m)); };

function onBrowser(sock, req, url) {
  const tell = sender(sock), ip = clientIp(req), id = sid(req);
  // A lease starts one call, so one visitor can't open lines without asking first.
  const allowed = id && leases.get(id) > Date.now();
  leases.delete(id);
  const no = allowed ? refusal(ip) : { error: 'not_allowed', message: 'Refresh the page and try again.' };
  if (no) { tell({ type: 'end', reason: no.error, message: no.message }); return sock.close(1008, no.error); }

  const web = url.searchParams.get('fmt') === 'web';
  const talk = begin(ip, {
    isPhone: false, phone: null, direction: 'web', known: null,
    stt: web ? { encoding: 'linear16', sampleRate: 16000 } : { encoding: 'mulaw', sampleRate: 8000 },
    line: {
      tell, clear() {},
      audio: (audio, turn) => tell({ type: 'audio', turn, audio }),
      mark: turn => tell({ type: 'mark', turn }),
      end(reason) { tell({ type: 'end', reason, message: reason === 'time_limit' ? 'This call reached the time limit.' : '' }); sock.close(1000); }
    }
  });
  sock.on('message', (data, isBinary) => {
    if (isBinary) return talk.audio(data);
    let m; try { m = JSON.parse(data.toString()); } catch (e) { return; }
    if (m && m.type === 'played') talk.marked(m.turn);
    if (m && m.type === 'end') talk.hangUp('caller_left');
  });
  sock.on('close', () => talk.hangUp('caller_left'));
}

function onPhone(sock, token) {
  const session = sessions.get(token);
  if (!session || session.used || Date.now() - session.at > 60000 || refusal()) return sock.close(1008, 'not_allowed');
  session.used = true;
  const tell = sender(sock);
  let talk = null, streamId = null;
  // Without a start event there is no call, only a socket holding a line.
  const waiting = setTimeout(() => sock.close(1008, 'no_start'), 10000);
  sock.on('message', raw => {
    let m; try { m = JSON.parse(raw.toString()); } catch (e) { return; }
    if (!m) return;
    if (m.event === 'start' && !talk) {
      clearTimeout(waiting);
      if (refusal()) return sock.close(1008, 'busy');
      streamId = m.start && m.start.streamId;
      // Plivo tells us the format it settled on; follow it rather than assuming mu-law.
      const mf = (m.start && m.start.mediaFormat) || {};
      const wide = /l16/i.test(mf.encoding || '') || Number(mf.sampleRate) === 16000;
      console.log('[plivo] media format', JSON.stringify(mf), wide ? 'wideband' : 'narrowband');
      talk = begin(null, {
        isPhone: true, phone: session.phone, direction: session.direction, known: session.known,
        stt: wide ? { encoding: 'linear16', sampleRate: 16000 } : { encoding: 'mulaw', sampleRate: 8000 },
        line: {
          tell() {},
          audio: payload => tell({ event: 'playAudio', media: { contentType: 'audio/x-mulaw', sampleRate: 8000, payload } }),
          clear: () => tell({ event: 'clearAudio', streamId }),
          mark: turn => tell({ event: 'checkpoint', streamId, name: String(turn) }),
          // Closing the stream makes Plivo fetch /plivo/next, which transfers or hangs up.
          end(reason, transfer) { session.transfer = transfer; sock.close(1000); }
        }
      });
      session.call = talk.id;
    } else if (!talk) return;
    else if (m.event === 'media' && m.media && m.media.payload) talk.audio(Buffer.from(m.media.payload, 'base64'));
    else if (m.event === 'playedStream') talk.marked(Number(m.name));
    else if (m.event === 'stop') talk.hangUp('caller_left');
  });
  sock.on('close', () => { clearTimeout(waiting); if (talk) talk.hangUp('caller_left'); });
}

// ---------- housekeeping ----------
setInterval(() => {
  const now = Date.now();
  for (const [k, at] of leases) if (at < now) leases.delete(k);
  for (const [k, s] of sessions) if (now - s.at > (s.used ? 6 * 3600000 : 120000)) sessions.delete(k);
}, 15000).unref();
store.purgeOldCalls();
setInterval(store.purgeOldCalls, 86400000).unref();

function stop() {
  stopping = true;
  for (const c of [...live.values()]) c.talk.hangUp('restart');
  process.exit(0);
}
process.on('SIGTERM', stop);
process.on('SIGINT', stop);

backchannel.build(console.log);

server.listen(cfg.PORT, '127.0.0.1', () => {
  console.log('gradglobe bridge on 127.0.0.1:' + server.address().port);
  console.log('voice: ' + cfg.TTS_MODEL + ' / ' + cfg.TTS_SPEAKER + ' temperature ' + cfg.TTS_TEMPERATURE +
    ' | backchannels ' + (cfg.BACKCHANNEL ? 'on' : 'off'));
  if (!cfg.PLIVO_AUTH_TOKEN) console.log('phone calls are off: PLIVO_AUTH_TOKEN is not set');
});
