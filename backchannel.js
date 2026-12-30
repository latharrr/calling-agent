// Short "hmm", "haan", "achha" clips. They are synthesised once when the process starts and then
// replayed from memory, so a backchannel costs no API call and adds no latency inside a call.
const cfg = require('./config');

const WORDS = ['haan', 'achha', 'hmm'];
const BIAS = 0x84, CLIP = 32635;

// 16-bit PCM to 8-bit mu-law, the format Plivo plays.
function encodePcm16(pcm) {
  const out = Buffer.alloc(pcm.length >> 1);
  for (let i = 0, o = 0; i + 1 < pcm.length; i += 2, o++) {
    let s = pcm.readInt16LE(i);
    const sign = (s >> 8) & 0x80;
    if (sign) s = -s;
    if (s > CLIP) s = CLIP;
    s += BIAS;
    let exponent = 7;
    for (let mask = 0x4000; (s & mask) === 0 && exponent > 0; mask >>= 1) exponent--;
    const mantissa = (s >> (exponent + 3)) & 0x0f;
    out[o] = ~(sign | (exponent << 4) | mantissa) & 0xff;
  }
  return out;
}

// Pulls the samples out of a WAV without trusting a fixed 44-byte header.
function wavToUlaw(buf) {
  let off = 12;
  while (off + 8 <= buf.length) {
    const id = buf.toString('ascii', off, off + 4);
    const size = buf.readUInt32LE(off + 4);
    if (id === 'data') return encodePcm16(buf.subarray(off + 8, Math.min(buf.length, off + 8 + size)));
    off += 8 + size + (size % 2);
  }
  return encodePcm16(buf.subarray(44));
}

async function synthesise(word) {
  const r = await fetch('https://api.sarvam.ai/text-to-speech', {
    method: 'POST',
    headers: { 'api-subscription-key': cfg.SARVAM_KEY, 'content-type': 'application/json' },
    body: JSON.stringify({
      text: word, language_code: 'hi-IN', speaker: cfg.TTS_SPEAKER, model: cfg.TTS_MODEL,
      speech_sample_rate: 8000, output_audio_codec: 'wav', temperature: cfg.TTS_TEMPERATURE
    })
  });
  if (!r.ok) throw new Error('tts ' + r.status + ' ' + (await r.text()).slice(0, 120));
  const body = await r.json();
  if (!body.audios || !body.audios[0]) throw new Error('tts returned no audio');
  return wavToUlaw(Buffer.from(body.audios[0], 'base64'));
}

// Decodes mu-law back to a rough amplitude, so trailing silence can be cut: a backchannel that
// runs nearly a second sounds like an interruption rather than a nod.
function amplitude(byte) {
  const u = ~byte & 0xff;
  const exponent = (u >> 4) & 0x07, mantissa = u & 0x0f;
  return ((mantissa << 3) + 0x84) * Math.pow(2, exponent) - 0x84;
}
function trim(audio, maxMs = 520, padMs = 60) {
  const limit = Math.floor(maxMs * 8);
  let last = audio.length - 1;
  while (last > 0 && Math.abs(amplitude(audio[last])) < 800) last--;
  const cut = Math.min(audio.length, last + Math.floor(padMs * 8) + 1);
  return audio.subarray(0, Math.min(cut, limit));
}

const clips = [];
let tried = 0, lastError = '';

// Called once at startup. A failure is not fatal: the call simply has no backchannels.
async function build(log = console.log) {
  if (!cfg.BACKCHANNEL) return clips;
  for (const w of WORDS) {
    try {
      const buf = trim(await synthesise(w));
      clips.push({ word: w, audio: buf, ms: Math.round(buf.length / 8) });
    } catch (e) {
      lastError = String(e.message || e);
      log('backchannel clip failed for "' + w + '": ' + lastError);
    }
  }
  if (clips.length) log('backchannels ready: ' + clips.map(c => c.word + ' ' + c.ms + 'ms').join(', '));
  return clips;
}

let last = -1;
// A short clip, never the same one twice in a row.
function pick() {
  if (!clips.length) return null;
  let i = Math.floor(Math.random() * clips.length);
  if (clips.length > 1 && i === last) i = (i + 1) % clips.length;
  last = i;
  return clips[i].audio;
}

module.exports = { build, pick, clips, state: () => ({ count: clips.length, tried, lastError }) };
