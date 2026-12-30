// POST /.netlify/functions/ask — the "Ask us" form.
//
// Every question that passes the checks reaches hello@ (Reply-To = the guest). The guest gets one
// automatic email: her price when the fixed rules in _ask.js allow it, else "we have your question"
// and a person answers. No AI anywhere in it.
//
// In order: the request (POST, one of our two sites, small JSON), the fields, the robot checks (a
// robot is told "sent" and nothing is sent), the caps (apps_script/cit_ask counts per day: per IP,
// per email address, per site; it holds only scrambled keys), then the screen, then the emails: the
// one to hello@ first, and hers only once hello@ has the question. If hers fails, a note tells hello@
// to answer her by hand; if that note cannot go out either, her counts go back and she is told to
// write to hello@ (502). Never more than 8.5 seconds.
//
// Before the counter: an IP (or a site) whose daily cap the counter has already refused today is
// refused at once from this warm copy's memory, at no cost (§10.4); and an address whose domain does
// not exist is refused (400, the email field), with at most 1 second of DNS (§10.5).
//
// Switches: ASK_FORM=off closes the form (503, the page shows hello@). ASK_AUTO_REPLY=off, or the
// counter's ASK_MODE=noauto, sends hello@ only. ASK_MODE=off closes it from the Apps Script side.
//
// Needs ASK_URL, ASK_TOKEN and ASK_SALT (the counter's web app, its token, and the secret that
// scrambles IPs and addresses) beside the RESEND_API_KEY the booking emails already use. Missing
// any: 503, and nothing is sent.

'use strict';
const A = require('./_ask');
const { json, sendEmail, guestCopy, minivanFree } = require('./_cit');
const { logStep } = require('./_funnel');
const { askGuestEmail, askTeamEmail, askFailedEmail } = require('./_emails');

const THROTTLE_MS = 10 * 1000;   // one send per IP and address per 10 seconds, on top of the daily caps
const FLEET_MS = 4000;           // the shared-minivan answer; none in time = no answer (the price still goes)
const SEND_MS = 4500;            // one email at most
const FUNNEL_MS = 1500;          // the funnel step never holds up the answer for longer
// The whole question, under Netlify's 10 seconds with room for a cold start: DNS (at most 1 second) and
// the counter (at most 4) come first, then the emails one after the other. Each email waits at most what
// is left after keeping the least time for what may follow it: the undo (2 seconds, after any failure
// from the email to hello@ on), and while hers may still fail, the least share of hers and of the note.
// After a rate limit the note waits 1.1 seconds first, and a rate-limited note is tried once more after
// another 1.1 seconds, each only if the time left still holds the wait, the note's least share and the
// undo. ask.test.js proves every path ends inside BUDGET_MS with DNS and the counter at their limits.
const BUDGET_MS = 8500;
const SLACK_MS = 100;            // timers run a little late: plan to end this much before the budget
const GUEST_MIN_MS = 500;        // the least share kept for her email while hello@'s is under way
const NOTE_MIN_MS = 500;         // the least share kept for the note to hello@ while hers is under way
const MIN_TRY_MS = 100;          // an email with less time than this is not tried (it counts as failed)
const RATE_WAIT_MS = 1100;       // after a Resend rate limit (2 emails a second), before the note
const MAX_REMEMBERED = 5000;     // capped IPs this warm copy remembers; past that the oldest goes

const fail = (status) => json(status, { error: A.FAIL_TEXT, mailto: A.HELLO });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function makeHandler(deps = {}) {
  const send = deps.sendEmail || sendEmail;
  const fleetFree = deps.minivanFree || minivanFree;
  const counter = deps.hitCounter || A.hitCounter;
  const undo = deps.undoCounter || A.undoCounter;
  const logFunnel = deps.logStep || logStep;
  const now = deps.now || Date.now;
  const mailDomainOk = deps.mailDomainOk || A.mailDomainOk;
  // Scrambled IP + scrambled address → when its last send started. Only this warm copy of the function
  // sees it; the daily caps in the counter are the real limit. Nothing lifts it early, not even a refusal.
  const recent = new Map();
  // §10.4: once the counter has refused an IP's daily cap (which = 'ip') or a site's (which = 'all'), this
  // warm copy remembers it until the end of that Cozumel day: scrambled IP → day, site → day. A flood from
  // one IP then costs no counter call, no shared-minivan lookup and no funnel row. At most MAX_REMEMBERED
  // IPs, the oldest dropped first.
  const cappedIps = new Map();
  const cappedSites = new Map();

  return async function handler(event) {
    const started = Date.now();
    const env = process.env;
    const headers = {};
    for (const [k, v] of Object.entries((event && event.headers) || {})) headers[k.toLowerCase()] = v;

    // ---- the request ----
    if (event.httpMethod !== 'POST') {
      const r = fail(405);
      r.headers = { ...r.headers, Allow: 'POST' };
      return r;
    }
    const host = String(headers.host || '').trim().toLowerCase().replace(/:\d+$/, '');
    const site = A.SITES[host];
    if (!site) return fail(403);
    if (headers.origin) {
      let from = '';
      try { from = new URL(headers.origin).hostname.toLowerCase(); } catch { /* "null" or junk */ }
      if (from !== host) return fail(403);
    }
    if (A.isOff(env.ASK_FORM)) return fail(503);

    const raw = Buffer.from(String(event.body || ''), event.isBase64Encoded ? 'base64' : 'utf8');
    if (raw.length > A.MAX_BODY_BYTES) return fail(413);
    let body;
    try { body = JSON.parse(raw.toString('utf8')); } catch { body = null; }
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return json(400, { error: A.FAIL_TEXT, field: 'body' });
    }

    // ---- the fields ----
    const checked = A.validate(body);
    if (!checked.ok) {
      return json(400, { error: A.FIELD_ERROR[checked.field] || A.FAIL_TEXT, field: checked.field });
    }
    const v = checked.value;

    // ---- robots: told "sent", nothing sent, nothing counted, nothing reaches hello@ ----
    const robot = A.trapFilled(body) ? 'trap' : A.fillTime(v.ms);
    if (robot) {
      console.log(`ask: nothing sent (robot check: ${robot})`);
      return json(200, { ok: true, guestMail: false });
    }

    const missing = ['ASK_URL', 'ASK_TOKEN', 'ASK_SALT', 'RESEND_API_KEY'].filter(k => !env[k]);
    if (missing.length) {
      console.error(`ask: not set up, nothing sent (missing ${missing.join(', ')})`);
      return fail(503);
    }

    // ---- the caps ----
    const nowMs = now();
    const day = A.cozumelToday(nowMs);
    const ipKey = A.hash(env.ASK_SALT, A.clientIp(headers, site));
    const emKey = A.hash(env.ASK_SALT, A.emailKey(v.email));

    // §10.4: a cap the counter already refused today, from memory: no counter call, no lookup, no funnel row.
    for (const [map, k] of [[cappedIps, ipKey], [cappedSites, site]]) {
      if (map.has(k) && map.get(k) !== day) map.delete(k);         // that day is over
    }
    if (cappedIps.has(ipKey) || cappedSites.has(site)) {
      console.log(`ask: refused at once (${cappedSites.has(site) ? 'the site' : 'this IP'} met its daily cap earlier today)`);
      return fail(503);
    }

    // §10.5: a domain that does not exist cannot receive her email. At most MX_MS; no answer, or any
    // answer but "no such domain", lets it through.
    const domain = v.email.slice(v.email.lastIndexOf('@') + 1).toLowerCase();
    const mailOk = await A.within(Promise.resolve().then(() => mailDomainOk(domain)), A.MX_MS, true);
    if (mailOk === false) {
      console.log('ask: refused (the domain of her address does not exist)');
      return json(400, { error: A.FIELD_ERROR.email, field: 'email' });
    }

    const pair = `${ipKey}|${emKey}`;
    for (const [k, t] of recent) if (nowMs - t >= THROTTLE_MS) recent.delete(k);
    if (recent.has(pair)) {
      // 503, not 429: this is no daily cap. A shipmate on the same wifi, or her own corrected address,
      // is another pair and goes through.
      console.log('ask: refused (one send per 10 seconds from this IP to this address)');
      return fail(503);
    }
    recent.set(pair, nowMs);

    const funnel = (detail) => A.within(
      Promise.resolve().then(() => logFunnel({ sid: v.sid, step: 'form_sent', pax: v.people, source: 'ask', detail })),
      FUNNEL_MS, false);

    // Rules 1-4 need nothing from outside. The shared-minivan check runs only when it could change
    // the answer, beside the counter, so the two waits overlap.
    const pre = A.preScreen(v, nowMs);
    const keys = [`ip:${ipKey}`, `em:${emKey}`, `all:${site}`, 'team'];
    const [c, fleet] = await Promise.all([
      counter({ url: env.ASK_URL, token: env.ASK_TOKEN, day, keys, limits: A.limits(env, site) }),
      !pre && A.sharedVehicle(v.people)
        ? A.within(Promise.resolve().then(() => fleetFree(v.date)), FLEET_MS, null)
        : null,
    ]);
    if (!c) return fail(503);                                 // no clear answer: fail closed
    if (c.mode === 'off') {
      console.log('ask: refused (ASK_MODE is off)');
      return fail(503);
    }
    if (!c.allowed) {
      console.log(`ask: refused (daily cap: ${c.which || 'unknown'})`);
      if (c.which === 'ip') {                                   // §10.4: remember it until the day ends
        cappedIps.delete(ipKey);
        cappedIps.set(ipKey, day);
        while (cappedIps.size > MAX_REMEMBERED) cappedIps.delete(cappedIps.keys().next().value);
      }
      if (c.which === 'all') cappedSites.set(site, day);
      await funnel('capped');
      // Only her own address's cap tells her she has sent us several questions today (429). Any other cap
      // (the IP's, shared by a whole ship's wifi, or a site-wide one) may meet a guest who has sent nothing
      // yet: point her to hello@ (503).
      return c.which === 'em' ? json(429, { error: A.CAP_TEXT }) : fail(503);
    }

    // ---- the screen ----
    const autoOff = c.mode === 'noauto' || A.isOff(env.ASK_AUTO_REPLY);
    const quote = A.quote(v.people);
    const reason = A.screen({ pre, fleet, autoOff, priceOk: Boolean(quote) });
    const origin = A.siteOrigin(env.SITE_URL, host);
    const guest = autoOff ? null : askGuestEmail({
      lang: v.lang, reason, date: v.date, people: v.people,
      quote: reason ? null : quote,
      bookUrl: reason ? null : A.bookUrl(origin, v.date, v.people),
    });
    const header = A.askHeader({ reason, date: v.date, people: v.people });
    const team = askTeamEmail({
      reason, date: v.date, people: v.people, email: v.email, question: v.question, ship: v.ship, context: v.context,
      quote: reason ? null : quote, guest, site: host, test: site === 'org', nowMs, header,
    });

    // ---- the emails: hello@ first, then hers; the funnel step beside them ----
    const detail = A.funnelDetail(reason);
    const logged = funnel(detail);
    const to = A.teamTo(env.ASK_TO);
    const left = () => started + BUDGET_MS - SLACK_MS - Date.now();
    // One email, waited for at most `ms` (never more than SEND_MS). With no time for it, it is not tried.
    const email = (msg, ms) => (ms < MIN_TRY_MS
      ? Promise.resolve({ ok: false, error: new Error('no time left to try it') })
      : A.settle(Promise.resolve().then(() => send(msg)), Math.min(SEND_MS, ms)));
    // The counts back (the same keys as the hit), when the question did not reach hello@ or she cannot be
    // told it did. At most 2 seconds, and never past the budget.
    const giveBack = () => A.within(
      Promise.resolve().then(() => undo({ url: env.ASK_URL, token: env.ASK_TOKEN, day, keys })),
      Math.max(0, Math.min(A.UNDO_MS, left() + SLACK_MS)), null);

    const sentTeam = await email({
      to, subject: team.subject, html: team.html, replyTo: v.email, headers: { 'X-CIT-Ask': header },
    }, left() - A.UNDO_MS - (guest ? GUEST_MIN_MS + NOTE_MIN_MS : 0));
    if (!sentTeam.ok) {
      // hello@ does not have it, so she must not get an email saying we do, and the try must not use up
      // her allowance or the site's: the counts go back. The page tells her to write to hello@.
      console.error(`ask: the email to the team failed (${detail}), nothing sent to her, counts given back:`,
        sentTeam.error && sentTeam.error.message);
      await giveBack();
      await logged;
      return fail(502);
    }

    let guestMail = false;
    if (guest) {
      const sentGuest = await email({
        to: v.email, bcc: guestCopy(v.email), subject: guest.subject, html: guest.html, replyTo: A.HELLO,
        idempotencyKey: A.guestKey(env.ASK_SALT, v, guest),
        headers: { 'Auto-Submitted': 'auto-replied' },
      }, left() - NOTE_MIN_MS - A.UNDO_MS);
      guestMail = sentGuest.ok;
      if (!sentGuest.ok) {
        // §10.1: hello@ has the question but she has no reply, so a short note must really reach hello@ to
        // answer her by hand, or she is told to write in. Any other failure: the note at once, with what is
        // left after the undo's 2 seconds (her email kept at least NOTE_MIN_MS of it). After a rate limit
        // (Resend allows 2 emails a second) the note waits 1.1 seconds first, and a note refused for a rate
        // limit is tried once more the same way: each wait only if the time left still holds it, the note's
        // least share and the undo.
        console.error(`ask: the email to the guest failed (${detail}):`, sentGuest.error && sentGuest.error.message);
        const note = askFailedEmail({ date: v.date, people: v.people, email: v.email });
        const noteMsg = { to, subject: note.subject, html: note.html, replyTo: v.email };
        let sentNote = { ok: false, error: new Error('no time left for the note') };
        let wait = A.isRateLimit(sentGuest.error);
        for (let tries = 0; tries < 2; tries++) {
          if (wait) {
            if (left() < RATE_WAIT_MS + NOTE_MIN_MS + A.UNDO_MS) break;
            await sleep(RATE_WAIT_MS);
          }
          sentNote = await email(noteMsg, left() - A.UNDO_MS);
          if (sentNote.ok || !A.isRateLimit(sentNote.error)) break;
          wait = true;
        }
        if (!sentNote.ok) {
          // Nobody would answer her: the counts go back and the page tells her to write to hello@.
          console.error(`ask: the note to the team failed too (${detail}), counts given back:`,
            sentNote.error && sentNote.error.message);
          await giveBack();
          await logged;
          return fail(502);
        }
      }
    }
    await logged;
    console.log(`ask: sent (${detail}${guest ? (guestMail ? '' : ', her email failed, the note went') : ', hello@ only'})`);
    return json(200, { ok: true, guestMail, to: v.email, detail });
  };
}

exports.handler = makeHandler();
exports.makeHandler = makeHandler;
