// GradGlobe voice bridge: Sarvam streaming STT -> Claude -> Sarvam TTS
// Serves the public page and enforces the same caps as the Fish version.
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');

const envPath = path.join(__dirname, '.env');
if (fs.existsSync(envPath)) {
  fs.readFileSync(envPath, 'utf8').split('\n').forEach(l => {
    const m = l.match(/^([A-Z_0-9]+)=(.*)$/);
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2].trim();
  });
}

const SARVAM = process.env.SARVAM_KEY;
const ANTHROPIC = process.env.ANTHROPIC_KEY;
const LLM_MODEL = process.env.LLM_MODEL || 'claude-haiku-5-5';
const PORT = Number(process.env.PORT || 3212);
const SESSION_MS = Number(process.env.SESSION_MS || 1800000);
const MAX_LIVE = Number(process.env.MAX_LIVE || 25);
const PER_IP = Number(process.env.PER_IP || 3);
const KILL_FILE = process.env.KILL_FILE || '/srv/gradglobe-call/KILL';
const PUBLIC_DIR = path.join(__dirname, 'public');
const WINDOW_MS = 3600000;

const PROMPT_PATH = fs.existsSync(path.join(__dirname, 'prompt.txt'))
  ? path.join(__dirname, 'prompt.txt')
  : path.join(__dirname, 'prompt.example.txt');
const SYSTEM_PROMPT = fs.readFileSync(PROMPT_PATH, 'utf8');

function similarity(a, b) {
  const norm = t => t.toLowerCase().replace(/[^a-z0-9\u0900-\u097F ]+/g, ' ').split(/\s+/).filter(Boolean);
  const A = norm(a), B = norm(b);
  if (!A.length || !B.length) return 0;
  const setB = new Set(B);
  let hit = 0;
  A.forEach(w => { if (setB.has(w)) hit++; });
  return hit / A.length;
}
function isEcho(text, lastReply, lastReplyAt) {
  if (!lastReply) return false;
  const t = text.trim();
  const words = t.split(/\s+/).filter(Boolean).length;
  if (words < 8) return false;
  if (lastReplyAt && Date.now() - lastReplyAt > 8000) return false;
  return similarity(t, lastReply) >= 0.75;
}

const live = new Map();
const leases = new Map();
const hits = new Map();

const killed = () => { try { return fs.existsSync(KILL_FILE); } catch (e) { return false; } };
const clientIp = req => ((req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket.remoteAddress || 'unknown');
const cookies = req => { const o = {}; (req.headers.cookie || '').split(';').forEach(p => { const i = p.indexOf('='); if (i > 0) o[p.slice(0, i).trim()] = p.slice(i + 1).trim(); }); return o; };
const ipCount = ip => (hits.get(ip) || []).filter(t => Date.now() - t < WINDOW_MS).length;
function send(res, code, body, headers) {
  res.writeHead(code, Object.assign({ 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }, headers || {}));
  res.end(typeof body === 'string' ? body : JSON.stringify(body));
}

async function llmStream(history, onDelta) {
  const t0 = Date.now();
  const r = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: { 'x-api-key': ANTHROPIC, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
    body: JSON.stringify({
      model: LLM_MODEL, max_tokens: Number(process.env.MAX_TOKENS || 140), stream: true,
      system: [{ type: 'text', text: SYSTEM_PROMPT, cache_control: { type: 'ephemeral' } }],
      messages: history
    })
  });
  if (!r.ok) { console.error('llm http', r.status, (await r.text()).slice(0, 200)); return { text: '', ms: Date.now() - t0, firstTokenMs: null }; }
  const reader = r.body.getReader();
  const dec = new TextDecoder();
  let buf = '', text = '', firstTokenMs = null;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let idx;
    while ((idx = buf.indexOf('\n\n')) >= 0) {
      const raw = buf.slice(0, idx); buf = buf.slice(idx + 2);
      for (const line of raw.split('\n')) {
        if (!line.startsWith('data:')) continue;
        const payload = line.slice(5).trim();
        if (!payload || payload === '[DONE]') continue;
        let ev; try { ev = JSON.parse(payload); } catch (e) { continue; }
        if (ev.type === 'content_block_delta' && ev.delta && ev.delta.text) {
          if (firstTokenMs === null) firstTokenMs = Date.now() - t0;
          text += ev.delta.text;
          onDelta(ev.delta.text);
        }
      }
    }
  }
  return { text: text.trim(), ms: Date.now() - t0, firstTokenMs };
}

function ttsOpen(onChunk) {
  const ws = new WebSocket('wss://api.sarvam.ai/text-to-speech/ws?model=' + (process.env.TTS_MODEL || 'bulbul:v3') + '&send_completion_event=true', ['api-subscription-key.' + SARVAM]);
  let ready = false, queue = [], closed = false, dead = false; const doneCbs = [];
  const sendText = t => { if (ws.readyState === 1) ws.send(JSON.stringify({ type: 'text', data: { text: t } })); };
  ws.onopen = () => {
    ws.send(JSON.stringify({ type: 'config', data: {
      language_code: 'hi-IN', speaker: process.env.TTS_SPEAKER || 'priya',
      output_audio_codec: 'mulaw', speech_sample_rate: 8000, pace: 1.0,
      min_buffer_size: Number(process.env.TTS_MINBUF || 30), max_chunk_length: 100
    } }));
    ready = true;
    queue.forEach(sendText);
    queue = [];
  };
  ws.onmessage = e => {
    let m; try { m = JSON.parse(e.data); } catch (err) { return; }
    if (m.type === 'audio' && m.data && m.data.audio) onChunk(m.data.audio);
    else if (m.type === 'event' && m.data && m.data.event_type === 'final') { doneCbs.splice(0).forEach(cb => { try { cb(); } catch (e) {} }); }
  };
  ws.onerror = e => { dead = true; console.error('tts ws error', (e && e.message) || e); };
  ws.onclose = () => { dead = true; };
  return {
    say(t) { if (ready) sendText(t); else queue.push(t); },
    flush() { if (ws.readyState === 1) ws.send(JSON.stringify({ type: 'flush' })); },
    onDone(cb) { doneCbs.push(cb); },
    isDead() { return dead || ws.readyState > 1; },
    close() { try { ws.close(); } catch (e) {} }
  };
}

function sarvamSocket(onEvent, fmt) {
  const web = fmt === 'web';
  const qs = new URLSearchParams({
    language_code: 'hi-IN', model: 'saaras:v4', mode: 'codemix', endpointing: 'vad',
    encoding: web ? 'linear16' : 'mulaw', sample_rate: web ? '16000' : '8000',
    silence_duration_ms: web ? (process.env.SILENCE_MS || '300') : (process.env.SILENCE_MS_PHONE || '500'), threshold: process.env.VAD_THRESHOLD || '0.25'
  });
  const ws = new WebSocket('wss://api.sarvam.ai/speech-to-text-realtime/ws?' + qs, ['api-subscription-key.' + SARVAM]);
  ws.onmessage = e => { try { onEvent(JSON.parse(e.data)); } catch (err) {} };
  ws.onerror = e => console.error('sarvam error', (e && e.message) || e);
  return ws;
}

const server = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  const p = u.pathname;
  if (req.method === 'GET' && (p === '/' || p === '/index.html')) {
    if (killed()) { res.writeHead(503, { 'Content-Type': 'text/html' }); return res.end('<h1>Paused</h1><p>This page is switched off right now.</p>'); }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    return res.end(fs.readFileSync(path.join(PUBLIC_DIR, 'index.html')));
  }
  if (req.method === 'GET' && p === '/app.js') {
    res.writeHead(200, { 'Content-Type': 'application/javascript', 'Cache-Control': 'no-store' });
    return res.end(fs.readFileSync(path.join(PUBLIC_DIR, 'app.js')));
  }
  if ((req.method === 'GET' || req.method === 'POST') && p === '/plivo/answer') {
    let body = '';
    req.on('data', c => { body += c; if (body.length > 4000) body = body.slice(0, 4000); });
    req.on('end', () => {
      const q = new URLSearchParams(body || '');
      console.log('[plivo] answer body', JSON.stringify({ CallUUID: q.get('CallUUID'), From: q.get('From'), To: q.get('To'), CallStatus: q.get('CallStatus'), Direction: q.get('Direction'), Event: q.get('Event') }));
    });
    console.log('[plivo] answer hit', req.method, 'from', clientIp(req));
    res.writeHead(200, { 'Content-Type': 'application/xml', 'Content-Length': Buffer.byteLength(PLIVO_STREAM_XML) });
    res.end(PLIVO_STREAM_XML);
    return;
  }
  if (req.method === 'GET' && p === '/api/health') {
    return send(res, 200, { ok: !killed(), live: live.size, caps: { seconds: SESSION_MS / 1000, globalLive: MAX_LIVE } });
  }
  if (req.method === 'POST' && p === '/api/allow') {
    if (killed()) return send(res, 503, { error: 'paused', message: 'This page is switched off right now.' });
    const jar = cookies(req);
    let cookie = jar.gc_sid;
    if (!cookie) { cookie = crypto.randomBytes(18).toString('hex'); res.setHeader('Set-Cookie', 'gc_sid=' + cookie + '; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=7200'); }
    const ip = clientIp(req);
    if (live.size >= MAX_LIVE) return send(res, 503, { error: 'busy', message: 'All lines are busy right now. Try again in a minute.' });
    leases.set(cookie, { ip, expires: Date.now() + SESSION_MS });
    return send(res, 200, { ok: true, seconds: SESSION_MS / 1000 });
  }
  send(res, 404, { error: 'not_found' });
});

const wss = new WebSocketServer({ server });

wss.on('connection', (client, req) => {
  const routePath = new URL(req.url, 'http://x').pathname;
  if (routePath === '/plivo/stream') return handlePlivo(client, req);
  if (routePath !== '/voice') { try { client.close(1008, 'bad_path'); } catch (e) {} return; }
  const jar = cookies(req);
  const cookie = jar.gc_sid;
  const lease = cookie && leases.get(cookie);
  if (killed() || !lease) { try { client.send(JSON.stringify({ type: 'end', reason: 'paused', message: 'This line is switched off right now.' })); } catch (e) {} try { client.close(1008, 'not_allowed'); } catch (e) {} return; }

  const ip = lease.ip;
  const list = (hits.get(ip) || []).filter(t => Date.now() - t < WINDOW_MS);
  list.push(Date.now());
  hits.set(ip, list);
  const id = crypto.randomBytes(8).toString('hex');
  live.set(id, { cookie, startedAt: Date.now() });

  const history = [];
  let ttsTurn = 0, ttsFirstChunk = null, ttsStartAt = 0;
  let tts = ttsOpen(b64 => {
    if (closed || ttsTurn !== turnId) return;
    if (!ttsFirstChunk) {
      ttsFirstChunk = Date.now();
      if (!speechEndedAt) { try { client.send(JSON.stringify({ type: 'audio', turn: ttsTurn, audio: b64 })); } catch (e) {} return; }
      const timing = {
        stt_ms: lastSttMs, llm_first_ms: lastFirstTokenAt ? lastFirstTokenAt - llmStartAt : null,
        tts_first_ms: ttsFirstChunk - ttsStartAt, total_ms: ttsFirstChunk - speechEndedAt,
        perceived_ms: ttsFirstChunk - speechEndedAt + Number(process.env.SILENCE_MS || 250)
      };
      try { client.send(JSON.stringify(Object.assign({ type: 'timings' }, timing))); } catch (e) {}
      log('turn', JSON.stringify(timing));
    }
    try { client.send(JSON.stringify({ type: 'audio', turn: ttsTurn, audio: b64, sentAt: Date.now(), first: !ttsSentFirst })); ttsSentFirst = true; } catch (e) {}
  });
  let sarOpened = false;
  let lastAssistantText = '', lastAssistantAt = 0;
  const pendingTurns = [];
  function ensureTts() {
    if (!tts || tts.isDead()) {
      tts = ttsOpen(b64 => {
        if (closed || ttsTurn !== turnId) return;
        if (!ttsFirstChunk) { ttsFirstChunk = Date.now(); }
        try { client.send(JSON.stringify({ type: 'audio', turn: ttsTurn, audio: b64, sentAt: Date.now(), first: !ttsSentFirst })); ttsSentFirst = true; } catch (e) {}
      });
    }
    return tts;
  }
  let lastSttMs = null, lastFirstTokenAt = 0, llmStartAt = 0, ttsSentFirst = false, firstSentAt = 0;
  let turnId = 0;
  let speaking = false, busy = false, closed = false, speechEndedAt = 0, rxBytes = 0, rxFrames = 0, maxPeak = 0;
  const log = (...a) => console.log('[' + id + ']', ...a);

  const fmt = (new URL(req.url, 'http://x')).searchParams.get('fmt') || 'phone';
  const sar = sarvamSocket(async ev => {
    if (closed) return;
    if (ev.event !== 'transcript.partial') log('sarvam', ev.event, JSON.stringify(ev).slice(0, 200));
    if (ev.event === 'vad.speech_start') {
      speaking = true;
      try { client.send(JSON.stringify({ type: 'stop' })); } catch (e) {}
    }
    if (ev.event === 'vad.speech_end') { speaking = false; speechEndedAt = Date.now(); }
    if (ev.event === 'transcript.final' && ev.text && ev.text.trim()) {
      const userText = ev.text.trim();
      const finalAt = Date.now();
      if (!speechEndedAt) speechEndedAt = finalAt - Number(process.env.SILENCE_MS || 300);
      const sttMs = finalAt - speechEndedAt;
      if (isEcho(userText, lastAssistantText, lastAssistantAt)) { log('echo dropped', JSON.stringify(userText.slice(0, 80))); return; }
      client.send(JSON.stringify({ type: 'heard', text: userText }));
      if (busy) { pendingTurns.push(userText); log('queued while busy', JSON.stringify(userText.slice(0, 60))); return; }
      handleTurn(userText, sttMs);
    }
  }, fmt);

  async function handleTurn(userText, sttMs) {
    busy = true;
    history.push({ role: 'user', content: userText });
    const turn = ++turnId;
    ttsTurn = turn; ttsFirstChunk = null; ttsSentFirst = false; ttsStartAt = Date.now();
    ensureTts();
    lastSttMs = sttMs; lastFirstTokenAt = 0; llmStartAt = Date.now();
    let pending = '', spoken = '';
    client.send(JSON.stringify({ type: 'say', turn, text: '' }));
    try {
      const reply = await llmStream(history.slice(-12), delta => {
        if (!lastFirstTokenAt) lastFirstTokenAt = Date.now();
        pending += delta;
        const firstChunk = spoken.length === 0;
        while (pending.length >= (firstChunk ? 18 : 40)) {
          let cut = pending.lastIndexOf(' ', firstChunk ? 32 : 70);
          if (cut < (firstChunk ? 10 : 25)) cut = pending.indexOf(' ', firstChunk ? 18 : 40);
          if (cut < 0) break;
          const take = pending.slice(0, cut + 1);
          pending = pending.slice(cut + 1);
          spoken += take;
          tts.say(take);
        }
      });
      if (pending.trim()) { tts.say(pending); spoken += pending; }
      tts.flush();
      if (reply.text) {
        history.push({ role: 'assistant', content: reply.text });
        lastAssistantText = reply.text;
        lastAssistantAt = Date.now();
        client.send(JSON.stringify({ type: 'say_text', turn, text: reply.text }));
      }
    } catch (e) {
      log('turn failed', e.message);
    }
    busy = false;
    if (pendingTurns.length && !closed) {
      const next = pendingTurns.shift();
      handleTurn(next, 200);
    }
  }


  sar.onopen = () => { sarOpened = true; log('sarvam open'); };
  sar.onclose = e => {
    log('sarvam closed', e.code);
    if (!sarOpened && !closed) {
      try { client.send(JSON.stringify({ type: 'end', reason: 'recogniser_unavailable', message: 'The speech recogniser could not be reached. Refresh to try again.' })); } catch (err) {}
    }
  };

  client.on('message', (data, isBinary) => {
    if (isBinary) {
      rxBytes += data.length; rxFrames++;
      const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
      let peak = 0;
      for (let i = 0; i + 1 < buf.length; i += 2) { const v = Math.abs(buf.readInt16LE(i)); if (v > peak) peak = v; }
      if (peak > maxPeak) maxPeak = peak;
      if (rxFrames % 50 === 0) log('rx', rxFrames, 'frames', rxBytes, 'bytes peak', peak, 'max', maxPeak, 'sarvam', sar.readyState);
      if (sar.readyState === 1) sar.send(buf);
      return;
    }
    try {
      const m = JSON.parse(data.toString());
      if (m.type === 'end') { cleanup(); }
      if (m.type === 'played') { log('played', 'turn', m.turn, 'recv_to_play_ms', m.recv_to_play_ms, 'sent_to_ack_ms', m.sentAt ? Date.now() - m.sentAt : null, 'stt', m.stt, 'llm', m.llm); }
    } catch (e) {}
  });

  const capTimer = setTimeout(() => {
    try { client.send(JSON.stringify({ type: 'end', reason: 'time', message: 'This call reached the ' + Math.round(SESSION_MS / 60000) + '-minute limit.' })); } catch (e) {}
    cleanup();
  }, SESSION_MS);

  function cleanup() {
    if (closed) return;
    closed = true;
    clearTimeout(capTimer);
    live.delete(id);
    if (cookie) leases.delete(cookie);
    try { sar.close(); } catch (e) {}
    try { tts.close(); } catch (e) {}
    try { client.close(); } catch (e) {}
    log('closed');
  }
  client.on('close', cleanup);
  client.on('error', cleanup);

  // opening line
  (async () => {
    const opening = process.env.OPENING || "Hi, this is Aisha, Grad Globe's AI assistant, calling about your study abroad enquiry. I keep a written note of this call for the team.";
    history.push({ role: 'assistant', content: opening });
    lastAssistantText = opening; lastAssistantAt = Date.now();
    const turn = ++turnId;
    ttsTurn = turn;
    client.send(JSON.stringify({ type: 'say', turn, text: opening }));
    tts.say(opening);
    tts.flush();
  })();
});

setInterval(() => {
  const now = Date.now();
  for (const [c, l] of leases) if (l.expires < now - 5000) leases.delete(c);
  for (const [ip, l] of hits) { const keep = l.filter(t => now - t < WINDOW_MS); if (keep.length) hits.set(ip, keep); else hits.delete(ip); }
}, 15000).unref();

// ---------- Plivo Audio Streaming (phone path) ----------
// Plivo POSTs call events to /plivo/answer and streams mu-law 8 kHz over wss to /plivo/stream.
// The <Stream> XML below points Plivo at our websocket; the same Sarvam + Claude + Sarvam loop runs.
function handlePlivo(sock, req) {
  let streamId = null, sar = null, closed = false, busy = false, history = [], lastReply = '';
  const queued = [];
  let lastAudioAt = Date.now(), lastPromptAt = 0, audioChunks = 0, speechEndedAt = 0;
  let lastVoiceAt = Date.now(), lastSttEventAt = Date.now(), framesIn = 0, sttQuietLoggedAt = 0, lastHeard = '';
  const logp = (...a) => console.log('[plivo]', ...a);
  const watchdog = setInterval(() => {
    if (closed) return;
    const quiet = Date.now() - lastAudioAt, sinceVoice = Date.now() - lastVoiceAt;
    if (framesIn > 0 && Date.now() - lastSttEventAt > 10000 && Date.now() - sttQuietLoggedAt > 15000) {
      sttQuietLoggedAt = Date.now();
      logp('STT QUIET', Math.round((Date.now() - lastSttEventAt) / 1000) + 's with no transcript while', framesIn, 'media frames arrived - the recogniser, not the caller, is the problem');
    }
    if (!busy && quiet > 12000 && sinceVoice > 12000 && Date.now() - lastPromptAt > 25000) {
      lastPromptAt = Date.now();
      logp('SILENT for', Math.round(quiet / 1000) + 's - prompting caller');
      const hinglish = /[\u0900-\u097F]|\b(hai|nahi|haan|kya|kaise|mujhe|aap)\b/i.test(lastHeard || '');
      speak(hinglish ? 'Haan, main yahin hoon. Aap bataiye, kya soch rahe hain?' : 'Yes, I am here. Go ahead, what are you thinking?').then(() => logp('prompt done'));
    }
  }, 4000);
  let callTts = null, sentThisTurn = 0, quietTimer = null, silenceTimer = null, turnDone = null, turnHeardAt = 0;
  function ensureVoice() {
    if (!callTts || callTts.isDead()) {
      callTts = ttsOpen(b64 => {
        audioChunks++; sentThisTurn++;
        lastAudioAt = Date.now();
        if (sentThisTurn === 1) logp('first playAudio +' + (turnHeardAt ? Date.now() - turnHeardAt : 0) + 'ms');
        try { sock.send(JSON.stringify({ event: 'playAudio', media: { contentType: 'audio/x-mulaw', sampleRate: 8000, payload: b64 } })); } catch (e) {}
        if (quietTimer) clearTimeout(quietTimer);
        quietTimer = setTimeout(() => { if (turnDone) turnDone(null); }, 700);
      });
    }
    return callTts;
  }
  function voiceTurn() {
    const v = ensureVoice();
    sentThisTurn = 0;
    let done = false, release;
    const p = new Promise(r => { release = r; });
    turnDone = why => {
      if (done) return;
      done = true;
      if (quietTimer) { clearTimeout(quietTimer); quietTimer = null; }
      if (silenceTimer) { clearTimeout(silenceTimer); silenceTimer = null; }
      if (why) logp(why);
      release();
    };
    silenceTimer = setTimeout(() => turnDone('TURN SILENT: voice produced no audio in 6s'), 6000);
    return { say: t => v.say(t), end: () => { v.flush(); return p; }, done: p };
  }
  const speak = text => { const t = voiceTurn(); t.say(text); return t.end(); };

  async function handleCallerText(text) {
    if (busy) { queued.push(text); return; }
    busy = true;
    turnHeardAt = speechEndedAt || Date.now();
    history.push({ role: 'user', content: text });
    const voice = voiceTurn();
    let pending = '', spoken = '';
    try {
      const reply = await Promise.race([
        llmStream(history.slice(-12), delta => {
          pending += delta;
          const firstChunk = spoken.length === 0;
          while (pending.length >= (firstChunk ? 18 : 40)) {
            let cut = pending.lastIndexOf(' ', firstChunk ? 32 : 70);
            if (cut < (firstChunk ? 10 : 25)) cut = pending.indexOf(' ', firstChunk ? 18 : 40);
            if (cut < 0) break;
            const take = pending.slice(0, cut + 1);
            pending = pending.slice(cut + 1);
            spoken += take;
            voice.say(take);
          }
        }),
        new Promise(r => setTimeout(() => r({ text: '', ms: 8000, timedOut: true }), 8000))
      ]);
      if (reply.timedOut) logp('TURN SILENT: model did not answer in 8s');
      if (reply.text) {
        logp('reply', JSON.stringify(reply.text.slice(0, 80)));
        history.push({ role: 'assistant', content: reply.text });
        lastReply = reply.text;
      }
      if (pending.trim()) { voice.say(pending); spoken += pending; }
      await voice.end();
    } catch (e) { logp('turn failed', e.message); await voice.end(); }
    busy = false;
    if (queued.length && !closed) { const nxt = queued.shift(); handleCallerText(nxt); }
  }

  sock.on('message', async raw => {
    let m; try { m = JSON.parse(raw.toString()); } catch (e) { return; }
    if (m.event === 'start') {
      streamId = m.start && m.start.streamId;
      console.log('[plivo] stream start', streamId, JSON.stringify(m.start && m.start.mediaFormat), 'callId', m.start && m.start.callId);
      const opening = process.env.OPENING || "Hi, this is Aisha, Grad Globe's AI assistant, calling about your study abroad enquiry. I keep a written note of this call for the team.";
      history.push({ role: 'assistant', content: opening });
      lastReply = opening;
      speak(opening);
      logp('start', streamId, JSON.stringify(m.start && m.start.mediaFormat));
      let sarAttempts = 0;
      const openSar = () => {
      sarAttempts++;
      sar = sarvamSocket(async ev => {
        if (closed) return;
        if (ev.event === 'transcript.partial') { lastSttEventAt = Date.now(); lastVoiceAt = Date.now(); return; }
        if (ev.event === 'vad.speech_start') { lastVoiceAt = lastSttEventAt = Date.now(); try { sock.send(JSON.stringify({ event: 'clearAudio', streamId })); } catch (e) {} if (turnDone) turnDone(null); }
        if (ev.event === 'vad.speech_end') { speechEndedAt = Date.now(); lastVoiceAt = lastSttEventAt = Date.now(); }
        if (ev.event === 'transcript.final' && ev.text && ev.text.trim()) {
          const text = ev.text.trim();
          lastSttEventAt = lastVoiceAt = Date.now();
          lastHeard = text;
          logp('heard', JSON.stringify(text.slice(0, 100)), 'stt+' + (speechEndedAt ? Date.now() - speechEndedAt : 0) + 'ms');
          if (isEcho(text, lastReply)) { logp('echo dropped'); return; }
          if (busy) { queued.push(text); logp('queued while busy', queued.length); return; }
          handleCallerText(text);
        }
      }, 'phone');
      sar.onopen = () => logp('sarvam open');
      sar.onclose = e => {
        logp('sarvam closed', e.code);
        if (!closed && sarAttempts < 3) setTimeout(() => { if (!closed) { logp('sarvam retry', sarAttempts + 1); openSar(); } }, 600);
      };
      };
      openSar();
    }
    if (m.event === 'media' && m.media && m.media.payload) {
      framesIn++;
      if (sar && sar.readyState === 1) sar.send(Buffer.from(m.media.payload, 'base64'));
    }
    if (m.event === 'stop') { closed = true; try { sar && sar.close(); } catch (e) {} try { sock.close(); } catch (e) {} }
  });
  sock.on('close', () => { closed = true; clearInterval(watchdog); try { callTts && callTts.close(); } catch (e) {} console.log('[plivo] stream closed'); try { sar && sar.close(); } catch (e) {} });
  sock.on('error', () => { closed = true; });
}

// Plivo fetches this when the call connects: it tells Plivo to stream the call audio to us.
const PLIVO_STREAM_XML = '<?xml version="1.0" encoding="UTF-8"?>\n<Response><Stream bidirectional="true" keepCallAlive="true" contentType="audio/x-mulaw;rate=8000">wss://call.143.lat/plivo/stream</Stream></Response>';

server.listen(PORT, '127.0.0.1', () => console.log('gradglobe bridge on 127.0.0.1:' + PORT));
