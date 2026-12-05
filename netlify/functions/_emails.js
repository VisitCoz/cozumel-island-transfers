// Every email this system sends, in one file.
//
// These bodies used to live inside stripe-webhook.js and daily-manifest.js.
// They are here so the preview page renders the REAL email rather than a copy
// of it — a preview that can drift from what actually sends is worse than no
// preview at all, because it teaches you to trust something untested.

const WHATSAPP = '+52 987 119 7796';

// Where the meeting-point pages live. Change this one line at the DNS cutover.
const SITE = process.env.SITE_URL || 'https://cozu.netlify.app';

// All three go in the email. Mike's call: "I want us to have the same information…
// so there's no complication." We do not guess the terminal from the ship, even
// though the port schedule would allow it — a wrong guess is worse than a short list.
const MEETING_POINTS = [
  { slug: 'punta-langosta', name: 'Punta Langosta',
    hint: 'Downtown &middot; the white lighthouse, next to Starbucks' },
  { slug: 'puerta-maya',    name: 'Puerta Maya',
    hint: 'South of downtown &middot; the busiest terminal' },
  { slug: 'ssa-mexico',     name: 'SSA Mexico / International Pier',
    hint: 'South of downtown, beside Puerta Maya' },
];

const esc = (s) => String(s ?? '').replace(/[<>&]/g, c => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;' }[c]));

// Noon UTC, so the date never slips a day when the formatter shifts timezone.
// A date we can't read falls back to the raw string: a subject line reading
// "CIT Booking · Mr. Sanchos · Invalid Date · 6 pax" is worse than a plain ISO one.
const fmtDate = (iso, opts) => {
  const d = new Date(iso + 'T12:00:00Z');
  return isNaN(d) ? String(iso ?? '')
                  : d.toLocaleDateString('en-US', { timeZone: 'UTC', ...opts });
};
const prettyDate     = (iso) => fmtDate(iso, { weekday:'long', day:'numeric', month:'long' });
const prettyDateFull = (iso) => fmtDate(iso, { weekday:'long', day:'numeric', month:'long', year:'numeric' });

// ---------- The quiet-day discount, when there is one ----------
// cozumeltransfers.org prices its vehicles down on days when few ships are in port and
// stamps the facts on the Stripe session. cozumelislandtransfers.com sends none of these
// keys, so this returns null for every .com booking and both emails below render exactly
// as they always have.
//
// It must never throw and never half-report. The only thing downstream of these emails is
// a guest who has already paid, so an odd value — blank, "0", a word, an object — has to
// come out the same as no discount at all rather than take the announcement down with it.
// Nothing raw from the metadata reaches the HTML: every number is parsed and re-rendered
// here, so a hostile metadata value cannot become markup.
function quietDayDiscount(m) {
  try {
    const num = (v) => {
      const n = Number(String(v ?? '').trim());
      return Number.isFinite(n) ? n : NaN;
    };
    const pct = num((m || {}).rate_percent);
    if (!(pct > 0)) return null;                 // absent, blank, "0" and NaN all land here

    const list    = num(m.list_price_usd);
    const charged = num(m.charged_vehicle_usd);
    const ships   = num(m.ships_in_port);
    const usd = (n) => '$' + (Number.isInteger(n) ? n : n.toFixed(2));

    return {
      percent: String(pct),
      // Both ends or neither. One price on its own tells the reader nothing.
      // A literal arrow, not &rarr;: the team's table runs its values through esc(),
      // which would turn the entity's ampersand into "&amp;rarr;" on the screen.
      prices: (list > 0 && charged > 0) ? `${usd(list)} → ${usd(charged)}` : '',
      ships:  ships > 0 ? String(ships) : '',
    };
  } catch { return null; }
}

// Mike's secret-switch bookings on the .org site. Marks the team's subject line so a
// rehearsal is never mistaken for a guest who is actually sailing.
const isTestBooking = (m) => {
  try { return String((m || {}).test ?? '').trim() === '1'; } catch { return false; }
};

// cozumeltransfers.org charges in pesos (session currency "mxn") and stamps the rate it
// used as metadata.fx_rate. "$3510.00 MXN" would put a dollar sign on a peso amount, so a
// peso payment reads "MX$3,510.00 MXN (≈ US$180 at 19.5 MXN/USD)" instead.
//
// The dollars are WHOLE dollars at that booking's own rate (Mike, 5 Dec 2026): a guest never sees
// cents the page never showed. MX$6,806 divided by 19.5 is 349.03, but she was quoted US$349.
//
// Returns '' for any other currency, and the callers then build exactly the string they
// always have — every USD booking is unchanged down to the byte. Never throws: anything
// odd falls back to ''. Nothing raw from the metadata reaches the HTML — the rate is parsed
// and re-rendered.
function pesoPaid(m, amount, currency, created) {
  try {
    if (String(currency ?? '').trim().toUpperCase() !== 'MXN') return '';
    const n = Number(amount);
    if (!Number.isFinite(n)) return '';
    const money = (v) => v.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    const stored = Number(String((m || {}).fx_rate ?? '').trim());
    const rate = (Number.isFinite(stored) && stored > 0) ? stored : rateWhenOpened(created);
    return `MX$${money(n)} MXN (≈ US$${dollarsPaid(m, n, rate).toLocaleString('en-US')} at ${rate} MXN/USD)`;
  } catch { return ''; }
}

// A peso booking that stored no fx_rate (a hand-made pay link, say) is read at the rate in force when its
// Stripe session was created (`created`, Unix seconds): 18 before 5 Dec 2026 12:00 UTC, 19.5 from then or
// when the time is unknown. 19.5 is FX_MXN_PER_USD in create-checkout.js: a new rate there adds a step here.
const RATE_19_5_FROM = Date.UTC(2026, 11, 5, 12) / 1000;
const rateWhenOpened = (created) => (Number(created) > 0 && Number(created) < RATE_19_5_FROM) ? 18 : 19.5;

// Whole dollars from the pesos paid. create-checkout charges each line round(usd × rate) whole
// pesos, so each line turned back on its own is its dollar price exactly; the total turned back at
// once drifts a dollar once enough half pesos add up (prepaid admission for a big group at 19.5).
// The vehicle line and the head count are in the metadata; anything that does not fit that shape
// is read as one total.
function dollarsPaid(m, n, rate) {
  const vehicle = Number(String((m || {}).charged_vehicle_mxn ?? '').trim());
  const pax = Number(String((m || {}).pax ?? '').trim());
  const each = (n - vehicle) / pax;   // admission per person; 0 when none was prepaid
  if (vehicle > 0 && Number.isInteger(pax) && pax > 0 && Number.isInteger(each) && each >= 0) {
    return Math.round(vehicle / rate) + pax * Math.round(each / rate);
  }
  return Math.round(n / rate);
}

// A preheader is the grey line a mail client shows after the subject. Without one
// it scrapes whatever text comes first and you get "Tomorrow in Cozumel Where to
// find us Hello Linda…" — the design read aloud.
//
// The padding is the part people get wrong. Those three characters are a figure
// space, a zero-width no-break space and a combining grapheme joiner: invisible
// everywhere, but they fill the snippet so the client stops before it reaches the
// visible copy.
const preheader = (text) => `
  <div style="display:none;max-height:0;overflow:hidden;opacity:0;mso-hide:all;
              font-size:1px;line-height:1px;color:transparent">
    ${esc(text)}${'&#8199;&#65279;&#847; '.repeat(60)}
  </div>`;

// ---------- 1. A booking just came in → the team ----------
function bookingEmail(m, amount, currency, email, created) {
  // The button is built from the stored number's digits, as it always has been. The one
  // exception is a phone the webhook marked (`noWhatsAppLink`): taken from Stripe's pay page
  // and not a clean "+<digits>" (Apple Pay and Google Pay pass a number on as she saved it).
  // That one is shown as typed in the table below, with no link: wa.me would read the bare
  // digits as some other country's number, and the team would be messaging a stranger.
  const wa = m.noWhatsAppLink ? '' : String(m.whatsapp || '').replace(/[^0-9]/g, '');
  const row = (k, v) => v
    ? `<tr><td style="padding:7px 0;color:#6E6E73;width:38%">${k}</td>
           <td style="padding:7px 0;color:#0F2C44;font-weight:600">${esc(v)}</td></tr>`
    : '';
  // Empty string for every .com booking, so the table below is unchanged down to the
  // byte. Deliberately an ordinary row in the existing style — no new colour.
  // It is appended to the Paid row rather than given its own line in the template,
  // because an empty ${...} on its own line would still leave a blank line behind.
  const d = quietDayDiscount(m);
  const discountRow = d
    ? row('Quiet-day discount',
          `${d.percent}%${d.ships ? ` (${d.ships} ships in port)` : ''}` +
          `${d.prices ? ` — vehicle ${d.prices}` : ''}`)
    : '';
  return `
  <div style="font-family:-apple-system,Segoe UI,Helvetica,Arial,sans-serif;max-width:520px;
              margin:0 auto;color:#0E0E10;line-height:1.5">
    <div style="background:#0F2C44;color:#fff;padding:18px 20px;border-radius:12px 12px 0 0">
      <div style="font-size:11px;letter-spacing:.12em;text-transform:uppercase;opacity:.7">New booking</div>
      <div style="font-size:21px;font-weight:800;margin-top:4px">
        ${esc(m.destination_name || m.destination)}</div>
      <div style="font-size:15px;font-weight:600;margin-top:3px">
        ${esc(prettyDateFull(m.date))}</div>
      <div style="opacity:.8;font-size:14px;margin-top:2px">
        ${esc(m.pickup)} – ${esc(m.ret)} · ${esc(m.pax)} people</div>
    </div>
    <div style="border:1px solid #E5E5E7;border-top:none;border-radius:0 0 12px 12px;padding:16px 20px">
      <table style="width:100%;border-collapse:collapse;font-size:14px">
        ${row('Guest', m.guest)}
        ${row('Email', email)}
        ${row('WhatsApp', m.whatsapp)}
        ${row('Ship', m.ship)}
        ${/* The header already carries both times, unlabelled ("9:00 AM – 3:00 PM"). Mike
              wanted them named in the table too, so nobody has to work out which is which. */''}
        ${row('Pickup', m.pickup)}
        ${row('Return', m.ret)}
        ${/* row() renders nothing when the value is empty, so these two only appear when
              they exist: the drop-off address for a "somewhere else" booking, and the
              pickup address for a guest who is not on a cruise. Before 2026-08-07 both
              were either never asked for or thrown away, and the team found out by
              messaging the guest. */''}
        ${row('Going to', m.dropoff)}
        ${row('Pick up at', m.pickup_addr)}
        ${row('Vehicle', m.vehicle_name || m.vehicle)}
        ${/* The optional "Anything we should know?" box on cozumeltransfers.org. Free text the
              guest typed, so it goes through row()'s esc() like everything else here, and
              like every other optional row it is simply absent when she left it empty —
              or typed only spaces, hence the trim. */''}
        ${row('Guest note', String(m.guest_note || '').trim())}
        ${row('Paid', pesoPaid(m, amount, currency, created) || `$${amount.toFixed(2)} ${currency}`)}${discountRow}
        ${row('Admission prepaid', m.admission_prepaid === 'true' ? 'Yes' : 'No')}
        ${row('Reference', m.booking_ref)}
        ${/* Which site sold it. cozumeltransfers.org stamps `site` on every session;
              cozumelislandtransfers.com stamps nothing, so on a .com booking this row is
              absent rather than guessed. */''}
        ${row('Website', m.site)}
      </table>
      ${wa ? `<a href="https://wa.me/${wa}"
        style="display:inline-block;margin-top:14px;background:#1F7A3F;color:#fff;text-decoration:none;
               padding:11px 18px;border-radius:10px;font-weight:700;font-size:14px">
        Message ${esc(m.guest || 'the guest')} on WhatsApp</a>` : ''}
    </div>
  </div>`;
}

const bookingSubject = (m) =>
  `${isTestBooking(m) ? '[TEST] ' : ''}CIT Booking · ${m.destination_name || m.destination} · ${prettyDateFull(m.date)} · ${m.pax} pax`;

// ---------- 2. The evening before → the team ----------
function manifestEmail(date, runs) {
  // The guest note sits on her own line, so whoever plans the day reads it beside her run.
  // No note and the row is exactly what it always was.
  //
  // A run with no name is a booking whose name was asked on Stripe's pay page and could not
  // be read back (the lookup failed or ran out of time). Its row says so, on the line beside
  // its reference, so dispatch looks the booking up rather than making a sign with nothing on
  // it. Only this list says it: her own day-before email never does. A run with a name prints
  // exactly as it always has.
  //
  // A booking from the page of 1 Dec 2026 (it has pickupKind: 'pier' or 'address') adds one line under
  // its run, "From <pickup> → <drop-off>", because that page files most trips as "Somewhere else on the
  // island" and dispatch must see the place she typed. A run without pickupKind prints exactly as before.
  const rows = runs.map(r => `
    <tr style="border-top:1px solid #E5E5E7">
      <td style="padding:10px 8px 10px 0;font-weight:800;color:#0F2C44;white-space:nowrap">${esc(r.pickup)}</td>
      <td style="padding:10px 8px">
        <div style="font-weight:700;color:#0F2C44">${esc(r.destination)}</div>
        <div style="font-size:12.5px;color:#6E6E73">${String(r.guest || '').trim() ? esc(r.guest) : 'Name not read: see the booking email'} · ${r.pax} pax · ${esc(r.vehicle)}</div>
        <div style="font-size:12.5px;color:#6E6E73">${esc(r.ship)}</div>${r.pickupKind ? `
        <div style="font-size:12.5px">From ${esc(r.pickupAddr)} → ${esc(r.dropoff)}</div>` : ''}${r.note ? `
        <div style="font-size:12.5px;color:#0F2C44">Guest note: ${esc(r.note)}</div>` : ''}
      </td>
      <td style="padding:10px 0;text-align:right;white-space:nowrap">
        <div style="font-size:12.5px;color:#6E6E73">back ${esc(r.ret)}</div>
        <div style="font-size:11.5px;color:#8C9AAB">${esc(r.ref)}</div>
      </td>
    </tr>`).join('');

  const pax = runs.reduce((n, r) => n + r.pax, 0);
  return `
  <div style="font-family:-apple-system,Segoe UI,Helvetica,Arial,sans-serif;max-width:600px;
              margin:0 auto;color:#0E0E10;line-height:1.5">
    <div style="background:#0F2C44;color:#fff;padding:18px 20px;border-radius:12px 12px 0 0">
      <div style="font-size:11px;letter-spacing:.12em;text-transform:uppercase;opacity:.7">Tomorrow</div>
      <div style="font-size:22px;font-weight:800;margin-top:4px">${esc(prettyDate(date))}</div>
      <div style="opacity:.8;font-size:14px;margin-top:2px">
        ${runs.length} ${runs.length === 1 ? 'run' : 'runs'} · ${pax} passengers</div>
    </div>
    <div style="border:1px solid #E5E5E7;border-top:none;border-radius:0 0 12px 12px;padding:6px 20px 18px">
      <table style="width:100%;border-collapse:collapse;font-size:14px">${rows}</table>
      <p style="font-size:12.5px;color:#6E6E73;margin:16px 0 0">
        Every guest on this list has been emailed the meeting point and their times.
        Drivers are not assigned by this message.</p>
    </div>
  </div>`;
}

const manifestSubject = (date, runs) =>
  `Tomorrow · ${prettyDate(date)} · ${runs.length} runs`;

// ---------- 3. The evening before → each guest ----------
// Meeting point and times only. No driver name, no vehicle, no plate — so
// nothing has to be assigned a day ahead just to send this.
function guestEmail(r) {
  // A pickup she typed (pickupKind 'address', from 1 Dec 2026) is not sent to a terminal: the preview line
  // and the "Where" paragraph with the three terminals become the booking email's own sentence. Every
  // other run gets this email exactly as before.
  const address = r.pickupKind === 'address';
  const meets = `Your driver meets you at ${r.pickupAddr} at ${r.pickup}, Cozumel local time. The day before, we confirm on WhatsApp.`;
  return `
  ${preheader(address ? meets : `Look for our representative just outside the terminal at ${r.pickup}, holding a sign with your name.`)}
  <div style="font-family:-apple-system,Segoe UI,Helvetica,Arial,sans-serif;max-width:520px;
              margin:0 auto;color:#0E0E10;line-height:1.55">
    <div style="background:#0F2C44;color:#fff;padding:20px;border-radius:12px 12px 0 0">
      <div style="font-size:11px;letter-spacing:.12em;text-transform:uppercase;opacity:.7">Tomorrow in Cozumel</div>
      <div style="font-size:21px;font-weight:800;margin-top:4px">Where to find us</div>
    </div>
    <div style="border:1px solid #E5E5E7;border-top:none;border-radius:0 0 12px 12px;padding:20px">
      <p style="margin:0 0 14px">Hello${r.guest ? ' ' + esc(r.guest.split(' ')[0]) : ''},</p>
      <p style="margin:0 0 16px">Your transfer to <b>${esc(r.destination)}</b> is tomorrow. Here is
        everything you need.</p>

      <div style="background:#F4F8FA;border:1px solid #E5E5E7;border-radius:10px;padding:14px 16px">
        <div style="font-size:11px;letter-spacing:.1em;text-transform:uppercase;color:#8C9AAB">Where</div>${address ? `
        <p style="margin:5px 0 0">${esc(meets)}</p>` : `
        <p style="margin:5px 0 10px">Cozumel has three cruise terminals. Open the one your ship
          docks at — each has photos and a landmark you can find without a phone signal.</p>
        ${MEETING_POINTS.map(t => `
        <div style="border-top:1px solid #E5E5E7;padding:9px 0 0;margin-top:9px">
          <a href="${SITE}/meet/${t.slug}.html"
             style="color:#0F62D6;font-weight:700;text-decoration:none;font-size:16px">${t.name} &rarr;</a>
          <div style="font-size:13.5px;color:#6E6E73;margin-top:1px">${t.hint}</div>
        </div>`).join('')}`}
      </div>

      <table style="width:100%;border-collapse:collapse;font-size:15px;margin-top:16px">
        <tr><td style="padding:8px 0;color:#6E6E73">We pick you up</td>
            <td style="padding:8px 0;text-align:right;font-weight:800;color:#0F2C44">${esc(r.pickup)}</td></tr>
        <tr style="border-top:1px solid #E5E5E7"><td style="padding:8px 0;color:#6E6E73">We come back for you</td>
            <td style="padding:8px 0;text-align:right;font-weight:800;color:#0F2C44">${esc(r.ret)}</td></tr>
      </table>
      <p style="font-size:12.5px;color:#6E6E73;margin:6px 0 0">
        Both times are <b>Cozumel local time</b> (UTC−5) — not your ship's onboard clock.
        Many ships run an hour ahead.</p>

      <div style="margin-top:18px;padding-top:16px;border-top:1px solid #E5E5E7">
        <p style="margin:0 0 4px">Anything at all, message us on WhatsApp — we answer in English.</p>
        <div style="font-size:19px;font-weight:800;color:#0F2C44">${WHATSAPP}</div>
        <p style="font-size:12.5px;color:#6E6E73;margin:8px 0 0">
          Your booking reference is <b>${esc(r.ref)}</b>. Nothing to pay the driver.</p>
      </div>
    </div>
  </div>`;
}

const guestSubject = (r) => `Tomorrow: Cozumel transfer to ${r.destination}`;

// ---------- 4. The moment she pays → her ----------
// The confirmation screen promises "your receipt is on its way by email" and until
// 2026-08-08 nothing sent one. Stripe's own receipt depends on a dashboard toggle this
// code neither controls nor checks, so a guest could pay and receive literally nothing.
//
// She may book three weeks before she sails. This is the only thing she has in that gap —
// the message she forwards to her husband and screenshots before the ship loses signal.
//
// Deliberately NOT in here: which terminal she docks at. The site promises elsewhere that
// we will message her once the port publishes, and no code sends that. Repeating the
// promise here would amplify it. What this says instead is true: all three meeting points
// now, and the day-before email that daily-manifest.js really does send.
function confirmationEmail(m, amount, currency, email, created) {
  const first = m.guest ? esc(String(m.guest).split(' ')[0]) : '';
  const paid = pesoPaid(m, amount, currency, created) || `$${Number(amount).toFixed(2)} ${esc(currency || 'USD')}`;
  const adm = m.admission_prepaid === 'true';
  // Empty for every .com booking — see quietDayDiscount. It carries its own newline and
  // indent so that, when there is no discount, this email is unchanged down to the byte.
  const d = quietDayDiscount(m);
  const discountNote = d
    ? `\n      <p style="margin:14px 0 0">Your day was a quiet one at the port, so your` +
      ` vehicle was ${d.percent}% off${d.prices ? `: ${d.prices}` : ''}.</p>`
    : '';
  // A pickup she typed (a hotel, a home: pickup_kind 'address', from 1 Dec 2026) is not sent to a pier:
  // the meeting-point paragraph and the three terminals become one sentence. A booking without
  // pickup_kind, or a pier one, gets this email exactly as before.
  const address = m.pickup_kind === 'address';
  return `
  ${preheader(`You're booked for ${prettyDateFull(m.date)}. Your reference is ${m.booking_ref}.`)}
  <div style="font-family:-apple-system,Segoe UI,Helvetica,Arial,sans-serif;max-width:520px;
              margin:0 auto;color:#0E0E10;line-height:1.55">
    <div style="background:#0F2C44;color:#fff;padding:20px;border-radius:12px 12px 0 0">
      <div style="font-size:11px;letter-spacing:.12em;text-transform:uppercase;opacity:.7">You're booked</div>
      <div style="font-size:21px;font-weight:800;margin-top:4px">${esc(m.destination_name || m.destination)}</div>
      <div style="font-size:15px;font-weight:600;margin-top:3px;opacity:.9">${esc(prettyDateFull(m.date))}</div>
    </div>
    <div style="border:1px solid #E5E5E7;border-top:none;border-radius:0 0 12px 12px;padding:20px">
      <p style="margin:0 0 16px">Hello${first ? ' ' + first : ''}, thank you — your transfer is
        confirmed and paid in full.</p>

      <table style="width:100%;border-collapse:collapse;font-size:15px">
        <tr><td style="padding:8px 0;color:#6E6E73">Reference</td>
            <td style="padding:8px 0;text-align:right;font-weight:800;color:#0F2C44">${esc(m.booking_ref)}</td></tr>
        <tr style="border-top:1px solid #E5E5E7"><td style="padding:8px 0;color:#6E6E73">We pick you up</td>
            <td style="padding:8px 0;text-align:right;font-weight:800;color:#0F2C44">${esc(m.pickup)}</td></tr>
        <tr style="border-top:1px solid #E5E5E7"><td style="padding:8px 0;color:#6E6E73">We come back for you</td>
            <td style="padding:8px 0;text-align:right;font-weight:800;color:#0F2C44">${esc(m.ret)}</td></tr>
        <tr style="border-top:1px solid #E5E5E7"><td style="padding:8px 0;color:#6E6E73">Travelling</td>
            <td style="padding:8px 0;text-align:right">${esc(m.pax)} people · ${esc(m.vehicle_name || m.vehicle)}</td></tr>
        ${m.ship && m.ship !== 'Not on a cruise'
          // SHIP_NOT_GIVEN in _cit.js: she left the optional ship box on Stripe's pay page
          // empty. Like 'Not on a cruise', that is a note for the team, not a row for her.
          && m.ship !== 'Not given'
          ? `<tr style="border-top:1px solid #E5E5E7"><td style="padding:8px 0;color:#6E6E73">Your ship</td>
             <td style="padding:8px 0;text-align:right">${esc(m.ship)}</td></tr>` : ''}
        ${m.dropoff ? `<tr style="border-top:1px solid #E5E5E7"><td style="padding:8px 0;color:#6E6E73">Going to</td>
             <td style="padding:8px 0;text-align:right">${esc(m.dropoff)}</td></tr>` : ''}
        ${m.pickup_addr ? `<tr style="border-top:1px solid #E5E5E7"><td style="padding:8px 0;color:#6E6E73">Collecting you from</td>
             <td style="padding:8px 0;text-align:right">${esc(m.pickup_addr)}</td></tr>` : ''}
        <tr style="border-top:1px solid #E5E5E7"><td style="padding:8px 0;color:#6E6E73">Paid</td>
            <td style="padding:8px 0;text-align:right;font-weight:800;color:#0F2C44">${paid}</td></tr>
      </table>
      <p style="font-size:12.5px;color:#6E6E73;margin:6px 0 0">
        Both times are <b>Cozumel local time</b> (UTC&minus;5) — not your ship's onboard clock.
        Many ships run an hour ahead.</p>${discountNote}

      <div style="background:#F4F8FA;border:1px solid #E5E5E7;border-radius:10px;padding:14px 16px;margin-top:18px">
        <div style="font-size:11px;letter-spacing:.1em;text-transform:uppercase;color:#8C9AAB">What happens next</div>${address ? `
        <p style="margin:7px 0 0">Your driver meets you at ${esc(m.pickup_addr)} at ${esc(m.pickup)}, Cozumel local time. The day before, we confirm on WhatsApp.</p>` : `
        <p style="margin:7px 0 0">The day before you travel we'll email you your meeting point with
          photographs, so you can find us without a phone signal. Cozumel has three cruise
          terminals — you can look at all three now:</p>
        ${MEETING_POINTS.map(t => `
        <div style="border-top:1px solid #E5E5E7;padding:9px 0 0;margin-top:9px">
          <a href="${SITE}/meet/${t.slug}.html"
             style="color:#0F62D6;font-weight:700;text-decoration:none;font-size:15px">${t.name} &rarr;</a>
          <div style="font-size:13px;color:#6E6E73;margin-top:1px">${t.hint}</div>
        </div>`).join('')}`}
      </div>

      <div style="margin-top:18px">
        <div style="font-size:11px;letter-spacing:.1em;text-transform:uppercase;color:#8C9AAB">On the day</div>
        <p style="margin:7px 0 0">${address
          // A pickup she typed (pickup_kind 'address'): her driver comes to that address, so there is no
          // representative, sign or meeting point to promise (Mike, 5 Dec 2026). A pier booking, or one
          // without pickup_kind, gets this paragraph exactly as before.
          ? `Your driver will be waiting at your pickup address at the time above. Please be ready 15 minutes before your pickup time.`
          : `Our English-speaking representative will be waiting for you at the
          meeting point holding a sign with your name. Please be there 15 minutes before your
          pickup time.`} <b>Nothing is owed to the driver</b> — your transfer is paid in full.${
          adm ? ' Your admission is prepaid too.' : ''}</p>
        <p style="margin:10px 0 0">Your vehicle is private to your group, and it comes back for you
          at the time above. Heading back early? Message us on WhatsApp 30–60 minutes ahead and
          we'll move it — the whole group travels back together on one run.</p>
      </div>

      <div style="margin-top:18px">
        <div style="font-size:11px;letter-spacing:.1em;text-transform:uppercase;color:#8C9AAB">If plans change</div>
        <p style="margin:7px 0 0">Cancel free up to 24 hours before your pickup time and we return
          100% to the same card within five business days. If your ship never docks in Cozumel,
          you get everything back — you don't have to ask.</p>
      </div>

      <div style="margin-top:18px;padding-top:16px;border-top:1px solid #E5E5E7">
        <p style="margin:0 0 4px">Any question at all, message us on WhatsApp — we answer in English.</p>
        <div style="font-size:19px;font-weight:800;color:#0F2C44">${WHATSAPP}</div>
        <p style="font-size:12.5px;color:#6E6E73;margin:4px 0 0">
          From the US or Canada, dial <b>011 52 987 119 7796</b>. Our office is open
          9 AM – 5 PM Cozumel time.</p>
        <p style="font-size:12px;color:#8C9AAB;margin:12px 0 0">
          Cozumel Island Transfers · transport permit no. 483290 · ${esc(email || '')}</p>
      </div>
    </div>
  </div>`;
}

const confirmationSubject = (m) =>
  `You're booked · Cozumel transfer to ${m.destination_name || m.destination} · ${prettyDateFull(m.date)}`;

module.exports = {
  WHATSAPP, esc, prettyDate, prettyDateFull, preheader,
  bookingEmail, bookingSubject,
  manifestEmail, manifestSubject,
  guestEmail, guestSubject,
  confirmationEmail, confirmationSubject,
};
