// What the agent can do besides talk. Each run() returns the text Claude reads back, and may set
// `then`: what the call does once the current words have been heard.
const cfg = require('./config');
const store = require('./store');

const text = description => ({ type: 'string', description });
const tool = (name, description, properties, required) =>
  ({ name, description, strict: true, input_schema: { type: 'object', additionalProperties: false, properties, required } });

const DEFS = {
  save_lead: tool('save_lead', 'Save what the caller wants, for the human counsellor. Replaces the previous save from this call.', {
    name: text('Caller\'s name'),
    phone: text('Phone number, only if the caller gave one during the call'),
    country: text('Country or countries they want to study in'),
    course: text('Course or subject, and level'),
    intake: text('When they want to start'),
    budget: text('Budget as the caller said it'),
    background: text('Education, marks and test scores'),
    notes: text('Anything else the counsellor needs')
  }, ['notes']),
  book_callback: tool('book_callback', 'Book a time for a human counsellor to call back. Agree the day and time with the caller first.', {
    time: text('India time as YYYY-MM-DDTHH:MM'),
    phone: text('Phone number, only if the caller gave one during the call'),
    reason: text('What they want to talk about')
  }, ['time', 'reason']),
  transfer_to_human: tool('transfer_to_human', 'Connect the caller to a human counsellor now. Use it when they ask for a person.', {
    reason: text('Why they want a person')
  }, ['reason']),
  do_not_call: tool('do_not_call', 'Stop all future calls to this number. Use it as soon as the caller says they do not want calls.', {}, []),
  end_call: tool('end_call', 'Hang up after your goodbye has been spoken.', {
    outcome: { type: 'string', enum: ['qualified', 'callback_booked', 'not_interested', 'wrong_number', 'other'] }
  }, ['outcome'])
};

const canTransfer = () => Boolean(cfg.HUMAN_NUMBER);
const forCall = isPhone => Object.values(DEFS).filter(t =>
  t.name === 'transfer_to_human' ? isPhone && canTransfer() : t.name === 'do_not_call' ? isPhone : true);

function callbackProblem(time) {
  const m = /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2})$/.exec(time);
  const at = m && new Date(time + ':00+05:30');
  if (!at || isNaN(at) || store.india(at) !== time) return 'The time must be a real date and time as YYYY-MM-DDTHH:MM.';
  if (at < Date.now()) return 'That time has passed. It is now ' + store.india() + ' in India.';
  if (at > Date.now() + 60 * 86400000) return 'That is more than 60 days away. Agree a nearer day.';
  const hour = +m[2] + m[3] / 60;
  if (hour < cfg.CALL_FROM_HOUR || hour >= cfg.CALL_TO_HOUR) return 'Counsellors call between ' + cfg.CALL_FROM_HOUR + ':00 and ' + cfg.CALL_TO_HOUR + ':00. Agree another time.';
  return null;
}

// `call` is { id, isPhone, phone, lead, callback }.
function run(name, input, call) {
  const fail = message => ({ error: true, content: message });
  if (name === 'save_lead') {
    const lead = {};
    for (const k of Object.keys(DEFS.save_lead.input_schema.properties)) {
      if (typeof input[k] === 'string' && input[k].trim()) lead[k] = input[k].trim().slice(0, 1000);
    }
    if (lead.phone && !(lead.phone = store.phone(lead.phone))) return fail('That phone number is not complete. Ask for it again.');
    call.lead = lead;
    store.record('lead', { call: call.id, phone: lead.phone || call.phone, lead });
    return { content: 'Saved.' };
  }
  if (name === 'book_callback') {
    const problem = callbackProblem(String(input.time || ''));
    if (problem) return fail(problem);
    if (input.phone && !store.phone(input.phone)) return fail('That phone number is not complete. Ask for it again.');
    const phone = store.phone(input.phone) || (call.lead && call.lead.phone) || call.phone;
    if (!phone) return fail('There is no phone number to call back. Ask for it.');
    call.callback = { time: input.time, phone, reason: String(input.reason || '').slice(0, 500) };
    store.record('callback', Object.assign({ call: call.id }, call.callback));
    return { content: 'Booked for ' + input.time + ' India time.' };
  }
  if (name === 'do_not_call' && call.phone) {
    store.record('dnc', { call: call.id, phone: call.phone });
    return { content: 'Done. This number will not be called again. Say goodbye.', then: { end: 'do_not_call', sayMore: true } };
  }
  if (name === 'transfer_to_human' && call.isPhone && canTransfer()) {
    return { content: 'The call will be transferred when your words have been spoken.', then: { end: 'transferred', transfer: true } };
  }
  if (name === 'end_call') {
    const outcome = String(input.outcome || 'other');
    // A booking that does not exist must never reach the counsellor's queue.
    if (outcome === 'callback_booked' && !call.callback) {
      return fail('No callback is booked yet. Agree a day and time with the caller and call book_callback first, or choose another outcome.');
    }
    return { content: 'The call will end when your words have been spoken.', then: { end: outcome } };
  }
  return fail('That is not possible on this call.');
}

module.exports = { forCall, run, callbackProblem };
