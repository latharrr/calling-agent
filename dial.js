// Outbound calls through Plivo. Each answered call runs through the same agent as an inbound one.
//
//   node dial.js +919812345678       one number you have permission to call
//   node dial.js leads.csv           a list with the columns phone, name, consent, interest
//   DRY_RUN=1 node dial.js ...       show what would happen and call nobody
//
// A list run calls everyone who is due and exits. Run it again, by hand or from cron, for the retries.
const fs = require('fs');
const crypto = require('crypto');
const cfg = require('./config');
const store = require('./store');

function parseCsv(text) {
  const rows = [];
  let row = [], cell = '', quoted = false;
  const s = text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n') + '\n';
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (quoted) { if (c === '"' && s[i + 1] === '"') { cell += '"'; i++; } else if (c === '"') quoted = false; else cell += c; }
    else if (c === '"') quoted = true;
    else if (c === ',' || c === '\n') { row.push(cell.trim()); cell = ''; if (c === '\n') { if (row.some(Boolean)) rows.push(row); row = []; } }
    else cell += c;
  }
  if (quoted) throw new Error('the CSV has a quote that is never closed');
  const head = (rows.shift() || []).map(h => h.toLowerCase());
  return rows.map(r => Object.fromEntries(head.map((h, i) => [h, r[i] || ''])));
}

// Why this person can't be called now, or null. `log` is the event log.
function blocked(lead, log, now = Date.now()) {
  if (!lead.phone) return 'not a phone number';
  if (!/^(yes|y|true|1)$/i.test(lead.consent || '')) return 'no consent';
  if (log.some(e => e.type === 'dnc' && e.phone === lead.phone)) return 'asked not to be called';
  // An answered call counts even if Plivo's hangup notice never arrived.
  if (log.some(e => e.type === 'call' && e.direction === 'outbound' && e.phone === lead.phone && e.callerTurns)) return 'already reached';
  const dials = log.filter(e => e.type === 'dial' && e.phone === lead.phone);
  if (!dials.length) return null;
  const ended = new Map(log.filter(e => e.type === 'hangup').map(e => [e.id, e.status]));
  if (dials.some(d => ended.get(d.id) === 'completed')) return 'already reached';
  if (dials.length >= cfg.MAX_ATTEMPTS) return 'tried ' + dials.length + ' times';
  const next = Date.parse(dials[dials.length - 1].at) + cfg.RETRY_MINUTES * 60000;
  return now < next ? 'retry due ' + store.india(new Date(next)).replace('T', ' ') : null;
}
const inHours = (time = store.india()) => { const h = Number(time.slice(11, 13)); return h >= cfg.CALL_FROM_HOUR && h < cfg.CALL_TO_HOUR; };
const masked = p => p ? p.slice(0, 2) + '******' + p.slice(-2) : '?';

async function outcome(id) {
  const until = Date.now() + cfg.SESSION_MS + 180000;
  while (Date.now() < until) {
    await new Promise(r => setTimeout(r, 2000));
    const end = store.events().find(e => e.type === 'hangup' && e.id === id);
    if (end) return end.status;
  }
  return 'unknown';
}

async function main(arg) {
  const dry = process.env.DRY_RUN === '1';
  if (!arg) throw new Error('usage: node dial.js <+number | leads.csv>');
  if (!dry && !(cfg.PLIVO_AUTH_ID && cfg.PLIVO_AUTH_TOKEN && cfg.PLIVO_FROM)) throw new Error('need PLIVO_AUTH_ID, PLIVO_AUTH_TOKEN and PLIVO_FROM');
  const single = !/\.csv$/i.test(arg);
  // A name given by hand goes into that call's greeting only.
  const argv = process.argv.slice(2);
  const nameFlag = argv.findIndex(a => a === '--name');
  const handName = nameFlag > -1 ? String(argv[nameFlag + 1] || '').trim().slice(0, 80) : (argv.find(a => a.startsWith('--name=')) || '').split('=')[1] || '';
  const seen = new Set();
  const leads = (single ? [{ phone: arg, consent: 'yes', name: handName }] : parseCsv(fs.readFileSync(arg, 'utf8')))
    .map(l => Object.assign({}, l, { phone: store.phone(l.phone) }))
    .filter(l => !l.phone || (!seen.has(l.phone) && seen.add(l.phone)));
  if (!inHours() && !dry) throw new Error('it is outside calling hours (' + cfg.CALL_FROM_HOUR + ':00 to ' + cfg.CALL_TO_HOUR + ':00 India time)');

  const plivo = require('./plivo');
  let stop = null;
  async function worker() {
    for (let lead; !stop && (lead = leads.shift());) {
      const log = store.events();   // read again each time: someone may have opted out a minute ago
      // One number typed by hand may be called again, but never against a do-not-call request.
      const why = blocked(lead, single ? log.filter(e => e.type === 'dnc') : log);
      if (why) { console.log(masked(lead.phone), 'skipped:', why); continue; }
      if (dry) { console.log(masked(lead.phone), 'would be called'); continue; }
      if (!inHours()) { stop = 'calling hours are over'; return; }
      const id = crypto.randomUUID();
      // Written before the request, so a crash can lose a call but never repeat one.
      store.record('dial', { id, phone: lead.phone, name: (lead.name || '').slice(0, 80), interest: (lead.interest || '').slice(0, 200) });
      const r = await plivo.dial(lead.phone, id).catch(e => ({ ok: false, status: 0, body: e.message }));
      if (!r.ok) {
        console.error(masked(lead.phone), 'Plivo refused:', r.status, r.body);
        store.record('hangup', { id, status: 'refused', cause: String(r.status), seconds: 0 });
        if (r.status !== 400) stop = 'Plivo is not accepting calls';   // a bad number is one lead, anything else is all of them
        continue;
      }
      console.log(masked(lead.phone), 'calling');
      if (single) return;
      console.log(masked(lead.phone), await outcome(id));
    }
  }
  await Promise.all(Array.from({ length: cfg.DIAL_CONCURRENCY }, worker));
  if (stop) throw new Error('stopped: ' + stop);
}

if (require.main === module) main(process.argv[2]).catch(e => { console.error(e.message); process.exitCode = 1; });
module.exports = { parseCsv, blocked, inHours };
