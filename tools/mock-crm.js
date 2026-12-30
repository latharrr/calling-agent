// A stand-in for GradGlobe's student database, for developing against. node tools/mock-crm.js
// GET  /students?phone=...   -> {found, name, interest, stage, consent, counsellor}
// POST /calls                -> stores the call record, prints it
// POST /notify               -> prints the counsellor notification
const http = require('http');
const fs = require('fs');
const PORT = Number(process.env.MOCK_CRM_PORT || 4001);
const DIR = process.env.MOCK_CRM_DIR || '/tmp/mock-crm';
fs.mkdirSync(DIR, { recursive: true });

const students = {
  '919999602901': { found: true, name: 'Test Caller', interest: 'Masters in Computer Science, Canada', stage: 'enquiry', consent: 'yes', counsellor: 'Ananya' }
};

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  let body = '';
  req.on('data', c => { body += c; });
  req.on('end', () => {
    const send = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
    if (req.method === 'GET' && url.pathname === '/students') {
      const phone = (url.searchParams.get('phone') || '').replace(/\D/g, '');
      const s = students[phone];
      console.log('[mock-crm] lookup', phone, s ? 'found' : 'not found');
      return send(200, s || { found: false });
    }
    if (req.method === 'POST' && (url.pathname === '/calls' || url.pathname === '/notify')) {
      let parsed = {};
      try { parsed = JSON.parse(body); } catch (e) {}
      const file = url.pathname === '/calls' ? 'calls.jsonl' : 'notify.jsonl';
      fs.appendFileSync(DIR + '/' + file, JSON.stringify(parsed) + '\n');
      console.log('[mock-crm]', url.pathname, JSON.stringify(parsed).slice(0, 300));
      return send(200, { ok: true, id: 'mock-' + Date.now() });
    }
    send(404, { error: 'not_found' });
  });
});
server.listen(PORT, '127.0.0.1', () => console.log('[mock-crm] on 127.0.0.1:' + PORT + ', data in ' + DIR));
