// The "Ask us" form, server side: the fixed rules (no AI) that check a question, decide whether the
// guest gets her price straight away or a person answers, and work out that price.
//
// ask.js is the handler. This file holds everything that can be tested with no network, plus the one
// call it makes: hitCounter, to the daily counter (apps_script/cit_ask) on its own URL and token.
//
// THE PRICE comes from prices.json, the list the site publishes, bundled with the function at deploy the
// way port-rate.js bundles its month averages: no live fetch. At load it is checked, for every group from
// 1 to 40, against vehicleFor() in _cit.js, which is what create-checkout charges, and every peso figure
// against its dollars times prices.json's own rate, rounded to the whole peso (no second copy of the
// rate lives here). One disagreement and no price is sent at all: every question is held for a person
// (reason 'pricefile') until the two files agree again.
//
// NO TYPED TEXT reaches the guest's email: it is built from the checked date and group size and from
// prices.json only, so the form cannot carry someone's words to an address of their choosing. What she
// typed goes to hello@ only (askTeamEmail in _emails.js), escaped.

'use strict';
const crypto = require('crypto');
const net = require('net');
const {
  vehicleFor, SHARED_MINIVANS, BOOKING_CUTOFF_HOUR, COZUMEL_UTC_OFFSET, pastFleetHorizon, closedDay,
} = require('./_cit');
const { validDate } = require('./port-rate');

let PRICES = null;
try {
  PRICES = require('../../prices.json');
} catch (err) {
  // Never a crash: with no price list every question is held for a person.
  console.error('ask: prices.json could not be loaded, so no price is sent', err && err.message);
}

const HELLO = 'hello@cozumelislandtransfers.com';

// The two sites that serve the form. The request's Host must be one of them and its Origin, when the
// browser sends one, that same site.
const SITES = { 'cozumelislandtransfers.com': 'com', 'cozumeltransfers.org': 'org' };

const MAX_BODY_BYTES = 8 * 1024;
const MAX_QUESTION = 1500;              // characters
const MAX_SHIP = 60;
const MIN_FILL_MS = 3000;               // quicker than a person can fill the form in (slow is never a robot)
// The furthest date the form takes at all. Past the shared-fleet horizon (400 days, pastFleetHorizon in
// _cit.js) the question is held for a person (rule 3 below), not refused; past this it is a typo or a
// robot and is answered as a bad date.
const DATE_LIMIT_DAYS = 730;
const OVER_40 = 41;                     // the form's "More than 40"

// The daily caps, per Cozumel day. The counter keeps the counts; these limits go with every call.
//   ip         sends from one IP address (20: ship wifi puts many guests behind one IP; an IPv6
//              address counts as its /64, see clientIp)
//   em         sends to one email address (one mailbox: see emailKey)
//   all:<site> every send on that site (all:com, all:org), so at most this many automatic guest emails a
//              day from it: ASK_DAILY_MAX on that site, else 25 on .com and 10 on .org (the booking
//              emails share the Resend account)
//   team       emails to hello@, both sites together
const LIMITS = { ip: 20, em: 3, team: 400 };
const DEFAULT_DAILY_MAX = { com: 25, org: 10 };

// What the server answers. The page shows its own sentence for each status; these say the same.
// CAP_TEXT (429) only when her own email address has met its cap: only then do we know she has sent us
// questions today. Every other refusal is FAIL_TEXT (503, write to hello@): the IP's cap, which a whole
// ship's wifi may share, the site-wide caps (all, team) and the 10-second throttle in ask.js.
const FAIL_TEXT = 'We couldn’t send that just now. Write to hello@cozumelislandtransfers.com and we’ll reply between 9 AM and 5 PM Cozumel time.';
const CAP_TEXT = 'You’ve sent us several questions today. If we haven’t answered yet, write to hello@cozumelislandtransfers.com and we’ll reply between 9 AM and 5 PM Cozumel time.';
const FIELD_ERROR = {
  email: 'Check your email address.',
  date: 'Pick the date of your transfer.',
  people: 'Choose how many of you.',
};

// Words that send a question to a person, in any case. The automatic email answers a transfer price and
// nothing else; these are the questions it must not seem to answer: a tour, the airport or a flight, a
// refund or a cancellation, a mobility need, a discount or an invoice, a one-way ride, a complaint, a
// booking already made. The question and the Ship box are both screened. Tune after two weeks of reading
// hello@.
// §10.3 judges them by two lists, both in ask.test.js word for word: every MUST HOLD question is held and
// every MUST PRICE question priced. So a word that is also an everyday word only holds in the company that
// gives it away: "a walker" (not "Sarah Walker"), "my booking" (not "make my booking"), "mi reservación"
// (not "hago mi reservación"), a tour (not tourists), "viaje sencillo" (not "¿es sencillo…?").
// JavaScript's \b only knows a-z, so a word ending in an accented letter ends with (?![a-záéíóúüñ]).
const HOLD_WORDS = new RegExp([
  // a tour (not the ship's own tours or excursions, which guests compare us with: §11.5, §12.6)
  /(?<!\b(?:ship|ships|cruise|cruise line)['’]?s? (?:own |shore )?)\btour(?!is[mt])(?! del (?:barco|crucero)\b)/,
  /(?<!\b(?:ship|ships|cruise|cruise line)['’]?s? (?:own |shore )?)excursi[oó]n(?!(?:es)? del? (?:barco|crucero|la naviera)\b)/,
  /snorkel/, /\brecorridos? (?:tur[ií]sticos?|guiados?)\b/, /\bcon gu[ií]a\b/, /\bshow us around\b/,
  /\bguided (?:tours?|trips?|visits?|excursions?|sightseeing)\b/, /\bsightseeing (?:tours?|trips?)\b/,
  // the airport, at least everything create-checkout.js refuses as a place (AIRPORT), and a flight: a
  // plane, flying in or out, landing (Spanish "planes" is plans, so only "plane" and "airplane(s)"); not "landing"
  // with a pier, port or ship beside it: cruise guests say "we land at the International Pier" (§12.5)
  /airport/, /\bair[\s-]+port/, /aeropuerto/, /a[eé]roport/, /\baerop\b/, /\bczm\b/, /\bflights?\b/, /\bvuelos?\b/,
  /\b(?:airplanes?|plane)\b/, /\bavi[oó]n(?:es)?(?![a-záéíóúüñ])/,
  /\bfl(?:y|ying|ew|own) (?:in|into|out|to|from|home|back)\b/, /\b(?:at|in|to|from) arrivals\b/, /aterriz/,
  /\blanding\b(?![^.?!]{0,40}\b(?:piers?|ports?|docks?|muelle|ship|cruise|tender|puerta maya|punta langosta|international)\b)/, /\bwe land\b(?![^.?!]{0,40}\b(?:piers?|ports?|docks?|muelle|ship|cruise|tender|puerta maya|punta langosta|international)\b)/,
  /refund/, /reembols/, /\bmoney back\b/, /devoluci[oó]n/, /cancel/, /reimburs/,
  /\b(?:regres|devuelv|devolv)[a-záéíóúñ]* (?:el|nuestro|mi|su) dinero\b/,
  // a mobility aid or need ("the Walkers" and "the Walker family" are a family: §11.5)
  /wheel[\s-]*chair/, /silla de ruedas/, /scooter/, /\bpower[\s-]*chairs?\b/, /\brollators?\b/,
  /\b(?:\d+|a|an|my|his|her|our|their|your|two|three|uses?|using|has|have|had|with|needs?|brings?|bringing|folding|rolling|own) walkers?\b/,
  /\bthe walker\b(?! family)/,
  /\bandaderas?\b/, /\bbast[oó]n(?:es)?(?![a-záéíóúüñ])/,
  /(?<!\b(?:candy|sugar) )\bcanes?\b/, /\bcrutch(?:es)?\b/, /\bmuletas?\b/,
  /\b(?:limited|reduced|low|poor|restricted) mobility\b/, /\bmobility (?:issues?|problems?|aids?|needs?|impair[a-z]*|devices?)\b/,
  /\bmovilidad (?:reducida|limitada)\b/, /\bproblemas? de movilidad\b/,
  /\b(?:is|are|am|i['’]m|he['’]s|she['’]s|we['’]re|they['’]re) disabled\b(?! (?:on|in|when|after|until|for)\b)/,
  /\bdisabled (?:person|people|passengers?|guests?|travell?ers?|access|parking|son|daughter|husband|wife|father|mother|dad|mom|child|kid)\b/,
  /\bdisabilit(?:y|ies)\b/, /discapacidad/, /handicap/,
  /discount/, /descuento/, /invoice/, /factura/,
  // a one-way ride (not "one way to pay", nor a guest asking "one way or round trip?": the email answers
  // that, round trip: §12.2)
  /one[\s-]*way(?! to (?:pay|book)\b)(?! or (?:a )?(?:round[\s-]*trip|return|both ways)\b)/,
  /\b(?:viajes?|boletos?|traslados?|transportes?|servicios?|tramos?|un|el) sencillos?\b/,
  /(?<!\bo es )\bs[oó]lo (?:de )?ida\b(?! o (?:de )?(?:ida y vuelta|vuelta|redondo)\b)/,
  /\bno return\b(?! (?:shuttle|bus|ferry|transport[a-z]*|ride|van|taxi|trip from)\b)/,
  /\bnot coming back\b(?![^.?!]{0,25}\b(?:until|till|before)\b)/, /\bsin regreso\b/,
  /complain/, /queja/,
  // a booking already made: its number, "we booked / paid", "we have a reservation", "our booking", a
  // confirmation already received. Not a returning guest ("we booked with you last year"), the cruise
  // itself ("we booked our cruise"), or a table somewhere ("a reservation at Nachi Cocom"): §12.3, §12.6
  /\bCIT-[A-Z0-9]{6}\b/, /\balready (?:booked|reserved|paid)\b/, /(?:^|[.!?] ?)booked\b/,
  /\b(?:we|i)(?:['’]ve| have| had)?(?: (?:already|just|also))? (?:booked|reserved|paid)\b(?!(?: (?:with|through) (?:you|you guys|y['’]all|your company)| you(?: guys)?)?(?: (?:before|previously|in the past|last (?:year|time|trip|cruise)|(?:on|during|for) (?:our|a|the) (?:last|previous) (?:cruise|trip|visit)|(?:a |one |two |three |\d+ |a few |several )?years? ago)\b))(?!(?: for)? (?:our|the|a|an|my) (?:cruise|ship|flight|hotel|excursion|shore excursion)s?\b)/,
  /\b(?:we|i)(?:['’]ve|['’]d| have| had)?(?: (?:already|also|just))? (?:have|had|made|got|gotten) (?:a|an|the|our|my) (?:bookings?|reservations?)\b(?! at (?!\d))/,
  /(?<!\bmak(?:e|ing) )\b(?:my|our) (?:bookings?|reservations?)\b(?! at (?!\d))/,
  /\bbooking ?(?:number|no\b(?! (?:later|longer|more|sooner|earlier)\b)|#)/,
  /\b(?:confirmation|reservation) ?(?:number|no\b|#|code)/,
  /(?:^|[.!?¿]\s*|\b(?:i|we)(?:['’]ve| have| had)?(?: (?:already|just))? )(?:got|received|gotten)(?: (?:your|the|our|my|a))? confirmation\b/,
  /(?<!\b(?:will|would|do|does|can|could|should|when|how|if|once|after|until|before|soon as) )\b(?:i|we)(?: already)? have (?:your|the|our|my) confirmation\b/,
  /(?<!\b(?:hago|hacer|haga|hacemos|hagamos|realizar|realizo|realice) )\b(?:mi|nuestra) reserva(?:ci[oó]n)?\b/,
  /\b(?:tenemos|tengo) (?:una |la |mi |nuestra |el )?reserv[a-záéíóúñ]*(?![a-záéíóúñ])(?! en\b)/,
  // "¿Recibimos / tenemos confirmación al pagar?" asks about booking; it is not a booking (§12.3)
  /(?<!¿\s*)\b(?:tengo|tenemos|recib[ií]|recibimos) (?:la |una |mi |nuestra |su |el )?(?:correo de )?confirmaci[oó]n/,
  /\bya (?:tengo|tenemos|recib[ií]|recibimos) (?:la |una |mi |nuestra |su |el )?(?:correo de )?confirmaci[oó]n/,
  /\bhic(?:e|imos) (?:una|la|mi|nuestra) reserv/,
  /\bn[uú]mero de (?:confirmaci[oó]n|reserva)/,
  /\bya (?:reserv(?:[eé]|amos)|pag(?:u[eé]|amos))(?![a-z])/, /\breservé(?![a-záéíóúüñ])/, /\bpagué(?![a-záéíóúüñ])/,
  // "reservamos / pagamos" is also the present ("¿cómo reservamos?"), so only with a past day beside it,
  // and not the cruise ("pagamos el crucero hace 2 meses") or "pasado mañana" (§12.1)
  /\b(?:reservamos|pagamos|compramos)\b(?:(?!crucero|barco|cruise)[^.?!¿]){0,30}\b(?:ayer|anoche|(?:lunes|martes|mi[eé]rcoles|jueves|viernes|s[aá]bado|domingo|semana|mes) pasad[oa]|hace (?:\d+|un|una|unos|unas|dos|tres) (?:d[ií]as?|semanas?|mes(?:es)?))(?![a-záéíóúüñ])/,
  /\b(?:ayer|anoche)\b[^.?!¿]{0,30}\b(?:reservamos|pagamos|reserv[eé]|pagu[eé])(?![a-záéíóúüñ])/,
].map(r => r.source).join('|'), 'i');

// ---------- days, in Cozumel time (UTC-5 all year) ----------
const DAY_MS = 864e5;
const cozumelToday = (ms = Date.now()) => new Date(ms - 5 * 3600 * 1000).toISOString().slice(0, 10);
const addDays = (iso, n) => new Date(Date.parse(`${iso}T00:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);

// The online cutoff, exactly as create-checkout.js applies it: 9 AM Cozumel time the day before.
function pastCutoff(dateIso, nowMs = Date.now()) {
  const cutoff = new Date(`${dateIso}T${String(BOOKING_CUTOFF_HOUR).padStart(2, '0')}:00:00${COZUMEL_UTC_OFFSET}`);
  if (isNaN(cutoff)) return true;
  cutoff.setUTCDate(cutoff.getUTCDate() - 1);
  return nowMs >= cutoff.getTime();
}

// ---------- checking what the form sent ----------
// One "@", no spaces, commas, semicolons, angle brackets or line breaks, and a domain with a dot: an
// address as a browser's email box accepts it. Anything else could not be mailed, or could slip a second
// address into the reply. Plain spaces at either end are dropped (a phone keyboard adds one); any other
// space or line break, anywhere, refuses it.
const EMAIL_RE = /^[A-Za-z0-9.!#$%&'*+\/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/;
// §10.5: an address that cannot receive mail is refused here, before anything is counted or sent (400,
// "Check your email address."): the part before @ has no letter or digit ("...@gmail.com"), the domain's
// last label is not 2 or more letters ("x@b.c", "x@1.2.3.4"), or the domain is one of the common slips of
// .com and of the big mail services, which no mail reaches. A domain that does not exist at all is caught
// by the mail-server lookup in ask.js (mailDomainOk below).
const TYPO_TLDS = ['con', 'cmo', 'comm', 'coom', 'vom', 'xom'];
const TYPO_DOMAINS = ['gmail.co', 'gmail.cm', 'gmail.om', 'gmial.com', 'gmai.com', 'gmal.com', 'gamil.com',
  'gnail.com', 'gmaill.com', 'hotmail.co', 'hotmail.cm', 'hotmial.com', 'hotmal.com', 'hotmai.com', 'yaho.com',
  'yahooo.com', 'outlok.com', 'outllok.com', 'iclod.com', 'icloud.co'];
function cleanEmail(v) {
  if (typeof v !== 'string') return null;
  const e = v.replace(/^ +| +$/g, '');
  if (!e || e.length > 254 || e.split('@').length !== 2 || /[\s,;<>]/.test(e)) return null;
  if (e.split('@')[0].length > 64) return null;
  if (!EMAIL_RE.test(e)) return null;
  const [local, domain] = e.toLowerCase().split('@');
  const last = domain.split('.').at(-1);
  // §11.6: the letter or digit must come before any "+tag" ("+x@gmail.com" has none), and a top-level
  // domain may also be an international one in its xn-- form
  if (!/[a-z0-9]/.test(local.split('+')[0]) || !/^(?:[a-z]{2,}|xn--[a-z0-9-]{2,})$/.test(last) ||
    TYPO_TLDS.includes(last)) return null;
  if (TYPO_DOMAINS.some(d => domain === d || domain.endsWith(`.${d}`))) return null;
  return e;
}

// §10.5, the mail-server lookup: false only when DNS says the domain does not exist (ENOTFOUND, NXDOMAIN).
// Any other answer or error is true: it fails open, so a slow or broken DNS never stops a real guest.
// ask.js waits at most MX_MS for it and takes no answer as true. Tests pass their own lookup (makeHandler's
// deps.mailDomainOk, or resolveMx here), so they never touch real DNS; the default asks DNS (node:dns).
const MX_MS = 1000;
function dnsResolveMx(domain) {
  const { Resolver } = require('node:dns').promises;
  const resolver = new Resolver({ timeout: MX_MS, tries: 1 });
  const timer = setTimeout(() => resolver.cancel(), MX_MS);
  return resolver.resolveMx(domain).finally(() => clearTimeout(timer));
}
async function mailDomainOk(domain, resolveMx = dnsResolveMx) {
  try {
    await resolveMx(domain);
    return true;
  } catch (err) {
    return !(err && (err.code === 'ENOTFOUND' || err.code === 'NXDOMAIN'));
  }
}

// §10.1: a rate limit from Resend, told by the HTTP status sendEmail (_cit.js) puts on its error (429), or by
// a message that says so ("rate limit", "rate_limit_exceeded", "429"). "rate" counts only as a word of its
// own: "separate" or "generate" is no rate limit.
const isRateLimit = (err) => Boolean(err) && (err.status === 429 ||
  /(?:^|[^a-z])rate(?:[^a-z]|limit|$)|(?<![0-9])429(?![0-9])/i.test(String(err.message || '')));

// Invisible characters out: controls (a tab and a line break stay in the question), direction overrides,
// zero-width marks and half of a broken character pair. Nothing hidden reaches hello@.
const CONTROL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u200B\u200E\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g;
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
// '' for nothing, null for something that is not text, else the cleaned text cut to `max` whole
// characters (never half an emoji).
function cleanText(v, max, oneLine) {
  if (v === undefined || v === null) return '';
  if (typeof v !== 'string') return null;
  let s = v.normalize('NFC').replace(/\r\n?/g, '\n').replace(LONE_SURROGATE, '').replace(CONTROL, '');
  if (oneLine) s = s.replace(/\s+/g, ' ');
  return Array.from(s.trim()).slice(0, max).join('').trim();
}

const toInt = (v, digits) => (typeof v === 'number' ? v
  : typeof v === 'string' && new RegExp(`^\\d{1,${digits}}$`).test(v.trim()) ? Number(v.trim()) : NaN);

// { ok: true, value } or { ok: false, field }. The robot checks are separate (trapFilled, fillTime).
function validate(b) {
  const bad = (field) => ({ ok: false, field });
  const email = cleanEmail(b.email);
  if (!email) return bad('email');
  const date = typeof b.date === 'string' ? b.date : '';
  const today = cozumelToday();
  if (!validDate(date) || date < today || date > addDays(today, DATE_LIMIT_DAYS)) return bad('date');
  const people = toInt(b.people, 3);
  if (!(Number.isInteger(people) && people >= 1 && people <= OVER_40)) return bad('people');
  // How long the form took. A page that sends none is a fault to show, never a guest to drop in silence.
  const ms = toInt(b.ms, 12);
  if (!(Number.isFinite(ms) && ms >= 0)) return bad('ms');
  const question = cleanText(b.question, MAX_QUESTION, false);
  if (question === null) return bad('question');
  const ship = cleanText(b.ship, MAX_SHIP, true);
  if (ship === null) return bad('ship');
  const context = b.context === undefined || b.context === null ? '' : b.context;
  if (typeof context !== 'string' || !/^[a-z0-9_]{0,30}$/.test(context)) return bad('context');
  return {
    ok: true,
    value: {
      email, date, people, ms, question, ship, context,
      lang: String(b.lang || '').trim().toLowerCase() === 'es' ? 'es' : 'en',
      sid: String(b.sid || '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 24),
    },
  };
}

// The hidden trap field, hp_extra: a person never sees it, a robot fills it in. Its name means nothing to
// a browser's autofill, so a person's browser leaves it empty.
const trapFilled = (b) => b.hp_extra !== undefined && b.hp_extra !== null && String(b.hp_extra).trim() !== '';
// 'fast' when the form was sent quicker than a person can fill it in, else null. Slow is always a person:
// a tab left open overnight, then sent, is a real question.
const fillTime = (ms) => (ms < MIN_FILL_MS ? 'fast' : null);

// ---------- the screen: price, or a person ----------
// Rules 1 to 4 need nothing from outside. null = none of them holds the question.
function preScreen(v, nowMs = Date.now()) {
  if (v.people === OVER_40) return 'over40';
  if (pastCutoff(v.date, nowMs)) return 'cutoff';
  if (closedDay(v.date)) return 'closed';   // no price and no booking link for a day we don't sell
  if (pastFleetHorizon(v.date)) return 'horizon';
  if (HOLD_WORDS.test(v.question.replace(/\s+/g, ' ')) || HOLD_WORDS.test(v.ship)) return 'words';
  return null;
}
// The vehicle for this group runs on the minivans other sites share (see fleetFree in _cit.js).
const sharedVehicle = (people) => {
  const v = vehicleFor(people);
  return Boolean(v && SHARED_MINIVANS.includes(v.slug));
};
// In order: rules 1-4, then 5 minivans full (false only: no clear answer still gets the price, whose email
// says availability is confirmed at booking), 6 automatic replies switched off, 7 the price files disagree.
// null = priced.
function screen({ pre, fleet, autoOff, priceOk }) {
  return pre || (fleet === false ? 'full' : null) || (autoOff ? 'off' : null) || (priceOk ? null : 'pricefile');
}
const funnelDetail = (reason) => (reason ? `held_${reason}` : 'priced');

// ---------- the price ----------
const tierFor = (prices, n) => ((prices && Array.isArray(prices.tiers)) ? prices.tiers : [])
  .find(t => t && Number(t.max_people) >= n) || null;

function checkPrices(prices = PRICES) {
  if (!prices || typeof prices !== 'object') return { ok: false, problems: ['prices.json is not loaded'] };
  const problems = [];
  const fx = prices.fx_mxn_per_usd;
  if (!(typeof fx === 'number' && fx > 0)) problems.push('fx_mxn_per_usd is not a positive number');
  if (prices.currency !== 'USD' || prices.charged_in !== 'MXN') problems.push('not priced in USD and charged in MXN');
  for (let n = 1; n <= 40; n++) {
    const t = tierFor(prices, n), v = vehicleFor(n);
    if (!t || !v) { problems.push(`no price for ${n} people`); continue; }
    if (!Number.isInteger(t.usd) || t.usd !== v.usd) problems.push(`${n} people: prices.json US$${t.usd}, _cit.js charges US$${v.usd}`);
    if (!Number.isInteger(t.mxn) || t.mxn !== Math.round(t.usd * fx)) problems.push(`${n} people: MX$${t.mxn} is not US$${t.usd} x ${fx} to the whole peso`);
    if (!Number.isInteger(t.max_people) || typeof t.label !== 'string' || !t.label.trim()) problems.push(`${n} people: the tier has no size or no vehicle name`);
  }
  if (vehicleFor(OVER_40)) problems.push('_cit.js sells a vehicle for more than 40');
  return { ok: problems.length === 0, problems: [...new Set(problems)].slice(0, 8) };
}
const PRICE_CHECK = checkPrices();
if (!PRICE_CHECK.ok) console.error('ask: prices.json and _cit.js disagree, so no price is sent:', PRICE_CHECK.problems.join('; '));

// The price for n people, or null. Checked against _cit.js again at the moment of quoting.
function quote(n, prices = PRICES, check = PRICE_CHECK) {
  if (!check || !check.ok) return null;
  const t = tierFor(prices, n), v = vehicleFor(n);
  if (!t || !v || t.usd !== v.usd || t.mxn !== Math.round(t.usd * prices.fx_mxn_per_usd)) return null;
  return { label: t.label, max: t.max_people, usd: t.usd, mxn: t.mxn, fx: prices.fx_mxn_per_usd };
}

// ---------- the Book link ----------
// The site the guest asked from: SITE_URL (each Netlify site has its own) when it names that same
// site, else the request's own host, already checked to be one of ours. So a question sent on
// cozumeltransfers.org links back to .org even if a SITE_URL were ever set wrong.
function siteOrigin(siteUrl, host) {
  const s = String(siteUrl || '').trim().replace(/\/+$/, '');
  try {
    const u = new URL(s);
    if (u.hostname.toLowerCase().replace(/^www\./, '') === host) return u.origin;
  } catch { /* not set, or not a URL */ }
  return `https://${host}`;
}
// Only the date, the group size and where the link came from: never anything about the guest.
const bookUrl = (origin, date, people) => `${origin}/?date=${date}&people=${people}&utm_source=ask_reply`;

// The machine-readable line for hello@ (and phase 2): no typed text in it.
const askHeader = ({ reason, date, people }) =>
  `v1; outcome=${reason ? 'held' : 'priced'}; reason=${reason || ''}; date=${date}; people=${people}`;

// ---------- the counter's keys: scrambled, never the address or the IP ----------
const hash = (salt, value) => crypto.createHmac('sha256', String(salt)).update(String(value)).digest('hex').slice(0, 16);
// Lower case, and "+tag" taken off, so one mailbox is one count. Gmail ignores dots in the name and
// delivers googlemail.com to the same inbox: there the dots go too, and the domain is gmail.com.
const GMAIL = new Set(['gmail.com', 'googlemail.com']);
const emailKey = (email) => {
  const [local, domain] = String(email).toLowerCase().split('@');
  const name = local.split('+')[0];
  return GMAIL.has(domain) ? `${name.replace(/\./g, '')}@gmail.com` : `${name}@${domain}`;
};
// An IPv6 address written out in full: its eight groups, four lower-case hex digits each (a dotted IPv4
// tail, as in ::ffff:203.0.113.7, becomes its two groups). Only for an address net.isIPv6 accepts.
function ipv6Groups(ip) {
  let s = ip.toLowerCase();
  const v4 = /:(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(s);
  if (v4) {
    const [a, b, c, d] = v4.slice(1).map(Number);
    s = `${s.slice(0, v4.index + 1)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const [head, tail] = s.split('::');
  const h = head ? head.split(':') : [];
  const t = tail === undefined ? null : tail ? tail.split(':') : [];
  const groups = t === null ? h : [...h, ...Array(8 - h.length - t.length).fill('0'), ...t];
  return groups.map(g => g.padStart(4, '0'));
}
// The guest's IP, as the caps count it. On cozumelislandtransfers.com Cloudflare stands in front, so
// Netlify's own header holds Cloudflare's address and cf-connecting-ip holds hers.
// cozumeltransfers.org has no Cloudflare: there a cf-connecting-ip header is whatever the sender wrote,
// and is ignored. An IPv6 address counts as its /64 (one home line or one server gets a whole /64, so
// each address in it is not a new sender): its first four groups, written out, lower case. An
// IPv4-mapped address (::ffff:a.b.c.d) counts as that IPv4 address. IPv4 as it comes. Anything that is
// not an IP address (net.isIP says no: "999.1.1.1", "203.0.113.7:443", "2001:db8:::1") is 'unknown' (10.6).
function clientIp(headers, site) {
  const first = (k) => String(headers[k] || '').split(',')[0].trim();
  const ip = (site === 'com' && first('cf-connecting-ip')) || first('x-nf-client-connection-ip') || first('client-ip');
  if (!/^[0-9A-Fa-f:.]{2,45}$/.test(ip) || !net.isIP(ip)) return 'unknown';
  if (net.isIPv6(ip)) {
    const g = ipv6Groups(ip);
    if (g.slice(0, 5).every(x => x === '0000') && g[5] === 'ffff') {
      const hi = parseInt(g[6], 16), lo = parseInt(g[7], 16);
      return `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;
    }
    return g.slice(0, 4).join(':');
  }
  return ip.toLowerCase();
}
// Resend's idempotency key for the guest's email: a double press sends once. Built over the whole email
// as well as the question, so the same key always carries the same email (Resend refuses a key reused
// with a different body), and a changed answer, such as a minivan that sold out meanwhile, is a new email.
const guestKey = (salt, v, mail) => 'ask-g-' + crypto.createHmac('sha256', String(salt))
  .update([v.email, v.date, v.people, v.question, mail.subject, mail.html].join('\n')).digest('hex').slice(0, 32);

// The site's own daily total: ASK_DAILY_MAX set on that site, else its default (com 25, org 10; a site
// this does not know gets the smaller).
const dailyMax = (v, site) => {
  const n = Number(v);
  return Number.isInteger(n) && n > 0 ? n : (DEFAULT_DAILY_MAX[site] || DEFAULT_DAILY_MAX.org);
};
const limits = (env = process.env, site) => ({ ...LIMITS, all: dailyMax(env.ASK_DAILY_MAX, site) });

const isOff = (v) => String(v || '').trim().toLowerCase() === 'off';
// on · noauto · off. Nothing set is 'on'; a word the counter does not know is the safe middle, 'noauto'.
const normMode = (m) => {
  const s = String(m === undefined || m === null ? '' : m).trim().toLowerCase();
  return s === '' ? 'on' : ['on', 'noauto', 'off'].includes(s) ? s : 'noauto';
};

const teamTo = (v) => {
  const list = String(v || '').split(',').map(s => s.trim()).filter(Boolean);
  return list.length ? list : [HELLO];
};

// ---------- the counter (apps_script/cit_ask) ----------
// One call: count this send against today's caps, and read the switch. null = no clear answer in
// 4 seconds, or an HTTP status other than 2xx whatever its body says, and then nothing is sent (fail
// closed).
const COUNTER_MS = 4000;
async function hitCounter({ url, token, day, keys, limits: caps }) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), COUNTER_MS);
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token, action: 'hit', day, keys, limits: caps }),
      signal: ctl.signal,
      redirect: 'follow',              // Apps Script /exec always redirects to its runtime host
    });
    if (!res.ok) {
      console.error(`ask: the counter answered HTTP ${res.status}, which is no answer`);
      return null;
    }
    const out = JSON.parse(await res.text());
    if (!out || out.ok !== true || typeof out.allowed !== 'boolean') {
      console.error('ask: the counter refused the call:', String((out && out.error) || 'no answer').slice(0, 120));
      return null;
    }
    return { allowed: out.allowed, which: String(out.which || ''), mode: normMode(out.mode) };
  } catch (err) {
    console.error('ask: the counter did not answer:', err && err.message);
    return null;
  } finally {
    clearTimeout(timer);
  }
}
// The undo, called only when the email to hello@ failed after the counter allowed it: the same keys,
// each down by one for today (never below 0), so a question that reached nobody uses up none of her
// allowance or the site's. At most 2 seconds; the answer is not read. Never after a counter that gave
// no answer: then nobody knows whether it counted.
const UNDO_MS = 2000;
async function undoCounter({ url, token, day, keys }) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), UNDO_MS);
  try {
    await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token, action: 'undo', day, keys }),
      signal: ctl.signal,
      redirect: 'follow',
    });
  } catch (err) {
    console.error('ask: the counter undo did not go through:', err && err.message);
  } finally {
    clearTimeout(timer);
  }
}

// ---------- waiting, with a limit ----------
// The promise's value, or `fallback` once `ms` have passed or if it fails.
const within = (p, ms, fallback) => new Promise((resolve) => {
  const t = setTimeout(() => resolve(fallback), ms);
  Promise.resolve().then(() => p).then(
    (v) => { clearTimeout(t); resolve(v); },
    () => { clearTimeout(t); resolve(fallback); });
});
// { ok: true, value } or { ok: false, error }: no answer in `ms` counts as failed.
const settle = (p, ms) => new Promise((resolve) => {
  const t = setTimeout(() => resolve({ ok: false, error: new Error(`no answer in ${ms / 1000} seconds`) }), ms);
  Promise.resolve().then(() => p).then(
    (value) => { clearTimeout(t); resolve({ ok: true, value }); },
    (error) => { clearTimeout(t); resolve({ ok: false, error }); });
});

module.exports = {
  HELLO, SITES, MAX_BODY_BYTES, MAX_QUESTION, MAX_SHIP, MIN_FILL_MS, DATE_LIMIT_DAYS, OVER_40,
  LIMITS, DEFAULT_DAILY_MAX, FAIL_TEXT, CAP_TEXT, FIELD_ERROR, HOLD_WORDS,
  PRICES, PRICE_CHECK, checkPrices, quote, tierFor,
  cozumelToday, addDays, pastCutoff, cleanEmail, cleanText, validate, trapFilled, fillTime,
  preScreen, sharedVehicle, screen, funnelDetail,
  siteOrigin, bookUrl, askHeader, hash, emailKey, clientIp, guestKey, limits, isOff, normMode, teamTo,
  hitCounter, undoCounter, UNDO_MS, within, settle,
  MX_MS, mailDomainOk, isRateLimit,
};
