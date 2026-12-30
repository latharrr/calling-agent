// Settings for the bridge, the dialler and the stats script. Real environment variables win over .env.
const fs = require('fs');
const path = require('path');

const envPath = process.env.ENV_FILE || path.join(__dirname, '.env');
if (fs.existsSync(envPath)) {
  for (const line of fs.readFileSync(envPath, 'utf8').split('\n')) {
    const m = line.match(/^([A-Z_0-9]+)=(.*)$/);
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2].trim();
  }
}

const env = process.env;
function num(name, fallback) {
  const v = env[name] ? Number(env[name]) : fallback;
  if (!Number.isFinite(v) || v < 0) throw new Error(name + ' must be a number, got "' + env[name] + '"');
  return v;
}

const warm = env.FRIENDLY_TONE === '1';

const hours = (env.CALL_HOURS || '10-19').match(/^(\d{1,2})-(\d{1,2})$/);
if (!hours || +hours[1] >= +hours[2] || +hours[2] > 24) throw new Error('CALL_HOURS must look like 10-19');

module.exports = {
  SARVAM_KEY: env.SARVAM_KEY,
  ANTHROPIC_KEY: env.ANTHROPIC_KEY,
  SARVAM_URL: env.SARVAM_URL || 'wss://api.sarvam.ai',
  ANTHROPIC_URL: env.ANTHROPIC_URL || 'https://api.anthropic.com',
  PLIVO_URL: env.PLIVO_URL || 'https://api.plivo.com',

  LLM_MODEL: env.LLM_MODEL || 'claude-haiku-5-5',
  // Under 300 a tool call can be cut off half way, so an old MAX_TOKENS=140 is raised.
  MAX_TOKENS: Math.max(140, num('MAX_TOKENS', 140)),
  // A tool call needs room for its JSON on top of the words, so the request budget is the
  // reply cap plus this; what is actually spoken is capped separately by SPOKEN_MAX_CHARS.
  TOOL_HEADROOM: num('TOOL_HEADROOM', 180),
  SPOKEN_MAX_CHARS: num('SPOKEN_MAX_CHARS', 220),
  LLM_TIMEOUT_MS: num('LLM_TIMEOUT_MS', 8000),

  TTS_MODEL: env.TTS_MODEL || 'bulbul:v4-flash',
  // The warm build uses the expressive persona; the strict build keeps the original voice.
  TTS_SPEAKER: env.TTS_SPEAKER || (warm ? 'ishita_enhi_companion' : 'simran_enhi_customer'),
  TTS_MINBUF: num('TTS_MINBUF', 30),
  // bulbul exposes no emotion parameter. These are the levers it does expose:
  // temperature (expressiveness and variation), pitch, pace, loudness.
  TTS_TEMPERATURE: num('TTS_TEMPERATURE', warm ? 0.85 : 0.6),
  TTS_PITCH: num('TTS_PITCH', 0.0),
  TTS_PACE: num('TTS_PACE', 1.0),
  TTS_LOUDNESS: num('TTS_LOUDNESS', 1.0),
  SILENCE_MS: num('SILENCE_MS', 300),
  SILENCE_MS_PHONE: num('SILENCE_MS_PHONE', 500),
  VAD_THRESHOLD: num('VAD_THRESHOLD', 0.25),
  STT_KEYTERMS: (env.STT_KEYTERMS || 'GradGlobe,IELTS,TOEFL,PTE,GRE,GMAT,intake,scholarship').split(',').map(s => s.trim()).filter(Boolean).slice(0, 50),

  PORT: num('PORT', 3212),
  PUBLIC_URL: (env.PUBLIC_URL || 'https://call.143.lat').replace(/\/+$/, ''),
  KILL_FILE: env.KILL_FILE || '/srv/gradglobe-call/KILL',
  DATA_DIR: path.resolve(__dirname, env.DATA_DIR || 'data'),
  RETAIN_DAYS: num('RETAIN_DAYS', 90),
  STORE_LEADS: env.STORE_LEADS !== '0',
  STORE_TRANSCRIPTS: env.STORE_TRANSCRIPTS !== '0',

  // GradGlobe student database. Off until the client gives us an endpoint and answers consent.
  // 1 uses prompt.friendly.txt (warmer, rephrased questions); 0 uses prompt.txt exactly as before.
  FRIENDLY_TONE: warm,
  // Short "hmm"/"haan" while the caller talks, and a filler clip while she thinks. Follows the
  // warm switch unless BACKCHANNEL is set explicitly.
  BACKCHANNEL: env.BACKCHANNEL ? env.BACKCHANNEL === '1' : warm,
  FILLER_MS: num('FILLER_MS', 650),
  BC_AFTER_MS: num('BC_AFTER_MS', 2200),
  BC_GAP_MS: num('BC_GAP_MS', 320),

  CRM_ENABLED: env.CRM_ENABLED === '1',
  CRM_URL: env.CRM_URL || 'http://127.0.0.1:4001',
  CRM_KEY: env.CRM_KEY || '',
  CRM_SECRET: env.CRM_SECRET || '',

  SESSION_MS: num('SESSION_MS', 1800000),
  MAX_LIVE: num('MAX_LIVE', 25),
  PER_IP: num('PER_IP', 0),   // 0 = no per-network limit
  DAILY_MINUTES: num('DAILY_MINUTES', 1440),
  IDLE_MS: num('IDLE_MS', 12000),
  PROMPT_GAP_MS: num('PROMPT_GAP_MS', 25000),

  OPENING: env.OPENING || "Hi, this is Aisha, Grad Globe's AI assistant for studying abroad. We keep a written record of this call. What would you like to study?",
  REPROMPT: env.REPROMPT || 'Yes, I am here. Go ahead, what are you thinking?',
  REPROMPT_HINGLISH: env.REPROMPT_HINGLISH || 'Haan, main yahin hoon. Aap bataiye, kya soch rahe hain?',

  HUMAN_NUMBER: (env.HUMAN_NUMBER || '').replace(/\D/g, ''),
  WEBHOOK_URL: env.WEBHOOK_URL || '',
  WEBHOOK_SECRET: env.WEBHOOK_SECRET || '',

  PLIVO_AUTH_ID: env.PLIVO_AUTH_ID,
  PLIVO_AUTH_TOKEN: env.PLIVO_AUTH_TOKEN,
  PLIVO_FROM: (env.PLIVO_FROM || '').replace(/\D/g, ''),
  CALL_FROM_HOUR: +hours[1],
  CALL_TO_HOUR: +hours[2],
  DIAL_CONCURRENCY: Math.max(1, num('DIAL_CONCURRENCY', 1)),
  MAX_ATTEMPTS: num('MAX_ATTEMPTS', 3),
  RETRY_MINUTES: num('RETRY_MINUTES', 120)
};
