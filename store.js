// Everything the agent must remember: one append-only event log plus one private file per call.
const fs = require('fs');
const path = require('path');
const cfg = require('./config');

const EVENTS = path.join(cfg.DATA_DIR, 'events.jsonl');
const CALLS = path.join(cfg.DATA_DIR, 'calls');
fs.mkdirSync(CALLS, { recursive: true, mode: 0o700 });

// Synchronous on purpose: a lead or a do-not-call request must be on disk before the caller hears "done".
function record(type, data) {
  const event = Object.assign({ at: new Date().toISOString(), type }, data);
  if (type === 'lead' && !cfg.STORE_LEADS) { console.log('[store] lead not written: STORE_LEADS is off'); return event; }
  if (type === 'summary' && !cfg.STORE_TRANSCRIPTS) return event;   // it retells the conversation
  fs.appendFileSync(EVENTS, JSON.stringify(event) + '\n', { mode: 0o600 });
  return event;
}

// shortcut: reads the whole log each time, move to a database past roughly 100k events.
function events() {
  if (!fs.existsSync(EVENTS)) return [];
  const out = [];
  for (const line of fs.readFileSync(EVENTS, 'utf8').split('\n')) {
    if (!line) continue;
    try { out.push(JSON.parse(line)); } catch (e) { console.error('[store] skipped a damaged line'); }
  }
  return out;
}

function saveCall(id, data) {
  if (!cfg.STORE_TRANSCRIPTS) return;
  fs.writeFileSync(path.join(CALLS, id + '.json'), JSON.stringify(data, null, 2), { mode: 0o600 });
}

function purgeOldCalls() {
  const limit = Date.now() - cfg.RETAIN_DAYS * 86400000;
  for (const f of fs.readdirSync(CALLS)) {
    const file = path.join(CALLS, f);
    if (f.endsWith('.json') && fs.statSync(file).mtimeMs < limit) fs.unlinkSync(file);
  }
}

// Indian numbers as 91XXXXXXXXXX, others as their digits. Null when it can't be a phone number.
function phone(raw) {
  const text = String(raw || '').trim();
  let d = text.replace(/\D/g, '');
  if (!text.startsWith('+')) {
    d = d.replace(/^0+/, '');
    if (d.length === 10) d = '91' + d;
  }
  if (d.startsWith('91') && !/^91[1-9]\d{9}$/.test(d)) return null;
  return d.length >= 8 && d.length <= 15 ? d : null;
}

// Wall-clock time in India as "2026-12-30T16:05", whatever zone the server runs in.
const india = (d = new Date()) => new Date(d.getTime() + 5.5 * 3600000).toISOString().slice(0, 16);

module.exports = { record, events, saveCall, purgeOldCalls, phone, india };
