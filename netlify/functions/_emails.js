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
  const meets = `Your driver meets you at ${r.pickupAddr} at ${r.pickup}, Cozumel local time.`;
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
          <a href="${SITE}/meet/${t.slug}.html#booked"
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
             <td style="padding:8px 0;text-align:right">${esc(/^Not given yet/.test(m.dropoff) ? 'Reply to this email with the place' : m.dropoff)}</td></tr>` : ''}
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
        <p style="margin:7px 0 0">Your driver meets you at ${esc(m.pickup_addr)} at ${esc(m.pickup)}, Cozumel local time. The day before, we confirm by email.</p>` : `
        <p style="margin:7px 0 0">The day before you travel we'll email you your meeting point with
          photographs, so you can find us without a phone signal. Cozumel has three cruise
          terminals — you can look at all three now:</p>
        ${MEETING_POINTS.map(t => `
        <div style="border-top:1px solid #E5E5E7;padding:9px 0 0;margin-top:9px">
          <a href="${SITE}/meet/${t.slug}.html#booked"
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
        <p style="margin:0 0 4px">Questions before your transfer day? Reply to this email. On the day, message us on WhatsApp — we answer in English.</p>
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

// ---------- 5 and 6. A question from the "Ask us" form → her, and → the team ----------
// ask.js sends the team's first and hers only once that went; _ask.js decides which she gets and what it
// costs. If hers then fails, askFailedEmail tells the team to answer by hand.
//
// Plain email: no colour is set anywhere, so the text and the one link keep the mail app's own
// colours and stay readable in dark mode. Size, weight and borders only; a border with no colour
// takes the colour of its text.
//
// HER email is built from the checked date and group size and from prices.json, never from
// anything she typed: the form cannot carry someone's words to an address of their choosing.
// What she typed goes to the team email only, escaped.
const ASK_HELLO = 'hello@cozumelislandtransfers.com';
// The full escape, quotes included: these builders also write an attribute (the Book link).
const askEsc = (s) => String(s ?? '').replace(/[&<>"']/g,
  c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const thousands = (n) => String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ',');

// Dates written out by hand, from the ISO date read as a calendar day: no time zone can move it.
const ASK_WORDS = {
  en: { dn: ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'],
        dl: ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'],
        mn: ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'],
        ml: ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September',
             'October', 'November', 'December'] },
  es: { dn: ['dom', 'lun', 'mar', 'mié', 'jue', 'vie', 'sáb'],
        dl: ['domingo', 'lunes', 'martes', 'miércoles', 'jueves', 'viernes', 'sábado'],
        mn: ['ene', 'feb', 'mar', 'abr', 'may', 'jun', 'jul', 'ago', 'sep', 'oct', 'nov', 'dic'],
        ml: ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto', 'septiembre',
             'octubre', 'noviembre', 'diciembre'] },
};
function askDates(iso, lang) {
  const [y, m, d] = String(iso).split('-').map(Number);
  const t = new Date(Date.UTC(y, m - 1, d)), w = ASK_WORDS[lang === 'es' ? 'es' : 'en'];
  const wd = t.getUTCDay(), mo = t.getUTCMonth(), day = t.getUTCDate(), yr = t.getUTCFullYear();
  return lang === 'es'
    ? { short: `${w.dn[wd]} ${day} ${w.mn[mo]}`,                      // jue 14 ene
        long: `${w.dl[wd]} ${day} de ${w.ml[mo]}`,                    // jueves 14 de enero
        longY: `${w.dl[wd]} ${day} de ${w.ml[mo]} de ${yr}` }         // jueves 14 de enero de 2027
    : { short: `${w.dn[wd]} ${day} ${w.mn[mo]}`,                      // Thu 14 Jan
        shortY: `${w.dn[wd]} ${day} ${w.mn[mo]} ${yr}`,               // Thu 14 Jan 2027
        long: `${w.dl[wd]}, ${w.ml[mo]} ${day}`,                      // Thursday, January 14
        longY: `${w.dl[wd]}, ${w.ml[mo]} ${day}, ${yr}` };            // Thursday, January 14, 2027
}
const askPeople = (n, lang) => lang === 'es'
  ? `${n} ${n === 1 ? 'persona' : 'personas'}`
  : `${n} ${n === 1 ? 'person' : 'people'}`;

const askP = (html, style = '') => `<p style="margin:0 0 11px${style}">${html}</p>`;
const ASK_BIG = ';font-size:17px;font-weight:bold';
const ASK_SMALL = ';font-size:12.5px';
const askWrap = (inner) =>
  `<div style="font-family:Arial,Helvetica,sans-serif;font-size:15px;line-height:1.55;max-width:560px">${inner}</div>`;
// The one link: bordered, bold, not underlined. With no href it is the same box, inert: that is the
// copy in the team email, so nobody books by mistake from hello@.
const askButton = (href, text) => {
  const box = 'display:inline-block;padding:11px 16px;border:2px solid;border-radius:8px;font-weight:bold';
  return `<p style="margin:4px 0 14px">${href
    ? `<a href="${askEsc(href)}" style="${box};text-decoration:none">${askEsc(text)}</a>`
    : `<span style="${box}">${askEsc(text)}</span>`}</p>`;
};

// 10.10: the help page's Spanish vehicle names, by tier size. A size not listed (only if prices.json ever
// gained a new tier) falls back to the plain word, never a blank.
const ASK_ES_VEHICLE = { 6: 'Minivan privada', 14: 'Van privada grande', 20: 'Van extragrande o minibús',
  40: 'Autobús privado' };
const ASK_COPY = {
  en: {
    hello: 'Hello,',
    sign: `Cozumel Island Transfers · ${ASK_HELLO}`,
    priceSubject: (dt, ppl) => `Your Cozumel transfer price · ${dt.short} · ${ppl}`,
    priceIntro: (dt, ppl) => `Your price for ${ppl} on ${dt.longY}:`,
    priceLine: (q) => `${askEsc(q.label)}, up to ${q.max} people: US$${thousands(q.usd)} in total`,
    priceTerms: (q) => 'One price for the whole vehicle, not per person. Round trip, taxes included, same price ' +
      `anywhere on the island. Charged in Mexican pesos: MX$${thousands(q.mxn)} (${q.fx} pesos per US dollar).`,
    book: (dt, n) => `Book ${dt.long} for ${n}`,
    priceHow: 'You choose your pickup time and your ride-back time when you book, and pay by card on our ' +
      'secure card page. At the cruise pier, our English-speaking representative meets you with a sign ' +
      'with your name. Availability is confirmed when you book.',
    priceRules: 'Online booking for a day closes at 9 AM Cozumel time the day before. ' +
      'Free cancellation up to 24 hours before pickup.',
    // §12.4: right above the Book button, where a guest who already booked would press it again
    priceAlready: 'Already booked with us? Don’t book again: reply to this email and we’ll help.',
    pricePerson: 'A person on our team reads your question too, and replies by email ' +
      '(9 AM–5 PM Cozumel time) if it needs more than this.',
    priceSmall: 'This is an automatic reply built from our price list. Never send card details by email. ' +
      'Reply to this email to reach a person.',
    heldSubject: 'We have your question · Cozumel Island Transfers',
    heldIntro: 'Thank you for writing to Cozumel Island Transfers. A person on our team will reply by email ' +
      'between 9 AM and 5 PM Cozumel time (UTC−5); after 5 PM, the next morning.',
    over40: 'For a group of more than 40 we send a quote by email. To help us quote, reply with your exact ' +
      "number of people, where you'd like to go and the times you have in mind.",
    cutoff: (dt) => `Online booking for ${dt.longY} has closed: we plan the day’s transfers at 9 AM Cozumel ` +
      'time the day before. We arrange a late booking by hand when we can. We answer between 9 AM and 5 PM ' +
      'Cozumel time, so a question sent in the evening about the next day may reach us too late.',
    check: (dt) => `We'll check what we can offer for ${dt.longY} and reply by email.`,
    heldCard: 'Never send card details by email: you pay only on our secure card page.',
    heldSmall: 'This is an automatic message. Reply to this email to reach a person.',
  },
  es: {
    hello: 'Hola:',
    sign: `Cozumel Island Transfers · ${ASK_HELLO}`,
    priceSubject: (dt, ppl) => `Precio de su traslado en Cozumel · ${dt.short} · ${ppl}`,
    priceIntro: (dt, ppl) => `El precio para ${ppl} el ${dt.longY}:`,
    priceLine: (q) => `${ASK_ES_VEHICLE[q.max] || 'Vehículo'} para hasta ${q.max} personas: ` +
      `US$${thousands(q.usd)} en total`,
    priceTerms: (q) => 'Un solo precio por todo el vehículo, no por persona. Ida y vuelta, impuestos incluidos, ' +
      'mismo precio a cualquier lugar de la isla. ' +
      `Se cobra en pesos mexicanos: MX$${thousands(q.mxn)} (${q.fx} pesos por dólar).`,
    book: (dt, n) => `Reservar el ${dt.long} para ${askPeople(n, 'es')}`,
    priceHow: 'Usted elige la hora de recogida y la hora de regreso al reservar, y paga con tarjeta en nuestra ' +
      'página de pago segura. En el muelle de cruceros, nuestro representante estará esperando con un letrero ' +
      'con su nombre. La disponibilidad se confirma al reservar.',
    priceRules: 'Las reservas en línea para cada día cierran a las 9 a. m. (hora de Cozumel) del día anterior. ' +
      'Cancelación gratuita hasta 24 horas antes de la recogida.',
    priceAlready: '¿Ya tiene una reserva con nosotros? No reserve otra vez: responda a este correo y le ayudamos.',
    pricePerson: 'Una persona de nuestro equipo también lee su pregunta y, si hace falta algo más, le responde ' +
      'por correo de 9 a. m. a 5 p. m. (hora de Cozumel).',
    priceSmall: 'Respuesta automática basada en nuestra lista de precios. Nunca envíe datos de tarjeta por ' +
      'correo. Responda a este correo para hablar con una persona.',
    heldSubject: 'Recibimos su pregunta · Cozumel Island Transfers',
    heldIntro: 'Gracias por escribir a Cozumel Island Transfers. Una persona de nuestro equipo le responderá ' +
      'por correo entre las 9 a. m. y las 5 p. m., hora de Cozumel (UTC−5); si escribe después de las 5 p. m., le ' +
      'responderemos al día siguiente por la mañana.',
    over40: 'Para un grupo de más de 40 personas le enviamos una cotización por correo. Para prepararle la ' +
      'cotización, responda con el número exacto de personas, el destino y los horarios que tiene en mente.',
    cutoff: (dt) => `La reserva en línea para el ${dt.longY} ya cerró: planeamos los traslados de cada día a las ` +
      '9 a. m. (hora de Cozumel) del día anterior. Cuando es posible, atendemos las reservas de último momento. ' +
      'Respondemos de 9 a. m. a 5 p. m. (hora de Cozumel), así que quizá no alcancemos a contestar a tiempo una ' +
      'pregunta enviada por la noche sobre el día siguiente.',
    check: (dt) => `Revisaremos qué podemos ofrecerle para el ${dt.longY} y le responderemos por correo.`,
    heldCard: 'Nunca envíe datos de tarjeta por correo: usted paga solo en nuestra página de pago segura.',
    heldSmall: 'Este es un mensaje automático. Responda a este correo para hablar con una persona.',
  },
};

// Her email. reason null = the price (quote and bookUrl from _ask.js); else held for a person.
// Returns { subject, html, copy }: copy is the same email with the link made inert, for the team.
function askGuestEmail({ lang, reason, date, people, quote, bookUrl }) {
  const L = lang === 'es' ? 'es' : 'en', t = ASK_COPY[L], dt = askDates(date, L);
  const priced = !reason && quote && bookUrl;
  const build = (href) => askWrap(priced
    ? [askP(t.hello),
       askP(t.priceIntro(dt, askPeople(people, L))),
       askP(t.priceLine(quote), ASK_BIG),
       askP(t.priceTerms(quote)),
       askP(t.priceAlready, ';font-weight:bold'),
       askButton(href, t.book(dt, people)),
       askP(t.priceHow),
       askP(t.priceRules),
       askP(t.pricePerson),
       askP(askEsc(t.sign)),
       askP(t.priceSmall, ASK_SMALL)].join('\n')
    : [askP(t.hello),
       askP(t.heldIntro),
       reason === 'over40' ? askP(t.over40)
         : reason === 'cutoff' ? askP(t.cutoff(dt))
         : reason === 'horizon' || reason === 'full' || reason === 'closed' ? askP(t.check(dt)) : '',
       askP(t.heldCard),
       askP(askEsc(t.sign)),
       askP(t.heldSmall, ASK_SMALL)].filter(Boolean).join('\n'));
  return {
    subject: priced ? t.priceSubject(dt, askPeople(people, L)) : t.heldSubject,
    html: build(priced ? bookUrl : null),
    copy: build(null),
  };
}

// The team's email, to hello@ with Reply-To = her. Everything she typed is escaped here. Her address is
// its first row, so hello@ can read and search it without pressing Reply; it is never in her own email.
// The line under it says the words below come from a website visitor: the email itself comes from our
// own address, so the mail app shows no outside-sender warning.
const ASK_REASON = { over40: 'over 40', cutoff: 'past the cutoff', horizon: 'too far ahead', words: 'hold word',
  full: 'minivans full', closed: 'closed day', off: 'auto-replies off', pricefile: 'price file check' };
function askStamp(ms) {                       // Cozumel time, UTC-5 all year
  const d = new Date(ms - 5 * 3600 * 1000), h = d.getUTCHours(), w = ASK_WORDS.en;
  return `${w.dn[d.getUTCDay()]} ${d.getUTCDate()} ${w.mn[d.getUTCMonth()]} ${d.getUTCFullYear()}, ` +
    `${(h % 12) || 12}:${String(d.getUTCMinutes()).padStart(2, '0')} ${h < 12 ? 'AM' : 'PM'}`;
}
function askTeamEmail({ reason, date, people, email, question, ship, context, quote, guest, site, test, nowMs, header }) {
  const dt = askDates(date, 'en');
  // 10.2: this email goes before hers, so it says what was decided ("auto price"), not that it went.
  const held = reason ? `held: ${ASK_REASON[reason] || reason}` : null;
  const subject = `Ask us · ${dt.shortY} · ${people === 41 ? 'more than 40 people' : askPeople(people, 'en')}` +
    ` · ${held || 'auto price'}${test ? ' · TEST .org' : ''}`;
  const row = (k, v) => `<tr><td style="padding:3px 16px 3px 0;vertical-align:top">${k}</td>` +
    `<td style="padding:3px 0;vertical-align:top">${v}</td></tr>`;
  const priced = !reason && quote
    ? ` (${askEsc(quote.label)}, US$${thousands(quote.usd)} / MX$${thousands(quote.mxn)})` : '';
  const html = askWrap([
    `<table style="border-collapse:collapse;margin:0 0 14px">${row('Email', email ? askEsc(email) : '—')}` +
      '<tr><td colspan="2" style="padding:3px 0;vertical-align:top">Typed by a website visitor. Links in it are ' +
      'not checked: don’t open them.</td></tr></table>',
    askP('<b>Question</b>'),
    `<div style="border-left:3px solid;padding:2px 0 2px 12px;margin:0 0 14px;overflow-wrap:anywhere">` +
      `${question ? askEsc(question).replace(/\n/g, '<br>') : '(empty)'}</div>`,
    `<table style="border-collapse:collapse;margin:0 0 14px">` +
      row('Ship', ship ? askEsc(ship) : '—') +
      row('Date', dt.shortY) +
      row('People', people === 41 ? 'More than 40' : String(people)) +
      row('Outcome', (held || 'automatic price') + priced) +
      row('Came from', context ? `refusal: ${askEsc(context)}` : 'the form (no refusal)') +
    `</table>`,
    askP('<b>What the automatic reply says</b>'),
    askP('If it fails to go out, you get a second email: “automatic reply failed”. If that cannot go out ' +
      'either, the guest is told on screen to write to hello@.', ASK_SMALL),
    guest
      ? `<div style="border:1px solid;border-radius:8px;padding:12px 14px;margin:0 0 14px">` +
        `${askP(askEsc(guest.subject), ';font-weight:bold')}${guest.copy}</div>`
      : askP('Nothing.'),
    askP(`Site: ${askEsc(site)} · Cozumel time: ${askStamp(nowMs)}`, ASK_SMALL),
    `<div style="font-family:monospace;font-size:12px">${askEsc(`X-CIT-Ask: ${header}`)}</div>`,
  ].join('\n'));
  return { subject, html };
}

// The short second email to hello@, sent only when the team email went and hers then failed: she has no
// reply, so a person answers by hand. The date written as in the team email's subject (10.8); no typed text
// but her address, escaped.
function askFailedEmail({ date, people, email }) {
  return {
    subject: `Ask us · automatic reply failed · ${askDates(date, 'en').shortY} · ` +
      `${people === 41 ? 'more than 40 people' : askPeople(people, 'en')}`,
    html: askWrap(askP(`The automatic reply to this guest did not go out. Answer by hand: ${askEsc(email)}.`)),
  };
}

module.exports = {
  WHATSAPP, esc, prettyDate, prettyDateFull, preheader,
  bookingEmail, bookingSubject,
  manifestEmail, manifestSubject,
  guestEmail, guestSubject,
  confirmationEmail, confirmationSubject,
  askGuestEmail, askTeamEmail, askFailedEmail,
};
