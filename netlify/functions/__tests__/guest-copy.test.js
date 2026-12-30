// Every automatic email to a guest carries a hidden copy (Bcc) to hello@ and to the office's admin@
// mailbox (read from TEAM_EMAILS); nothing else about it changes.
//
//   node --test netlify/functions/__tests__/guest-copy.test.js
//
// The booking confirmation and the day-before email are run here through their real handlers; the Ask us
// reply is checked in ask.test.js. A fake fetch answers for Resend and Stripe and refuses every other
// address: nothing here touches the network, and every guest address is on example.com.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const HELLO = 'hello@cozumelislandtransfers.com';
const OFFICE = 'admin@example.com';
const SECRET = 'test-not-a-secret';
for (const k of ['CALENDAR_URL', 'CALENDAR_TOKEN', 'BOOKINGS_URL', 'BOOKINGS_TOKEN', 'MAIL_FROM', 'MANIFEST_DATE_OVERRIDE']) delete process.env[k];
Object.assign(process.env, {
  RESEND_API_KEY: 'test-not-a-key', STRIPE_SECRET_KEY: 'test-not-a-key', STRIPE_WEBHOOK_SECRET: SECRET,
  TEAM_EMAILS: `${HELLO}, ${OFFICE}, driver@example.com`, SITE_URL: 'https://cozumelislandtransfers.com',
});

let mails = [], stripeRows = [];
global.fetch = async (url, init = {}) => {
  const u = String(url);
  if (u === 'https://api.resend.com/emails') {
    mails.push(JSON.parse(init.body));
    return { ok: true, status: 200, json: async () => ({ id: 'fake' }) };
  }
  if (u.startsWith('https://api.stripe.com/v1/payment_intents/search')) {
    return { ok: true, status: 200, json: async () => ({ data: stripeRows }) };
  }
  throw new Error(`test: refused a network call to ${u}`);
};

const cit = require('../_cit');
const webhook = require('../stripe-webhook');
const manifest = require('../daily-manifest');

const meta = {
  booking_ref: 'CIT-TEST1', date: '2027-02-10', pickup: '9:00 AM', ret: '3:00 PM', pax: '4',
  destination: 'mr-sanchos', destination_name: 'Mr. Sanchos', vehicle: 'minivan', vehicle_name: 'Private minivan',
  guest: 'Test Guest', whatsapp: '+15550100', ship: 'Test Ship',
};
async function pay(email) {
  mails = [];
  const body = JSON.stringify({ type: 'checkout.session.completed', data: { object: {
    id: 'cs_test_1', payment_status: 'paid', amount_total: 448500, currency: 'mxn', created: 1800000000,
    customer_details: { email }, metadata: meta,
  } } });
  const t = Math.floor(Date.now() / 1000);
  const v1 = crypto.createHmac('sha256', SECRET).update(`${t}.${body}`).digest('hex');
  const res = await webhook.handler({ httpMethod: 'POST', body, headers: { 'stripe-signature': `t=${t},v1=${v1}` } });
  assert.equal(res.statusCode, 200, res.body);
}
const to = (addr) => mails.filter(m => m.to.length === 1 && m.to[0] === addr);

test('booking confirmation: hers alone in To, hello@ and admin@ in Bcc; the team email is as before', async () => {
  await pay('guest@example.com');
  assert.equal(mails.length, 2);
  const [hers] = to('guest@example.com');
  assert.deepEqual(hers.bcc, [HELLO, OFFICE]);
  assert.equal(hers.cc, undefined);
  assert.ok(!JSON.stringify(hers.headers || {}).includes(HELLO));
  const [team] = to(HELLO);
  assert.deepEqual(team.bcc, [OFFICE, 'driver@example.com']);
});

test('day-before email: every guest gets her own, each with both copies in Bcc; the manifest is as before', async () => {
  mails = [];
  stripeRows = ['a@example.com', 'b@example.com'].map((email, i) => ({
    id: `pi_${i}`, amount: 448500, currency: 'mxn', created: 1800000000, metadata: { ...meta, email, booking_ref: `CIT-T${i}` },
  }));
  const out = JSON.parse((await manifest.handler()).body);
  assert.equal(out.guests, 2);
  assert.deepEqual(out.failed, []);
  for (const a of ['a@example.com', 'b@example.com']) {
    assert.equal(to(a).length, 1);
    assert.deepEqual(to(a)[0].bcc, [HELLO, OFFICE]);
  }
  const team = mails.filter(m => m.to.includes('driver@example.com'));
  assert.equal(team.length, 1);
  assert.equal(team[0].bcc, undefined);
});

test('a booking made with hello@ itself gets no second copy', async () => {
  assert.deepEqual(cit.guestCopy(' Hello@CozumelIslandTransfers.com '), [OFFICE]);
  assert.deepEqual(cit.guestCopy('Admin@Example.com'), [HELLO]);
  await pay(HELLO);
  assert.equal(mails.length, 2);
  assert.ok(mails.every(m => !(m.bcc || []).includes(HELLO)));
});

test('without admin@ in TEAM_EMAILS the copy goes to hello@ alone, and never fails', () => {
  const was = process.env.TEAM_EMAILS;
  try {
    for (const v of ['', 'driver@example.com, not-admin@example.com', undefined, 'admin@', 'admin@example',
      'admin@example.com; b@example.com', 'admin@example.com b@example.com', 'admin@example.com"', '<admin@example.com>', 'admin@x@example.com', 'admin@example..com']) {
      if (v === undefined) delete process.env.TEAM_EMAILS; else process.env.TEAM_EMAILS = v;
      assert.deepEqual(cit.guestCopy('guest@example.com'), [HELLO]);
      assert.equal(cit.guestCopy(HELLO), undefined);
    }
    process.env.TEAM_EMAILS = `admin@, ${OFFICE}`;
    assert.deepEqual(cit.guestCopy('guest@example.com'), [HELLO, OFFICE], 'a broken entry does not hide the good one');
  } finally { process.env.TEAM_EMAILS = was; }
});

test('no guest email is sent without the copy', () => {
  // Any send whose To is a guest's address (email, r.email, v.email) must carry guestCopy of that address.
  // (`to: v.email, detail` is ask.js's answer to the page, not an email.)
  const dir = path.join(__dirname, '..');
  let found = 0;
  for (const f of fs.readdirSync(dir).filter(n => n.endsWith('.js'))) {
    const src = fs.readFileSync(path.join(dir, f), 'utf8');
    for (const m of src.matchAll(/\bto: ((?:\w+\.)?email)\b,\s*([^\n]*)/g)) {
      if (m[2].startsWith('detail')) continue;
      found++;
      assert.ok(m[2].startsWith(`bcc: guestCopy(${m[1]})`), `${f}: ${m[0]}`);
    }
  }
  assert.equal(found, 3);
});
