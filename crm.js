// GradGlobe student database. Inert unless CRM_ENABLED=1, so nothing about a caller
// leaves this server until the client's endpoint and the consent question are settled.
const crypto = require('crypto');
const cfg = require('./config');

const log = (...a) => console.log('[crm]', ...a);
const on = () => Boolean(cfg.CRM_ENABLED);

function headers(body) {
  const h = { 'Content-Type': 'application/json' };
  if (cfg.CRM_KEY) h['X-Api-Key'] = cfg.CRM_KEY;
  if (cfg.CRM_SECRET && body) h['X-Signature'] = 'sha256=' + crypto.createHmac('sha256', cfg.CRM_SECRET).update(body).digest('hex');
  return h;
}

async function once(path, { method = 'GET', body = null, timeout = 2000 } = {}) {
  const r = await fetch(cfg.CRM_URL.replace(/\/+$/, '') + path, {
    method, headers: headers(body), body, signal: AbortSignal.timeout(timeout)
  });
  if (!r.ok) throw new Error('HTTP ' + r.status);
  const text = await r.text();
  return text ? JSON.parse(text) : {};
}

// A lookup that is late is worse than a lookup that never happened: the greeting must not wait.
async function lookup(phone, timeout = 1200) {
  if (!on() || !phone) return null;
  try {
    const student = await once('/students?phone=' + encodeURIComponent(phone), { timeout });
    log('lookup ok', student && student.found ? 'found' : 'not found');
    return student && student.found ? student : null;
  } catch (e) {
    log('lookup failed, carrying on without it:', e.message);
    return null;
  }
}

// One write per call, after hangup. Retries; a failure is logged and reported, never thrown.
async function save(payload) {
  if (!on()) return { skipped: 'crm off' };
  const body = JSON.stringify(payload);
  let problem = 'no attempt';
  for (const wait of [0, 2000, 10000]) {
    if (wait) await new Promise(r => setTimeout(r, wait));
    try { const out = await once('/calls', { method: 'POST', body, timeout: 8000 }); log('call saved', payload.call); return { ok: true, out }; }
    catch (e) { problem = e.message; log('save failed:', problem); }
  }
  return { ok: false, problem };
}

async function notify(payload) {
  if (!on()) return { skipped: 'crm off' };
  const body = JSON.stringify(payload);
  let problem = 'no attempt';
  for (const wait of [0, 2000]) {
    if (wait) await new Promise(r => setTimeout(r, wait));
    try { await once('/notify', { method: 'POST', body, timeout: 8000 }); log('counsellor notified', payload.call); return { ok: true }; }
    catch (e) { problem = e.message; log('notify failed:', problem); }
  }
  return { ok: false, problem };
}

module.exports = { lookup, save, notify, on };
