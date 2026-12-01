// The ship discount — how quiet is the port on her day, and what does that earn her.
// 🚨 Retired 1 Dec 2026 (flat prices, Mike's word): the GET below answers zero and nothing charges this
// rule any more. What follows describes it as it ran from 2026-09-23 to that day.
//
// One rule, used twice: index.html shows it in step 2 the moment she types her ship, and
// create-checkout.js works it out AGAIN from her date before it touches Stripe. The browser
// is never trusted with the number.
//
// Where the day count comes from:
//   • APIQROO publishes the rest of the CURRENT month only (checked 2026-09-19: the schedule
//     ended on the 26th). Inside that window we use that day's real ship count.
//   • Outside it we use the average ships-per-day of her calendar month, from
//     data/port-month-averages.json (built by scripts/build_port_averages.py).
// Either way the answer is never blank: a fetch failure just means the month average.
//
// The ladder — Mike, 2026-10-11: "We should always have a discount. Even in high season
//   see how it goes."
//   Minivans (van_1_4, van_1_6): 0–4 ships 30% · 5+ ships 10%
//   The four larger vehicles (van_7_14, van_15_18, coach_20, bus_40): 20%, every day, all year
//   No Nov–Apr clamp any more: high season gets the same numbers as every other month.
//   Replaces the 2026-09-23 rule — 0–4 ships 40% on everything, high season capped at 15%.
//   A guest who is not on a cruise gets the 10% floor only.

const { parseShips } = require('./ships-today');
const AVERAGES = require('../../data/port-month-averages.json');

const SOURCE = 'https://servicios.apiqroo.com.mx/programacion/';
const FLOOR = 10;

// _cit.js's catalogue order, so the `vehicles` map reads the way the page lists them.
const SLUGS = ['van_1_4', 'van_1_6', 'van_7_14', 'van_15_18', 'coach_20', 'bus_40'];

function ladder(ships, vehicleSlug) {
  const minivan = vehicleSlug === 'van_1_4' || vehicleSlug === 'van_1_6';
  return minivan ? (ships <= 4 ? 30 : 10) : 20;
}

// The percent for one vehicle on one day. `ships` is null when the day is not published.
function rateFor({ dateISO, vehicleSlug, cruise = true, ships = null }) {
  const month = Number(dateISO.slice(5, 7));
  const avg = (AVERAGES.byMonth[String(month).padStart(2, '0')] || {}).shipsPerDay;

  if (!cruise) return { percent: FLOOR, basis: 'floor', ships: null, shipsPerDay: avg };

  const basis = ships === null ? 'average' : 'published';
  const count = ships === null ? Math.round(avg ?? 5) : ships;
  const percent = Math.max(FLOOR, ladder(count, vehicleSlug));
  return { percent, basis, ships: ships === null ? null : ships, shipsPerDay: avg };
}

// Today in America/Cancun (UTC-5, no DST) — same fixed offset ships-today.js uses.
function todayISO() {
  const now = new Date();
  const ms = now.getTime() + now.getTimezoneOffset() * 60000 - 5 * 3600000;
  return new Date(ms).toISOString().slice(0, 10);
}

// { window: {from, to}, byDay: {'YYYY-MM-DD': n} } for the published schedule, or null.
// Cancelled calls (status "red") are not ships in port.
async function publishedCalendar() {
  // 🚨 The timeout is the whole fail-open promise. create-checkout.js says a guest is never
  // turned away because a third-party schedule was down — but a source that HANGS is not a
  // source that fails: without a deadline this await never settles, Netlify kills the
  // function at 10 s, and she gets "We couldn't open the payment page" instead of a booking.
  // Measured 2026-09-23: APIQROO answers in about half a second, so four is generous, and
  // an expiry throws like any other source failure — straight into meter()'s catch, which
  // prices her off the month average. Fail open on the discount, never on the booking.
  const res = await fetch(SOURCE, {
    headers: { 'User-Agent': 'Mozilla/5.0 (CIT port-rate)' },
    signal: AbortSignal.timeout(4000),
  });
  if (!res.ok) throw new Error(`source ${res.status}`);
  const ships = parseShips(await res.text()).filter(s => s.status !== 'red');
  if (!ships.length) throw new Error('no ships parsed');
  const byDay = {};
  for (const s of ships) byDay[s.dateISO] = (byDay[s.dateISO] || 0) + 1;
  const dates = Object.keys(byDay).sort();
  return { window: { from: todayISO(), to: dates[dates.length - 1] }, byDay };
}

// Ship count for the date if it is inside the published window, else null.
function shipsOn(dateISO, cal) {
  if (!cal || dateISO < cal.window.from || dateISO > cal.window.to) return null;
  return cal.byDay[dateISO] || 0;
}

// A real calendar day, not merely ten characters that look like one. "2026-13-45" passes a
// shape test and then turns into an Invalid Date, which used to surface as a 500 — an outage
// as far as the browser is concerned. A malformed date is the caller's mistake: say so, in
// JSON, with a 400, and never throw.
function validDate(v) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(v)) return false;
  const d = new Date(`${v}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v;
}

const bad = (message) => ({
  statusCode: 400,
  headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store',
             'Access-Control-Allow-Origin': '*' },
  body: JSON.stringify({ error: message })
});

// GET /.netlify/functions/port-rate?date=YYYY-MM-DD[&vehicle=slug][&cruise=0]
//
// `date`    omitted → today in Cozumel; present and not a real day → 400.
// `vehicle` omitted → van_1_6, so a caller that only wants the day's shape still gets a
//           number; an unknown slug → 400 rather than a silent "every other vehicle" rate.
// `cruise`  0/false/no → she is not off a ship, so the floor is all she gets.
//
// The response carries the percent for EVERY vehicle as well as the one asked for, so the
// wizard can show the day's offer before she has picked a van.
exports.handler = async (event) => {
  const q = (event && event.queryStringParameters) || {};

  const dateISO = q.date === undefined ? todayISO() : q.date;
  if (!validDate(dateISO)) return bad(`date must be YYYY-MM-DD, got ${JSON.stringify(q.date)}`);

  const vehicleSlug = q.vehicle === undefined ? 'van_1_6' : q.vehicle;
  if (!SLUGS.includes(vehicleSlug)) {
    return bad(`unknown vehicle ${JSON.stringify(q.vehicle)}; expected one of ${SLUGS.join(', ')}`);
  }

  const cruise = !['0', 'false', 'no'].includes(String(q.cruise ?? '1').toLowerCase());

  // 🚨 Since 1 Dec 2026 the prices are flat (Mike: no discount of any kind) and create-checkout.js
  // charges the list price. This answer says so: zero for every vehicle, every day, every guest, and
  // no schedule fetch. A tab opened before that day that asks here again gets zero, so its page shows
  // its old list price with no discount card, which is more than Stripe now asks for every vehicle.
  // (An answer such a tab already fetched before the deploy stays in that tab; that residue is accepted.)
  // Same keys, same headers. rateFor, publishedCalendar and shipsOn stay as they were.
  const vehicles = {};
  for (const slug of SLUGS) vehicles[slug] = 0;

  return {
    statusCode: 200,
    headers: {
      'Content-Type': 'application/json',
      'Cache-Control': 'public, max-age=600, s-maxage=600',
      'Access-Control-Allow-Origin': '*'
    },
    body: JSON.stringify({
      date: dateISO,
      vehicle: vehicleSlug,
      cruise,
      percent: 0,                  // the answer for the vehicle asked for: always 0
      basis: 'flat',
      ships: null,
      shipsPerDay: (AVERAGES.byMonth[dateISO.slice(5, 7)] || {}).shipsPerDay,
      window: null,
      vehicles,                    // 0 for every vehicle slug
      notCruise: 0,
      source: 'apiqroo.com.mx',
    })
  };
};

module.exports.rateFor = rateFor;
module.exports.publishedCalendar = publishedCalendar;
module.exports.shipsOn = shipsOn;
module.exports.validDate = validDate;
