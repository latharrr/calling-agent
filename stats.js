// How the calls are going:  node stats.js [days]
const store = require('./store');

function stats(events, since) {
  const calls = events.filter(e => e.type === 'call' && Date.parse(e.at) >= since);
  const ids = new Set(calls.map(c => c.call));
  const having = type => new Set(events.filter(e => e.type === type && ids.has(e.call)).map(e => e.call)).size;
  const spoke = calls.filter(c => c.callerTurns);
  const lat = calls.flatMap(c => c.latencies).sort((a, b) => a - b);
  const at = q => lat.length ? lat[Math.min(lat.length - 1, Math.floor(lat.length * q))] : null;
  const sum = f => calls.reduce((n, c) => n + f(c), 0);
  const outcomes = {};
  for (const c of calls) outcomes[c.outcome] = (outcomes[c.outcome] || 0) + 1;
  return {
    calls: calls.length, caller_spoke: spoke.length, leads_saved: having('lead'), callbacks_booked: having('callback'),
    transferred: outcomes.transferred || 0, do_not_call: having('dnc'), minutes: Math.round(sum(c => c.seconds) / 6) / 10,
    reply_delay_ms: { half_under: at(0.5), most_under: at(0.95), replies: lat.length },
    interruptions: sum(c => c.interruptions),
    claude_tokens: { input: sum(c => c.usage.input), cached: sum(c => c.usage.cached), output: sum(c => c.usage.output) },
    outcomes
  };
}

if (require.main === module) {
  const days = Number(process.argv[2] || 7);
  if (!(days > 0)) { console.error('usage: node stats.js [days]'); process.exit(1); }
  console.log(JSON.stringify(stats(store.events(), Date.now() - days * 86400000), null, 2));
}
module.exports = { stats };
