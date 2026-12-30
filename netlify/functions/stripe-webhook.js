// POST /.netlify/functions/stripe-webhook   (Stripe calls this, not the site)
//
// THIS IS THE MOMENT A BOOKING EXISTS — not the button click.
// A card can succeed and the guest's browser can still die on the way back, or
// they close the tab, or the wifi drops as the ship pulls out. If we told the
// team from the browser we would silently miss those guests, having already
// taken their money. So nothing is announced until Stripe says it happened.
//
// Stripe retries a failed webhook for up to three days, which is a feature —
// but it means the same event can arrive twice. Everything here must therefore
// be safe to run more than once.

const { json, verifyStripeSignature, sendEmail, guestCopy, teamEmails, bookings,
        calendar, calendarConfigured, contactFrom, SHIP_NOT_GIVEN, STRICT_PHONE } = require('./_cit');
const { bookingEmail, bookingSubject, confirmationEmail, confirmationSubject } = require('./_emails');
const { icsAttachment } = require('./_ics');

exports.handler = async (event) => {
  if (event.httpMethod !== 'POST') return json(405, { error: 'POST only' });

  // Without the signing secret we cannot prove an event came from Stripe, so we
  // must not act on it. Acknowledge so the dashboard stays green.
  if (!process.env.STRIPE_WEBHOOK_SECRET) {
    return json(200, { received: true, verified: false, note: 'STRIPE_WEBHOOK_SECRET not set' });
  }

  // The signature covers the EXACT bytes Stripe sent. Do not parse before verifying.
  const raw = event.isBase64Encoded
    ? Buffer.from(event.body, 'base64').toString('utf8')
    : (event.body || '');
  const sig = event.headers['stripe-signature'] || event.headers['Stripe-Signature'];

  if (!verifyStripeSignature(raw, sig, process.env.STRIPE_WEBHOOK_SECRET)) {
    return json(400, { error: 'signature verification failed' });
  }

  let evt;
  try { evt = JSON.parse(raw); } catch { return json(400, { error: 'unparseable body' }); }

  if (evt.type !== 'checkout.session.completed') return json(200, { received: true, ignored: evt.type });

  const s = evt.data.object;
  if (s.payment_status !== 'paid') return json(200, { received: true, ignored: 'not paid' });

  const m = s.metadata || {};
  // Her name, phone and ship, wherever Stripe holds them. A booking whose pay page asked for
  // them has none in its metadata, and announcing it from the metadata alone would tell the
  // team about a paid guest with no name and no number. `mc` is the metadata with those three
  // filled in; from here on the team and guest emails, the calendar, the .ics and the sheet
  // all read it.
  //
  // Only a blank is filled (the new-shape ship below is the one exception). A value the
  // metadata already has is never replaced, not even by a trimmed copy of itself, so a
  // booking made the old way goes out byte for byte as before.
  const c = contactFrom(s, m);
  const mc = { ...m };
  for (const k of ['guest', 'whatsapp', 'ship']) {
    if (c[k] && !(typeof m[k] === 'string' && m[k].trim())) mc[k] = c[k];
  }
  // Two things only a booking whose pay page asked for her ship can bring (`c.asked`; an old
  // booking's pay page asked nothing). Her answer in that box beats the ship of the guide link
  // she arrived by. And a phone taken from that page (the metadata had none) that is not a clean
  // "+<digits>" is marked, so the team email builds no WhatsApp link for it: wa.me would read
  // its bare digits as some other country's number. The mark is not enumerable, so no copy or
  // serialisation of `mc` carries it anywhere: bookingEmail is the only reader.
  if (c.asked) {
    mc.ship = c.ship;
    if (mc.whatsapp !== m.whatsapp && !STRICT_PHONE.test(mc.whatsapp)) {
      Object.defineProperty(mc, 'noWhatsAppLink', { value: true });
    }
  }
  const amount = (s.amount_total || 0) / 100;
  const currency = (s.currency || '').toUpperCase();
  // customer_details first, then customer_email, as always; the metadata copy last.
  const email = c.email;
  const done = {};
  const failures = [];

  // Every send below carries an Idempotency-Key built from the Checkout session id. That is
  // what makes the retries this function now ASKS for safe: Stripe re-delivers, Resend sees
  // the same key and drops the duplicate, and nobody gets five copies of one booking.
  //
  // Without a mail key nothing can be announced at all. That used to return 200 and the
  // booking disappeared in silence with the dashboard still green. Fail loudly instead — a
  // 500 both retries and turns the webhook red, which is the only signal anyone would see.
  if (!process.env.RESEND_API_KEY) {
    console.error('RESEND_API_KEY missing — cannot announce paid booking', m.booking_ref);
    return json(500, { error: 'mail is not configured; refusing to lose this booking quietly' });
  }

  // The .ics, built once for whichever emails end up needing it. It is a nicety and the
  // email is the booking, so building it is never allowed to throw its way past the
  // announcements — a paid guest nobody hears about is the one outcome this whole function
  // exists to prevent.
  let ics = null;
  try { ics = icsAttachment(mc); }
  catch (err) { console.error('ics build failed, mailing without it', m.booking_ref, err); }

  // Whether the shared calendar accepted this booking. When it did, the calendar IS the
  // calendar entry for everyone — the guest by invitation, the team by subscription — and
  // nobody gets the file. When it did not, the file is the fallback for both.
  let calendarOk = false;
  let fleetProblem = '';
  // Which shared calendar this booking holds is read from the vehicle NAME it stored, never the slug.
  // A 1–4 booking paid before 1 Dec 2026 is "Private minivan" and keeps holding a minivan (on a Stripe
  // retry too); one paid since is "Jeep Renegade" and holds a Jeep. The calendar script decides the same way.
  const jeep = /jeep/i.test(m.vehicle_name || '');

  // Put it on the shared calendar FIRST, before anything is mailed.
  //
  // The order is the whole design. A calendar failure has to be retryable, and it can only
  // be retried for free while no mail has gone out yet — Stripe re-delivers for three days,
  // Resend's idempotency memory is 24 hours, so a retry on day two duplicates the emails.
  // Doing the calendar first means the common failure costs nothing. Apps Script dedupes on
  // the event UID, so the retry itself is harmless.
  //
  // It must NOT be able to block the emails, though: an unreachable Apps Script deployment
  // would otherwise silence every booking notification in the business. So it is caught,
  // recorded, and the mail runs regardless — the 500 at the bottom is what asks for a retry.
  if (calendarConfigured()) {
    try {
      const r = await calendar('upsertBooking', { booking: {
        sessionId: s.id, ref: m.booking_ref || s.client_reference_id || '',
        date: m.date || '', pickup: m.pickup || '', ret: m.ret || '',
        destination: m.destination_name || m.destination || '',
        pax: Number(m.pax) || 0, vehicle: m.vehicle_name || m.vehicle || '',
        // She reads this entry as her invitation, so "Not given" (a note for the team, whose
        // email still says it) goes in as no ship at all, and her invitation has no ship line.
        ship: (c.asked && mc.ship === SHIP_NOT_GIVEN) ? '' : (mc.ship || ''),
        guest: mc.guest || '', email, whatsapp: mc.whatsapp || '',
        pickupAddr: m.pickup_addr || '', dropoff: m.dropoff || '',
        amountUsd: amount, currency,
        admissionPrepaid: m.admission_prepaid === 'true',
        // A pickup she typed: the invitation then promises her driver at that address, not a sign at the
        // pier (Mike, 5 Dec 2026). Sent for 'address' only, so every other booking's payload is unchanged.
        ...(m.pickup_kind === 'address' ? { pickupKind: 'address' } : {}),
      }});
      done.calendared = r.duplicate ? 'already there' : true;
      calendarOk = true;
      // The shared Minivan calendar is what stops Visit Cozumel and Tierra Maya selling the same
      // minivan. The script already tried twice; a 500 here would only make Stripe re-send the
      // emails for three days, so the team gets one alert to add it by hand instead. A minivan
      // booking with no `fleet` answer means the script deployment is older than this code.
      const minivan = /minivan/i.test(m.vehicle_name || m.vehicle || '');
      if (minivan && r.fleet !== true && r.fleet !== false) fleetProblem = String(r.fleet || 'the calendar script did not answer for the Minivan calendar');
      // The same for the shared Jeep calendar. A script deployment older than this code answers a Jeep
      // with 'not a minivan': that is an alert here, never silence.
      if (jeep && r.fleet !== true && r.fleet !== false) fleetProblem = String(r.fleet || 'the calendar script did not answer for the Jeep calendar');
    } catch (err) {
      console.error('calendar write failed', m.booking_ref, err);
      failures.push('calendar');
    }
  }

  if (fleetProblem) {
    console.error(jeep ? 'jeep calendar write failed' : 'minivan calendar write failed', m.booking_ref, fleetProblem);
    const to = teamEmails();
    if (to.length) {
      try {
        await sendEmail(jeep ? {
          to,
          subject: `JEEP NOT HELD · ${m.date || ''} · ${m.booking_ref || ''}`,
          html: `<p>A paid ${m.vehicle_name || 'Jeep'} booking on <b>${m.date || ''}</b> (${m.booking_ref || ''}, ${Number(m.pax) || 0} pax, pickup ${m.pickup || ''}, back ${m.ret || ''}) could not be put on the <b>Jeep Tourrr</b> calendar: ${String(fleetProblem).replace(/[<>&]/g, '')}.</p>`
            + '<p>Until someone adds it there, Visit Cozumel and Tierra Maya can sell that Jeep again. Add an event to Jeep Tourrr by hand, titled '
            + `<b>CIT · Jeep · ${Number(m.pax) || 0} pax · ${m.destination_name || m.destination || ''}</b>, then check the calendar is still shared with hello@cozumelislandtransfers.com ("Make changes to events").</p>`,
          idempotencyKey: `fleet-${s.id}`,
        } : {
          to,
          subject: `MINIVAN NOT HELD · ${m.date || ''} · ${m.booking_ref || ''}`,
          html: `<p>A paid ${m.vehicle_name || 'minivan'} booking on <b>${m.date || ''}</b> (${m.booking_ref || ''}, ${Number(m.pax) || 0} pax, pickup ${m.pickup || ''}, back ${m.ret || ''}) could not be put on the <b>Minivan 240/AV</b> calendar: ${String(fleetProblem).replace(/[<>&]/g, '')}.</p>`
            + '<p>Until someone adds it there, Visit Cozumel and Tierra Maya can sell that minivan again. Add an event to Minivan 240/AV by hand, titled '
            + `<b>CIT · Minivan · ${Number(m.pax) || 0} pax · ${m.destination_name || m.destination || ''}</b>, then check the calendar is still shared with hello@cozumelislandtransfers.com ("Make changes to events").</p>`,
          idempotencyKey: `fleet-${s.id}`,
        });
        done.fleetAlert = true;
      } catch (err) {
        // Retry for the alert only: the guest and team emails above carry their own idempotency keys.
        console.error('fleet alert failed', m.booking_ref, err);
        failures.push('fleet alert');
      }
    }
  }

  // One rule, both audiences: the file only when the calendar did not take the booking.
  const fallbackIcs = (calendarOk || !ics) ? undefined : [ics];

  // Tell the team. Reply-to is the guest, so hitting reply in Gmail reaches them.
  //
  // 🚨 …which is exactly why the parent company must not be in the visible header. This
  // mail is addressed to five people and its Reply-To is the GUEST, so one "Reply all"
  // from anyone on the team puts every @visitcozumel.com.mx address in front of her. She
  // booked with Cozumel Island Transfers and has no reason to learn it trades under
  // another name — a company she has never heard of appearing on the thread reads like
  // she has been handed off to a subcontractor.
  //
  // So: only the CIT-domain addresses go in `to`, everything else is BCC'd. The rule is
  // the domain rather than a hard-coded list, so adding someone to TEAM_EMAILS later
  // cannot quietly reopen this. If TEAM_EMAILS somehow contains no CIT address at all,
  // fall back to mailing them all normally — a booking nobody hears about is worse.
  const team = teamEmails();
  const onBrand = team.filter(a => /@cozumelislandtransfers\.com$/i.test(a));
  const offBrand = team.filter(a => !/@cozumelislandtransfers\.com$/i.test(a));
  if (team.length) {
    try {
      await sendEmail({
        to: onBrand.length ? onBrand : team,
        bcc: onBrand.length ? offBrand : undefined,
        replyTo: email || undefined,
        subject: bookingSubject(mc),
        html: bookingEmail(mc, amount, currency, email, s.created),
        // Same rule as the guest's copy: only when the calendar did not take it.
        // Once the shared calendar has the booking the team is already covered, and the
        // attachment actively hurts — Gmail turns it into an "Add to calendar" card, checks
        // it against the calendar, finds the event the script just made, and reports the
        // booking as clashing with itself. Five people, every booking.
        attachments: fallbackIcs,
        idempotencyKey: `team-${s.id}`,
      });
      done.teamEmailed = team.length;
    } catch (err) {
      // No longer swallowed. See the failures check at the end.
      console.error('team email failed', m.booking_ref, err);
      failures.push('team');
    }
  }

  // Tell HER. She may have booked three weeks before she sails; until 2026-08-08 this did
  // not exist and her first word from us was the day-before email.
  //
  // 🚨 She gets the .ics ONLY when the calendar did not take the booking — see fallbackIcs
  // above. If the Google invitation went out, that IS her calendar entry, and attaching the
  // file as well would put the same pickup on her phone twice.
  //
  // The original design claimed a shared UID would make the two merge. It cannot: the
  // invitation has to be created with events.insert to send at all, insert does not accept
  // an iCalUID, and Google assigns its own — so the two objects can never carry the same
  // identifier. One or the other, never both. See eventIdFor() in cit_calendar/Code.gs.
  if (email) {
    try {
      await sendEmail({
        to: email,
        bcc: guestCopy(email),
        subject: confirmationSubject(mc),
        html: confirmationEmail(mc, amount, currency, email, s.created),
        attachments: fallbackIcs,
        idempotencyKey: `guest-${s.id}`,
      });
      done.guestEmailed = true;
    } catch (err) {
      console.error('guest confirmation failed', m.booking_ref, err);
      failures.push('guest');
    }
  }

  // The quiet-day discount facts, and only when there really was one.
  //
  // cozumeltransfers.org prices its vehicles down on days when few ships are in port and
  // stamps the reasoning on the session. cozumelislandtransfers.com sends none of these
  // keys, so for every .com booking this object stays empty, the spread below adds nothing,
  // and the row filed is byte-for-byte the row that has always been filed. A rate of "0",
  // a blank, or a word is the same as no discount — read defensively, because the money is
  // already taken by the time this runs and a throw here costs the whole recording.
  let rateFields = {};
  try {
    const pct = Number(String(m.rate_percent ?? '').trim());
    if (Number.isFinite(pct) && pct > 0) {
      const str = (v) => String(v ?? '').trim();
      rateFields = {
        rate_percent:        str(m.rate_percent),
        rate_basis:          str(m.rate_basis),
        ships_in_port:       str(m.ships_in_port),
        list_price_usd:      str(m.list_price_usd),
        charged_vehicle_usd: str(m.charged_vehicle_usd),
        test:                str(m.test),
      };
    }
  } catch (err) {
    console.error('discount metadata unreadable, filing the row without it', m.booking_ref, err);
    rateFields = {};
  }

  // The sheet is optional and switches itself on the moment it is configured.
  if (process.env.BOOKINGS_URL && process.env.BOOKINGS_TOKEN) {
    try {
      await bookings('recordBooking', { booking: {
        sessionId: s.id, ref: m.booking_ref || s.client_reference_id || '',
        amountUsd: amount, currency, email, guest: mc.guest || '', whatsapp: mc.whatsapp || '',
        destination: m.destination || '', destinationName: m.destination_name || '',
        date: m.date || '', pickup: m.pickup || '', ret: m.ret || '',
        pax: Number(m.pax) || 0, vehicle: m.vehicle || '', vehicleName: m.vehicle_name || '',
        ship: mc.ship || '', admissionPrepaid: m.admission_prepaid === 'true',
        // Last, always. Appending never disturbs a field the Apps Script already reads.
        ...rateFields,
      }});
      done.recorded = true;
    } catch (err) {
      console.error('sheet write failed', m.booking_ref, err);
      // 500 makes Stripe retry, which is what we want — the money is already taken.
      return json(500, { error: 'could not record booking' });
    }
  }

  // A notification that did not go out is a booking nobody knows about. 500 tells Stripe to
  // try again — it will, repeatedly, for up to three days — and the idempotency keys above
  // mean the sends that already worked are not repeated.
  if (failures.length) {
    return json(500, { error: 'notification failed', failed: failures, ...done });
  }

  return json(200, { received: true, ...done });
};
