(function () {
  const startBtn = document.getElementById('start');
  const statusEl = document.getElementById('status');
  const timerEl = document.getElementById('timer');
  const logEl = document.getElementById('log');
  let ws = null, ctx = null, stream = null, node = null, src = null, tick = null, sessionSeconds = 1800, running = false, micLevel = 0, micLoudAt = 0;

  const say = html => { statusEl.innerHTML = html; };
  const bubble = (who, text) => {
    logEl.style.display = 'block';
    const d = document.createElement('div');
    d.className = 'b ' + who;
    d.textContent = text;
    logEl.appendChild(d);
    logEl.scrollTop = logEl.scrollHeight;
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

  let queue = [], playingUntil = 0, acceptAudio = true, currentTurn = 0, firstReported = false;
  function enqueueMulaw(b64, meta) {
    if (!ctx || !acceptAudio) return;
    if (meta && meta.first && !firstReported) {
      firstReported = true;
      const recvAt = performance.now();
      const m = meta;
      setTimeout(() => {
        try {
          if (ws && ws.readyState === 1) ws.send(JSON.stringify({ type: 'played', turn: m.turn, sentAt: m.sentAt, recv_to_play_ms: Math.round(performance.now() - recvAt), stt: m.stt, llm: m.llm }));
        } catch (e) {}
      }, 0);
    }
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
    srcNode.onended = () => { queue = queue.filter(n => n !== srcNode); };
  }
  function stopPlayback() {
    queue.forEach(n => { try { n.stop(); } catch (e) {} });
    queue = []; playingUntil = 0;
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
      };

      node.onaudioprocess = e => {
        if (!ws || ws.readyState !== 1) return;
        const f = e.inputBuffer.getChannelData(0);
        const out = new Int16Array(f.length);
        for (let i = 0; i < f.length; i++) {
          const s = Math.max(-1, Math.min(1, f[i]));
          out[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
        }
        let peak = 0;
        for (let i = 0; i < out.length; i++) { const v = Math.abs(out[i]); if (v > peak) peak = v; }
        micLevel = peak;
        if (peak > 1800) micLoudAt = Date.now();
        ws.send(out.buffer);
      };
      source.connect(node);
      node.connect(ctx.destination); // muted output keeps the processor alive

      ws.onmessage = ev => {
        let m;
        try { m = JSON.parse(ev.data); } catch (e) { return; }
        if (m.type === 'stop') {
          // only treat it as a barge-in if the mic is actually picking up speech,
          // otherwise the agent's own voice through the speakers cuts it off
          const loud = Date.now() - micLoudAt < 400;
          if (loud) { acceptAudio = false; currentTurn = -1; stopPlayback(); }
        }
        if (m.type === 'heard') bubble('user', m.text);
        if (m.type === 'say') { acceptAudio = true; currentTurn = m.turn || 0; firstReported = false; if (m.text) bubble('agent', m.text); }
        if (m.type === 'say_text') { const last = logEl.lastElementChild; if (last && last.classList.contains('agent')) last.textContent = m.text; else bubble('agent', m.text); }
        if (m.type === 'audio') { if (!m.turn || m.turn === currentTurn) enqueueMulaw(m.audio, m); }
        if (m.type === 'timings') console.log('timings', JSON.stringify(m));
        if (m.type === 'end') {
          say('<strong>Call ended.</strong> ' + (m.message || '') + ' Refresh to start again.');
          teardown();
        }
      };
      ws.onclose = ev => { if (running) { say('<strong>Call ended.</strong> The connection closed' + (ev && ev.code ? ' (code ' + ev.code + ')' : '') + '. Refresh to start again.'); teardown(); } };
      ws.onerror = () => { say('<strong>Connection problem.</strong> Refresh and try again.'); teardown(); };
    } catch (e) {
      say('<strong>Could not open the microphone.</strong> ' + (e.message || ''));
      startBtn.disabled = false;
    }
  }

  function teardown() {
    running = false;
    stopPlayback();
    if (tick) { clearInterval(tick); tick = null; }
    timerEl.style.display = 'none';
    if (node) { try { node.disconnect(); } catch (e) {} }
    if (stream) stream.getTracks().forEach(t => t.stop());
    if (ctx) { try { ctx.close(); } catch (e) {} }
    if (ws) { try { ws.close(); } catch (e) {} }
    startBtn.disabled = false;
  }

  startBtn.addEventListener('click', start);
})();
