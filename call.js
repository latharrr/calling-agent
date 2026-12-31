// One conversation, the same for the browser and the phone. The `line` hides the difference:
//   line.audio(b64, turn)  play mu-law 8 kHz      line.clear()     drop everything not yet played
//   line.mark(turn)        call marked(turn) when playback gets here
//   line.tell(message)     tell the page something (the phone ignores it)
//   line.end(reason, transfer)  close the connection
const cfg = require('./config');
const store = require('./store');
const sarvam = require('./sarvam');
const brain = require('./brain');
const tools = require('./tools');
const backchannel = require('./backchannel');

const CANNED = {
  retry: 'Sorry, I missed that. Could you say it again?',
  refused: 'I can\'t help with that one, but a counsellor can. Is there anything else about studying abroad?',
  trouble: 'I\'m sorry, we have a technical problem on this line. A counsellor will follow up with you. Goodbye.',
  idle: 'I can\'t hear you, so I\'ll end the call here. Goodbye.',
  time: 'I\'m sorry, we have reached the time limit for this call. Goodbye.',
  bye: 'Thank you for your time. Goodbye.',
  transfer: 'Connecting you to a counsellor now. Please stay on the line.'
};
// The caller's language holds for the whole call, including the lines the code says for her.
const CANNED_HI = {
  retry: 'Maaf kijiye, theek se samajh nahi aaya. Phir se bata dijiye?',
  refused: 'Ye main nahi bata sakti, lekin counsellor aapko exactly bata denge. Study abroad ke baare mein kuch aur poochhna hai?',
  trouble: 'Maaf kijiye, line par technical dikkat hai. Counsellor aapko call karenge. Dhanyavaad.',
  idle: 'Aapki awaaz nahi aa rahi, isliye main call yahin khatam karti hoon. Dhanyavaad.',
  time: 'Maaf kijiye, is call ka time poora ho gaya. Dhanyavaad.',
  bye: 'Aapke time ke liye shukriya. Namaste.',
  transfer: 'Main aapko counsellor se jod rahi hoon. Line par baniye.'
};
// What the caller has already told us, so a question is never asked twice in one call.
const FIELD_HINTS = [
  ['the English test', /ielts|pte|toefl|english test|आईईएलटीएस|आईआईएलटीएस|पीटीई|टोफल|टोफेल|अंग्रेजी टेस्ट/i],
  ['the course', /course|subject|bachelor|master|mba|b\.?tech|msc|बैचलर|मास्टर|कोर्स|विषय/i],
  ['the country', /canada|uk\b|usa|america|australia|germany|ireland|new zealand|singapore|europe|japan|कनाडा|ब्रिटेन|अमेरिका|ऑस्ट्रेलिया|जर्मनी/i],
  ['when they want to start', /intake|semester|september|january|february|july|august|october|सितंबर|जनवरी|इंटेक/i]
];
const QUIET_MS = 700;         // this long without new audio after the last words means the voice is done
const NO_VOICE_MS = 5000;     // this long without any audio means the voice failed
const STT_QUIET_MS = 10000;   // audio arriving for this long with no word from the recogniser gets logged
const CHARS_PER_SECOND = 15;  // rough speaking rate, used to work out how much of a reply was heard
// Only a real closing turn ends the call: the farewell has to end the last sentence, or open it as
// "bye ...", and it must not be a question. "Shukriya" alone is a thank-you, not a goodbye.
const FAREWELL = /^(good)?bye\b|\b(good)?bye$|\balvida$|\bdin achha ho$|\btime dene ke liye (aapka )?(bahut )?(shukriya|dhanyavaad)$|\bthank(s| you) for your time$|\bhave a (good|great|nice|lovely) (day|evening)$|^((okay|ok|alright),? )?take care$|(^|\s)(बाय|अलविदा|दिन (अच्छा|शुभ) हो|समय देने के लिए (आपका )?(बहुत )?(शुक्रिया|धन्यवाद))$/i;
function isFarewell(text) {
  const clean = String(text).trim();
  if (!clean || clean.includes('?')) return false;
  const sentences = clean.split(/(?<=[.!।])\s+/).map(x => x.trim()).filter(Boolean);
  if (!sentences.length) return false;
  const last = sentences[sentences.length - 1].replace(/[.!।\s]+$/, '');
  return FAREWELL.test(last) && last.split(/\s+/).length <= 12;
}
// The recogniser writes Hindi words in Devanagari and English ones in Latin, often in one sentence.
// A callback asked for in English, Hinglish or Hindi must not be lost because the wording was new.
// A plain agreement counts: "sure, have them call", "yes, someone can call me".
const WANTS_CALLBACK = /call ?back|callback|call (me|us) (back|later|tomorrow|anytime|any time)|(can|may|could) call me|have (them|him|her|someone|somebody) call|someone call me|somebody call me|ask (them|him|her) to call|call kar (dena|l dena|lena|l lena|lijiye)|call kar dena hai|call karna|call karwa|phone karna|phone kar dena|baat karwa|baat karvana|(call|phone|कॉल|कोल|फ\u093C?ोन) ?(kar|कर|बैक|कर देना|कर लेना|करवा)/i;

const words = t => t.toLowerCase().replace(/[^\p{L}\p{M}\p{N}\s]+/gu, ' ').split(/\s+/).filter(Boolean);
const NODS = new Set(('hello hi hey hmm hm mm mhm uh um ah oh okay ok yeah yes yep right sure haan han haa ji achha accha acha theek thik hai ' +
  'हेलो हैलो हाय हम्म हाँ हां जी अच्छा ठीक है ओके').split(' '));
const isNod = t => { const w = words(t); return w.length > 0 && w.length <= 4 && w.every(x => NODS.has(x)); };

// The agent's own voice coming back through a loudspeaker.
function isEcho(text, spoken) {
  const heard = words(text), said = new Set(words(spoken));
  return heard.length >= 5 && heard.filter(w => said.has(w)).length / heard.length >= 0.75;
}
const startsLikeEcho = (text, spoken) => (' ' + words(spoken).join(' ') + ' ').includes(' ' + words(text).join(' ') + ' ');

// Splits off what is ready to be spoken. A cut inside a sentence is audible, so it waits for the end
// of one; the first words of a reply may also go at a comma, to start sooner.
const MAX_PIECE = 120;
function cutSpeech(pending, first) {
  for (const m of pending.matchAll(first ? /[.!?।,]\s+/g : /[.!?।]\s+/g)) {
    const end = m.index + m[0].length;
    if (end >= (first ? 12 : 30)) return [pending.slice(0, end), pending.slice(end)];
  }
  const cut = pending.length > MAX_PIECE ? pending.lastIndexOf(' ', MAX_PIECE) : -1;
  return cut < 1 ? ['', pending] : [pending.slice(0, cut + 1), pending.slice(cut + 1)];
}
// The voice reads a Devanagari digit as Hindi even inside an English sentence, so digits reach it
// in Latin form whatever the model wrote.
const forVoice = t => t.replace(/[*_#`~]+/g, '')
  .replace(/[\u0966-\u096F]/g, d => String(d.charCodeAt(0) - 0x0966));

const HINGLISH = /[\u0900-\u097F]|\b(hai|nahi|haan|kya|kaise|mujhe|aap)\b/i;

function startCall({ id, line, isPhone, phone, direction, known, stt, onClose }) {
  const startedAt = Date.now();
  const silenceMs = isPhone ? cfg.SILENCE_MS_PHONE : cfg.SILENCE_MS;
  const log = (...a) => console.log('[' + id.slice(0, 8) + ']', ...a);
  const facts = { id, isPhone, phone, lead: null, callback: null };
  const toolDefs = tools.forCall(isPhone);
  const transcript = [], latencies = [], queued = [];
  const usage = { input: 0, cached: 0, output: 0 };
  let interruptions = 0, closed = false, ending = false, failures = 0, prompts = 0, lastPromptAt = 0, lastText = '', callbackAsked = false;
  let framesIn = 0, lastSttAt = Date.now(), sttLoggedAt = 0;
  let turn = null, turnCount = 0, playEnd = 0, lastActive = Date.now();
  let speaking = false, speechStartAt = 0, speechEndAt = 0, lastPartialAt = 0, backchannelled = false;
  let callerLang = null;                 // 'hinglish' or 'english', fixed by the first real turn
  const answered = new Set();            // what the caller has already told us in this call
  const canned = key => (callerLang === 'hinglish' && CANNED_HI[key] ? CANNED_HI[key] : CANNED[key]);

  // The date and what we know sit in the first message, so the long prompt stays the same and stays cached.
  const history = [{ role: 'user', content: '(The call has just connected. It is ' + store.india().replace('T', ' ') + ' in India, ' +
    new Date(Date.now() + 5.5 * 3600000).toLocaleDateString('en-IN', { weekday: 'long', timeZone: 'UTC' }) + '. ' +
    (isPhone ? (direction === 'outbound' ? 'You called them.' : 'They called you.') : 'They are talking through the website, so you do not have their phone number.') +
    (known && known.name ? ' Their name should be: ' + known.name + '.' : '') +
    (known && known.interest ? ' Their enquiry: ' + known.interest + '.' : '') + ')' }];

  // Two voice sockets: the one speaking and a warm spare. An interruption moves to the spare
  // instead of paying for a new connection, so the next reply starts as fast as the first.
  const makeVoice = () => sarvam.speaker({ log, onAudio: b64 => { if (turn && !closed) hear(turn, b64); } });
  let voice = makeVoice();
  let spare = makeVoice();
  function rotateVoice() {
    try { voice.close(); } catch (e) {}
    voice = spare;
    spare = makeVoice();
  }
  const ears = sarvam.listen({
    encoding: stt.encoding, sampleRate: stt.sampleRate, silenceMs, log, onEvent,
    onLost() { sayAndEnd(canned('trouble'), 'technical_problem'); }
  });

  // ---------- speaking ----------
  function newTurn(interruptible) {
    turn = { id: ++turnCount, interruptible, text: '', pending: '', said: false, bytes: 0, held: [], flushed: false,
      abort: new AbortController(), reply: null, before: 0, then: null, heardAt: speechEndAt, retried: false, timers: {} };
    line.tell({ type: 'say', turn: turn.id });
    return turn;
  }
  const playedMs = t => Math.max(0, t.bytes / 8 - Math.max(0, playEnd - Date.now()));
  const audible = () => Boolean(turn && turn.bytes);
  // Cached clips are played outside the turn bookkeeping: they must never count as the reply,
  // so the latency and interruption maths stay about her words only.
  function playClip(what) {
    const clip = cfg.BACKCHANNEL ? backchannel.pick() : null;
    if (!clip) return false;
    playEnd = Math.max(playEnd, Date.now()) + clip.length / 8;
    line.audio(clip.toString('base64'), 0);
    log(what, 'clip', Math.round(clip.length / 8) + 'ms');
    return true;
  }
  const callerTalking = () => speaking && Date.now() - Math.max(speechStartAt, lastPartialAt) < 600;

  function hear(t, b64) {
    clearTimeout(t.timers.quiet);
    // Do not start talking over someone who has begun to speak again.
    if (!t.bytes && t.interruptible && callerTalking()) {
      if (!t.held.length) { t.heldAt = Date.now(); log('turn', t.id, 'audio held: caller still talking'); }
      t.held.push(b64);
      clearTimeout(t.timers.held);
      t.timers.held = setTimeout(function release() {
        if (callerTalking()) { t.timers.held = setTimeout(release, 150); return; }
        const held = t.held; t.held = [];
        if (t.heldAt) log('turn', t.id, 'audio released after ' + (Date.now() - t.heldAt) + 'ms of holding');
        held.forEach(b => play(t, b));
        if (t.flushed) waitForQuiet(t);
      }, 150);
      return;
    }
    if (t.held.length) { t.held.push(b64); return; }
    play(t, b64);
    if (t.flushed) waitForQuiet(t);
  }
  function play(t, b64) {
    if (!t.bytes && t.heardAt) {
      const ms = Date.now() - t.heardAt + silenceMs;
      latencies.push(ms);
      log('turn', t.id, 'first audio +' + ms + 'ms', t.flushAt ? '(voice ' + (Date.now() - t.flushAt) + 'ms after flush)' : '');
      line.tell({ type: 'timings', turn: t.id, perceived_ms: ms });
    }
    const size = Buffer.byteLength(b64, 'base64');
    t.bytes += size;
    if (t.reply && !t.failed) failures = 0;
    playEnd = Math.max(playEnd, Date.now()) + size / 8;
    line.audio(b64, t.id);
  }
  function speak(t, text) {
    const clean = forVoice(text);
    if (!clean.trim()) return;
    t.said = true;
    voice.say(clean);
  }
  function flush(t) {
    t.flushAt = Date.now();
    if (t.pending.trim()) speak(t, t.pending);
    t.pending = '';
    if (t.said) voice.flush();
  }
  function finishSpeaking(t) {
    flush(t);
    t.flushed = true;
    t.timers.noVoice = setTimeout(() => {
      if (t !== turn || t.bytes || t.held.length) return;
      if (t.retried) { log('turn', t.id, 'has no voice, ending the call rather than leaving a dead line'); failures++; return hangUp('voice_unavailable'); }
      t.retried = true; log('turn', t.id, 'voice retry');
      voice.reset(); voice.say(forVoice(t.text)); finishSpeaking(t);
    }, NO_VOICE_MS);
    if (t.bytes) waitForQuiet(t);
  }
  function waitForQuiet(t) {
    clearTimeout(t.timers.quiet); clearTimeout(t.timers.lost);
    t.timers.quiet = setTimeout(() => {
      line.mark(t.id);
      // If the other side never confirms, trust our own clock.
      t.timers.lost = setTimeout(() => done(t), Math.max(0, playEnd - Date.now()) + QUIET_MS);
    }, QUIET_MS);
  }
  function drop(t) { Object.values(t.timers).forEach(clearTimeout); t.abort.abort(); if (turn === t) turn = null; }

  function done(t) {
    if (t !== turn || closed) return;
    drop(t);
    lastActive = Date.now();
    transcript.push({ who: 'agent', text: t.text.trim() });
    if (t.then) return hangUp(t.then.end, t.then.transfer);
    if (isFarewell(t.text)) { log('turn', t.id, 'closing turn spoken, ending the call'); return hangUp('agent_goodbye'); }
    if (failures >= 3) return sayAndEnd(canned('trouble'), 'technical_problem');
    if (queued.length) { queued.splice(0).forEach(x => history.push({ role: 'user', content: x })); respond(false); }
  }

  function say(text, { interruptible = true, then = null } = {}) {
    if (closed) return;
    const t = newTurn(interruptible);
    t.heardAt = 0; t.text = text; t.then = then;
    history.push(t.reply = { role: 'assistant', content: text });
    line.tell({ type: 'say_text', turn: t.id, text });
    speak(t, text);
    finishSpeaking(t);
  }
  function sayAndEnd(text, outcome) {
    if (closed || ending) return;
    ending = true;
    if (turn) interrupt();
    say(text, { interruptible: false, then: { end: outcome } });
    setTimeout(() => hangUp(outcome), 8000).unref();
  }

  // Stops the agent and keeps only what the caller heard in the history.
  function interrupt() {
    const t = turn;
    if (!t) return;
    const ms = playedMs(t), total = t.bytes / 8;
    const complete = t.flushed && total > 0;
    const heard = complete && ms >= total ? t.text : t.text.slice(0, Math.floor(complete ? t.text.length * ms / total : ms / 1000 * CHARS_PER_SECOND));
    const cut = heard.length >= t.text.length ? heard : heard.replace(/\S*$/, '').trim();
    if (t.bytes) { interruptions++; line.clear(); line.tell({ type: 'clear', turn: t.id }); }
    if (t.said) rotateVoice();
    playEnd = 0;
    drop(t);

    // Earlier parts of this reply came with a tool call and stay whole. Only the last part is cut.
    const lastPart = cut.slice(t.before).trim();
    if (t.reply) {
      const usedTool = Array.isArray(t.reply.content) && t.reply.content.some(b => b.type === 'tool_use');
      if (usedTool) { if (t.then) history.push({ role: 'user', content: '(The caller spoke before you finished, so the call goes on.)' }); }
      else if (lastPart) t.reply.content = lastPart;
      else history.splice(history.indexOf(t.reply), 1);
    } else if (lastPart) history.push({ role: 'assistant', content: lastPart });
    if (cut.trim()) transcript.push({ who: 'agent', text: cut.trim() });
    line.tell({ type: 'say_text', turn: t.id, text: cut.trim() });
  }

  // ---------- thinking ----------
  async function respond(timed = true) {
    const t = newTurn(true);
    if (!timed) t.heardAt = 0;
    // A short "achha" while the model thinks. It fills the gap instead of adding to it.
    if (cfg.BACKCHANNEL && !ending) {
      t.timers.filler = setTimeout(() => {
        if (t !== turn || t.bytes || t.held.length || closed || ending || callerTalking()) return;
        playClip('filler');
      }, cfg.FILLER_MS);
    }
    try {
      for (let round = 0; round < 4 && !(t.then && !t.then.sayMore); round++) {
        t.before = t.text.length; t.reply = null;
        let slow;
        const waitForWords = () => { clearTimeout(slow); slow = setTimeout(() => t.abort.abort(), cfg.LLM_TIMEOUT_MS); };
        waitForWords();
        const msg = await brain.reply({
          history, tools: toolDefs, signal: t.abort.signal,
          maxTokens: cfg.MAX_TOKENS + (toolDefs.length ? cfg.TOOL_HEADROOM : 0),
          onText(delta) {
            if (t !== turn) return;
            waitForWords();
            t.text += delta; t.pending += delta;
            for (;;) {
              const [ready, rest] = cutSpeech(t.pending, !t.said);
              if (!ready) break;
              t.pending = rest; speak(t, ready);
            }
          }
        }).finally(() => clearTimeout(slow));
        usage.input += msg.usage.input_tokens + (msg.usage.cache_creation_input_tokens || 0);
        usage.cached += msg.usage.cache_read_input_tokens || 0;
        usage.output += msg.usage.output_tokens;
        if (t !== turn || closed) return;

        if (msg.stop_reason === 'refusal') { t.text = t.text.slice(0, t.before) + canned('refused'); t.pending = canned('refused'); history.push(t.reply = { role: 'assistant', content: canned('refused') }); break; }
        const calls = msg.stop_reason === 'tool_use' ? msg.content.filter(b => b.type === 'tool_use') : [];
        // Only the documented fields: the SDK can add its own, and the API rejects fields it doesn't know.
        const content = msg.content.filter(b => b.type === 'text' && b.text.trim() || calls.includes(b))
          .map(b => b.type === 'text' ? { type: 'text', text: b.text } : { type: 'tool_use', id: b.id, name: b.name, input: b.input });
        if (!content.length) break;
        history.push(t.reply = { role: 'assistant', content });
        if (!calls.length) break;

        const results = calls.map(b => {
          const r = tools.run(b.name, b.input || {}, facts);
          log('tool', b.name, r.error ? 'refused: ' + r.content : 'ok');
          if (r.then && !t.then) t.then = r.then;
          return { type: 'tool_result', tool_use_id: b.id, content: r.content, is_error: Boolean(r.error) };
        });
        history.push({ role: 'user', content: results });
        flush(t);
        if (t.text && !/\s$/.test(t.text)) t.text += ' ';
        if (!t.text.trim() && t.then && !t.then.sayMore) break;
      }
    } catch (e) {
      if (t !== turn || closed) return;
      failures++; t.failed = true; log('reply failed', e.status || '', e.name);
      const partial = t.text.slice(t.before).trim();
      if (!t.reply && partial) history.push(t.reply = { role: 'assistant', content: partial });
    }
    if (!t.text.trim()) {
      t.text = t.pending = t.then ? (t.then.transfer ? canned('transfer') : canned('bye')) : canned('retry');
      if (!t.then) history.push(t.reply = { role: 'assistant', content: t.text });
    }
    log('turn', t.id, 'reply chars=' + t.text.trim().length + ' sentences=' + (t.text.match(/[.!?]/g) || []).length);
    line.tell({ type: 'say_text', turn: t.id, text: t.text.trim() });
    finishSpeaking(t);
  }

  // ---------- listening ----------
  function onEvent(ev) {
    if (closed) return;
    lastSttAt = Date.now();
    if (ev.event === 'vad.speech_start') { speaking = true; speechStartAt = Date.now(); backchannelled = false; }
    else if (ev.event === 'vad.speech_end') { speaking = false; speechEndAt = Date.now(); }
    else if (ev.event === 'transcript.partial' && ev.text) {
      lastPartialAt = Date.now();
      // Words, not noise, stop the agent: a cough or a "haan" while it talks does not.
      if (audible() && turn.interruptible && !ending && !isNod(ev.text) && words(ev.text).length >= 2 && !startsLikeEcho(ev.text, turn.text)) interrupt();
    } else if (ev.event === 'transcript.final' && ev.text && ev.text.trim()) onCaller(ev.text.trim());
  }
  function onCaller(text) {
    speaking = false;
    if (!speechEndAt) speechEndAt = Date.now();
    if (ending) return;
    if (audible()) {
      if (isEcho(text, turn.text)) { log('echo dropped'); return; }
      const stillTalking = !turn.flushed || playEnd - Date.now() > 1500;
      if (isNod(text) && stillTalking) return;
    }
    lastActive = Date.now(); prompts = 0; lastText = text;
    if (!callerLang) { callerLang = HINGLISH.test(text) ? 'hinglish' : 'english'; log('caller language:', callerLang); }
    for (const [label, re] of FIELD_HINTS) if (re.test(text) && !answered.has(label)) { answered.add(label); log('answered:', label); }
    if (!callbackAsked && WANTS_CALLBACK.test(text)) { callbackAsked = true; log('caller asked for a callback'); }
    // No transcript text in the log: that a turn happened, its size and its timing only.
    log('heard words=' + words(text).length + ' chars=' + text.length, 'stt+' + (speechEndAt ? Date.now() - speechEndAt : 0) + 'ms');
    line.tell({ type: 'heard', text });
    transcript.push({ who: 'caller', text });
    if (turn && !turn.interruptible) { queued.push(text); return; }
    if (turn) interrupt();   // also covers someone who carries on after a short pause: one answer, to all of it
    // A callback the caller asked for is a promise: say so in the conversation so she books it
    // before the call can end.
    const notes = [];
    if (callbackAsked && !facts.callback) notes.push('the caller has asked to be called back; agree a day and time and call book_callback in this reply, before the call ends');
    if (answered.size) notes.push('already answered in this call, never ask about it again: ' + [...answered].join(', '));
    if (callerLang === 'hinglish') notes.push('the caller speaks Hinglish; every reply from now on is in Hinglish, even after a tool call or a silence');
    history.push({ role: 'user', content: text + (notes.length ? '\n\n(Note to self: ' + notes.join('. ') + '.)' : '') });
    respond();
  }

  // ---------- backchannel ----------
  // Only inside a pause of a caller who has been talking a while, never over her own voice,
  // and only once per caller turn.
  const backchannelTimer = cfg.BACKCHANNEL ? setInterval(() => {
    if (closed || ending || !speaking || audible() || backchannelled) return;
    const now = Date.now();
    if (now - speechStartAt < cfg.BC_AFTER_MS) return;
    if (now - Math.max(speechStartAt, lastPartialAt) < cfg.BC_GAP_MS) return;
    backchannelled = true;
    playClip('backchannel');
  }, 200) : null;

  // ---------- life of the call ----------
  const watchdog = setInterval(() => {
    const now = Date.now();
    // A silent caller looks the same as a stuck recogniser from here, so the log says both.
    if (!closed && framesIn && now - lastSttAt > STT_QUIET_MS && now - sttLoggedAt > 15000) {
      sttLoggedAt = now;
      log('STT QUIET', Math.round((now - lastSttAt) / 1000) + 's without an event while', framesIn, 'audio frames arrived: silent caller or stuck recogniser');
    }
    if (closed || ending || turn || callerTalking()) return;
    if (Date.now() - Math.max(lastActive, speechEndAt, lastPartialAt) < cfg.IDLE_MS) return;
    if (now - lastPromptAt < cfg.PROMPT_GAP_MS) return;
    lastPromptAt = now;
    if (prompts++ >= 2) return sayAndEnd(canned('idle'), 'no_response');
    // Ask the last question again: a silent caller often did not catch it.
    const prompt = HINGLISH.test(lastText) ? cfg.REPROMPT_HINGLISH : cfg.REPROMPT;
    const last = transcript.filter(x => x.who === 'agent').pop();
    const question = ((last && last.text.match(/[^.!?।]+\?/g)) || []).pop();
    say(question && !prompt.includes(question.trim()) ? prompt + ' ' + question.trim() : prompt);
  }, Math.min(1000, cfg.IDLE_MS / 4));
  const limit = setTimeout(() => sayAndEnd(canned('time'), 'time_limit'), cfg.SESSION_MS);

  function hangUp(outcome, transfer) {
    if (closed) return;
    // Last line of defence: an outcome the records cannot back up is recorded honestly.
    if (outcome === 'callback_booked' && !facts.callback) { log('outcome corrected: no callback is booked'); outcome = 'other'; }
    closed = true;
    clearInterval(watchdog); clearTimeout(limit); if (backchannelTimer) clearInterval(backchannelTimer);
    if (turn) { const t = turn; transcript.push({ who: 'agent', text: t.text.trim() }); drop(t); }
    ears.close(); voice.close(); try { spare.close(); } catch (e) {}
    const sorted = latencies.slice().sort((a, b) => a - b);
    const call = {
      call: id, channel: isPhone ? 'phone' : 'web', direction, phone, outcome,
      startedAt: new Date(startedAt).toISOString(), seconds: Math.round((Date.now() - startedAt) / 1000),
      callerTurns: transcript.filter(x => x.who === 'caller').length, interruptions, callback_asked: callbackAsked,
      latencies: sorted, usage
    };
    store.record('call', call);
    // The callback_requested row is written in bridge.js afterCall: one row per request, and it
    // already skips someone who asked not to be called.
    store.saveCall(id, Object.assign({}, call, { lead: facts.lead, callback: facts.callback, transcript }));
    log('ended', outcome, call.seconds + 's');
    line.end(outcome, Boolean(transfer));
    onClose({ call, transcript, lead: facts.lead, callback: facts.callback });
  }

  // An outbound call to a named person greets them by name; the default opening is untouched.
  const firstName = known && known.name ? String(known.name).trim().split(/\s+/)[0] : '';
  const opening = firstName ? cfg.OPENING.replace(/^Hi, /, 'Hi ' + firstName + ', ') : cfg.OPENING;
  say(opening, { interruptible: false });

  return {
    id,
    // Facts from the student database, added after the greeting so the greeting never waits.
    setKnown(facts) {
      if (!facts || closed) return;
      const bits = [];
      if (facts.name) bits.push('name: ' + facts.name);
      if (facts.interest) bits.push('enquiry: ' + facts.interest);
      if (facts.stage) bits.push('stage: ' + facts.stage);
      if (facts.consent) bits.push('consent to calls: ' + facts.consent);
      if (!bits.length) return;
      history.splice(1, 0, { role: 'user', content: '(From our student database: ' + bits.join('; ') + '. Do not read this out, just use it.)' });
      log('crm facts loaded:', bits.length);
    },
    audio(buf) { framesIn++; ears.audio(buf); },
    marked: n => { if (turn && turn.id === n && turn.flushed) done(turn); },
    hangUp
  };
}

module.exports = { startCall, isNod, isEcho, cutSpeech, isFarewell, WANTS_CALLBACK };
