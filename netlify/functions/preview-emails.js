// GET /.netlify/functions/preview-emails
//
// Shows the three emails this system sends, rendered from the SAME code that
// sends them, filled with a plausible fake booking. Read-only and harmless.
//
// GET /.netlify/functions/preview-emails?send=1&token=…
//   actually mails all three to TEAM_EMAILS, so you can see them land in Gmail
//   on a phone rather than trusting a desktop preview. The token is required:
//   without it this URL would email the team every time a crawler found it.

const { sendEmail, teamEmails } = require('./_cit');
const {
  bookingEmail, bookingSubject,
  manifestEmail, manifestSubject,
  guestEmail, guestSubject,
  confirmationEmail, confirmationSubject,
  askGuestEmail, askTeamEmail, askFailedEmail,
} = require('./_emails');
const { icsAttachment } = require('./_ics');
const ask = require('./_ask');

// A believable booking. Not a real guest.
const DATE = '2026-11-14';

const META = {
  booking_ref: 'CIT-4KP2XQ',
  destination: 'mr-sanchos',
  destination_name: 'Mr. Sanchos',
  date: DATE,
  pickup: '9:00 AM',
  ret: '3:00 PM',
  pax: '6',
  vehicle: 'van_1_8',
  vehicle_name: 'Private van',
  ship: 'Carnival Breeze',
  guest: 'Linda Harper',
  email: 'linda.harper@example.com',
  whatsapp: '+1 407 555 0142',
  admission_prepaid: 'false',
};

// The same booking as cozumeltransfers.org files it: the site stamp, pesos at 19.5, and a
// note in the optional box. META above stays the .com shape, so the page shows the team
// email both ways — with the Website and Guest note rows, and without either.
const META_ORG = {
  ...META,
  site: 'cozumeltransfers.org',
  fx_rate: '19.5',
  guest_note: 'My mother walks slowly & uses a cane — could the driver meet us close to the terminal exit?',
};

const RUNS = [
  { ref: 'CIT-4KP2XQ', pickup: '9:00 AM',  ret: '3:00 PM', destination: 'Mr. Sanchos',
    pax: 6, vehicle: 'Private van', ship: 'Carnival Breeze',
    guest: 'Linda Harper', email: 'linda.harper@example.com' },
  { ref: 'CIT-8ZR1MD', pickup: '9:30 AM',  ret: '2:30 PM', destination: 'Tierra Maya',
    pax: 2, vehicle: 'Private van', ship: 'Celebrity Equinox',
    guest: 'Robert Kingsley', email: 'r.kingsley@example.com',
    note: 'Celebrating our anniversary — we may want to stay later if the weather is good.' },
  { ref: 'CIT-QW77TN', pickup: '10:00 AM', ret: '4:00 PM', destination: 'Chankanaab',
    pax: 12, vehicle: 'Large private van', ship: 'MSC Divina',
    guest: 'Patricia Nolan', email: 'p.nolan@example.com' },
];

const EMAILS = [
  { key: 'confirmation',
    goesTo: 'The guest, the moment her card clears',
    when: 'Sent by stripe-webhook.js. She may book three weeks before she sails — until 2026-08-08 this did not exist and her first word from us was the day-before email.',
    subject: confirmationSubject(META),
    html: confirmationEmail(META, 369, 'USD', META.email),
    // The two webhook emails really do carry the calendar file, so the rehearsal has to
    // as well — an "Add to calendar" card that only appears in production is exactly the
    // drift this whole file exists to prevent.
    attachments: [icsAttachment(META)] },
  { key: 'booking',
    goesTo: 'The team, the moment a card clears',
    when: 'Sent by stripe-webhook.js. Reply-to is the guest, so hitting Reply in Gmail reaches them.',
    subject: bookingSubject(META),
    html: bookingEmail(META, 369, 'USD', META.email),
    attachments: [icsAttachment(META)] },
  { key: 'booking-org',
    goesTo: 'The team, for a cozumeltransfers.org booking with a guest note',
    when: 'Same email, same webhook. The .org site stamps which site sold it, and the guest\'s note shows only when she wrote one.',
    subject: bookingSubject(META_ORG),
    html: bookingEmail(META_ORG, 7196, 'MXN', META.email),   // 369 × 19.5, to the whole peso
    attachments: [icsAttachment(META_ORG)] },
  { key: 'manifest',
    goesTo: 'The team, 9 AM Cozumel time, the day before',
    when: 'Sent by daily-manifest.js. Nothing is sent at all on a day with no bookings.',
    subject: manifestSubject(DATE, RUNS),
    html: manifestEmail(DATE, RUNS) },
  { key: 'guest',
    goesTo: 'Each guest, 9 AM Cozumel time, the day before',
    when: 'Meeting point and times only — no driver, no vehicle, no plate. Nothing has to be assigned a day ahead.',
    subject: guestSubject(RUNS[0]),
    html: guestEmail(RUNS[0]) },
];

// ---- The "Ask us" form (ask.js): her automatic email, and the team's copy ----
// The same builders and the same price lookup as a real question. Invented questions.
const ASK_DATE = '2027-01-14';
const ASK_NOW = Date.UTC(2026, 11, 13, 14, 41);          // Sun 13 Dec 2026, 9:41 AM in Cozumel
const ASK_HOST = /cozumeltransfers\.org/.test(process.env.SITE_URL || '') ? 'cozumeltransfers.org' : 'cozumelislandtransfers.com';
const ASK_ORIGIN = ask.siteOrigin(process.env.SITE_URL, ASK_HOST);  // the Book link of the site showing this page
const ASK_Q4 = ask.quote(4);                              // null only if prices.json and _cit.js disagree
const askGuest = (lang, reason, people) => askGuestEmail({
  lang, reason, date: ASK_DATE, people,
  quote: reason ? null : ask.quote(people),
  bookUrl: reason ? null : ask.bookUrl(ASK_ORIGIN, ASK_DATE, people),
});
const ASK_4 = ASK_Q4 ? null : 'pricefile';                // what a real question for 4 would get
const ASK_PRICE = askGuest('en', ASK_4, 4);
const ASK_PRICE_ES = askGuest('es', ASK_4, 4);
const ASK_OVER40 = askGuest('en', 'over40', 41);
const ASK_CUTOFF_ES = askGuest('es', 'cutoff', 4);
const askTeam = (reason, people, question, context, guest, site, email) => askTeamEmail({
  reason, date: ASK_DATE, people, email, question, ship: 'Carnival Breeze', context,
  quote: reason ? null : ask.quote(people), guest, site, test: site === 'cozumeltransfers.org', nowMs: ASK_NOW,
  header: ask.askHeader({ reason, date: ASK_DATE, people }),
});
const ASK_TEAM = askTeam(ASK_4, 4,
  'Hello, we are 4 adults.\nCan you pick us up at the pier at 10 and bring us back by 4?',
  '', ASK_PRICE, 'cozumelislandtransfers.com', 'linda.harper@example.com');
const ASK_TEAM_HELD = askTeam('over40', 41,
  'We are a family reunion of about 55 people. What would it cost to go to the beach for the day?',
  'over_40', ASK_OVER40, 'cozumeltransfers.org', 'r.kingsley@example.com');
const ASK_FAILED = askFailedEmail({ date: ASK_DATE, people: 4, email: 'linda.harper@example.com' });   // 10.9

EMAILS.push(
  { key: 'ask-price',
    goesTo: 'The guest, the moment she sends an Ask us question (price sent)',
    when: 'Sent by ask.js when the fixed rules allow a price: a bookable date, 1 to 40 people, no word that needs a person. Built from prices.json only — nothing she typed is in it.',
    subject: ASK_PRICE.subject, html: ASK_PRICE.html },
  { key: 'ask-price-es',
    goesTo: 'The same, when her browser is in Spanish',
    when: 'Same rules, same prices. The form itself stays in English.',
    subject: ASK_PRICE_ES.subject, html: ASK_PRICE_ES.html },
  { key: 'ask-held',
    goesTo: 'The guest, when a person has to answer (here: more than 40 people)',
    when: 'Also sent past the online cutoff, too far ahead, minivans full, or a word such as tour, airport or refund in the question or the Ship box. No price, no link.',
    subject: ASK_OVER40.subject, html: ASK_OVER40.html },
  { key: 'ask-held-cutoff-es',
    goesTo: 'The guest, in Spanish, past the online cutoff',
    when: 'Online booking for a day closes at 9 AM Cozumel time the day before; a person answers instead.',
    subject: ASK_CUTOFF_ES.subject, html: ASK_CUTOFF_ES.html },
  { key: 'ask-team',
    goesTo: 'hello@, for every Ask us question (here: auto price)',
    when: 'Sent by ask.js first; her email goes only once this one has. Reply-To is the guest, so Reply in Gmail reaches her; her address is also the first row, to read and search. Her words are shown here and nowhere else.',
    subject: ASK_TEAM.subject, html: ASK_TEAM.html },
  { key: 'ask-team-held',
    goesTo: 'hello@, for a question sent on cozumeltransfers.org after a refusal (held)',
    when: 'The .org site adds TEST to the subject. "Came from" names the refusal she saw before she asked.',
    subject: ASK_TEAM_HELD.subject, html: ASK_TEAM_HELD.html },
  { key: 'ask-failed',
    goesTo: 'hello@, only when her automatic reply did not go out',
    when: 'Sent by ask.js right after her email failed, so a person answers her by hand; Reply-To is the guest. If this email cannot go out either, she gets her counts back and the form shows her the hello@ address instead of "Sent".',
    subject: ASK_FAILED.subject, html: ASK_FAILED.html },
);

const page = (notice) => `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow">
<title>CIT — what the emails look like</title>
<style>
  :root { color-scheme: light }
  body { margin:0; background:#EEF2F5; color:#0E0E10; line-height:1.5;
         font:15px/1.5 -apple-system,Segoe UI,Helvetica,Arial,sans-serif }
  .wrap { max-width:680px; margin:0 auto; padding:20px 16px 60px }
  header { background:#0F2C44; color:#fff; border-radius:14px; padding:20px }
  header h1 { margin:0; font-size:21px; font-weight:800 }
  header p { margin:8px 0 0; opacity:.85; font-size:14px }
  .notice { margin-top:12px; padding:12px 14px; border-radius:10px; font-size:13.5px;
            background:rgba(255,255,255,.12) }
  .card { background:#fff; border:1px solid #DCE3E8; border-radius:14px;
          margin-top:22px; overflow:hidden }
  .card h2 { margin:0; padding:16px 18px 4px; font-size:16px; font-weight:800; color:#0F2C44 }
  .meta { padding:0 18px 14px; font-size:13px; color:#5B6874 }
  .subj { padding:10px 18px; background:#F4F8FA; border-top:1px solid #E5E9ED;
          border-bottom:1px solid #E5E9ED; font-size:13px; color:#5B6874 }
  .subj b { color:#0F2C44 }
  .frame { overflow:hidden; background:#fff }
  iframe { display:block; border:0; background:#fff; transform-origin:0 0 }
  footer { margin-top:26px; font-size:13px; color:#5B6874; text-align:center }
  code { background:#E2E8ED; padding:1px 5px; border-radius:4px; font-size:12.5px }
</style></head><body>
<div class="wrap">
  <header>
    <h1>What lands in the inbox</h1>
    <p>Three emails, rendered by the same code that sends them. The booking below is invented —
       Linda Harper does not exist.</p>
    ${notice ? `<div class="notice">${notice}</div>` : ''}
  </header>
  ${EMAILS.map(e => `
  <div class="card">
    <h2>${e.goesTo}</h2>
    <div class="meta">${e.when}</div>
    <div class="subj">Subject: <b>${e.subject.replace(/</g, '&lt;')}</b></div>
    <div class="frame"><iframe title="${e.key}" srcdoc="${e.html.replace(/"/g, '&quot;')}"></iframe></div>
  </div>`).join('')}
  <footer>Add <code>?send=1&amp;token=…</code> to mail all three to the team for real.</footer>
</div>
<script>
// Render each email at its natural width, then shrink it to fit — which is what
// Gmail does on a phone. Without this the 600px manifest is simply clipped, and
// the preview would look broken for a reason the real inbox does not have.
function fit() {
  document.querySelectorAll('.frame').forEach(box => {
    const f = box.querySelector('iframe'), d = f.contentDocument;
    if (!d || !d.body) return;
    f.style.width = '100%'; f.style.transform = '';
    const natural = Math.max(d.body.scrollWidth, 380);
    const avail = box.clientWidth;
    const scale = Math.min(1, avail / natural);
    f.style.width = natural + 'px';
    f.style.height = (d.body.scrollHeight + 28) + 'px';
    f.style.transform = 'scale(' + scale + ')';
    box.style.height = (d.body.scrollHeight + 28) * scale + 'px';
  });
}
addEventListener('resize', fit);
// Each srcdoc frame finishes on its own schedule, and a frame measured before
// its fonts land comes out short. Re-measure whenever one settles.
document.querySelectorAll('.frame iframe').forEach(f => {
  f.addEventListener('load', fit);
  try { new ResizeObserver(fit).observe(f.contentDocument.documentElement); } catch (e) {}
});
fit();
</script>
</body></html>`;

exports.handler = async (event) => {
  const q = event.queryStringParameters || {};

  if (q.send !== '1') {
    return {
      statusCode: 200,
      headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store',
                 'X-Robots-Tag': 'noindex' },
      body: page(''),
    };
  }

  // ---- the real send ----
  const secret = process.env.PREVIEW_TOKEN;
  if (!secret) return { statusCode: 403, body: 'Set PREVIEW_TOKEN in Netlify before sending.' };
  if (q.token !== secret) return { statusCode: 403, body: 'Wrong token.' };

  const team = teamEmails();
  if (!process.env.RESEND_API_KEY) return { statusCode: 400, body: 'RESEND_API_KEY is not set.' };
  if (!team.length) return { statusCode: 400, body: 'TEAM_EMAILS is not set.' };

  // Everything goes to the team, including the guest copy — this is a rehearsal,
  // so no invented address is ever mailed.
  const sent = [], failed = [];
  for (const e of EMAILS) {
    try {
      await sendEmail({ to: team, subject: `[PREVIEW] ${e.subject}`, html: e.html,
                        attachments: e.attachments });
      sent.push(e.key);
    } catch (err) {
      failed.push(`${e.key}: ${err.message}`);
    }
  }

  const ok = failed.length === 0;
  return {
    statusCode: ok ? 200 : 502,
    headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' },
    body: page(ok
      ? `Sent all three to ${team.length} ${team.length === 1 ? 'address' : 'addresses'}: ${team.join(', ')}.
         Check your inbox — and your spam folder, which is the honest test.`
      : `Sent: ${sent.join(', ') || 'none'}. <b>Failed:</b> ${failed.join(' · ')}`),
  };
};
