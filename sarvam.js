// Sarvam streaming speech-to-text and text-to-speech.
const cfg = require('./config');

const auth = () => ['api-subscription-key.' + cfg.SARVAM_KEY];
const RETRY_MS = [300, 1000, 2500, 5000];

// Speech in. Reconnects by itself and keeps up to two seconds of audio while it does.
function listen({ encoding, sampleRate, silenceMs, onEvent, onLost, log }) {
  const query = new URLSearchParams({
    language_code: 'hi-IN', model: 'saaras:v4', mode: 'codemix', stream_type: 'fast', endpointing: 'vad',
    encoding, sample_rate: String(sampleRate),
    silence_duration_ms: String(silenceMs), threshold: String(cfg.VAD_THRESHOLD),
    keyterms: JSON.stringify(cfg.STT_KEYTERMS)
  });
  const maxWaiting = sampleRate * (encoding === 'linear16' ? 2 : 1) * 2;
  let ws, closed = false, tries = 0, fatal = false, waiting = [], waitingBytes = 0;

  function open() {
    const mine = ws = new WebSocket(cfg.SARVAM_URL + '/speech-to-text-realtime/ws?' + query, auth());
    mine.onopen = () => { for (const b of waiting) mine.send(b); waiting = []; waitingBytes = 0; };
    mine.onmessage = e => {
      let ev; try { ev = JSON.parse(e.data); } catch (err) { return; }
      if (ev.event === 'session.begin') tries = 0;
      if (ev.event === 'error') {
        log('stt error', ev.code);
        // A bad key or a bad setting stays bad, so retrying only delays the bad news.
        if (/^invalid_(request|model|subscription_key)$/.test(ev.code)) fatal = true;
        return;
      }
      if (!closed) onEvent(ev);
    };
    mine.onerror = () => {};
    mine.onclose = e => {
      if (closed) return;
      if (fatal || e.code === 4000 || tries >= RETRY_MS.length) { closed = true; log('stt lost', e.code); return onLost(); }
      log('stt reconnecting', e.code);
      setTimeout(() => { if (!closed) open(); }, RETRY_MS[tries++]);
    };
  }
  open();

  return {
    audio(buf) {
      if (closed) return;
      if (ws.readyState === 1) return ws.send(buf);
      waiting.push(buf); waitingBytes += buf.length;
      while (waitingBytes > maxWaiting) waitingBytes -= waiting.shift().length;
    },
    close() { closed = true; try { ws.close(); } catch (e) {} }
  };
}

// Speech out. One socket is kept warm across turns. Sarvam has no cancel message, so an
// interruption closes the socket and the next turn gets a new one.
function speaker({ onAudio, log }) {
  let ws, queue = [], closed = false;

  function open() {
    const mine = ws = new WebSocket(cfg.SARVAM_URL + '/text-to-speech/ws?model=' + encodeURIComponent(cfg.TTS_MODEL), auth());
    mine.onopen = () => {
      mine.send(JSON.stringify({ type: 'config', data: {
        language_code: 'hi-IN', speaker: cfg.TTS_SPEAKER, output_audio_codec: 'mulaw', speech_sample_rate: 8000,
        pace: cfg.TTS_PACE, pitch: cfg.TTS_PITCH, loudness: cfg.TTS_LOUDNESS,
        temperature: cfg.TTS_TEMPERATURE,
        min_buffer_size: cfg.TTS_MINBUF, max_chunk_length: 100
      } }));
      for (const m of queue) mine.send(m);
      queue = [];
    };
    mine.onmessage = e => {
      if (closed || mine !== ws) return;
      let m; try { m = JSON.parse(e.data); } catch (err) { return; }
      if (m.type === 'audio' && m.data && m.data.audio) onAudio(m.data.audio);
      else if (m.type === 'error') log('tts error', m.data && m.data.code, m.data && m.data.message);
    };
    mine.onerror = () => {};
  }
  function send(m) {
    if (closed) return;
    if (ws.readyState > 1) { queue = []; open(); }
    if (ws.readyState === 1) ws.send(JSON.stringify(m)); else queue.push(JSON.stringify(m));
  }
  // Sarvam drops a socket that is silent for 60 seconds.
  const ping = setInterval(() => { if (ws.readyState === 1) ws.send('{"type":"ping"}'); }, 25000);
  open();

  return {
    say: text => send({ type: 'text', data: { text } }),
    flush: () => send({ type: 'flush' }),
    reset() { if (closed) return; const old = ws; queue = []; open(); try { old.close(); } catch (e) {} },
    close() { closed = true; clearInterval(ping); try { ws.close(); } catch (e) {} }
  };
}

module.exports = { listen, speaker };
