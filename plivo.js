// Plivo: proof that a request came from them, the XML we answer with, and the dial request.
const crypto = require('crypto');
const cfg = require('./config');

// Same string Plivo's own SDK signs (plivo-node, lib/utils/v3Security.js).
function signature(method, url, body, nonce, token) {
  const u = new URL(url);
  const pairs = params => [...params].sort(([a, x], [b, y]) => (a < b ? -1 : a > b ? 1 : x < y ? -1 : x > y ? 1 : 0));
  const query = pairs(u.searchParams).map(([k, v]) => k + '=' + v).join('&');
  let s = u.origin + u.pathname;
  if (method === 'POST' && [...body].length) {
    s += '?' + query + (query ? '.' : '') + pairs(body).map(([k, v]) => k + v).join('');
  } else if (query) s += '?' + query;
  return crypto.createHmac('sha256', token).update(s + '.' + nonce).digest('base64');
}

// Log-only for now: we compute the signature and print it next to Plivo's, but nothing is
// rejected until a real call shows our value matching theirs. Then this returns the comparison.
function isFromPlivo(req, body) {
  const nonce = req.headers['x-plivo-signature-v3-nonce'];
  const given = req.headers['x-plivo-signature-v3'];
  if (!cfg.PLIVO_AUTH_TOKEN) {
    console.error('[plivo] SIGNATURE REJECTED - PLIVO_AUTH_TOKEN is not set, so no phone request can be verified. Refusing it.', req.method, req.url);
    return false;
  }
  if (!nonce || !given) {
    console.error('[plivo] SIGNATURE REJECTED - no signature headers on the request.', req.method, req.url, 'ua', req.headers['user-agent'], 'ip', req.headers['x-real-ip']);
    return false;
  }
  const want = signature(req.method, cfg.PUBLIC_URL + req.url, body, nonce, cfg.PLIVO_AUTH_TOKEN);
  const theirs = given.split(',').map(g => g.trim());
  const match = theirs.includes(want);
  if (!match) {
    // Loud on purpose: if a real call is ever refused, this line says it was the signature.
    console.error('[plivo] SIGNATURE REJECTED - request not from Plivo.', 'ours', want.slice(0, 14), 'theirs', theirs.map(t => t.slice(0, 14)).join('|'), req.method, req.url, 'ua', req.headers['user-agent']);
    return false;
  }
  console.log('[plivo] signature ok', want.slice(0, 14), req.method, req.url);
  return true;
}

const xml = inner => '<?xml version="1.0" encoding="UTF-8"?>\n<Response>' + inner + '</Response>';

// <Redirect> runs once our side closes the stream, so /plivo/next decides between hangup and transfer.
const streamXml = token => xml(
  '<Stream bidirectional="true" keepCallAlive="true" contentType="audio/x-l16;rate=16000" streamTimeout="' +
  (Math.ceil(cfg.SESSION_MS / 1000) + 60) + '">' + cfg.PUBLIC_URL.replace(/^http/, 'ws') + '/plivo/stream/' + token + '</Stream>' +
  '<Redirect method="POST">' + cfg.PUBLIC_URL + '/plivo/next/' + token + '</Redirect>');

const transferXml = token => xml(
  '<Dial timeout="30"' + (cfg.PLIVO_FROM ? ' callerId="' + cfg.PLIVO_FROM + '"' : '') +
  ' action="' + cfg.PUBLIC_URL + '/plivo/transferred/' + token + '" method="POST"><Number>' + cfg.HUMAN_NUMBER + '</Number></Dial>');

const sayAndHangUp = text => xml('<Speak>' + text + '</Speak><Hangup/>');

async function dial(to, dialId) {
  const r = await fetch(cfg.PLIVO_URL + '/v1/Account/' + encodeURIComponent(cfg.PLIVO_AUTH_ID) + '/Call/', {
    method: 'POST',
    headers: {
      Authorization: 'Basic ' + Buffer.from(cfg.PLIVO_AUTH_ID + ':' + cfg.PLIVO_AUTH_TOKEN).toString('base64'),
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      from: cfg.PLIVO_FROM, to,
      answer_url: cfg.PUBLIC_URL + '/plivo/answer?d=' + dialId, answer_method: 'POST',
      hangup_url: cfg.PUBLIC_URL + '/plivo/hangup?d=' + dialId, hangup_method: 'POST',
      ring_timeout: 60, time_limit: Math.ceil(cfg.SESSION_MS / 1000) + 60
    }),
    signal: AbortSignal.timeout(15000)
  });
  return { ok: r.ok, status: r.status, body: (await r.text()).slice(0, 300) };
}

module.exports = { signature, isFromPlivo, streamXml, transferXml, sayAndHangUp, HANGUP: xml('<Hangup/>'), dial };
