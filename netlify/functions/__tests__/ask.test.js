// Tests for the "Ask us" form: ask.js, _ask.js, its two emails in _emails.js, the counter
// (apps_script/cit_ask/Code.gs), form_sent in the funnel, and the headers pass-through in _cit.js.
//
//   node --test netlify/functions/__tests__/ask.test.js
//
// Nothing here touches the network. A fake fetch answers for Resend, the counter and the funnel log
// and refuses every other address, so the shared-minivan engine (a live function on another site)
// can never be called: its check is replaced through makeHandler(). Every address in this file is
// built at run time on example.com; the IPs are from the documentation ranges.
//
// This folder is not a function: Netlify only deploys a subfolder that holds an index.js or a file
// named after the folder. Keep it that way.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const COUNTER_URL = 'https://counter.test/exec';
const FUNNEL_URL = 'https://funnel.test/exec';
const HELLO = 'hello@cozumelislandtransfers.com';

// The settings, before any module reads them. Fakes only: nothing here is a real key.
Object.assign(process.env, {
  RESEND_API_KEY: 'test-not-a-key', ASK_URL: COUNTER_URL, ASK_TOKEN: 'test-token', ASK_SALT: 'test-salt',
  FUNNEL_URL, FUNNEL_TOKEN: 'test-funnel-token',
});
for (const k of ['ASK_TO', 'ASK_FORM', 'ASK_AUTO_REPLY', 'ASK_DAILY_MAX', 'SITE_URL', 'MAIL_FROM', 'TEAM_EMAILS']) delete process.env[k];

// ---------- the fake world ----------
const W = {};
// emails: every Resend call, with its kind: 'team' (X-CIT-Ask), 'guest' (Auto-Submitted) or 'note' (the
// short second email to hello@ when hers failed). resendFail / resendHang: true or 'all' for every email,
// or one kind. counter: the hits; undo: the undo calls. counterStatus: the HTTP status the counter answers.
// resendPlan: kind → the answers to its next calls, in order: a status (200, 429, 500), 'hang', or
// { delay, status }; once a kind's plan is used up, resendFail / resendHang / resendDelay decide.
// resendPlanFor: the same per guest address (her email's To, the team email's and the note's Reply-To), so
// several questions can run at once. Each email records the status it was answered with.
function reset() {
  Object.assign(W, {
    emails: [], counter: [], undo: [], funnel: [], forbidden: [], counts: {}, mode: 'on',
    counterBroken: null, counterStatus: 200, counterDelay: 0, counterImpl: fakeCounter, undoHang: false,
    resendFail: null, resendHang: false, resendDelay: {}, resendPlan: {}, resendPlanFor: {},
  });
}
const resp = (status, obj) => ({
  ok: status >= 200 && status < 300, status,
  json: async () => obj,
  text: async () => (typeof obj === 'string' ? obj : JSON.stringify(obj)),
});
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
// The counter, as apps_script/cit_ask/Code.gs answers (Code.gs itself is tested further down).
const COUNTER_TOKEN = 'test-token';
function fakeCounter(b) {
  if (b.token !== COUNTER_TOKEN) return { ok: false, error: 'bad token' };
  for (const k of b.keys) if (!/^(?:(?:ip|em):[0-9a-f]{16}|all:(?:com|org)|team)$/.test(k)) return { ok: false, error: 'bad key' };
  if (b.action === 'undo') {
    for (const k of b.keys) if (W.counts[`${b.day}|${k}`] > 0) W.counts[`${b.day}|${k}`] -= 1;
    return { ok: true };
  }
  if (W.mode === 'off') return { ok: true, allowed: false, which: 'off', mode: 'off' };
  for (const k of b.keys) {
    const kind = k.split(':')[0];
    if ((W.counts[`${b.day}|${k}`] || 0) >= b.limits[kind]) return { ok: true, allowed: false, which: kind, mode: W.mode };
  }
  for (const k of b.keys) W.counts[`${b.day}|${k}`] = (W.counts[`${b.day}|${k}`] || 0) + 1;
  return { ok: true, allowed: true, mode: W.mode };
}
reset();

global.fetch = async (url, init = {}) => {
  const u = String(url);
  if (u === 'https://api.resend.com/emails') {
    const body = JSON.parse(init.body);
    const h = body.headers || {};
    const kind = h['Auto-Submitted'] ? 'guest' : h['X-CIT-Ask'] ? 'team' : 'note';
    const mail = { body, key: (init.headers || {})['Idempotency-Key'] || null, guest: kind === 'guest', kind, at: Date.now() };
    W.emails.push(mail);
    const who = kind === 'guest' ? [].concat(body.to)[0] : body.reply_to;
    const plan = (W.resendPlanFor[who] || W.resendPlan)[kind];
    const step = plan && plan.length ? plan.shift() : null;
    const hit = (v) => v === true || v === 'all' || [].concat(v).includes(kind);
    if (step === 'hang' || (step === null && hit(W.resendHang))) return new Promise(() => {});
    const s = typeof step === 'number' ? { status: step } : (step || {});
    const delay = s.delay !== undefined ? s.delay : W.resendDelay[kind];
    if (delay) await sleep(delay);
    mail.answered = Date.now();
    mail.status = s.status || (hit(W.resendFail) ? 500 : 200);
    // Resend's rate limit: HTTP 429 (its message is not read for it: "Too many requests" says no "rate")
    if (mail.status === 429) return resp(429, { message: 'Too many requests' });
    if (mail.status !== 200) return resp(mail.status, { message: 'fake Resend failure' });
    return resp(200, { id: `fake_${W.emails.length}` });
  }
  if (u === COUNTER_URL) {
    const body = JSON.parse(init.body);
    const hang = () => new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(new Error('aborted'))));
    if (body.action === 'undo') {
      W.undo.push({ raw: init.body, body, at: Date.now() });
      return W.undoHang ? hang() : resp(200, W.counterImpl(body));
    }
    W.counter.push({ raw: init.body, body });
    if (W.counterBroken === 'down') throw new Error('fake: counter unreachable');
    if (W.counterBroken === 'html') return resp(200, '<html>Page not found</html>');
    if (W.counterBroken === 'hang') return hang();
    const answer = W.counterImpl(body);
    if (W.counterDelay) await sleep(W.counterDelay);
    return resp(W.counterStatus, answer);
  }
  if (u === FUNNEL_URL) { W.funnel.push(JSON.parse(init.body)); return resp(200, { ok: true }); }
  W.forbidden.push(u);
  throw new Error(`test: refused a network call to ${u}`);
};
// No real DNS either. The mail-server lookup (§10.5) is replaced through makeHandler() (setup, below), and
// every way node:dns could ask for MX records is trapped here: recorded in W.forbidden and refused, so a
// lookup that slipped through shows up (and fails open) instead of leaving the machine.
const dns = require('node:dns');
for (const [obj, name, label] of [[dns.promises, 'resolveMx', 'promises.resolveMx'],
  [dns.promises.Resolver.prototype, 'resolveMx', 'promises.Resolver#resolveMx'],
  [dns, 'resolveMx', 'resolveMx'], [dns.Resolver.prototype, 'resolveMx', 'Resolver#resolveMx']]) {
  obj[name] = function trappedDns(domain) {
    W.forbidden.push(`dns ${label} ${domain}`);
    const err = Object.assign(new Error(`test: refused a DNS lookup of ${domain}`), { code: 'EREFUSED' });
    if (label.startsWith('promises')) return Promise.reject(err);
    throw err;
  };
}

const A = require('../_ask');
const ask = require('../ask');
const cit = require('../_cit');
const E = require('../_emails');
const funnelLib = require('../_funnel');
const PRICES = require('../../../prices.json');

// ---------- helpers ----------
const addr = (local, domain = 'example.com') => `${local}@${domain}`;
const czToday = () => new Date(Date.now() - 5 * 3600 * 1000).toISOString().slice(0, 10);
const plus = (n) => {   // a day that takes no new bookings moves on to the next one that does
  const d = new Date(Date.parse(`${czToday()}T00:00:00Z`) + n * 864e5).toISOString().slice(0, 10);
  return require('../_cit.js').closedDay(d) ? plus(n + 1) : d;
};
const fmt = (n) => String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
const out = (res) => JSON.parse(res.body);
const team = () => W.emails.filter(e => e.kind === 'team').at(-1);     // the latest of each
const guest = () => W.emails.filter(e => e.guest).at(-1);
const note = () => W.emails.filter(e => e.kind === 'note').at(-1);
const hrefs = (html) => [...html.matchAll(/href="([^"]*)"/g)].map(m => m[1].replace(/&amp;/g, '&'));

function req(over = {}, r = {}) {
  const host = r.host || 'cozumelislandtransfers.com';
  const body = {
    email: addr('guest'), ship: 'Carnival Breeze', date: plus(10), people: 4,
    question: 'Can you take us to the beach and back?', hp_extra: '', ms: 15000,
    sid: 'k3j4h5g6f7d8s9', context: '', lang: 'en', ...over,
  };
  const headers = {
    host, 'content-type': 'application/json', origin: `https://${host}`,
    'x-nf-client-connection-ip': r.ip || '203.0.113.7', ...(r.headers || {}),
  };
  if (r.noOrigin) delete headers.origin;
  return {
    httpMethod: r.method || 'POST', headers, isBase64Encoded: Boolean(r.base64),
    body: r.rawBody !== undefined ? r.rawBody : JSON.stringify(body),
  };
}

// A fresh handler (its own 10-second memory) on a fresh fake world. Each send moves its clock on
// 11 seconds, past the per-IP throttle, unless the test says otherwise.
function setup(opts = {}) {
  reset();
  const calls = { fleet: [], log: [], mx: [] };
  let clock = Date.now();
  const handler = ask.makeHandler({
    minivanFree: async (d) => {
      calls.fleet.push(d);
      if (typeof opts.fleet === 'function') return opts.fleet(d);
      return opts.fleet === undefined ? true : opts.fleet;
    },
    logStep: opts.logStep || (async (ev) => { calls.log.push(ev); return true; }),
    undoCounter: opts.undoCounter,
    // §10.5's mail-server lookup: every domain exists unless the test says otherwise. Never real DNS.
    mailDomainOk: async (domain) => { calls.mx.push(domain); return opts.mailDomainOk ? opts.mailDomainOk(domain) : true; },
    now: () => clock,
  });
  return {
    calls, handler,
    send: (over, r) => { clock += 11000; return handler(req(over, r)); },
    sendNow: (over, r) => handler(req(over, r)),
    tick: (ms) => { clock += ms; },
  };
}

// The real page script (assets/ask.js) in a vm: a stub page, a clock moved by hand, no 3.2 s wait, and a
// fetch that hands the posted body straight to this test's handler, or to page.answer: never the network.
// (From the round-1 Codex proof p11b.)
function runPage(t, { language = 'en-US' } = {}) {
  const src = fs.readFileSync(path.join(__dirname, '../../../assets/ask.js'), 'utf8');
  const page = { clock: Date.now(), els: {}, posted: null, status: null, answer: null };
  const mk = (id) => ({
    id, value: '', hidden: false, textContent: '', innerHTML: '', disabled: false, options: [],
    classList: { add() {}, remove() {} }, focus() {}, setAttribute() {}, appendChild() {},
    addEventListener(ev, fn) { (this.h = this.h || {})[ev] = fn; },
  });
  const doc = {
    getElementById: (id) => (page.els[id] = page.els[id] || mk(id)),
    createElement: () => mk('style'), head: { appendChild() {} },
  };
  class FakeDate extends Date {
    constructor(...a) { if (a.length) super(...a); else super(page.clock); }
    static now() { return page.clock; }
  }
  let timers = [];
  const sandbox = {
    document: doc, Date: FakeDate, navigator: { language }, _sid: 'k3j4h5g6f7d8s9', window: {},
    setTimeout: (fn) => { timers.push(Promise.resolve().then(fn)); },
    fetch: (url, init) => (page.inflight = (async () => {
      page.url = url;
      page.posted = JSON.parse(init.body);
      const res = await (page.answer ? page.answer(init.body) : t.sendNow({}, { rawBody: init.body }));
      page.status = res.statusCode;
      return { status: res.statusCode, json: async () => JSON.parse(res.body) };
    })()),
  };
  vm.createContext(sandbox);
  vm.runInContext(src, sandbox);
  page.touch = () => page.els.askForm.h.focusin();
  page.submit = async ({ email, date, people, question = '' }) => {
    const e = doc.getElementById;
    e('askMail').value = email; e('askDate').value = date; e('askPax').value = String(people); e('askQ').value = question;
    e('askForm').onsubmit({ preventDefault() {} });
    await Promise.all(timers); timers = [];
    await page.inflight;
    for (let i = 0; i < 5; i++) await new Promise(r => setImmediate(r));
    return page.posted;
  };
  return page;
}

// ======================= E4: the common case and every held case =======================

test('E4 priced: two emails, the right price and Book link, Reply-To = the guest', async () => {
  const t = setup();
  const res = await t.send();
  assert.equal(res.statusCode, 200);
  assert.equal(res.headers['Cache-Control'], 'no-store');
  assert.deepEqual(out(res), { ok: true, guestMail: true, to: addr('guest'), detail: 'priced' });
  assert.equal(W.emails.length, 2);

  const tm = team(), g = guest();
  assert.deepEqual(tm.body.to, [HELLO]);
  assert.equal(tm.body.reply_to, addr('guest'));
  assert.match(tm.body.subject, /^Ask us · \w{3} \d{1,2} \w{3} \d{4} · 4 people · auto price$/);   // §10.2
  assert.equal(tm.body.headers['X-CIT-Ask'], `v1; outcome=priced; reason=; date=${plus(10)}; people=4`);
  assert.equal(tm.key, null);
  assert.ok(tm.body.html.includes('automatic price (Private minivan, US$230 / MX$4,485)'));   // §10.2
  assert.ok(tm.body.html.includes('Can you take us to the beach and back?'));

  assert.deepEqual(g.body.to, [addr('guest')]);
  assert.deepEqual(g.body.bcc, [HELLO], 'the hidden copy of her email');
  assert.equal(tm.body.bcc, undefined);
  assert.equal(g.body.reply_to, HELLO);
  assert.equal(g.body.headers['Auto-Submitted'], 'auto-replied');
  assert.equal(g.body.headers['X-CIT-Ask'], undefined);
  assert.match(g.key, /^ask-g-[0-9a-f]{32}$/);
  assert.match(g.body.subject, /^Your Cozumel transfer price · \w{3} \d{1,2} \w{3} · 4 people$/);
  assert.ok(g.body.html.includes('Private minivan, up to 6 people: US$230 in total'));
  assert.ok(g.body.html.includes('One price for the whole vehicle, not per person. Round trip, taxes included, ' +
    'same price anywhere on the island. Charged in Mexican pesos: MX$4,485 (19.5 pesos per US dollar).'));
  assert.ok(g.body.html.includes('(9 AM–5 PM Cozumel time)'));
  assert.deepEqual(W.emails.map(e => e.kind), ['team', 'guest'], 'hello@ first, then hers');
  assert.deepEqual(hrefs(g.body.html),
    [`https://cozumelislandtransfers.com/?date=${plus(10)}&people=4&utm_source=ask_reply`]);
  assert.deepEqual(t.calls.fleet, [plus(10)]);
  assert.deepEqual(W.forbidden, []);
});

test('E4 .org: the Book link stays on .org whatever SITE_URL says; the team subject says TEST .org', async () => {
  try {
    for (const siteUrl of [undefined, 'https://cozumeltransfers.org/', 'https://cozumelislandtransfers.com']) {
      if (siteUrl) process.env.SITE_URL = siteUrl; else delete process.env.SITE_URL;
      const t = setup();
      const res = await t.send({}, { host: 'cozumeltransfers.org' });
      assert.equal(res.statusCode, 200, String(siteUrl));
      assert.deepEqual(hrefs(guest().body.html),
        [`https://cozumeltransfers.org/?date=${plus(10)}&people=4&utm_source=ask_reply`], String(siteUrl));
      assert.ok(!/cozumelislandtransfers\.com\/\?/.test(guest().body.html));
      assert.match(team().body.subject, / · auto price · TEST \.org$/);   // §10.2
      assert.ok(team().body.html.includes('Site: cozumeltransfers.org'));
    }
    // and .com never says TEST
    delete process.env.SITE_URL;
    const t = setup();
    await t.send();
    assert.ok(!team().body.subject.includes('TEST'));
  } finally {
    delete process.env.SITE_URL;
  }
});

const HELD = [
  // name,            the request,                              fleet,  reason,    team label
  ['over 40',         { people: 41 },                            true,   'over40',  'over 40'],
  ['past the cutoff', { date: czToday() },                       true,   'cutoff',  'past the cutoff'],
  ['too far ahead',   { date: plus(450) },                       true,   'horizon', 'too far ahead'],
  ['a hold word',     { question: 'Do you also do snorkel TOURS?' }, true, 'words', 'hold word'],
  ['minivans full',   {},                                        false,  'full',    'minivans full'],
];
for (const [name, over, fleet, reason, label] of HELD) {
  test(`E4 held (${name}): the team email and the held email, no price, no link`, async () => {
    const t = setup({ fleet });
    const res = await t.send(over);
    assert.equal(res.statusCode, 200);
    assert.deepEqual(out(res), { ok: true, guestMail: true, to: addr('guest'), detail: `held_${reason}` });
    assert.equal(W.emails.length, 2);
    const g = guest().body, tm = team().body;
    assert.equal(g.subject, 'We have your question · Cozumel Island Transfers');
    assert.ok(g.html.includes('A person on our team will reply by email between 9 AM and 5 PM Cozumel time ' +
      '(UTC−5); after 5 PM, the next morning.'));
    assert.ok(!/US\$|MX\$|href=/.test(g.html), 'no price and no link in a held email');
    assert.equal(tm.reply_to, addr('guest'));
    const people = over.people || 4;
    assert.ok(tm.subject.endsWith(` · ${people === 41 ? 'more than 40 people' : '4 people'} · held: ${label}`), tm.subject);
    assert.equal(tm.headers['X-CIT-Ask'],
      `v1; outcome=held; reason=${reason}; date=${over.date || plus(10)}; people=${people}`);
    // The minivan engine is asked only when its answer could change the outcome.
    assert.equal(t.calls.fleet.length, reason === 'full' ? 1 : 0);
    if (reason === 'cutoff') {
      assert.ok(g.html.includes('has closed: we plan the day’s transfers at 9 AM Cozumel time the day before.'));
      assert.ok(!/\bvans?\b/i.test(g.html));
    }
    if (reason === 'over40') assert.ok(g.html.includes('For a group of more than 40 we send a quote by email.'));
    if (reason === 'horizon' || reason === 'full') assert.ok(g.html.includes("We'll check what we can offer for "));
    if (reason === 'words') assert.ok(!/check what we can offer|more than 40|has closed/.test(g.html));
  });
}

test('the minivan check: no clear answer still gets the price; 7 or more never ask; a hung check gives up in 4 s', async () => {
  let t = setup({ fleet: null });
  assert.equal(out(await t.send()).detail, 'priced');

  t = setup();
  const res = await t.send({ people: 7 });
  assert.equal(out(res).detail, 'priced');
  assert.equal(t.calls.fleet.length, 0);
  assert.ok(guest().body.html.includes('Large private van, up to 14 people: US$350'));

  t = setup({ fleet: () => new Promise(() => {}) });
  const t0 = Date.now();
  assert.equal(out(await t.send()).detail, 'priced');
  const took = Date.now() - t0;
  assert.ok(took >= 3900 && took < 6000, `took ${took} ms`);
});

test('E4 robots: the trap field or too fast → 200, nothing sent, nothing counted, nothing logged', async () => {
  for (const over of [{ hp_extra: 'https://spam.example' }, { hp_extra: 0 }, { ms: 2999 }, { ms: 0 }]) {
    const t = setup();
    const res = await t.send(over);
    assert.equal(res.statusCode, 200, JSON.stringify(over));
    assert.deepEqual(out(res), { ok: true, guestMail: false });
    assert.equal(W.emails.length, 0);
    assert.equal(W.counter.length, 0);
    assert.equal(t.calls.log.length, 0);
  }
  // an empty or blank trap is a person
  const t = setup();
  assert.equal(out(await t.send({ hp_extra: '  ' })).guestMail, true);
});

test('9.1 slow is a person: a form sent a day, 25 hours or a year after it was opened gets its answer', async () => {
  assert.equal(A.MAX_FILL_MS, undefined, 'no upper limit on the fill time');
  assert.equal(A.fillTime(2999), 'fast');
  for (const ms of [3000, 15000, 24 * 3600e3 + 1, 25 * 3600e3, 365 * 864e5, 999999999999]) {
    assert.equal(A.fillTime(ms), null, String(ms));
    const t = setup();
    const res = await t.send({ ms, email: addr(`slow${ms}`) });
    assert.equal(res.statusCode, 200, String(ms));
    assert.deepEqual(out(res), { ok: true, guestMail: true, to: addr(`slow${ms}`), detail: 'priced' }, String(ms));
    assert.deepEqual(W.emails.map(e => e.kind), ['team', 'guest'], String(ms));
    assert.equal(W.counter.length, 1, String(ms));
  }
});

test('9.1 + 9.2 the real page script: a tab left open 25 hours, then sent, reaches hello@ and her (codex p11b)', async () => {
  const t = setup();
  const page = runPage(t);
  page.touch();                               // she starts on the form at T
  page.clock += 25 * 3600 * 1000;             // and comes back to the same open tab 25 hours later
  const posted = await page.submit({ email: addr('slowtab'), date: plus(10), people: '4', question: 'Beach and back?' });
  assert.ok(posted.ms >= 25 * 3600 * 1000, `ms ${posted.ms}`);
  assert.equal(posted.hp_extra, '', 'the page sends the trap as hp_extra, empty');
  assert.equal(posted.website, undefined, 'and no longer as website');
  assert.equal(page.status, 200);
  assert.ok(page.els.askDone.innerHTML.includes('Sent. We’ll reply by email.'), 'the page shows "sent"');
  assert.deepEqual(W.emails.map(e => e.kind), ['team', 'guest']);
});

test('9.2 the trap is hp_extra: filled → robot; the old name "website" means nothing now', async () => {
  let t = setup();
  let res = await t.send({ hp_extra: 'x' });
  assert.deepEqual(out(res), { ok: true, guestMail: false });
  assert.equal(W.emails.length + W.counter.length, 0);
  t = setup();
  res = await t.send({ website: 'https://spam.example' });
  assert.equal(out(res).detail, 'priced');
  assert.equal(W.emails.length, 2);
  // the page: the box has no autofill meaning, says to leave it empty, and stays out of reach
  const src = fs.readFileSync(path.join(__dirname, '../../../assets/ask.js'), 'utf8');
  const trap = src.match(/<div class="t"[^>]*>.*?<\/div>/)[0];
  assert.equal(trap, '<div class="t" aria-hidden="true"><label>Leave this box empty <input id="askWeb" ' +
    'name="hp_extra" tabindex="-1" autocomplete="off"></label></div>');
  assert.match(src, /#ask \.t\{position:absolute;left:-9999px\}/);
  assert.match(src, /hp_extra:\$\('askWeb'\)\.value/);
  assert.ok(!/Website|website:/.test(src), 'the word Website is gone from the page');
});

test('E4 the address: a line break, a comma, two @ and the like → 400, nothing sent', async () => {
  const bad = [
    `${addr('guest')}\nBcc: ${addr('other')}`, `${addr('guest')}\r\n`, `${addr('guest')},${addr('other')}`,
    `${addr('guest')};${addr('other')}`, `guest@@${'example.com'}`, `guest@${'example'}@${'example.com'}`,
    'guest@localhost', `<${addr('guest')}>`, addr('two words'), '', `${'x'.repeat(250)}@${'example.com'}`,
    `${'x'.repeat(65)}@${'example.com'}`, `guest@${'-bad.example'}`, 123, null,
  ];
  for (const email of bad) {
    const t = setup();
    const res = await t.send({ email });
    assert.equal(res.statusCode, 400, JSON.stringify(email));
    assert.deepEqual(out(res), { error: 'Check your email address.', field: 'email' });
    assert.equal(W.emails.length + W.counter.length, 0);
  }
  // a phone keyboard's trailing space is forgiven
  const t = setup();
  const res = await t.send({ email: ` ${addr('guest')} ` });
  assert.equal(out(res).to, addr('guest'));
});

test('the other fields: a bad date, group size, timer or refusal code → 400 with its field', async () => {
  const cases = [
    [{ date: plus(-1) }, 'date', 'Pick the date of your transfer.'], [{ date: plus(800) }, 'date'],
    [{ date: '2027-02-30' }, 'date'], [{ date: '14/01/2027' }, 'date'], [{ date: undefined }, 'date'],
    [{ people: 0 }, 'people', 'Choose how many of you.'], [{ people: 42 }, 'people'], [{ people: 4.5 }, 'people'],
    [{ people: 'four' }, 'people'], [{ people: null }, 'people'],
    [{ ms: undefined }, 'ms'], [{ ms: 'soon' }, 'ms'], [{ ms: -5 }, 'ms'],
    [{ context: 'Over40' }, 'context'], [{ context: 'x'.repeat(31) }, 'context'],
    [{ question: { a: 1 } }, 'question'], [{ ship: ['a'] }, 'ship'],
  ];
  for (const [over, field, msg] of cases) {
    const t = setup();
    const res = await t.send(over);
    assert.equal(res.statusCode, 400, JSON.stringify(over));
    assert.equal(out(res).field, field);
    if (msg) assert.equal(out(res).error, msg);
    assert.equal(W.emails.length + W.counter.length, 0);
  }
  // numbers sent as text are read; the last day of the window is fine; an empty question is fine
  const t = setup();
  assert.equal((await t.send({ people: '4', ms: '15000' })).statusCode, 200);
  assert.equal(out(await t.send({ email: addr('w2'), date: plus(730), question: '' })).detail, 'held_horizon');
  assert.ok(team().body.html.includes('(empty)'));
});

test('E4 a URL or markup typed into the question or the ship never reaches the guest email', async () => {
  const t = setup();
  await t.send({ question: 'Price? See https://evil.example/win and www.evil.example', ship: 'https://ship.example/x' });
  assert.ok(!/evil\.example|ship\.example/.test(guest().body.html));
  assert.ok(team().body.html.includes('https://evil.example/win'));
  assert.ok(team().body.html.includes('https://ship.example/x'));

  // the guest email is the same whatever was typed: built from date, group size and prices.json only
  const first = guest().body.html;
  reset();
  await t.send({ email: addr('guest2'), question: '<a href="https://evil.example">click</a>', ship: '<img src=x onerror=alert(1)>' });
  assert.equal(guest().body.html, first);
  assert.ok(team().body.html.includes('&lt;a href=&quot;https://evil.example&quot;&gt;click&lt;/a&gt;'));
  assert.ok(team().body.html.includes('&lt;img src=x onerror=alert(1)&gt;'));
  assert.ok(!/<img|<a href="https:\/\/evil/.test(team().body.html));
  assert.ok(!/evil|onerror/.test(team().body.subject));

  // invisible characters are dropped; line breaks survive for the team
  reset();
  await t.send({ email: addr('guest3'), question: 'line one\r\nline\u202E two\u0007', ship: 'Carnival\u200B Breeze\n' });
  assert.ok(team().body.html.includes('line one<br>line two'));
  assert.ok(team().body.html.includes('Carnival Breeze'));
});

test('the team email shows her address, escaped, as its first row; her own email never carries it', async () => {
  // A valid address can hold ' and &: the row must show them escaped, never raw.
  const email = addr("o'brien&co"), shown = 'o&#39;brien&amp;co@example.com';
  const cases = [['priced', {}], ['held', { people: 41 }], ['Spanish', { lang: 'es' }], ['no guest email', {}, 'noauto']];
  for (const [name, over, mode] of cases) {
    const t = setup();
    if (mode) W.mode = mode;
    const res = await t.send({ email, ...over });
    assert.equal(res.statusCode, 200, name);
    const tm = team().body.html;
    assert.ok(tm.includes('<td style="padding:3px 16px 3px 0;vertical-align:top">Email</td>' +
      `<td style="padding:3px 0;vertical-align:top">${shown}</td>`), `${name}: the row`);
    assert.ok(tm.indexOf(shown) < tm.indexOf('<b>Question</b>'), `${name}: above the question`);
    assert.ok(!tm.includes(email), `${name}: never unescaped`);
    assert.ok(!/color\s*:|background|bgcolor|<font/i.test(tm), `${name}: no colour`);
    assert.equal(team().body.reply_to, email, `${name}: Reply-To unchanged`);
    if (mode) { assert.equal(W.emails.length, 1, name); continue; }
    const g = guest().body;
    for (const part of [g.subject, g.html]) assert.ok(!/brien/i.test(part), `${name}: not in her email`);
  }
});

test('E4 the counter down → 503; Resend failing → 502; nothing half-sent', async () => {
  // the counter: down, answering a web page, refusing the token, or hung (4 seconds, then 503)
  for (const broken of ['down', 'html', 'token', 'hang']) {
    const t = setup();
    if (broken === 'token') process.env.ASK_TOKEN = 'not-the-counter-token';
    else W.counterBroken = broken;
    const t0 = Date.now();
    const res = await t.send();
    process.env.ASK_TOKEN = 'test-token';
    assert.equal(res.statusCode, 503, broken);
    assert.deepEqual(out(res), { error: A.FAIL_TEXT, mailto: HELLO });
    assert.equal(W.emails.length, 0);
    assert.equal(t.calls.log.length, 0);
    assert.equal(W.undo.length, 0, `${broken}: never an undo when the counter gave no clear answer`);
    if (broken === 'hang') assert.ok(Date.now() - t0 < 5500);
  }
  // Resend failing for every email, or for the team's → 502, and her email is never even tried
  for (const fail of ['all', 'team']) {
    const t = setup();
    W.resendFail = fail;
    const res = await t.send();
    assert.equal(res.statusCode, 502, fail);
    assert.deepEqual(out(res), { error: A.FAIL_TEXT, mailto: HELLO });
    assert.deepEqual(W.emails.map(e => e.kind), ['team'], fail);
    assert.equal(W.undo.length, 1, fail);
  }
  // hers only → 200 without her email, and the short note to hello@
  let t = setup();
  W.resendFail = 'guest';
  let res = await t.send();
  assert.equal(res.statusCode, 200);
  assert.equal(out(res).guestMail, false);
  assert.deepEqual(W.emails.map(e => e.kind), ['team', 'guest', 'note']);
  assert.equal(W.undo.length, 0);
  // Resend hanging: the answer still comes back in time (a 502), well inside Netlify's 10 seconds
  t = setup();
  W.resendHang = true;
  const t0 = Date.now();
  res = await t.send();
  assert.equal(res.statusCode, 502);
  assert.ok(Date.now() - t0 < 6000);
});

test('the switches: ASK_MODE=noauto and ASK_AUTO_REPLY=off send hello@ only; off and ASK_FORM=off close the form', async () => {
  let t = setup();
  W.mode = 'noauto';
  let res = await t.send();
  assert.deepEqual(out(res), { ok: true, guestMail: false, to: addr('guest'), detail: 'held_off' });
  assert.equal(W.emails.length, 1);
  assert.ok(team().body.subject.endsWith(' · held: auto-replies off'));
  assert.ok(team().body.html.includes('<b>What the automatic reply says</b>'));   // §10.2
  assert.ok(team().body.html.includes('>Nothing.</p>'));

  t = setup();
  W.mode = 'noauto';
  res = await t.send({ people: 41 });               // an earlier reason keeps its name; still no guest email
  assert.equal(out(res).detail, 'held_over40');
  assert.equal(W.emails.length, 1);

  try {
    process.env.ASK_AUTO_REPLY = 'OFF';
    t = setup();
    res = await t.send();
    assert.equal(out(res).guestMail, false);
    assert.equal(W.emails.length, 1);
  } finally { delete process.env.ASK_AUTO_REPLY; }

  t = setup();
  W.mode = 'off';
  res = await t.send();
  assert.equal(res.statusCode, 503);
  assert.deepEqual(out(res), { error: A.FAIL_TEXT, mailto: HELLO });
  assert.equal(W.emails.length, 0);

  try {
    process.env.ASK_FORM = 'off';
    t = setup();
    res = await t.send();
    assert.equal(res.statusCode, 503);
    assert.equal(W.counter.length + W.emails.length, 0);
  } finally { delete process.env.ASK_FORM; }
});

test('the request: POST only, our two sites only, small JSON only, set up or nothing', async () => {
  let t = setup();
  let res = await t.send({}, { method: 'GET' });
  assert.equal(res.statusCode, 405);
  assert.equal(res.headers.Allow, 'POST');
  for (const r of [{ host: 'evil.example' }, { host: 'www.cozumelislandtransfers.com' },
    { headers: { origin: 'https://evil.example' } }, { headers: { origin: 'null' } },
    { host: 'cozumeltransfers.org', headers: { origin: 'https://cozumelislandtransfers.com' } }]) {
    res = await t.send({}, r);
    assert.equal(res.statusCode, 403, JSON.stringify(r));
  }
  assert.equal(W.emails.length + W.counter.length, 0);
  // no Origin at all (not a browser) is allowed through to the other checks
  assert.equal((await t.send({}, { noOrigin: true })).statusCode, 200);

  t = setup();
  res = await t.send({ question: 'x'.repeat(9000) });
  assert.equal(res.statusCode, 413);
  for (const rawBody of ['not json', '[1,2]', 'null', '"text"', '']) {
    res = await t.send({}, { rawBody });
    assert.equal(res.statusCode, 400, rawBody);
    assert.equal(out(res).field, 'body');
  }
  res = await t.send({}, { base64: true, rawBody: Buffer.from(req().body).toString('base64') });
  assert.equal(res.statusCode, 200);

  for (const k of ['ASK_URL', 'ASK_TOKEN', 'ASK_SALT', 'RESEND_API_KEY']) {
    const keep = process.env[k];
    delete process.env[k];
    try {
      t = setup();
      res = await t.send();
      assert.equal(res.statusCode, 503, k);
      assert.equal(W.emails.length + W.counter.length, 0);
    } finally { process.env[k] = keep; }
  }
  assert.deepEqual(W.forbidden, []);
});

// ======================= E5: the price, for every group size =======================

test('E5 for 1 to 40 people: the email price = vehicleFor(n) = prices.json, pesos = dollars × 19.5 to the whole peso', async () => {
  assert.equal(PRICES.fx_mxn_per_usd, 19.5);
  assert.deepEqual(A.PRICE_CHECK, { ok: true, problems: [] });
  for (let n = 1; n <= 40; n++) {
    const v = cit.vehicleFor(n);
    const tier = PRICES.tiers.find(x => n <= x.max_people);
    const mxn = Math.round(v.usd * 19.5);
    assert.equal(tier.usd, v.usd, `n=${n}`);
    assert.equal(tier.mxn, mxn, `n=${n}`);
    assert.deepEqual(A.quote(n), { label: tier.label, max: tier.max_people, usd: v.usd, mxn, fx: 19.5 });

    const t = setup();
    const res = await t.send({ people: n, email: addr(`e5n${n}`) });
    assert.equal(out(res).detail, 'priced', `n=${n}`);
    const g = guest().body.html;
    assert.ok(g.includes(`${tier.label}, up to ${tier.max_people} people: US$${fmt(v.usd)} in total`), `n=${n}`);
    assert.ok(g.includes(`MX$${fmt(mxn)} (19.5 pesos per US dollar)`), `n=${n}`);
    // exactly one dollar figure and one peso figure: never a per-person amount. "per person" appears only
    // in the one sentence that says the price is NOT per person.
    assert.deepEqual([...g.matchAll(/US\$([\d,]+)/g)].map(m => m[1]), [fmt(v.usd)]);
    assert.deepEqual([...g.matchAll(/MX\$([\d,]+)/g)].map(m => m[1]), [fmt(mxn)]);
    assert.equal(g.split('One price for the whole vehicle, not per person.').length, 2, `n=${n}`);
    assert.ok(!/per person|\beach\b|por persona/i.test(g.replace('One price for the whole vehicle, not per person.', '')));
    assert.ok(hrefs(g)[0].endsWith(`&people=${n}&utm_source=ask_reply`));
  }
  assert.equal(cit.vehicleFor(41), null);
});

test('E5 a price file that disagrees with _cit.js sends no price at all (held: price file check)', () => {
  const clone = () => JSON.parse(JSON.stringify(PRICES));
  const broken = [
    (p) => { p.tiers[0].usd = 231; }, (p) => { p.tiers[1].mxn += 1; }, (p) => { p.fx_mxn_per_usd = 18; },
    (p) => { p.tiers.pop(); }, (p) => { p.tiers[1].max_people = 13; },
    (p) => { p.charged_in = 'USD'; }, (p) => { p.tiers[0].label = ''; },
  ];
  for (const breakIt of broken) {
    const p = clone();
    breakIt(p);
    const c = A.checkPrices(p);
    assert.equal(c.ok, false, String(breakIt));
    assert.equal(A.quote(4, p, c), null);
  }
  assert.equal(A.checkPrices(null).ok, false);
  assert.equal(A.screen({ pre: null, fleet: true, autoOff: false, priceOk: false }), 'pricefile');
  const held = E.askGuestEmail({ lang: 'en', reason: 'pricefile', date: plus(10), people: 4 });
  assert.ok(!/US\$|MX\$|href=/.test(held.html));
});

// ======================= E11: the caps, keyed on scrambled values only =======================

test('E11 20 sends in a day from one IP go (ship wifi); the 21st is refused (503, write to hello@) and sends nothing', async () => {
  const t = setup();
  for (let i = 1; i <= 20; i++) {
    assert.equal((await t.send({ email: addr(`guest${i}`) })).statusCode, 200, `send ${i}`);
  }
  const sent = W.emails.length;
  assert.equal(sent, 40);
  const res = await t.send({ email: addr('guest21') });
  assert.equal(res.statusCode, 503);
  assert.deepEqual(out(res), { error: A.FAIL_TEXT, mailto: HELLO });
  assert.equal(W.emails.length, sent);
  assert.equal(t.calls.log.at(-1).detail, 'capped');
});

test('E11 the 4th send to one address is refused (429, "several questions today"), whatever its capitals or +tag', async () => {
  const t = setup();
  const same = [addr('guest'), addr('Guest'), addr('guest+ship')];
  for (let i = 0; i < 3; i++) {
    assert.equal((await t.send({ email: same[i] }, { ip: `198.51.100.${i + 1}` })).statusCode, 200);
  }
  const res = await t.send({ email: addr('GUEST+other') }, { ip: '198.51.100.9' });
  assert.equal(res.statusCode, 429);
  assert.deepEqual(out(res), { error: A.CAP_TEXT });
  assert.equal(W.emails.length, 6);
});

test('only her own address\'s cap answers 429; the IP cap, the site-wide caps and any other answer 503', async () => {
  for (const which of ['em', 'ip', 'all', 'team', '', 'not-a-cap']) {
    const t = setup();
    W.counterImpl = () => ({ ok: true, allowed: false, which, mode: 'on' });
    const res = await t.send();
    if (which === 'em') {
      assert.equal(res.statusCode, 429, which);
      assert.deepEqual(out(res), { error: A.CAP_TEXT });
    } else {
      assert.equal(res.statusCode, 503, `which "${which}"`);
      assert.deepEqual(out(res), { error: A.FAIL_TEXT, mailto: HELLO });
    }
    assert.equal(W.emails.length, 0, which);
    assert.equal(t.calls.log.at(-1).detail, 'capped', which);
  }
});

test('E11 the counter receives scrambled keys only: no address, no IP', async () => {
  const t = setup();
  await t.send({ email: addr('someone.private') }, { ip: '203.0.113.99' });
  await t.send({ email: addr('v6.guest') }, { ip: '2001:db8::1' });
  assert.equal(W.counter.length, 2);
  for (const { raw, body } of W.counter) {
    assert.ok(!raw.includes('@'), 'no @ in what the counter receives');
    assert.ok(!/\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}/.test(raw), 'no dotted IP');
    assert.ok(!/2001:db8|someone|private|v6\.guest|example/.test(raw));
    assert.deepEqual(Object.keys(body).sort(), ['action', 'day', 'keys', 'limits', 'token']);
    assert.match(body.keys[0], /^ip:[0-9a-f]{16}$/);
    assert.match(body.keys[1], /^em:[0-9a-f]{16}$/);
    assert.deepEqual(body.keys.slice(2), ['all:com', 'team']);
    assert.deepEqual(body.limits, { ip: 20, em: 3, team: 400, all: 25 });
    assert.equal(body.action, 'hit');
  }
  assert.deepEqual(A.LIMITS, { ip: 20, em: 3, team: 400 });
});

test('9.6 + 9.7 per-site totals: all:com (25 a day) and all:org (10), each site its own ASK_DAILY_MAX', async () => {
  assert.deepEqual(A.DEFAULT_DAILY_MAX, { com: 25, org: 10 });
  assert.deepEqual(A.limits({}, 'com'), { ip: 20, em: 3, team: 400, all: 25 });
  assert.deepEqual(A.limits({}, 'org'), { ip: 20, em: 3, team: 400, all: 10 });
  assert.equal(A.limits({ ASK_DAILY_MAX: '40' }, 'com').all, 40);
  assert.equal(A.limits({ ASK_DAILY_MAX: '40' }, 'org').all, 40);
  for (const junk of ['lots', '0', '-3', '2.5', '']) {
    assert.equal(A.limits({ ASK_DAILY_MAX: junk }, 'com').all, 25, junk);
    assert.equal(A.limits({ ASK_DAILY_MAX: junk }, 'org').all, 10, junk);
  }
  // each site sends its own key and its own limit
  let t = setup();
  await t.send({ email: addr('k1') });
  await t.send({ email: addr('k2') }, { host: 'cozumeltransfers.org' });
  assert.deepEqual(W.counter.map(c => [c.body.keys[2], c.body.limits.all]), [['all:com', 25], ['all:org', 10]]);
  // the 26th question of the day on .com, and the 11th on .org, are refused (503, write to hello@)
  for (const [host, cap] of [['cozumelislandtransfers.com', 25], ['cozumeltransfers.org', 10]]) {
    t = setup();
    for (let i = 1; i <= cap; i++) {
      assert.equal((await t.send({ email: addr(`site${i}`) }, { host, ip: `198.51.100.${i}` })).statusCode, 200, `${host} ${i}`);
    }
    const res = await t.send({ email: addr('site-last') }, { host, ip: '198.51.100.99' });
    assert.equal(res.statusCode, 503, host);
    assert.deepEqual(out(res), { error: A.FAIL_TEXT, mailto: HELLO });
    assert.equal(W.emails.length, cap * 2, host);
  }
  // one site's full day does not close the other (codex p05): .org full, .com still answers
  try {
    process.env.ASK_DAILY_MAX = '1';
    t = setup();
    assert.equal((await t.send({ email: addr('a') }, { host: 'cozumeltransfers.org' })).statusCode, 200);
    assert.equal((await t.send({ email: addr('b') }, { host: 'cozumeltransfers.org', ip: '192.0.2.3' })).statusCode, 503);
    assert.equal((await t.send({ email: addr('c') }, { ip: '192.0.2.2' })).statusCode, 200);
  } finally { delete process.env.ASK_DAILY_MAX; }
});

test('E11 on .com the cap follows cf-connecting-ip; on .org that header is ignored', async () => {
  let t = setup();
  await t.send({ email: addr('a1') }, { ip: '172.70.1.1', headers: { 'cf-connecting-ip': '203.0.113.10' } });
  await t.send({ email: addr('a2') }, { ip: '172.70.1.1', headers: { 'cf-connecting-ip': '203.0.113.11' } });
  await t.send({ email: addr('a3') }, { ip: '172.70.9.9', headers: { 'cf-connecting-ip': '203.0.113.10' } });
  let k = W.counter.map(c => c.body.keys[0]);
  assert.notEqual(k[0], k[1], 'two guests behind one Cloudflare address are two guests');
  assert.equal(k[0], k[2], 'one guest through two Cloudflare addresses is one guest');

  t = setup();
  for (let i = 1; i <= 20; i++) {
    const r = await t.send({ email: addr(`c${i}`) }, { ip: `172.70.0.${i}`, headers: { 'cf-connecting-ip': '203.0.113.30' } });
    assert.equal(r.statusCode, 200, `send ${i}`);
  }
  const res = await t.send({ email: addr('c21') }, { ip: '172.70.0.21', headers: { 'cf-connecting-ip': '203.0.113.30' } });
  assert.equal(res.statusCode, 503);

  t = setup();
  const org = { host: 'cozumeltransfers.org', ip: '203.0.113.20' };
  await t.send({ email: addr('b1') }, { ...org, headers: { 'cf-connecting-ip': '198.51.100.1' } });
  await t.send({ email: addr('b2') }, { ...org, headers: { 'cf-connecting-ip': '198.51.100.2' } });
  k = W.counter.map(c => c.body.keys[0]);
  assert.equal(k[0], k[1], 'on .org a written cf-connecting-ip cannot dodge the cap');
});

test('a site-wide cap points her to hello@ (503) instead of "we will answer the ones we have"', async () => {
  try {
    process.env.ASK_DAILY_MAX = '2';
    const t = setup();
    await t.send({ email: addr('s1') }, { ip: '198.51.100.11' });
    await t.send({ email: addr('s2') }, { ip: '198.51.100.12' });
    const res = await t.send({ email: addr('s3') }, { ip: '198.51.100.13' });
    assert.equal(res.statusCode, 503);
    assert.deepEqual(out(res), { error: A.FAIL_TEXT, mailto: HELLO });
    assert.equal(W.emails.length, 4);
  } finally { delete process.env.ASK_DAILY_MAX; }
});

test('9.5 one send per IP and address per 10 seconds → 503; a shipmate or her corrected address goes through', async () => {
  const t = setup();
  assert.equal((await t.send({ email: addr('d1') })).statusCode, 200);
  t.tick(2000);
  let res = await t.sendNow({ email: addr('d1') });               // a double press
  assert.equal(res.statusCode, 503);
  assert.deepEqual(out(res), { error: A.FAIL_TEXT, mailto: HELLO });
  assert.equal(W.counter.length, 1, 'the double press never reached the counter');
  assert.equal(W.emails.length, 2);
  // same wifi, another address: a shipmate, or her own corrected address (codex p06, p06b)
  assert.equal((await t.sendNow({ email: addr('d1-shipmate') })).statusCode, 200);
  assert.equal((await t.sendNow({ email: addr('d1-fixed') })).statusCode, 200);
  // the same address from another IP
  assert.equal((await t.sendNow({ email: addr('d1') }, { ip: '198.51.100.77' })).statusCode, 200);
  // 10 seconds on, the same pair again
  t.tick(8000);
  assert.equal((await t.sendNow({ email: addr('d1') })).statusCode, 200);
  assert.equal(W.counter.length, 5, 'every send that went through was counted');
});

test('9.5 nothing lifts the 10 seconds: not a cap refusal, a counter failure or a failed email (breaker s07)', async () => {
  const cases = [
    ['her address cap (429)', () => { W.counterImpl = () => ({ ok: true, allowed: false, which: 'em', mode: 'on' }); }, 429],
    ['a site cap (503)', () => { W.counterImpl = () => ({ ok: true, allowed: false, which: 'all', mode: 'on' }); }, 503],
    ['the counter down (503)', () => { W.counterBroken = 'down'; }, 503],
    ['hello@ failed (502)', () => { W.resendFail = 'team'; }, 502],
  ];
  for (const [name, breakIt, first] of cases) {
    const t = setup();
    breakIt();
    assert.equal((await t.sendNow({ email: addr('x') })).statusCode, first, name);
    const calls = W.counter.length;
    for (let i = 0; i < 20; i++) {
      t.tick(100);
      const res = await t.sendNow({ email: addr('x') });
      assert.equal(res.statusCode, 503, `${name}: try ${i}`);
      assert.deepEqual(out(res), { error: A.FAIL_TEXT, mailto: HELLO });
    }
    assert.equal(W.counter.length, calls, `${name}: the counter was not asked again within 10 seconds`);
    reset();
    t.tick(10000);
    // §10.4: a site's met cap (which = 'all') is remembered until the Cozumel day ends, so 10 seconds on it
    // is still refused at once, without the counter; the next day it goes.
    if (name === 'a site cap (503)') {
      assert.equal((await t.sendNow({ email: addr('x') })).statusCode, 503, `${name}: after 10 seconds`);
      assert.equal(W.counter.length, 0, `${name}: not asked`);
      t.tick(24 * 3600e3);
    }
    assert.equal((await t.sendNow({ email: addr('x') })).statusCode, 200, `${name}: after 10 seconds`);
  }
  assert.ok(!/release\(/.test(fs.readFileSync(path.join(__dirname, '../ask.js'), 'utf8')), 'no release() left');
});

test('E11 through the real counter (apps_script/cit_ask/Code.gs): the 21st from an IP (503) and the 4th to an address (429)', async () => {
  const gs = loadCounter();
  gs.store.CIT_ASK_TOKEN = process.env.ASK_TOKEN;
  let t = setup();
  W.counterImpl = gs.hit;
  for (let i = 1; i <= 20; i++) assert.equal((await t.send({ email: addr(`r${i}`) })).statusCode, 200, `send ${i}`);
  assert.equal((await t.send({ email: addr('r21') })).statusCode, 503);

  t = setup();
  W.counterImpl = gs.hit;
  for (let i = 1; i <= 3; i++) assert.equal((await t.send({ email: addr('same') }, { ip: `198.51.100.${40 + i}` })).statusCode, 200);
  assert.equal((await t.send({ email: addr('same') }, { ip: '198.51.100.49' })).statusCode, 429);
  assert.ok(Object.keys(gs.store).every(k => !k.includes('@') && !/\d+\.\d+\.\d+\.\d+/.test(k)));
});

// ======================= the counter itself, in a sandbox =======================

function loadCounter() {
  const src = fs.readFileSync(path.join(__dirname, '../../../apps_script/cit_ask/Code.gs'), 'utf8');
  const store = {};
  const state = { busy: false, triggers: [] };
  const props = {
    getProperty: (k) => (Object.prototype.hasOwnProperty.call(store, k) ? store[k] : null),
    getProperties: () => ({ ...store }),
    setProperties: (o) => { for (const [k, v] of Object.entries(o)) store[k] = String(v); },
    setProperty: (k, v) => { store[k] = String(v); },
    deleteProperty: (k) => { delete store[k]; },
  };
  const ctx = {
    PropertiesService: { getScriptProperties: () => props },
    LockService: { getScriptLock: () => ({ tryLock: () => !state.busy, releaseLock: () => {} }) },
    ContentService: { createTextOutput: (s) => ({ s, setMimeType() { return this; } }), MimeType: { JSON: 'json' } },
    Utilities: { formatDate: (d) => new Date(d.getTime() - 5 * 3600 * 1000).toISOString().slice(0, 10) },
    ScriptApp: { getProjectTriggers: () => state.triggers },
    Logger: { log: () => {} },
  };
  vm.createContext(ctx);
  vm.runInContext(src, ctx);
  const post = (body) => JSON.parse(ctx.doPost({ postData: { contents: JSON.stringify(body) } }).s);
  return { ctx, store, state, post, hit: (body) => post(body) };
}

test('the counter: token, scrambled keys only, all-or-nothing counts, the ASK_MODE switch, the clean-up', () => {
  const gs = loadCounter();
  const h = (n) => n.toString(16).padStart(16, '0');
  const limits = { ip: 5, em: 3, all: 150, team: 400 };   // fixture limits: the counter applies whatever each call carries (the site's are A.LIMITS)
  const hit = (keys, lim = limits) => gs.post({ token: 'tok', action: 'hit', day: czToday(), keys, limits: lim });

  assert.match(gs.post({ token: 'tok', action: 'hit' }).error, /CIT_ASK_TOKEN is not set/);
  gs.store.CIT_ASK_TOKEN = 'tok';
  assert.deepEqual(gs.post({ token: 'nope', action: 'hit' }), { ok: false, error: 'bad token' });
  assert.deepEqual(gs.post({ token: 'tok', action: 'list' }), { ok: false, error: 'unknown action' });
  assert.deepEqual(JSON.parse(gs.ctx.doPost({ postData: { contents: '{' } }).s), { ok: false, error: 'bad json' });

  // a raw address or IP is refused at the door, and nothing is stored; so is a total that names no site
  for (const bad of [[`em:${addr('raw')}`], ['ip:203.0.113.1'], ['ip:ABCDEF0123456789'], ['all:com', 'all:com'], [], 'all',
    ['all'], ['all:net'], ['all:'], ['ALL:com'], ['team:com']]) {
    assert.equal(hit(bad).ok, false, JSON.stringify(bad));
  }
  assert.deepEqual(Object.keys(gs.store), ['CIT_ASK_TOKEN']);

  // 5 from one IP, then refused; the refused one counts nowhere
  for (let i = 1; i <= 5; i++) assert.deepEqual(hit([`ip:${h(1)}`, `em:${h(100 + i)}`, 'all:com', 'team']), { ok: true, allowed: true, mode: 'on', day: czToday() });
  assert.deepEqual(hit([`ip:${h(1)}`, `em:${h(200)}`, 'all:com', 'team']), { ok: true, allowed: false, which: 'ip', mode: 'on', day: czToday() });
  assert.equal(gs.store[`${czToday()}|all:com`], '5');
  assert.equal(gs.store[`${czToday()}|em:${h(200)}`], undefined);
  // 3 to one address
  for (let i = 1; i <= 3; i++) assert.equal(hit([`ip:${h(10 + i)}`, `em:${h(7)}`, 'all:com', 'team']).allowed, true);
  assert.equal(hit([`ip:${h(20)}`, `em:${h(7)}`, 'all:com', 'team']).which, 'em');
  // a site-wide cap is named first ("all", whichever site), and a limit that is not a whole number refuses
  assert.equal(hit([`ip:${h(30)}`, `em:${h(30)}`, 'all:com', 'team'], { ...limits, all: 8 }).which, 'all');
  assert.equal(hit([`ip:${h(31)}`, `em:${h(31)}`, 'all:com', 'team'], { ...limits, ip: 'five' }).which, 'ip');
  // each site's total is its own count, under the one limit kind "all" (9.6)
  assert.equal(hit([`ip:${h(32)}`, 'all:org'], { ...limits, all: 1 }).allowed, true);
  assert.equal(hit([`ip:${h(33)}`, 'all:org'], { ...limits, all: 1 }).which, 'all');
  assert.equal(gs.store[`${czToday()}|all:org`], '1');
  assert.equal(gs.store[`${czToday()}|all:com`], '8');
  // busy lock → no answer (ask.js then fails closed)
  gs.state.busy = true;
  assert.deepEqual(hit([`ip:${h(40)}`, 'all:com']), { ok: false, error: 'busy' });
  gs.state.busy = false;

  // the switch
  const mode = (v) => { if (v === undefined) delete gs.store.ASK_MODE; else gs.store.ASK_MODE = v; return hit([`ip:${h(50)}`]); };
  assert.equal(mode(undefined).mode, 'on');
  assert.equal(mode(' NOAUTO ').mode, 'noauto');
  assert.equal(mode('banana').mode, 'noauto');
  const before = JSON.stringify(gs.store);
  gs.store.ASK_MODE = 'off';
  const off = hit([`ip:${h(51)}`, 'all:com']);
  assert.deepEqual(off, { ok: true, allowed: false, which: 'off', mode: 'off', day: czToday() });
  delete gs.store.ASK_MODE;
  assert.equal(JSON.stringify(gs.store), before.replace(/,"ASK_MODE":"banana"/, ''), 'off counts nothing');

  // the clean-up keeps today, yesterday, the token and the switch
  gs.store.ASK_MODE = 'on';
  gs.store['2020-01-01|all'] = '9';
  gs.store[`${plus(-1)}|all`] = '3';
  gs.store[`${plus(-2)}|ip:${h(1)}`] = '1';
  gs.ctx.cleanup();
  assert.equal(gs.store['2020-01-01|all'], undefined);
  assert.equal(gs.store[`${plus(-2)}|ip:${h(1)}`], undefined);
  assert.equal(gs.store[`${plus(-1)}|all`], '3');
  assert.equal(gs.store[`${czToday()}|all:com`], '8');
  assert.equal(gs.store.CIT_ASK_TOKEN, 'tok');
  assert.equal(gs.store.ASK_MODE, 'on');

  // a browser opening the URL learns nothing
  assert.deepEqual(Object.keys(JSON.parse(gs.ctx.doGet().s)).sort(), ['note', 'ok']);
});

test('9.4 the counter\'s undo: same token and keys, each today\'s count down by one, never below 0, under the lock', () => {
  const gs = loadCounter();
  gs.store.CIT_ASK_TOKEN = 'tok';
  const h = (n) => n.toString(16).padStart(16, '0');
  const day = czToday();
  const keys = [`ip:${h(1)}`, `em:${h(2)}`, 'all:org', 'team'];
  const limits = { ip: 20, em: 3, all: 10, team: 400 };
  const undo = (k = keys, token = 'tok') => gs.post({ token, action: 'undo', day, keys: k });
  const count = (k) => gs.store[`${day}|${k}`];

  for (let i = 0; i < 2; i++) assert.equal(gs.post({ token: 'tok', action: 'hit', day, keys, limits }).allowed, true);
  assert.deepEqual(keys.map(count), ['2', '2', '2', '2']);
  assert.deepEqual(undo(), { ok: true });
  assert.deepEqual(keys.map(count), ['1', '1', '1', '1']);
  // only the keys named go down; a key with no count today stays absent; never below 0
  assert.deepEqual(undo([`ip:${h(1)}`, `em:${h(9)}`]), { ok: true });
  assert.equal(count(`ip:${h(1)}`), '0');
  assert.equal(count(`em:${h(9)}`), undefined);
  assert.deepEqual(undo([`ip:${h(1)}`]), { ok: true });
  assert.equal(count(`ip:${h(1)}`), '0');
  // the same door as a hit: the token, the key shapes, no repeats
  assert.deepEqual(undo(keys, 'nope'), { ok: false, error: 'bad token' });
  for (const bad of [['all'], [`em:${addr('raw')}`], ['all:org', 'all:org'], [], 'team']) {
    assert.equal(undo(bad).ok, false, JSON.stringify(bad));
  }
  assert.deepEqual(keys.map(count), ['0', '1', '1', '1'], 'a refused undo changes nothing');
  // a busy lock → no answer, nothing changed
  gs.state.busy = true;
  assert.deepEqual(undo(), { ok: false, error: 'busy' });
  gs.state.busy = false;
  assert.deepEqual(keys.map(count), ['0', '1', '1', '1']);
  // a given-back place can be taken again: the 10th question on .org after an undo
  const full = { ...limits, all: 1 };
  assert.equal(gs.post({ token: 'tok', action: 'hit', day, keys: [`ip:${h(5)}`, 'all:org'], limits: full }).which, 'all');
  undo(['all:org']);
  assert.equal(gs.post({ token: 'tok', action: 'hit', day, keys: [`ip:${h(5)}`, 'all:org'], limits: full }).allowed, true);
});

// ======================= the emails' words =======================

test('lang=es: the Spanish emails; only exactly "es" switches; never an opening ¡', async () => {
  let t = setup();
  await t.send({ lang: 'es' });
  const g = guest().body;
  assert.match(g.subject, /^Precio de su traslado en Cozumel · \S+ \d{1,2} \S+ · 4 personas$/);
  assert.match(g.html, /El precio para 4 personas el \S+ \d{1,2} de \S+ de \d{4}:/);
  assert.ok(g.html.includes('Minivan privada para hasta 6 personas: US$230 en total'));   // §10.10
  assert.ok(g.html.includes('Un solo precio por todo el vehículo, no por persona. Ida y vuelta, impuestos incluidos, ' +
    'mismo precio a cualquier lugar de la isla. Se cobra en pesos mexicanos: MX$4,485 (19.5 pesos por dólar).'));   // §10.11
  assert.ok(!g.html.includes('Precio por vehículo'));
  assert.ok(g.html.includes('Respuesta automática basada en nuestra lista de precios. Nunca envíe datos de ' +
    'tarjeta por correo. Responda a este correo para hablar con una persona.'));
  assert.match(g.html, />Reservar el \S+ \d{1,2} de \S+ para 4 personas</);
  assert.ok(g.html.includes('cierran a las 9 a. m. (hora de Cozumel) del día anterior.'));   // §10.13
  assert.ok(g.html.includes('si hace falta algo más, le responde por correo de 9 a. m. a 5 p. m. (hora de Cozumel).'));   // §11.3
  assert.ok(g.html.startsWith('<') && />Hola:</.test(g.html), '"Hola:" stays');
  assert.equal(team().body.subject.includes('auto price'), true, 'the team email stays in English');
  // one person: "para 1 persona"
  t = setup();
  await t.send({ lang: 'es', people: 1 });
  assert.match(guest().body.html, />Reservar el \S+ \d{1,2} de \S+ para 1 persona</);
  assert.match(guest().body.html, /El precio para 1 persona el /);

  t = setup();
  await t.send({ lang: 'es', people: 41 });
  assert.equal(guest().body.subject, 'Recibimos su pregunta · Cozumel Island Transfers');   // §10.15
  assert.ok(guest().body.html.includes('Gracias por escribir a Cozumel Island Transfers. Una persona de nuestro ' +
    'equipo le responderá por correo entre las 9 a. m. y las 5 p. m., hora de Cozumel (UTC−5); si escribe después de ' +
    'las 5 p. m., le responderemos al día siguiente por la mañana.'));   // §11.3

  for (const lang of ['es-MX', 'ES ', 'fr', undefined]) {
    t = setup();
    await t.send({ lang });
    assert.match(guest().body.subject, lang === 'ES ' ? /^Precio/ : /^Your Cozumel/, String(lang));
  }
});

test('the new emails: no colour set anywhere, the approved hours, none of the banned words', () => {
  const q = (n) => A.quote(n);
  const mails = [];
  for (const lang of ['en', 'es']) {
    for (const reason of [null, 'over40', 'cutoff', 'horizon', 'words', 'full', 'pricefile']) {
      for (const people of [1, 4, 41]) {
        if (!reason && people === 41) continue;
        const g = E.askGuestEmail({ lang, reason, date: plus(10), people, quote: reason ? null : q(people),
          bookUrl: reason ? null : A.bookUrl('https://cozumelislandtransfers.com', plus(10), people) });
        mails.push(['guest', g.subject, g.html, lang], ['copy', g.subject, g.copy, lang]);
        const tm = E.askTeamEmail({ reason, date: plus(10), people, email: addr('guest'), question: 'q', ship: '', context: 'over_40',
          quote: reason ? null : q(people), guest: g, site: 'cozumelislandtransfers.com', test: false,
          nowMs: Date.now(), header: A.askHeader({ reason, date: plus(10), people }) });
        mails.push(['team', tm.subject, tm.html, 'en']);
      }
    }
  }
  // (the supplier names are checked by the private checkers, never spelled out in this public repo)
  const banned = [/24\/7/, /\b5 ?AM\b/i, /same[ -]day/i, /mismo día/i, /\bfleet\b/i,
    /\bour (vans|vehicles|jeeps|cars)\b/i, /airport|aeropuerto/i, /¡/, /\ba year\b/i, /English-speaking driver/i,
    /per person|por persona/i, /whatsapp/i];
  // the one sentence each language has that says the price is NOT per person (9.16, 9.17)
  const notPerPerson = ['One price for the whole vehicle, not per person.', 'Un solo precio por todo el vehículo, no por persona.'];
  for (const [kind, subject, html, lang] of mails) {
    assert.ok(!/color\s*:|background|bgcolor|<font/i.test(html), `${kind}: a colour was set`);
    assert.ok(!/<script|<img|<style/i.test(html), kind);
    let words = `${subject}\n${html.replace(/<[^>]+>/g, ' ')}`;
    for (const s of notPerPerson) words = words.split(s).join(' ');
    for (const re of banned) assert.ok(!re.test(words), `${kind} "${subject}" matched ${re}`);
    if (kind === 'team') continue;            // the team email carries the time it was sent, in English
    if (lang === 'es') {
      // 9.18: every Spanish email writes 9 a. m. and 5 p. m., never AM or PM
      assert.ok(!/\b(AM|PM)\b|\d ?[ap]\.m\./.test(words), `${kind} es: AM/PM left: ${subject}`);
      for (const m of words.matchAll(/\b(\d{1,2}) ([ap]\. m\.)/g)) {
        assert.ok(['9 a. m.', '5 p. m.'].includes(m[0]), `${kind} es: an hour other than 9 a. m. or 5 p. m.: ${m[0]}`);
      }
      continue;
    }
    for (const m of words.matchAll(/\b(\d{1,2}) ?(AM|PM)\b/g)) {
      assert.ok(['9 AM', '5 PM'].includes(`${m[1]} ${m[2]}`), `${kind}: an hour other than 9 AM or 5 PM: ${m[0]}`);
    }
    assert.ok(!/a\. m\.|p\. m\./.test(words), `${kind} en: English untouched`);
  }
  assert.ok(mails.length > 60);
});

// ======================= §9: the order of the emails, the undo, the keys, the words =======================

test('9.3 hello@ first: if it fails, 502 and no email to her at all (codex p09: no false "we have your question")', async () => {
  for (const [name, over] of [['priced', {}], ['held', { people: 41 }], ['Spanish', { lang: 'es' }], ['.org', {}, 'org']]) {
    const t = setup();
    W.resendFail = 'team';
    const res = await t.send(over, name === '.org' ? { host: 'cozumeltransfers.org' } : {});
    assert.equal(res.statusCode, 502, name);
    assert.deepEqual(out(res), { error: A.FAIL_TEXT, mailto: HELLO }, name);
    assert.deepEqual(W.emails.map(e => e.kind), ['team'], `${name}: her email was never tried`);
    assert.equal(guest(), undefined, name);
  }
});

test('9.3 her email starts only once hello@ has answered, even when hello@ is slow', async () => {
  const t = setup();
  W.resendDelay = { team: 300 };
  const res = await t.send();
  assert.equal(out(res).guestMail, true);
  const [tm, g] = W.emails;
  assert.deepEqual([tm.kind, g.kind], ['team', 'guest']);
  assert.ok(g.at >= tm.answered, `hers started ${g.at - tm.answered} ms after hello@ answered`);
});

test('9.3 her email failed: 200 guestMail:false and one short note to hello@, Reply-To her, word for word', async () => {
  // §10.8: the note's subject carries the date as the team email's subject writes it
  assert.equal(E.askFailedEmail({ date: '2026-12-23', people: 4, email: addr('guest') }).subject,
    'Ask us · automatic reply failed · Wed 23 Dec 2026 · 4 people');
  const cases = [
    [{}, addr('guest'), '4 people'],
    [{ people: 1, email: addr('solo') }, addr('solo'), '1 person'],
    [{ people: 41, email: addr("o'brien&co") }, addr("o'brien&co"), 'more than 40 people'],
    [{ lang: 'es', date: czToday() }, addr('guest'), '4 people'],
  ];
  for (const [over, email, people] of cases) {
    const t = setup();
    W.resendFail = 'guest';
    const res = await t.send(over);
    const date = team().body.subject.split(' · ')[1];
    assert.match(date, /^\w{3} \d{1,2} \w{3} \d{4}$/);
    const subject = `Ask us · automatic reply failed · ${date} · ${people}`;
    assert.equal(res.statusCode, 200, subject);
    const o = out(res);
    assert.equal(o.ok, true); assert.equal(o.guestMail, false); assert.equal(o.to, email);
    assert.deepEqual(W.emails.map(e => e.kind), ['team', 'guest', 'note'], subject);
    const n = note().body;
    assert.deepEqual(n.to, [HELLO]);
    assert.equal(n.subject, subject);
    assert.equal(n.reply_to, email);
    assert.equal(n.headers, undefined, 'no X-CIT-Ask (it is not a question) and no Auto-Submitted');
    const shown = email.replace(/&/g, '&amp;').replace(/'/g, '&#39;');
    assert.equal(n.html.replace(/<[^>]+>/g, ''), `The automatic reply to this guest did not go out. Answer by hand: ${shown}.`);
    assert.ok(!/color\s*:|background|bgcolor|<font/i.test(n.html));
    assert.equal(W.undo.length, 0, 'hello@ has the question: nothing given back');
  }
  // the note goes where the team email goes (ASK_TO); §10.1: a note that does not go out means nobody will
  // answer her, so her counts go back and the page tells her to write to hello@ (502)
  try {
    process.env.ASK_TO = `${addr('desk')}, ${addr('boss')}`;
    const t = setup();
    W.resendFail = ['guest', 'note'];
    const res = await t.send();
    assert.equal(res.statusCode, 502);
    assert.deepEqual(out(res), { error: A.FAIL_TEXT, mailto: HELLO });
    assert.deepEqual(note().body.to, [addr('desk'), addr('boss')]);
    assert.deepEqual(team().body.to, [addr('desk'), addr('boss')]);
    assert.equal(W.undo.length, 1);
  } finally { delete process.env.ASK_TO; }
  // no email for her (auto-replies off): nothing fails, no note
  const t = setup();
  W.mode = 'noauto';
  W.resendFail = 'guest';
  await t.send();
  assert.deepEqual(W.emails.map(e => e.kind), ['team']);
});

test('9.3 + 9.4 worst case, hello@ side: a slow counter, hello@ hung, the undo hung → 502 inside 8.5 seconds', async () => {
  const t = setup();
  W.counterDelay = 3500; W.resendHang = 'team'; W.undoHang = true;
  const t0 = Date.now();
  const res = await t.send();
  const took = Date.now() - t0;
  assert.equal(res.statusCode, 502);
  assert.equal(W.undo.length, 1);
  assert.ok(took < 8500, `took ${took} ms`);
});

test('9.3 worst case, her side: a slow counter, her email hung, the note hung → 502, counts back, inside 8.5 seconds', async () => {
  const t = setup();
  W.counterDelay = 3500; W.resendHang = ['guest', 'note'];
  const t0 = Date.now();
  const res = await t.send();
  const took = Date.now() - t0;
  assert.equal(res.statusCode, 502);                       // §10.1: the note did not go out
  assert.deepEqual(out(res), { error: A.FAIL_TEXT, mailto: HELLO });
  assert.deepEqual(W.emails.map(e => e.kind), ['team', 'guest', 'note']);
  assert.equal(W.undo.length, 1);
  assert.ok(took < 8500, `took ${took} ms`);
});

test('9.4 hello@ failed: the counts go back (codex p10, breaker s04b), with the same keys, through the real counter too', async () => {
  // p10: three failed tries with one address, then one that works: 200, not 429
  let t = setup();
  W.resendFail = 'team';
  for (let i = 0; i < 3; i++) assert.equal((await t.send()).statusCode, 502, `try ${i + 1}`);
  W.resendFail = null;
  const res = await t.send();
  assert.equal(res.statusCode, 200);
  assert.equal(out(res).guestMail, true);
  // each undo carried its hit's token, day and keys, and nothing else
  assert.equal(W.undo.length, 3);
  for (let i = 0; i < 3; i++) {
    const hit = W.counter[i].body, u = W.undo[i].body;
    assert.deepEqual(Object.keys(u).sort(), ['action', 'day', 'keys', 'token']);
    assert.equal(u.action, 'undo');
    assert.equal(u.token, hit.token);
    assert.equal(u.day, hit.day);
    assert.deepEqual(u.keys, hit.keys);
    assert.ok(!W.undo[i].raw.includes('@'));
  }
  // s04b: an outage burns none of the site's day. A day of 2: five failures, then two that work, then the cap
  try {
    process.env.ASK_DAILY_MAX = '2';
    t = setup();
    W.resendFail = 'all';
    for (let i = 1; i <= 5; i++) {
      assert.equal((await t.send({ email: addr(`out${i}`) }, { ip: `198.51.100.${i}` })).statusCode, 502, `outage ${i}`);
    }
    W.resendFail = null;
    for (let i = 6; i <= 7; i++) {
      assert.equal((await t.send({ email: addr(`out${i}`) }, { ip: `198.51.100.${i}` })).statusCode, 200, `after ${i}`);
    }
    assert.equal((await t.send({ email: addr('out8') }, { ip: '198.51.100.8' })).statusCode, 503, 'the cap still holds');
  } finally { delete process.env.ASK_DAILY_MAX; }
  // through the real Code.gs: every key back to 0
  const gs = loadCounter();
  gs.store.CIT_ASK_TOKEN = process.env.ASK_TOKEN;
  t = setup();
  W.counterImpl = gs.hit;
  W.resendFail = 'team';
  assert.equal((await t.send()).statusCode, 502);
  const counts = Object.entries(gs.store).filter(([k]) => k.includes('|'));
  assert.equal(counts.length, 4);
  assert.ok(counts.every(([, v]) => v === '0'), JSON.stringify(counts));
});

test('9.4 never an undo except after hello@ failed: not after a cap, a counter failure or her failed email', async () => {
  const cases = [
    ['her cap', () => { W.counterImpl = () => ({ ok: true, allowed: false, which: 'em', mode: 'on' }); }],
    ['a site cap', () => { W.counterImpl = () => ({ ok: true, allowed: false, which: 'all', mode: 'on' }); }],
    ['ASK_MODE off', () => { W.mode = 'off'; }],
    ['the counter down', () => { W.counterBroken = 'down'; }],
    ['the counter answering a web page', () => { W.counterBroken = 'html'; }],
    ['the counter answering HTTP 500', () => { W.counterStatus = 500; }],
    ['her email failed', () => { W.resendFail = 'guest'; }],
    ['auto-replies off', () => { W.mode = 'noauto'; }],
    ['all well', () => {}],
  ];
  for (const [name, setIt] of cases) {
    const t = setup();
    setIt();
    await t.send();
    assert.equal(W.undo.length, 0, name);
  }
});

test('9.4 a hung undo costs at most 2 seconds, in the fetch and in ask.js', async () => {
  let t = setup();
  W.resendFail = 'team'; W.undoHang = true;
  let t0 = Date.now();
  assert.equal((await t.send()).statusCode, 502);
  let took = Date.now() - t0;
  assert.equal(W.undo.length, 1);
  assert.ok(took >= 1900 && took < 3000, `took ${took} ms`);
  // an undo that never settles at all: ask.js's own 2-second wait
  t = setup({ undoCounter: () => new Promise(() => {}) });
  W.resendFail = 'team';
  t0 = Date.now();
  assert.equal((await t.send()).statusCode, 502);
  took = Date.now() - t0;
  assert.ok(took >= 1900 && took < 3000, `took ${took} ms`);
});

test('9.8 an IPv6 address counts as its /64; an IPv4-mapped address as its IPv4; IPv4 as it comes (breaker s02)', async () => {
  const ip = (v, site = 'org') => A.clientIp({ 'x-nf-client-connection-ip': v }, site);
  assert.equal(ip('2001:db8:4d2:7::1'), '2001:0db8:04d2:0007');
  assert.equal(ip('2001:DB8:4D2:7:ffff:1:2:3'), '2001:0db8:04d2:0007');
  assert.equal(ip('2001:db8::1'), '2001:0db8:0000:0000');
  assert.equal(ip('::1'), '0000:0000:0000:0000');
  assert.equal(ip('fe80::1:2:3:4'), 'fe80:0000:0000:0000');
  assert.equal(ip('2001:db8:1:2:3:4:192.0.2.1'), '2001:0db8:0001:0002');
  assert.equal(ip('::ffff:203.0.113.7'), '203.0.113.7');
  assert.equal(ip('::FFFF:cb00:7107'), '203.0.113.7');
  assert.equal(ip('0:0:0:0:0:ffff:203.0.113.7'), '203.0.113.7');
  assert.equal(ip('203.0.113.7'), '203.0.113.7');
  assert.equal(ip('203.0.113.7, 10.0.0.1'), '203.0.113.7');
  assert.equal(ip('not an ip'), 'unknown');
  assert.equal(A.clientIp({ 'x-nf-client-connection-ip': '172.70.1.1', 'cf-connecting-ip': '2001:db8:4d2:7::9' }, 'com'),
    '2001:0db8:04d2:0007');
  // s02: a new address in one /64 for every send, on both sites: 20 go, the 21st is refused; another /64 goes
  try {
    process.env.ASK_DAILY_MAX = '100';
    for (const host of ['cozumeltransfers.org', 'cozumelislandtransfers.com']) {
      const t = setup();
      const from = (v6) => (host === 'cozumeltransfers.org' ? { host, ip: v6 }
        : { host, ip: '172.68.1.1', headers: { 'cf-connecting-ip': v6 } });
      const codes = [];
      for (let i = 1; i <= 21; i++) {
        codes.push((await t.send({ email: addr(`stranger${i}`) }, from(`2001:db8:4d2:7::${i.toString(16)}`))).statusCode);
      }
      assert.deepEqual(codes, [...Array(20).fill(200), 503], host);
      assert.equal((await t.send({ email: addr('neighbour') }, from('2001:db8:4d2:8::1'))).statusCode, 200, host);
    }
  } finally { delete process.env.ASK_DAILY_MAX; }
  // a mapped address and its IPv4 share one count
  const t = setup();
  await t.send({ email: addr('m1') }, { ip: '::ffff:198.51.100.5' });
  await t.send({ email: addr('m2') }, { ip: '198.51.100.5' });
  assert.equal(W.counter[0].body.keys[0], W.counter[1].body.keys[0]);
});

test('9.9 one Gmail inbox is one address: its dots and googlemail.com fold in; other domains keep their dots', async () => {
  const gm = (local, domain = 'gmail.com') => addr(local, domain);
  assert.equal(A.emailKey(gm('Cit.Test.Fixture+ship', 'GoogleMail.com')), gm('cittestfixture'));
  assert.equal(A.emailKey(gm('cit.test.fixture')), A.emailKey(gm('cittestfixture')));
  assert.equal(A.emailKey(addr('a.b+x')), addr('a.b'));
  assert.notEqual(A.emailKey(addr('a.b')), A.emailKey(addr('ab')));
  assert.equal(A.emailKey(gm('a.b', 'gmail.com.example')), gm('a.b', 'gmail.com.example'));
  // codex p03b: six spellings of one inbox from six IPs: three go, then 429
  const t = setup();
  const spellings = [gm('cit.test.fixture'), gm('cit.test.fix.ture'), gm('cit.test.fixture', 'googlemail.com'),
    gm('cittestfixture'), gm('c.i.t.test.fixture+tag'), gm('CIT.TEST.FIXTURE')];
  const codes = [];
  for (const [i, email] of spellings.entries()) {
    codes.push((await t.send({ email }, { ip: `198.51.100.${60 + i}` })).statusCode);
  }
  assert.deepEqual(codes, [200, 200, 200, 429, 429, 429]);
  assert.equal(W.emails.filter(e => e.guest).length, 3);
});

test('9.10 a counter answer with an HTTP status other than 2xx is no answer, whatever its body says (codex p08)', async () => {
  const real = global.fetch;
  const call = () => A.hitCounter({ url: COUNTER_URL, token: 't', day: czToday(), keys: ['team'], limits: { team: 1 } });
  try {
    for (const status of [503, 500, 404, 302, 429]) {
      global.fetch = async () => resp(status, { ok: true, allowed: true, mode: 'on' });
      assert.equal(await call(), null, String(status));
    }
    global.fetch = async () => resp(200, { ok: true, allowed: true, mode: 'on' });
    assert.deepEqual(await call(), { allowed: true, which: '', mode: 'on' });
  } finally { global.fetch = real; }
  // through the handler: closed, nothing sent, nothing given back
  for (const status of [500, 503]) {
    const t = setup();
    W.counterStatus = status;
    const res = await t.send();
    assert.equal(res.statusCode, 503, String(status));
    assert.deepEqual(out(res), { error: A.FAIL_TEXT, mailto: HELLO });
    assert.equal(W.emails.length + W.undo.length, 0);
  }
});

test('9.11 hold words: the airport, a flight, a mobility aid, a booking made, one way, money back; the Ship box too', async () => {
  const v = (over) => A.validate({ ...JSON.parse(req().body), ...over }).value;
  const now = Date.now();
  const held = [
    'Pick us up at the air port', 'from the air-port please', 'Do you go to the airports?', 'Al aeropuerto',
    'Pode nos buscar no aeroporto?', "Une navette pour l'aéroport", 'aeroport', 'CZM to the pier', 'Our flight lands at noon',
    'two flights', 'Nuestro vuelo sale a las 6', 'los vuelos', 'My mother uses a wheel chair', 'a wheel-chair',
    'a wheelchair', 'my dad has a walker', 'two walkers', 'mi mamá usa andadera', 'We already booked for Tuesday',
    'Ya reservé para el martes', 'ya reserve', 'ya reservamos', 'Ya pagué', 'ya pague', 'ya pagamos el transporte',
    'Can I change my booking?', 'about my reservation', 'Sobre mi reserva', 'mi reservación del martes',
    'mi reservacion', 'booking number CZ123', 'booking no. 55', 'booking #55', 'Solo ida, por favor', 'sólo ida',
    'one way only', 'a one-way ride', 'oneway', 'I want my money back', 'Quiero una devolución', 'devolucion',
  ];
  for (const q of held) {
    assert.equal(A.preScreen(v({ question: q }), now), 'words', `question: ${q}`);
    assert.equal(A.preScreen(v({ ship: q.slice(0, 60) }), now), 'words', `ship: ${q}`);
  }
  // codex p15b, through the handler, and the same in the Ship box
  for (const q of ['Pick us up at the airport', 'Can you pick us up at Aeroporto de Cozumel?',
    'pickup at the air port please', 'from the air-port', 'Aeropuerto']) {
    let t = setup();
    assert.equal(out(await t.send({ question: q })).detail, 'held_words', q);
    assert.ok(!/US\$|MX\$|href=/.test(guest().body.html), q);
    t = setup();
    assert.equal(out(await t.send({ ship: q })).detail, 'held_words', `ship: ${q}`);
  }
  // these stay priced: plain questions, and every ship name in the list in the Ship box
  for (const q of ['4 of us from the cruise pier, what time should we book?', 'Do you take cards?',
    'Can we stop for photos on the way?', 'We are 6 adults and a baby', 'Is the price per person?']) {
    const t = setup();
    assert.equal(out(await t.send({ question: q })).detail, 'priced', q);
    assert.equal(W.emails.length, 2, q);
  }
  const ships = require('../../../data/cozumel-ships.json').ships.map(s => s.name);
  assert.equal(ships.length, 144);
  for (const ship of ships) assert.equal(A.preScreen(v({ ship }), now), null, ship);
});

test('9.12 the peso rate is one figure: create-checkout.js and index.html match prices.json, and their comments say so', () => {
  const root = path.join(__dirname, '../../..');
  const fx = PRICES.fx_mxn_per_usd;
  for (const file of ['netlify/functions/create-checkout.js', 'index.html']) {
    const src = fs.readFileSync(path.join(root, file), 'utf8');
    const found = [...src.matchAll(/const FX_MXN_PER_USD = ([\d.]+);/g)].map(m => Number(m[1]));
    assert.deepEqual(found, [fx], `${file}: FX_MXN_PER_USD = prices.json's fx (${fx})`);
    assert.ok(src.includes('and fx in prices.json'), `${file}: the twin comment names prices.json`);
  }
});

test('9.13 her own address\'s cap: the sentence word for word, on the server and on the page', async () => {
  assert.equal(A.CAP_TEXT, 'You’ve sent us several questions today. If we haven’t answered yet, write to ' +
    'hello@cozumelislandtransfers.com and we’ll reply between 9 AM and 5 PM Cozumel time.');
  // the real page script shows it for a 429, and FAIL_TEXT for any other refusal
  const t = setup();
  for (const [status, shown] of [[429, A.CAP_TEXT], [503, A.FAIL_TEXT], [502, A.FAIL_TEXT]]) {
    const page = runPage(t);
    page.answer = async () => ({ statusCode: status, body: JSON.stringify({ error: 'the page shows its own words' }) });
    page.touch();
    page.clock += 5000;
    await page.submit({ email: addr('cap'), date: plus(10), people: 4 });
    assert.equal(page.els.askFail.textContent, shown, String(status));
    assert.equal(page.els.askFail.hidden, false, String(status));
  }
});

test('9.14 the team email: under the Email row, "Typed by a website visitor…", one line, no colour', async () => {
  const line = '<tr><td colspan="2" style="padding:3px 0;vertical-align:top">Typed by a website visitor. ' +
    'Links in it are not checked: don’t open them.</td></tr>';
  for (const [name, over, mode] of [['priced', {}], ['held', { people: 41 }], ['Spanish', { lang: 'es' }], ['noauto', {}, 'noauto']]) {
    const t = setup();
    if (mode) W.mode = mode;
    await t.send(over);
    const tm = team().body.html;
    assert.ok(tm.includes(`<td style="padding:3px 0;vertical-align:top">${addr('guest')}</td></tr>${line}</table>`), name);
    assert.equal(tm.split('Typed by a website visitor').length, 2, `${name}: once`);
    assert.ok(!/color\s*:|background|bgcolor|<font/i.test(tm), `${name}: no colour`);
    if (!mode) assert.ok(!guest().body.html.includes('Typed by a website visitor'), `${name}: not in her email`);
  }
});

test('9.16 – 9.19 the price and cutoff emails, word for word, in English and Spanish', () => {
  const lines = (h) => h.replace(/<[^>]+>/g, '\n').split('\n').map(s => s.trim()).filter(Boolean);
  const mail = (lang, reason) => E.askGuestEmail({ lang, reason, date: '2027-01-14', people: 4,
    quote: reason ? null : A.quote(4), bookUrl: reason ? null : 'https://cozumelislandtransfers.com/?x=1' }).html;
  // 9.16
  const en = lines(mail('en', null));
  assert.ok(en.includes('Your price for 4 people on Thursday, January 14, 2027:'));
  let i = en.indexOf('Private minivan, up to 6 people: US$230 in total');
  assert.ok(i > 0);
  assert.equal(en[i + 1], 'One price for the whole vehicle, not per person. Round trip, taxes included, same price ' +
    'anywhere on the island. Charged in Mexican pesos: MX$4,485 (19.5 pesos per US dollar).');
  assert.ok(!en.some(l => /Per vehicle|Thank you for writing/.test(l)));
  // 9.17
  const es = lines(mail('es', null));
  assert.ok(es.includes('El precio para 4 personas el jueves 14 de enero de 2027:'));   // §11.3
  i = es.indexOf('Minivan privada para hasta 6 personas: US$230 en total');   // §10.10
  assert.ok(i > 0);
  assert.equal(es[i + 1], 'Un solo precio por todo el vehículo, no por persona. Ida y vuelta, impuestos incluidos, ' +
    'mismo precio a cualquier lugar de la isla. Se cobra en pesos mexicanos: MX$4,485 (19.5 pesos por dólar).');   // §10.11
  assert.ok(es.includes('Reservar el jueves 14 de enero para 4 personas'));
  assert.equal(es[0], 'Hola:');
  // 9.19
  const cen = lines(mail('en', 'cutoff')).join(' ');
  assert.ok(cen.includes('We arrange a late booking by hand when we can. We answer between 9 AM and 5 PM Cozumel ' +
    'time, so a question sent in the evening about the next day may reach us too late.'));
  assert.ok(!cen.includes('office hours'));
  const ces = lines(mail('es', 'cutoff')).join(' ');
  assert.ok(ces.includes('planeamos los traslados de cada día a las 9 a. m. (hora de Cozumel) del día anterior. ' +
    'Cuando es posible, atendemos las reservas de último momento. Respondemos de 9 a. m. a 5 p. m. (hora de ' +
    'Cozumel), así que quizá no alcancemos a contestar a tiempo una pregunta enviada por la noche sobre el día siguiente.'));   // §10.16
  assert.ok(!/a mano|horario de oficina/.test(ces));
});

test('9.20 privacy.html says what the booking statistics keep', () => {
  const p = fs.readFileSync(path.join(__dirname, '../../../privacy.html'), 'utf8');
  assert.ok(p.includes('We use them to answer you and keep them in our mailbox. Our booking statistics note the group ' +
    'size and whether we sent a price, never your email address or your question.'));
  assert.ok(!p.includes('We use them only to answer you'));
});

// ======================= the funnel, and the headers pass-through =======================

test('E10 form_sent: logged once per question with only {sid, step, pax, source, detail}', async () => {
  let t = setup();
  await t.send({ people: 41 });
  assert.deepEqual(t.calls.log, [{ sid: 'k3j4h5g6f7d8s9', step: 'form_sent', pax: 41, source: 'ask', detail: 'held_over40' }]);
  t = setup();
  await t.send({ sid: 'bad sid <script>' });
  assert.deepEqual(t.calls.log[0], { sid: 'badsidscript', step: 'form_sent', pax: 4, source: 'ask', detail: 'priced' });

  // a funnel that never answers costs at most 1.5 seconds
  t = setup({ logStep: () => new Promise(() => {}) });
  const t0 = Date.now();
  assert.equal((await t.send()).statusCode, 200);
  assert.ok(Date.now() - t0 < 2500);
  // the real logStep carries it, sanitized, to the funnel's web app
  reset();
  assert.equal(await funnelLib.logStep({ sid: 'abc', step: 'form_sent', pax: 4, source: 'ask', detail: 'held_over40' }), true);
  assert.equal(W.funnel.at(-1).action, 'record');
  assert.equal(W.funnel.at(-1).event.step, 'form_sent');
  assert.equal(W.funnel.at(-1).event.detail, 'held_over40');
});

test('E10 form_sent is last in _funnel.js EXTRA_STEPS and in cit_funnel STEPS, with its label', () => {
  assert.equal(funnelLib.EXTRA_STEPS.at(-1), 'form_sent');
  assert.equal(funnelLib.ALL_STEPS.at(-1), 'form_sent');
  assert.equal(funnelLib.ALL_STEPS.indexOf('form_sent'), funnelLib.ALL_STEPS.length - 1);
  assert.equal(funnelLib.STEP_LABEL.form_sent, 'Sent an Ask us question');
  const gs = fs.readFileSync(path.join(__dirname, '../../../apps_script/cit_funnel/Code.gs'), 'utf8');
  const list = gs.match(/var STEPS = \[([\s\S]*?)\];/)[1].replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
  const steps = [...list.matchAll(/'([a-z_]+)'/g)].map(m => m[1]);
  assert.equal(steps.at(-1), 'form_sent');
  assert.equal(steps.filter(s => s === 'form_sent').length, 1);
  assert.match(gs, /form_sent:\s*'Sent an Ask us question'/);
});

test('_cit.sendEmail passes headers through, and every existing caller sends exactly what it sent before', async () => {
  reset();
  await cit.sendEmail({ to: HELLO, subject: 's', html: '<p>h</p>', replyTo: addr('guest'), idempotencyKey: 'k1' });
  assert.deepEqual(Object.keys(W.emails.at(-1).body), ['from', 'to', 'subject', 'html', 'reply_to']);
  await cit.sendEmail({ to: HELLO, subject: 's', html: 'h', headers: {} });
  assert.deepEqual(Object.keys(W.emails.at(-1).body), ['from', 'to', 'subject', 'html']);
  await cit.sendEmail({ to: HELLO, subject: 's', html: 'h', headers: { 'X-CIT-Ask': 'v1' } });
  assert.deepEqual(W.emails.at(-1).body.headers, { 'X-CIT-Ask': 'v1' });
});

test('the module wires the real handler and the preview page renders the new emails', async () => {
  assert.equal(typeof ask.handler, 'function');
  const preview = require('../preview-emails');
  const res = await preview.handler({ queryStringParameters: {} });
  assert.equal(res.statusCode, 200);
  for (const key of ['ask-price', 'ask-price-es', 'ask-held', 'ask-held-cutoff-es', 'ask-team', 'ask-team-held', 'ask-failed']) {
    assert.ok(res.body.includes(`title="${key}"`), key);
  }
  // the two team cards show the address row; the four guest cards carry no address
  const card = (key) => (res.body.match(new RegExp(`title="${key}" srcdoc="([^"]*)"`)) || [, ''])[1].replace(/&quot;/g, '"');
  assert.match(card('ask-team'), /<td[^>]*>Email<\/td><td[^>]*>linda\.harper@example\.com<\/td>/);
  assert.match(card('ask-team-held'), /<td[^>]*>Email<\/td><td[^>]*>r\.kingsley@example\.com<\/td>/);
  // §10.9: the "automatic reply failed" note has its card, built by askFailedEmail
  assert.ok(res.body.includes('Subject: <b>Ask us · automatic reply failed · Thu 14 Jan 2027 · 4 people</b>'));
  assert.equal(card('ask-failed').replace(/<[^>]+>/g, ''),
    'The automatic reply to this guest did not go out. Answer by hand: linda.harper@example.com.');
  for (const key of ['ask-price', 'ask-price-es', 'ask-held', 'ask-held-cutoff-es']) {
    assert.ok(card(key).length > 500 && !/@example\.com/.test(card(key)), key);
  }
  assert.deepEqual(W.forbidden, []);
});

// ======================= §10 (round 3): the note, the hold-word lists, a met cap, mail that cannot arrive =======================

const emKeyOf = (a) => `em:${A.hash('test-salt', A.emailKey(a))}`;
const kinds = () => W.emails.map(e => `${e.kind}:${e.status}`);

test('10.1 _cit.sendEmail puts the HTTP status on the error it always threw; a rate limit is told by it or by its words', async () => {
  // the same error as before (same message), now with err.status; a success answers as before
  reset();
  W.resendPlan = { note: [429, 500] };
  for (const [status, message] of [[429, 'Resend: Too many requests'], [500, 'Resend: fake Resend failure']]) {
    const err = await cit.sendEmail({ to: HELLO, subject: 's', html: 'h' }).then(() => null, (e) => e);
    assert.ok(err instanceof Error, String(status));
    assert.equal(err.message, message);
    assert.equal(err.status, status);
  }
  assert.deepEqual(await cit.sendEmail({ to: HELLO, subject: 's', html: 'h' }), { id: 'fake_3' });
  // what counts as a rate limit: the 429 status, or the words; "separate" or "generate" do not
  const rate = [Object.assign(new Error('Resend: Too many requests'), { status: 429 }),
    new Error('Resend: rate limit exceeded'), new Error('Resend: rate_limit_exceeded'), new Error('Rate-limited, slow down'),
    new Error('HTTP 429'), new Error('RateLimit')];
  const notRate = [Object.assign(new Error('Resend: fake Resend failure'), { status: 500 }), new Error('no answer in 4.5 seconds'),
    new Error('Resend: separate the addresses with a comma'), new Error('generated by'), new Error('accurate'),
    new Error('id re_14290'), new Error('no time left to try it'), null, undefined, {}];
  for (const e of rate) assert.equal(A.isRateLimit(e), true, String(e && e.message));
  for (const e of notRate) assert.equal(A.isRateLimit(e), false, String(e && e.message));
});

test('10.1 her email fails, not a rate limit: the note goes at once and reaches hello@ → 200 guestMail:false, nothing given back', async () => {
  const t = setup();
  W.resendPlan = { guest: [500] };
  const res = await t.send();
  assert.equal(res.statusCode, 200);
  assert.deepEqual(out(res), { ok: true, guestMail: false, to: addr('guest'), detail: 'priced' });
  assert.deepEqual(kinds(), ['team:200', 'guest:500', 'note:200']);
  const [, g, n] = W.emails;
  assert.ok(n.at - g.answered < 300, `the note started ${n.at - g.answered} ms after her failure`);
  assert.equal(W.undo.length, 0);
});

test('10.1 her email hits Resend\'s rate limit (429): the note waits 1.1 seconds, then reaches hello@ → 200', async () => {
  const t = setup();
  W.resendPlan = { guest: [429] };
  const res = await t.send();
  assert.equal(res.statusCode, 200);
  assert.deepEqual(out(res), { ok: true, guestMail: false, to: addr('guest'), detail: 'priced' });
  assert.deepEqual(kinds(), ['team:200', 'guest:429', 'note:200']);
  const [, g, n] = W.emails;
  assert.ok(n.at - g.answered >= 1100, `the note started ${n.at - g.answered} ms after her 429`);
  assert.ok(n.at - g.answered < 1600, `…and not much later: ${n.at - g.answered} ms`);
  assert.equal(W.undo.length, 0);
});

test('10.1 the note hits the rate limit: after 1.1 seconds it is tried once more; the retry goes → 200', async () => {
  for (const hers of [429, 500]) {                 // the note's rate limit is retried whatever hers was
    const t = setup();
    W.resendPlan = { guest: [hers], note: [429, 200] };
    const res = await t.send();
    assert.equal(res.statusCode, 200, String(hers));
    assert.equal(out(res).guestMail, false);
    assert.deepEqual(kinds(), ['team:200', `guest:${hers}`, 'note:429', 'note:200']);
    const [, g, n1, n2] = W.emails;
    if (hers === 429) assert.ok(n1.at - g.answered >= 1100, `first note ${n1.at - g.answered} ms after her 429`);
    else assert.ok(n1.at - g.answered < 300, 'not a rate limit: the note at once');
    assert.ok(n2.at - n1.answered >= 1100, `the retry started ${n2.at - n1.answered} ms after the note's 429`);
    assert.equal(W.undo.length, 0);
  }
});

test('10.1 her email 429, the note 429, the retry 429 → the counts go back and 502 (write to hello@), inside 8.5 seconds', async () => {
  const t = setup();
  W.resendPlan = { guest: [429], note: [429, 429, 200] };
  const t0 = Date.now();
  const res = await t.send();
  const took = Date.now() - t0;
  assert.equal(res.statusCode, 502);
  assert.deepEqual(out(res), { error: A.FAIL_TEXT, mailto: HELLO });
  assert.deepEqual(kinds(), ['team:200', 'guest:429', 'note:429', 'note:429'], 'one retry, no more');
  assert.equal(W.undo.length, 1);
  assert.deepEqual(W.undo[0].body.keys, W.counter[0].body.keys, 'the same keys as the hit');
  assert.ok(Object.values(W.counts).every(n => n === 0), JSON.stringify(W.counts));
  const [, g, n1, n2] = W.emails;
  assert.ok(n1.at - g.answered >= 1100 && n2.at - n1.answered >= 1100);
  assert.ok(took < 8500, `took ${took} ms`);
});

test('10.1 her email 429, the note 429, the retry 429 at the slowest timing that leaves room for all three (DNS 1 s, counter 2.5 s, undo and funnel hung) → 502 inside 8.5 seconds', async () => {
  const t = setup({ mailDomainOk: () => new Promise(() => {}), logStep: () => new Promise(() => {}) });
  W.counterDelay = 2500; W.undoHang = true;
  W.resendPlan = { guest: [429], note: [429, 429] };
  const t0 = Date.now();
  const res = await t.send();
  const took = Date.now() - t0;
  assert.equal(res.statusCode, 502);
  assert.deepEqual(out(res), { error: A.FAIL_TEXT, mailto: HELLO });
  assert.deepEqual(kinds(), ['team:200', 'guest:429', 'note:429', 'note:429'], 'both waits and the retry happened');
  assert.equal(W.undo.length, 1);
  assert.ok(took > 7000 && took < 8500, `took ${took} ms`);
});

test('10.1 the note fails, not a rate limit: no retry, the counts go back, 502', async () => {
  const t = setup();
  W.resendPlan = { guest: [500], note: [500, 200] };
  const res = await t.send();
  assert.equal(res.statusCode, 502);
  assert.deepEqual(out(res), { error: A.FAIL_TEXT, mailto: HELLO });
  assert.deepEqual(kinds(), ['team:200', 'guest:500', 'note:500']);
  assert.equal(W.undo.length, 1);
});

test('10.1 every path ends inside 8.5 seconds with DNS (1 s), the counter (3.9 s) and the minivan check (4 s) at their limits', async () => {
  reset();
  W.counterDelay = 3900; W.undoHang = true;
  const paths = [
    // name, the answers to this question's emails, a change to the counter's answer, status, the emails tried
    ['hello@ hung', { team: ['hang'] }, null, 502, ['team']],
    ['hello@ fails at once', { team: [500] }, null, 502, ['team']],
    ['hello@ slow, hers hung, the note hung', { team: [{ delay: 300 }], guest: ['hang'], note: ['hang'] }, null, 502, ['team', 'guest', 'note']],
    ['hers hung, the note goes', { guest: ['hang'] }, null, 200, ['team', 'guest', 'note']],
    // her 429 arrives with about 3.45 s left: too little for the 1.1 s wait, the note's least share and the
    // undo's 2 s, so the note is not tried and she is told to write in; her 500 sends the note at once, and
    // its 429 leaves no time for the retry
    ['hers 429, the note 429, the retry 429', { guest: [429], note: [429, 429] }, null, 502, ['team', 'guest']],
    ['hers 429 late, the note 429', { guest: [{ delay: 600, status: 429 }], note: [429, 429] }, null, 502, ['team', 'guest']],
    ['hers 500, the note 429, the retry 429', { guest: [500], note: [429, 429] }, null, 502, ['team', 'guest', 'note']],
    ['hello@ only (noauto), hello@ hung', { team: ['hang'] }, (a) => { a.mode = 'noauto'; }, 502, ['team']],
    ['capped, the funnel hung', {}, (a) => { a.allowed = false; a.which = 'ip'; }, 503, []],
    ['all well, the funnel hung', {}, null, 200, ['team', 'guest']],
  ];
  const change = {};
  paths.forEach(([, plan, ch], i) => {
    W.resendPlanFor[addr(`worst${i}`)] = JSON.parse(JSON.stringify(plan));
    if (ch) change[emKeyOf(addr(`worst${i}`))] = ch;
  });
  W.counterImpl = (b) => {
    const answer = fakeCounter(b);
    const ch = change[b.keys.find(k => k.startsWith('em:'))];
    if (ch) ch(answer);
    return answer;
  };
  const runs = await Promise.all(paths.map(async ([name, , , status, tried], i) => {
    const handler = ask.makeHandler({
      minivanFree: () => new Promise(() => {}), logStep: () => new Promise(() => {}),
      mailDomainOk: () => new Promise(() => {}), now: Date.now,
    });
    const t0 = Date.now();
    const res = await handler(req({ email: addr(`worst${i}`) }, { ip: `198.51.100.${100 + i}` }));
    return { name, status, tried, i, took: Date.now() - t0, res };
  }));
  for (const { name, status, tried, i, took, res } of runs) {
    assert.equal(res.statusCode, status, name);
    assert.ok(took < 8500, `${name}: took ${took} ms`);
    const who = addr(`worst${i}`);
    const mine = W.emails.filter(e => (e.kind === 'guest' ? [].concat(e.body.to)[0] : e.body.reply_to) === who);
    if (tried) assert.deepEqual(mine.map(e => e.kind), tried, name);
    if (status === 502) assert.ok(W.undo.some(u => u.body.keys.includes(emKeyOf(who))), `${name}: counts given back`);
  }
  // the limits were really met, not avoided: the slowest path used nearly the whole budget
  assert.ok(Math.max(...runs.map(r => r.took)) > 7000, runs.map(r => `${r.name} ${r.took}`).join('; '));
});

test('10.2 hello@\'s email says what was decided, not that it went: "auto price", "What the automatic reply says"', async () => {
  const q = A.quote(4);
  const g = E.askGuestEmail({ lang: 'en', reason: null, date: '2026-12-23', people: 4, quote: q,
    bookUrl: 'https://cozumelislandtransfers.com/?x=1' });
  const tm = E.askTeamEmail({ reason: null, date: '2026-12-23', people: 4, email: addr('guest'), question: 'q', ship: '',
    context: '', quote: q, guest: g, site: 'cozumelislandtransfers.com', test: false, nowMs: Date.now(), header: 'v1' });
  assert.equal(tm.subject, 'Ask us · Wed 23 Dec 2026 · 4 people · auto price');
  assert.ok(tm.html.includes('<td style="padding:3px 0;vertical-align:top">automatic price (Private minivan, US$230 / MX$4,485)</td>'));
  assert.ok(tm.html.includes('<p style="margin:0 0 11px"><b>What the automatic reply says</b></p>\n' +
    '<p style="margin:0 0 11px;font-size:12.5px">If it fails to go out, you get a second email: “automatic reply ' +
    'failed”. If that cannot go out either, the guest is told on screen to write to hello@.</p>\n'));   // §11.4, §12.7
  assert.ok(!/price sent|What the guest was sent/.test(tm.subject + tm.html));
  // held outcomes keep their words
  const held = E.askTeamEmail({ reason: 'words', date: '2026-12-23', people: 4, email: addr('guest'), question: 'q', ship: '',
    context: '', quote: null, guest: null, site: 'cozumeltransfers.org', test: true, nowMs: Date.now(), header: 'v1' });
  assert.equal(held.subject, 'Ask us · Wed 23 Dec 2026 · 4 people · held: hold word · TEST .org');
  assert.ok(held.html.includes('<td style="padding:3px 0;vertical-align:top">held: hold word</td>'));
  // through the handler
  let t = setup();
  await t.send();
  assert.match(team().body.subject, / · 4 people · auto price$/);
  assert.ok(team().body.html.includes('If it fails to go out, you get a second email: “automatic reply failed”. If that ' +
    'cannot go out either, the guest is told on screen to write to hello@.'));   // §11.4, §12.7
  t = setup();
  await t.send({ people: 41 });
  assert.match(team().body.subject, / · more than 40 people · held: over 40$/);
});

// §10.3, word for word as the contract lists them
const MUST_HOLD = [
  'Our booking is for 4 people, can we change it to 6?',
  'We have a reservation for Jan 12 for 4, can we add 2 more people?',
  'We booked for Thursday, can we change the pickup time?',
  'I booked yesterday for Thursday, can I change the time?',
  'We paid already, where do we meet the driver?',
  'My confirmation number is 48213, can we change the pickup time?',
  'Can I change my booking to 6 people?',
  'I need to change the date of my reservation',
  'Ya tenemos reservación para 4 personas',
  'Tenemos una reserva para el jueves, ¿podemos cambiar la hora?',
  'Hice una reservación para el 12, ¿puedo cambiar la hora?',
  'Reservé para el jueves, ¿puedo agregar 2 personas?',
  'Pagué ayer, ¿dónde nos vemos?',
  'Mi número de confirmación es 48213',
  'Our plane lands at 2pm, can you pick us up?',
  'We fly in on the 12th, can you meet us?',
  'We are flying into Cozumel on Friday',
  'Recogernos en el aerop. de Cozumel',
  'Llegamos en avión el viernes',
  'My mother uses a power chair',
  'My dad uses a rollator',
  'She uses a walker',
  'Mi papá usa bastón',
  'Mi mamá usa andadera',
];
const MUST_PRICE = [
  'Hi, this is Sarah Walker. How much for a van for 4 on our port day?',
  'Before I make my booking, how much is it for 4 people to Mr Sanchos?',
  'I want to make my reservation for 4 people, what is the total?',
  'Can I make a reservation for 4 people?',
  'How do we book for 6?',
  'Do I get a confirmation email after I book?',
  '¿Cómo hago mi reservación para 4 personas?',
  '¿Cómo reservamos para 6 personas?',
  'We are tourists on the Carnival Breeze, what is the price for 4?',
  '¿Es sencillo encontrar al chofer?',
  'We arrive at the pier at 8 AM, can you pick us up?',
  'We dock at the International Pier, how much for 4?',
  // (and still)
  '4 of us from the cruise pier, what time should we book?',
  'Do you take cards?',
  'Can we stop for photos on the way?',
  'We are 6 adults and a baby',
  'Is the price per person?',
];
// Round 3's own 40, realistic cruise-guest questions: 20 plain price questions and 20 that need a person.
const OWN_PRICE = [
  'How much for 5 of us from Puerta Maya to Playa Mia and back?',
  "We're 4 adults on the Allure of the Seas. What does a round trip to Paradise Beach cost?",
  'Can you take us downtown to San Miguel and back to the ship by 3:30?',
  'Do you have car seats for a toddler?',
  'Will the driver wait for us at the beach or come back later?',
  'Booking no later than tonight is fine? How much for 4?',
  'We are 2 couples, can we share one van?',
  'What time should we be picked up if we dock at 7 AM?',
  'Is the tip included or should we bring cash?',
  'Can I make my booking with a debit card?',
  "We'd like to reserve for Thursday, 4 adults. What's the total?",
  'Is it one price for the van or per person?',
  "What's the best way to book for two families?",
  'Our cruise is the Carnival Celebration, 4 of us, what is the price?',
  'Our all aboard time is 4:30, what is the latest pickup from the beach?',
  '¿Cuánto cuesta para 6 personas del muelle a Chankanaab?',
  '¿Pueden llevarnos al centro y regresarnos al barco?',
  '¿Tienen planes para grupos de 8 personas?',
  'Is there one way to pay, card only?',
  'Thanks! - Tom Walker',
];
const OWN_HOLD = [
  'We booked a van for Tuesday but our ship changed the port day, can we move it?',
  'I already paid online, do I need to bring the receipt?',
  'Can we get a refund if the ship skips Cozumel?',
  'My husband is in a wheelchair, can he ride in the van?',
  'We land at the Cozumel airport at noon and need a ride to the pier.',
  'Can you give us a discount for 3 vans?',
  'I need an invoice with my company name',
  'My confirmation code is CIT-AB12CD, is pickup still at 10?',
  'We reserved for 4 but now we are 6',
  'We have a booking for Thursday, can we add one more?',
  'Mi esposo usa silla de ruedas',
  'Ya pagamos, ¿dónde está el chofer?',
  'Necesito cancelar mi reservación',
  'Hicimos una reserva para el lunes, ¿podemos cambiar la hora?',
  'I just booked for Friday, can you confirm the pickup time?',
  'Our reservation number is 48213, what time is pickup?',
  'We flew in last night, can you pick us up at our hotel?',
  'My father has a rollator and cannot climb steps',
  'Booked with you for Friday - can we push pickup to 10?',
  'We have 2 walkers, will they fit?',
];

test('10.3 hold words: every MUST HOLD held and every MUST PRICE priced, in the question and in the Ship box', async () => {
  assert.deepEqual([MUST_HOLD.length, MUST_PRICE.length, OWN_PRICE.length, OWN_HOLD.length], [24, 17, 20, 20]);
  const v = (over) => A.validate({ ...JSON.parse(req().body), ...over }).value;
  const now = Date.now();
  const wrong = [];
  for (const [list, want] of [[MUST_HOLD, 'words'], [OWN_HOLD, 'words'], [MUST_PRICE, null], [OWN_PRICE, null]]) {
    for (const q of list) {
      if (A.preScreen(v({ question: q }), now) !== want) wrong.push(`question ${want ? 'priced' : 'held'}: ${q}`);
      if (A.preScreen(v({ ship: q.slice(0, A.MAX_SHIP) }), now) !== want) wrong.push(`ship ${want ? 'priced' : 'held'}: ${q}`);
    }
  }
  assert.deepEqual(wrong, []);
  // a booking already made, said with no "we" or "I" in front: someone else in the party, or no subject at all
  for (const q of ['My wife already paid for the van, where do we meet the driver?', 'Already reserved for Thursday, can we add one more?']) {
    assert.equal(A.preScreen(v({ question: q }), now), 'words', q);
  }
  // end to end: held → no price and no link; priced → two emails with the price
  for (const q of ['Our booking is for 4 people, can we change it to 6?', 'Pagué ayer, ¿dónde nos vemos?', 'She uses a walker']) {
    const t = setup();
    assert.equal(out(await t.send({ question: q })).detail, 'held_words', q);
    assert.ok(!/US\$|MX\$|href=/.test(guest().body.html), q);
  }
  for (const q of ['Hi, this is Sarah Walker. How much for a van for 4 on our port day?', '¿Cómo hago mi reservación para 4 personas?']) {
    const t = setup();
    assert.equal(out(await t.send({ question: q })).detail, 'priced', q);
    assert.equal(W.emails.length, 2, q);
  }
});

test('10.4 the breaker\'s t01 shape: one IP, 300 sends at once, a new address each → counter calls, lookups and funnel rows ≤ 21 + copies', async () => {
  // A Netlify function copy answers one request at a time, so 300 sent at once wait in line over however many
  // copies are warm. Each copy learns from its first refusal; the counter's 20 a day is the real limit.
  for (const copies of [1, 3, 10]) {
    reset();
    const clock = Date.now();
    const seen = { fleet: 0, log: 0 };
    const handlers = Array.from({ length: copies }, () => ask.makeHandler({
      minivanFree: async () => { seen.fleet += 1; return true; },
      logStep: async () => { seen.log += 1; return true; },
      mailDomainOk: async () => true,
      now: () => clock,
    }));
    const lines = handlers.map(() => []);
    for (let i = 0; i < 300; i++) lines[i % copies].push(i);
    const codes = {};
    await Promise.all(lines.map(async (line, c) => {
      for (const i of line) {
        const res = await handlers[c](req({ email: addr(`flood${i}`) }, { ip: '203.0.113.50' }));
        codes[res.statusCode] = (codes[res.statusCode] || 0) + 1;
        if (res.statusCode !== 200) assert.deepEqual(out(res), { error: A.FAIL_TEXT, mailto: HELLO });
      }
    }));
    const bound = 21 + copies;
    assert.deepEqual(codes, { 200: 20, 503: 280 }, `${copies} copies`);
    assert.ok(W.counter.length <= bound, `${copies} copies: ${W.counter.length} counter calls`);
    assert.ok(seen.fleet <= bound, `${copies} copies: ${seen.fleet} shared-minivan lookups`);
    assert.ok(seen.log <= bound, `${copies} copies: ${seen.log} funnel rows`);
    assert.equal(W.counter.length, 20 + copies, 'the 20 that went, then one refusal per copy');
    assert.equal(W.emails.length, 40);
  }
});

test('10.4 an IP\'s met cap is remembered until the Cozumel day ends: no counter call, no lookup, no funnel row, one log line', async () => {
  const t = setup();
  W.counterImpl = () => ({ ok: true, allowed: false, which: 'ip', mode: 'on' });
  assert.equal((await t.send({ email: addr('a1') })).statusCode, 503);
  assert.deepEqual([W.counter.length, t.calls.fleet.length, t.calls.log.length, t.calls.mx.length], [1, 1, 1, 1]);
  W.counterImpl = fakeCounter;                     // even a counter that would now say yes is not asked today
  const logs = [];
  const log = console.log;
  console.log = (...a) => { logs.push(a.join(' ')); };
  let res;
  try { res = await t.send({ email: addr('a2') }); } finally { console.log = log; }
  assert.equal(res.statusCode, 503);
  assert.deepEqual(out(res), { error: A.FAIL_TEXT, mailto: HELLO });
  assert.deepEqual([W.counter.length, t.calls.fleet.length, t.calls.log.length, t.calls.mx.length], [1, 1, 1, 1],
    'no counter call, no shared-minivan lookup, no funnel row, no DNS');
  assert.deepEqual(logs, ['ask: refused at once (this IP met its daily cap earlier today)']);
  // another IP still goes to the counter
  assert.equal((await t.send({ email: addr('a3') }, { ip: '198.51.100.20' })).statusCode, 200);
  assert.equal(W.counter.length, 2);
  // the next Cozumel day it is asked again
  t.tick(24 * 3600e3);
  assert.equal((await t.send({ email: addr('a4') })).statusCode, 200);
  assert.equal(W.counter.length, 3);
});

test('10.4 a site\'s met cap (which = all) is remembered for that site and day; her address\'s, the team\'s and others are not', async () => {
  const t = setup();
  W.counterImpl = () => ({ ok: true, allowed: false, which: 'all', mode: 'on' });
  assert.equal((await t.send({ email: addr('s1') })).statusCode, 503);
  W.counterImpl = fakeCounter;
  const res = await t.send({ email: addr('s2') }, { ip: '198.51.100.30' });   // any IP, any address, on .com
  assert.equal(res.statusCode, 503);
  assert.deepEqual(out(res), { error: A.FAIL_TEXT, mailto: HELLO });
  assert.deepEqual([W.counter.length, t.calls.fleet.length, t.calls.log.length], [1, 1, 1]);
  // .org is another site
  assert.equal((await t.send({ email: addr('s3') }, { host: 'cozumeltransfers.org', ip: '198.51.100.31' })).statusCode, 200);
  assert.equal(W.counter.length, 2);
  // the next day .com is asked again
  t.tick(24 * 3600e3);
  assert.equal((await t.send({ email: addr('s4') }, { ip: '198.51.100.32' })).statusCode, 200);
  assert.equal(W.counter.length, 3);
  // not remembered: her address's cap, the team's, ASK_MODE off, a counter with no answer
  for (const [name, setIt] of [
    ['em', () => { W.counterImpl = () => ({ ok: true, allowed: false, which: 'em', mode: 'on' }); }],
    ['team', () => { W.counterImpl = () => ({ ok: true, allowed: false, which: 'team', mode: 'on' }); }],
    ['off', () => { W.mode = 'off'; }],
    ['down', () => { W.counterBroken = 'down'; }],
  ]) {
    const u = setup();
    setIt();
    await u.send({ email: addr('n1') });
    await u.send({ email: addr('n2') });
    assert.equal(W.counter.length, 2, `${name}: asked both times`);
  }
});

test('10.4 at most 5,000 remembered IPs: past that the oldest goes first', async () => {
  const t = setup();
  W.counterImpl = () => ({ ok: true, allowed: false, which: 'ip', mode: 'on' });
  const ip = (i) => `2001:db8:${(i >> 16).toString(16)}:${(i & 0xffff).toString(16)}::1`;   // one /64 each
  for (let i = 0; i <= 5000; i++) await t.sendNow({ email: addr('m') }, { ip: ip(i) });
  assert.equal(W.counter.length, 5001);
  W.counterImpl = fakeCounter;
  await t.sendNow({ email: addr('m2') }, { ip: ip(0) });       // the oldest was dropped: asked
  assert.equal(W.counter.length, 5002);
  await t.sendNow({ email: addr('m2') }, { ip: ip(1) });       // the next oldest is still remembered
  await t.sendNow({ email: addr('m2') }, { ip: ip(5000) });    // and the newest
  assert.equal(W.counter.length, 5002);
});

test('10.5 an address that cannot receive mail: 400 on the email field, before anything is counted, looked up or sent', async () => {
  const typoDomains = ['gmail.co', 'gmail.cm', 'gmail.om', 'gmial.com', 'gmai.com', 'gmal.com', 'gamil.com', 'gnail.com',
    'gmaill.com', 'hotmail.co', 'hotmail.cm', 'hotmial.com', 'hotmal.com', 'hotmai.com', 'yaho.com', 'yahooo.com',
    'outlok.com', 'outllok.com', 'iclod.com', 'icloud.co'];
  const refused = [
    '...@gmail.com', '.@gmail.com', '+@gmail.com', '..+..@googlemail.com', '-@example.com', '_@example.com',   // no letter or digit
    'x@b.c', 'x@1.2.3.4', 'x@example.c0m', 'x@example.co1',                                             // last label not 2+ letters
    'john@gmail.con', 'john@yahoo.cmo', 'john@outlook.comm', 'john@icloud.coom', 'john@aol.vom', 'john@hotmail.xom',
    'JOHN@GMAIL.CON', ...typoDomains.map(d => `john.smith@${d}`), 'John.Smith@Gmail.Co',
  ];
  for (const email of refused) {
    const t = setup();
    const res = await t.send({ email });
    assert.equal(res.statusCode, 400, email);
    assert.deepEqual(out(res), { error: 'Check your email address.', field: 'email' }, email);
    assert.equal(W.counter.length + W.emails.length + t.calls.mx.length + t.calls.fleet.length + t.calls.log.length, 0, email);
  }
  // every address accepted before stays accepted, and the real mail services next to the slips
  const accepted = ['John.Smith@Gmail.com', 'johnsmith@GOOGLEMAIL.COM', 'j.o.h.n.smith+cruise@googlemail.com',
    'johnsmith@gmail.com ', ' johnsmith@gmail.com', "o'brien@example.com", 'a{b}@example.com', 'john_smith@gmail.com',
    'john-smith@gmail.com', 'x@xn--bcher-kva.example', 'maria@example.com.mx', 'ana@agency.travel', 'sam@fun.cruises',
    'name@hotmail.co.uk', 'name@yahoo.com.mx', 'name@icloud.com', 'name@outlook.com', 'name@hotmail.com', 'a@b.co',
    '7@example.com', addr("o'brien&co")];
  for (const email of accepted) assert.equal(A.cleanEmail(email), email.trim(), email);
  for (const email of ['John.Smith@Gmail.com', 'maria@example.com.mx', 'ana@agency.travel', 'sam@fun.cruises']) {
    const t = setup();
    assert.equal(out(await t.send({ email })).detail, 'priced', email);
  }
});

test('10.5 the mail-server lookup: no such domain → 400 before the counter; SERVFAIL, any other answer or no answer in 1 s → through', async () => {
  const answer = (x) => () => (x instanceof Error ? Promise.reject(x) : Promise.resolve(x));
  const code = (c) => Object.assign(new Error(c), { code: c });
  // the lookup itself, with made-up DNS answers
  assert.equal(await A.mailDomainOk('no-such.example', answer(code('ENOTFOUND'))), false);
  assert.equal(await A.mailDomainOk('no-such.example', answer(code('NXDOMAIN'))), false);
  for (const c of ['ESERVFAIL', 'ETIMEOUT', 'ENODATA', 'ECONNREFUSED', 'ECANCELLED', 'EREFUSED']) {
    assert.equal(await A.mailDomainOk('example.com', answer(code(c))), true, c);
  }
  assert.equal(await A.mailDomainOk('example.com', answer(new Error('no code'))), true);
  assert.equal(await A.mailDomainOk('example.com', answer([{ exchange: 'mx.example.com', priority: 10 }])), true);
  assert.equal(await A.mailDomainOk('example.com', answer([])), true);
  assert.equal(A.MX_MS, 1000);
  // the default asks node:dns (trapped in this file, so nothing leaves the machine) and fails open
  reset();
  assert.equal(await A.mailDomainOk('example.com'), true);
  assert.deepEqual(W.forbidden, ['dns promises.Resolver#resolveMx example.com']);
  reset();

  // through the handler: no such domain → 400 on the email field; nothing counted, sent, looked up or logged
  const lookup = (x) => (d) => A.mailDomainOk(d, answer(x));
  let t = setup({ mailDomainOk: lookup(code('ENOTFOUND')) });
  let res = await t.send({ email: addr('john', 'no-such-domain.example') });
  assert.equal(res.statusCode, 400);
  assert.deepEqual(out(res), { error: A.FIELD_ERROR.email, field: 'email' });
  assert.equal(W.counter.length + W.emails.length + t.calls.fleet.length + t.calls.log.length, 0);
  assert.deepEqual(t.calls.mx, ['no-such-domain.example']);
  // SERVFAIL: through
  t = setup({ mailDomainOk: lookup(code('ESERVFAIL')) });
  assert.equal(out(await t.send()).detail, 'priced');
  // no answer within 1 second: through, after at most about 1 second
  t = setup({ mailDomainOk: () => new Promise(() => {}) });
  const t0 = Date.now();
  res = await t.send();
  const took = Date.now() - t0;
  assert.equal(out(res).detail, 'priced');
  assert.ok(took >= 950 && took < 1700, `waited ${took} ms for DNS`);
  // the lookup throwing: through
  t = setup({ mailDomainOk: () => { throw new Error('boom'); } });
  assert.equal(out(await t.send()).detail, 'priced');
  // it runs before the counter, on the domain in lower case
  let countedBefore = null;
  t = setup({ mailDomainOk: () => { countedBefore = W.counter.length; return true; } });
  await t.send({ email: 'Guest@Example.COM' });
  assert.equal(countedBefore, 0);
  assert.deepEqual(t.calls.mx, ['example.com']);
  assert.equal(W.counter.length, 1);
  assert.deepEqual(W.forbidden, []);
});

test('10.6 a client IP that net.isIP rejects counts as "unknown"; real addresses count as before', async () => {
  const ip = (v, site = 'org') => A.clientIp({ 'x-nf-client-connection-ip': v }, site);
  for (const junk of ['999.1.1.1', '203.0.113.7:443', '0203.000.113.007', '1.2.3', '1.2.3.4.5', '1.2.3.04', '256.256.256.256',
    '2001:db8:::1', '1:2:3:4:5:6:7:8:9', ':::', '::ffff:999.1.1.1', '::ffff:203.0.113', '..', 'fe80::1%eth0']) {
    assert.equal(ip(junk), 'unknown', junk);
  }
  assert.equal(ip('203.0.113.7'), '203.0.113.7');
  assert.equal(ip('2001:DB8:AbCd:12::1'), '2001:0db8:abcd:0012');
  assert.equal(ip('::ffff:203.0.113.7'), '203.0.113.7');
  assert.equal(ip('::ffff:cb00:7107'), '203.0.113.7');
  assert.equal(ip('2001:db8::1, 10.0.0.1'), '2001:0db8:0000:0000');
  // two junk values are one key, the same as no address at all
  const t = setup();
  await t.send({ email: addr('j1') }, { ip: '999.1.1.1' });
  await t.send({ email: addr('j2') }, { ip: '999.1.1.2' });
  await t.send({ email: addr('j3') }, { ip: 'unknown' });
  assert.equal(new Set(W.counter.map(c => c.body.keys[0])).size, 1);
});

test('10.7 as §11.7 moved it, the page: Date and People stack under 430 px wide (so "More than 40" is never cut); the script stays under 6,400 bytes', () => {
  const src = fs.readFileSync(path.join(__dirname, '../../../assets/ask.js'));
  assert.ok(src.length <= 6400, `${src.length} bytes`);
  const text = src.toString('utf8');
  assert.ok(text.includes('#ask .two{display:flex;gap:8px}#ask .two>div{flex:1;min-width:0}' +
    '@media(max-width:429.98px){#ask .two{display:block}}'));
  assert.ok(!text.includes('359.98') && !text.includes('389.98'));
});

test('10.10 – 10.16 the Spanish words, byte for byte', () => {
  const lines = (h) => h.replace(/<[^>]+>/g, '\n').split('\n').map(s => s.trim()).filter(Boolean);
  const mail = (people, reason = null) => E.askGuestEmail({ lang: 'es', reason, date: '2027-01-14', people,
    quote: reason ? null : A.quote(people), bookUrl: reason ? null : 'https://cozumelislandtransfers.com/?x=1' });
  // 10.10: the help page's vehicle names, by tier
  const names = { 6: 'Minivan privada', 14: 'Van privada grande', 20: 'Van extragrande o minibús', 40: 'Autobús privado' };
  for (const people of [1, 4, 6, 7, 14, 15, 20, 21, 40]) {
    const q = A.quote(people);
    assert.ok(lines(mail(people).html).includes(`${names[q.max]} para hasta ${q.max} personas: US$${fmt(q.usd)} en total`),
      `${people} people`);
  }
  const es = lines(mail(4).html);
  const i = es.indexOf('Minivan privada para hasta 6 personas: US$230 en total');
  assert.ok(i > 0);
  // 10.11
  assert.equal(es[i + 1], 'Un solo precio por todo el vehículo, no por persona. Ida y vuelta, impuestos incluidos, ' +
    'mismo precio a cualquier lugar de la isla. Se cobra en pesos mexicanos: MX$4,485 (19.5 pesos por dólar).');
  // 10.12, 10.13, 10.14, in that order after the Book button; §12.4: the already-booked line right above it
  const b = es.indexOf('Reservar el jueves 14 de enero para 4 personas');
  assert.equal(es[b - 1], '¿Ya tiene una reserva con nosotros? No reserve otra vez: responda a este correo y le ayudamos.');
  assert.deepEqual(es.slice(b + 1, b + 4), [
    'Usted elige la hora de recogida y la hora de regreso al reservar, y paga con tarjeta en nuestra página de pago ' +
      'segura. En el muelle de cruceros, nuestro representante estará esperando con un letrero con su nombre. La ' +
      'disponibilidad se confirma al reservar.',
    'Las reservas en línea para cada día cierran a las 9 a. m. (hora de Cozumel) del día anterior. Cancelación ' +
      'gratuita hasta 24 horas antes de la recogida.',   // §11.3, §12.4
    'Una persona de nuestro equipo también lee su pregunta y, si hace falta algo más, le responde por correo de ' +
      '9 a. m. a 5 p. m. (hora de Cozumel).',   // §11.3
  ]);
  // 10.15
  for (const reason of ['over40', 'cutoff', 'horizon', 'words', 'full', 'pricefile']) {
    assert.equal(mail(4, reason).subject, 'Recibimos su pregunta · Cozumel Island Transfers', reason);
  }
  // 10.16 (<fecha> = the long date with its year)
  assert.ok(lines(mail(4, 'cutoff').html).includes('La reserva en línea para el jueves 14 de enero de 2027 ya cerró: ' +
    'planeamos los traslados de cada día a las 9 a. m. (hora de Cozumel) del día anterior. Cuando es posible, ' +
    'atendemos las reservas de último momento. Respondemos de 9 a. m. a 5 p. m. (hora de Cozumel), así que quizá no ' +
    'alcancemos a contestar a tiempo una pregunta enviada por la noche sobre el día siguiente.'));
  // the English email keeps its words
  const en = E.askGuestEmail({ lang: 'en', reason: null, date: '2027-01-14', people: 4, quote: A.quote(4), bookUrl: 'https://x.example/' });
  assert.ok(en.html.includes('Private minivan, up to 6 people: US$230 in total'));
  assert.equal(E.askGuestEmail({ lang: 'en', reason: 'words', date: '2027-01-14', people: 4 }).subject,
    'We have your question · Cozumel Island Transfers');
});

// §11.1: round 3's breaker phrases (breaker3/h03_fresh40.js), word for word
const ROUND3_HOLD = [
  'I already have a booking for 4 on the 23rd, can I add my sister?',
  "We've got a reservation with you for Thursday, can we make pickup 30 minutes later?",
  'Got your confirmation email yesterday. Can we change to 6 people?',
  'Pagamos ayer, ¿dónde nos vemos con el chofer?',
  'Reservamos el jueves pasado para 4, ¿podemos cambiar la hora?',
  'Ya tengo la confirmación, ¿puedo cambiar la fecha al 24?',
  "We're landing at 2 pm Saturday, can you get us and take us to our hotel?",
  'Aterrizamos a las 3, ¿nos pueden recoger?',
  'Our arrival is on the American 1:15 from Dallas, can you meet us at arrivals?',
  "My husband walks with a cane and can't do steps, is the van low enough?",
  'My father has limited mobility, can he get in and out of the van easily?',
  'Mi abuela usa muletas, ¿hay espacio?',
  'Si el barco no llega a Cozumel, ¿nos regresan el dinero?',
  'If our ship skips Cozumel, do we get reimbursed?',
  'Solo de ida al centro, regresamos caminando. ¿Cuánto es?',
  'We only need a drop-off at Paradise Beach, no return, how much?',
  "Just a ride from the pier to the ferry, we're not coming back to the ship.",
  'Can the driver show us around the island for 3 hours and stop at the ruins?',
  '¿Hacen recorridos por la isla con guía?',
  'Do you offer a guided sightseeing trip to the Mayan ruins and the lighthouse?',
];
const ROUND3_PRICE = [
  'How much is a round trip from Puerta Maya to Paradise Beach for 5 of us?',
  'What would it cost to go downtown and back to the ship? 2 adults and 2 kids.',
  'Is the van air conditioned and how much for 6?',
  "Can we bring a cooler? And what's the price for 4 to Playa Mia?",
  'Do you take Apple Pay or only cards?',
  "We're 8 on the Celebrity Reflection, price to Chankanaab and back?",
  '¿Cuánto nos cobran por ir a Playa Mía y regresar al crucero?',
  '¿Aceptan tarjeta de crédito? Somos 4.',
  '¿Pueden recogernos en el muelle de Punta Langosta? ¿Cuánto cuesta?',
  'Somos 6 adultos, ¿cuánto sale ida y vuelta al centro?',
  "I've booked with you before and loved it! What's the price for 4 this time?",
  'Hi from the Walkers! 4 of us want to go to Mr Sancho’s, how much?',
  "We were going to book the ship's tour desk shuttle but yours looks cheaper. How much for 4 to the beach?",
  "Our ship's excursions are expensive, how much just for a ride to Playa Palancar and back?",
  'How early can you pick us up at the pier? We dock at 7.',
  'Is the tip included in the price you quote?',
  'Our port day is the 23rd, how much for 10 people to the east side and back?',
  '¿El precio es por persona o por toda la camioneta?',
  'How long is the drive from the International Pier to Paradise Beach, and what does it cost?',
  'Do you have car seats? We are 2 adults and a toddler, price to Playa Mia?',
];

test('11.1 hold words: round 3\'s 20 person-questions held and 20 price questions priced, in the question and the Ship box', () => {
  assert.deepEqual([ROUND3_HOLD.length, ROUND3_PRICE.length], [20, 20]);
  const v = (over) => A.validate({ ...JSON.parse(req().body), ...over }).value;
  const now = Date.now();
  const wrong = [];
  for (const [list, want] of [[ROUND3_HOLD, 'words'], [ROUND3_PRICE, null], [MUST_HOLD, 'words'], [MUST_PRICE, null]]) {
    for (const q of list) {
      if (A.preScreen(v({ question: q }), now) !== want) wrong.push(`question ${want ? 'priced' : 'held'}: ${q}`);
      // the Ship box holds only MAX_SHIP characters: a person-question is checked there when it fits (a guest
      // cannot type the rest); a price question, cut to that length, must still be priced
      if (want && q.length > A.MAX_SHIP) continue;
      if (A.preScreen(v({ ship: q.slice(0, A.MAX_SHIP) }), now) !== want) wrong.push(`ship ${want ? 'priced' : 'held'}: ${q}`);
    }
  }
  assert.deepEqual(wrong, []);
  // the family, not the walking aid; a present-tense "pagamos" is a price question
  for (const q of ['Hi, the Walker family here, price for 6?', '¿Pagamos en dólares o en pesos?', '¿Cómo reservamos para 4?',
    'Will I have my confirmation by email?', '¿Cuánto dura el recorrido al centro?']) {
    assert.equal(A.preScreen(v({ question: q }), now), null, q);
  }
  for (const q of ['She needs the walker in the van', 'Anoche reservé para 4, ¿puedo cambiar la hora?',
    'Pagamos hace 2 días, ¿dónde es la recogida?', 'Recibimos la confirmación, ¿podemos cambiar la fecha?']) {
    assert.equal(A.preScreen(v({ question: q }), now), 'words', q);
  }
});

test('11.2 + 12.4 every price email, English and Spanish, says "already booked? don\'t book again", in bold, right above the Book button', () => {
  const lines = (h) => h.replace(/<[^>]+>/g, '\n').split('\n').map(t => t.trim()).filter(Boolean);
  const WANT = { en: ['Already booked with us? Don’t book again: reply to this email and we’ll help.', 'Book Thursday, January 14 for 4'],
    es: ['¿Ya tiene una reserva con nosotros? No reserve otra vez: responda a este correo y le ayudamos.', 'Reservar el jueves 14 de enero para 4 personas'] };
  for (const lang of ['en', 'es']) {
    const m = E.askGuestEmail({ lang, reason: null, date: '2027-01-14', people: 4, quote: A.quote(4), bookUrl: 'https://x.example/' });
    for (const html of [m.html, m.copy]) {
      const l = lines(html), [line, book] = WANT[lang];
      assert.equal(l.filter(x => x.includes(line)).length, 1, lang);
      assert.equal(l[l.indexOf(book) - 1], line, lang);
      assert.ok(html.includes(`font-weight:bold">${line}</p>`), lang);
    }
  }
  assert.ok(lines(E.askGuestEmail({ lang: 'en', reason: null, date: '2027-01-14', people: 4, quote: A.quote(4), bookUrl: 'https://x.example/' }).html)
    .includes('Online booking for a day closes at 9 AM Cozumel time the day before. Free cancellation up to 24 hours before pickup.'));
  // a held email has no Book button, so it needs no such line
  assert.ok(!E.askGuestEmail({ lang: 'en', reason: 'words', date: '2027-01-14', people: 4 }).html.includes('Already booked'));
});

// §12.1: round 4's breaker phrases (breaker4/h05_regress48.js, h07, and the chat's probe), word for word. Round 4's
// words held these plain price questions; and the person-questions next to them must still be held
const ROUND4_PRICE = [
  'Si reservamos hoy para pasado mañana, ¿todavía hay lugar para 4?',
  'Reservamos con ustedes el año pasado y nos encantó. ¿Cuánto para 4 este año?',
  'Reservamos el crucero hace un mes. ¿Cuánto para 4?',
  'Pagamos el crucero hace 2 meses, ¿cuánto para 4 al centro?',
  '¿El precio es solo de ida o de ida y vuelta? Somos 4.',
  '¿Nos regresan al barco o es solo de ida? Somos 6.',
  'Is the price one way or round trip?',
  "We've got a reservation at Nachi Cocom beach club, how much for 4?",
  "I've made a reservation at Mr Sanchos, can you take 4 of us there?",
  "If we haven't received a confirmation email after booking, who do we contact?",
  'Once we have the confirmation, do we need to print it?',
  '¿Recibimos una confirmación por correo después de pagar?',
  '¿Tenemos confirmación inmediata al pagar en línea?',
  'Tenemos reservación en el club de playa Nachi Cocom, ¿cuánto para 4?',
  "We're not coming back to the ship until 3:30, is that OK?",
  "There's no return shuttle from Playa Mia, so we need both ways.",
  'We land at the International Pier at 8 AM, how much for 4?',
  'We have a guided dive with Aldora at 10, can you get us there?',
  "We'll do our own sightseeing downtown, we just need a ride for 4.",
  '¿Hacen recorridos del muelle al centro? Somos 4.',
  '¿Qué opciones de movilidad tienen para 4 personas?',
  'The Book button looks disabled on my phone, price for 4?',
  "Our ship's shore excursions are $90, how much for a ride for 4?",
  'The cruise line excursions are pricey, how much for 4?',
  '¿Cuánto cuesta? El tour del barco es caro.',
  'We booked with you two years ago, price for 4?',
  'We booked our cruise on the Allure months ago. Price for 4?',
  'We paid for the cruise but not the transfer, how much for 4?',
];
const ROUND4_HOLD = [
  'We booked two months ago, can we change the time?',
  'We paid for the transfer, can we change?',
  'Tengo la confirmación, ¿puedo cambiar la fecha?',
  'Reservamos hace un mes, ¿podemos cambiar la hora?',
  'Tenemos una reserva para el jueves, ¿podemos cambiar la hora?',
  "We're landing at 2 pm Saturday, can you get us?",
  'My son is disabled and uses a walker',
  'My mother has reduced mobility, is the step high?',
  'Mi papá tiene movilidad reducida, ¿la van es baja?',
  'Can you give us a tour of the island?',
  'We have a reservation at 10 on the 23rd, can we change it to 11?',
  'Only one way please, from the pier to the ferry.',
];

test('12.1 hold words: round 4\'s plain price questions are priced, and the person-questions beside them still held', () => {
  const v = (over) => A.validate({ ...JSON.parse(req().body), ...over }).value;
  const now = Date.now();
  const wrong = [];
  for (const [list, want] of [[ROUND4_PRICE, null], [ROUND4_HOLD, 'words'], [ROUND3_HOLD, 'words'], [ROUND3_PRICE, null]]) {
    for (const q of list) if (A.preScreen(v({ question: q }), now) !== want) wrong.push(`${want ? 'priced' : 'held'}: ${q}`);
  }
  assert.deepEqual(wrong, []);
});

test('11.6 addresses: the letter or digit comes before any +tag; an xn-- top-level domain is accepted', () => {
  for (const e of ['+x@gmail.com', '.+x@gmail.com', '+tag@example.com', '_+a1@example.com']) assert.equal(A.cleanEmail(e), null, e);
  for (const e of ['user@example.xn--p1ai', 'a+b@gmail.com', 'x1+@example.com', '_john@example.com']) assert.equal(A.cleanEmail(e), e, e);
});
