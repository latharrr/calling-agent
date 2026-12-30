const { test } = require('node:test');
const assert = require('node:assert/strict');
Object.assign(process.env, { ENV_FILE: '/nonexistent', SARVAM_KEY: 's', ANTHROPIC_KEY: 'a', DATA_DIR: require('node:fs').mkdtempSync(require('node:os').tmpdir() + '/calls-') });
const { isFarewell, WANTS_CALLBACK } = require('../call');

test('only a real closing line is a farewell', () => {
  for (const s of ['Thank you for your time. Bye!', 'Okay Rahul, bye!', 'Bye, have a nice day.', 'Theek hai, bye bye.', 'Thank you for calling. Have a great day!', 'Aapka din achha ho!', 'Aapka time dene ke liye shukriya.', 'Take care.']) assert.equal(isFarewell(s), true, s);
  for (const s of ['Shukriya.', 'Shukriya Rahul.', 'Shukriya, aapka budget note kar liya.', 'You can say bye anytime, but first tell me your budget.', 'Our counsellor will take care.', 'Shall we say bye?', '']) assert.equal(isFarewell(s), false, s);
});
test('a request for a callback is noticed in English, Hindi and a mix', () => {
  for (const s of ['please call me back', 'call me tomorrow', 'mujhe callback chahiye', 'kal phone karna', 'मुझे call करना', 'मुझे कॉल बैक चाहिए', 'कल फ़ोन करना', 'कल फोन करो']) assert.match(s, WANTS_CALLBACK);
  for (const s of ['you can call me Rahul', 'do not call me again', 'I want to study in Canada']) assert.doesNotMatch(s, WANTS_CALLBACK);
});
