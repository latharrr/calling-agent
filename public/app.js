(function () {
  const startBtn = document.getElementById('start');
  const statusEl = document.getElementById('status');
  const timerEl = document.getElementById('timer');
  const logEl = document.getElementById('log');
  let ws = null, ctx = null, stream = null, node = null, src = null, tick = null, sessionSeconds = 1800, running = false;

  const say = html => { statusEl.innerHTML = html; };
  const bubble = (who, text) => {
    logEl.style.display = 'block';
    const d = document.createElement('div');
    d.className = 'b ' + who;
    d.textContent = text;
    logEl.appendChild(d);
    logEl.scrollTop = logEl.scrollHeight;
    return d;
  };

  // mu-law (8 kHz) -> Float32
  const MULAW = new Int16Array(256);
  (function () {
    for (let i = 0; i < 256; i++) {
      let u = ~i & 0xff, t = ((u & 0x0f) << 3) + 0x84;
      t <<= (u & 0x70) >> 4;
      MULAW[i] = (u & 0x80) ? (0x84 - t) : (t - 0x84);
    }
  })();

  let agentBubble = null, bubbleTurn = 0;
  let queue = [], playingUntil = 0, currentTurn = 0, marked = 0;
  // Tells the server that everything it sent for this turn has been heard.
  function confirmPlayed() {
    if (!marked || queue.length || !ws || ws.readyState !== 1) return;
    ws.send(JSON.stringify({ type: 'played', turn: marked }));
    marked = 0;
  }
  function enqueueMulaw(b64) {
    if (!ctx) return;
    const raw = atob(b64);
    const bytes = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
    const pcm = new Float32Array(bytes.length);
    for (let i = 0; i < bytes.length; i++) pcm[i] = MULAW[bytes[i]] / 32768;
    const buf = ctx.createBuffer(1, pcm.length, 8000);
    buf.copyToChannel(pcm, 0);
    const srcNode = ctx.createBufferSource();
    srcNode.buffer = buf;
    srcNode.connect(ctx.destination);
    const now = ctx.currentTime;
    const startAt = Math.max(now + 0.02, playingUntil);
    srcNode.start(startAt);
    playingUntil = startAt + buf.duration;
    queue.push(srcNode);
    srcNode.onended = () => { queue = queue.filter(n => n !== srcNode); confirmPlayed(); };
  }
  function stopPlayback() {
    queue.forEach(n => { try { n.stop(); } catch (e) {} });
    queue = []; playingUntil = 0; marked = 0;
  }

  function setTimer(seconds) {
    const endsAt = Date.now() + seconds * 1000;
    timerEl.style.display = 'none';
    if (tick) clearInterval(tick);
    tick = setInterval(() => {
      const left = Math.max(0, Math.round((endsAt - Date.now()) / 1000));
      if (left > 300) { timerEl.style.display = 'none'; return; }
      timerEl.style.display = 'block';
      const mm = Math.floor(left / 60), ss = String(left % 60).padStart(2, '0');
      timerEl.textContent = mm + ':' + ss + ' left';
      if (left <= 0) { clearInterval(tick); tick = null; }
    }, 500);
  }

  async function start() {
    startBtn.disabled = true;
    agentBubble = null;   // turn numbers start again with each call
    say('Connecting...');
    try {
      const r = await fetch('/api/allow', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
      const d = await r.json();
      if (!r.ok) { say('<strong>' + (d.message || 'Could not start.') + '</strong>'); startBtn.disabled = false; return; }
      sessionSeconds = d.seconds || 1800;

      stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 } });
      ctx = new (window.AudioContext || window.webkitAudioContext)({ sampleRate: 16000, latencyHint: 'interactive' });
      const source = ctx.createMediaStreamSource(stream);
      node = ctx.createScriptProcessor(1024, 1, 1);

      ws = new WebSocket((location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/voice?fmt=web');
      ws.binaryType = 'arraybuffer';

      ws.onopen = () => {
        running = true;
        say('<strong>Live.</strong> Speak normally - you can interrupt any time.');
        setTimer(sessionSeconds);
        startBtn.disabled = false;
        startBtn.textContent = 'End call';
      };

      node.onaudioprocess = e => {
        if (!ws || ws.readyState !== 1) return;
        const f = e.inputBuffer.getChannelData(0);
        const out = new Int16Array(f.length);
        for (let i = 0; i < f.length; i++) {
          const s = Math.max(-1, Math.min(1, f[i]));
          out[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
        }
        ws.send(out.buffer);
      };
      source.connect(node);
      node.connect(ctx.destination); // muted output keeps the processor alive

      ws.onmessage = ev => {
        let m;
        try { m = JSON.parse(ev.data); } catch (e) { return; }
        if (m.type === 'heard') bubble('user', m.text);
        if (m.type === 'say') currentTurn = m.turn;
        if (m.type === 'say_text') {
          // Sent again with less text when the caller interrupts, so the log shows what was said.
          if (agentBubble && m.turn === bubbleTurn) { if (m.text) agentBubble.textContent = m.text; else { agentBubble.remove(); agentBubble = null; } }
          else if (m.text) { agentBubble = bubble('agent', m.text); bubbleTurn = m.turn; }
        }
        if (m.type === 'audio' && m.turn === currentTurn) enqueueMulaw(m.audio);
        if (m.type === 'clear') { currentTurn = -1; stopPlayback(); }
        if (m.type === 'mark' && m.turn === currentTurn) { marked = m.turn; confirmPlayed(); }
        if (m.type === 'timings') console.log('timings', JSON.stringify(m));
        if (m.type === 'end') {
          say('<strong>Call ended.</strong> ' + (m.message || '') + ' Press the button to start again.');
          teardown();
        }
      };
      ws.onclose = ev => { if (running) { say('<strong>Call ended.</strong> The connection closed' + (ev && ev.code ? ' (code ' + ev.code + ')' : '') + '. Press the button to start again.'); teardown(); } };
      ws.onerror = () => { say('<strong>Connection problem.</strong> Press the button to try again.'); teardown(); };
    } catch (e) {
      say('<strong>Could not start the call.</strong> ' + (e.message || ''));
      teardown();
    }
  }

  function teardown() {
    running = false;
    if (ws) ws.onclose = ws.onerror = ws.onmessage = null;
    stopPlayback();
    if (tick) { clearInterval(tick); tick = null; }
    timerEl.style.display = 'none';
    if (node) { try { node.disconnect(); } catch (e) {} }
    if (stream) stream.getTracks().forEach(t => t.stop());
    if (ctx) { try { ctx.close(); } catch (e) {} }
    if (ws) { try { ws.close(); } catch (e) {} }
    startBtn.disabled = false;
    startBtn.textContent = 'Start talking';
  }

  startBtn.addEventListener('click', () => {
    if (!running) return start();
    say('<strong>Call ended.</strong> Press the button to start again.');
    teardown();
  });
})();
