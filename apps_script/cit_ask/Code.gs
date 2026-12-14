/**
 * Cozumel Island Transfers — the "Ask us" counter.
 *
 * One job: count each question the site's Ask us form sends, per Cozumel day, against the daily
 * caps, and say whether it may go. ask.js (netlify/functions) calls it once per question and waits
 * at most 4 seconds; with no clear answer the site sends nothing and shows the hello@ address
 * instead (it fails closed).
 *
 * It holds NO personal data. The site scrambles the guest's IP and email address with a secret only
 * Netlify holds (HMAC-SHA256, cut to 16 hex characters) before anything leaves it, and this script
 * refuses any key that is not in that scrambled form. Nothing stored here can be turned back into an
 * address. Counts older than yesterday are deleted every night.
 *
 * The keys, one count each per Cozumel day:
 *   ip:<16 hex>   one IP address           em:<16 hex>   one email address
 *   all:com       every question sent on cozumelislandtransfers.com
 *   all:org       every question sent on cozumeltransfers.org
 *   team          every email to hello@, both sites
 * The limits come with every call (ask.js holds them), so changing a cap is a Netlify setting. The
 * limit of a key is the one named by the part before ':' (all:com and all:org both use "all", each
 * site sending its own).
 *
 * Two actions: "hit" counts a question, "undo" gives one back. ask.js calls undo only when the email
 * to hello@ failed after a hit, so a question that reached nobody uses up nobody's allowance.
 *
 * THE SWITCH, Script Property ASK_MODE. It takes effect on the next question, no redeploy:
 *   on (or not set)  the form works: her price or "we have your question", and the question to hello@
 *   noauto           the question reaches hello@ only; she gets no automatic email
 *   off              the form refuses everything and the page shows the hello@ address
 * A value it does not know counts as noauto.
 *
 * ── SETUP (about ten minutes, once) ───────────────────────────────────
 * 1. Create the project from this folder (clasp), signed in to the Google account that owns the
 *    other CIT scripts (cit_funnel, cit_refusals) and NOTHING ELSE: an Incognito window if Chrome
 *    holds several accounts, which otherwise makes Google authorize as the wrong user.
 * 2. Project Settings → Script Properties → Add:
 *      CIT_ASK_TOKEN = a long random string, made on the Mac so it never travels through a chat:
 *                        python3 -c "import secrets;print(secrets.token_urlsafe(32))"
 *      ASK_MODE      = on
 * 3. Run setupTriggers once (the nightly clean-up), approve the prompt, then run checkSetup.
 * 4. Deploy → New deployment → Web app. Execute as: Me. Who has access: Anyone. Copy the /exec URL.
 * 5. In Netlify, on both sites: ASK_URL = that /exec URL, ASK_TOKEN = the same token, and
 *    ASK_SALT = a second long random string, made the same way, the same on both sites.
 * ──────────────────────────────────────────────────────────────────────
 */

var TZ = 'America/Cancun';                               // Cozumel, UTC-5 all year
var KEY_RE = /^(?:(?:ip|em):[0-9a-f]{16}|all:(?:com|org)|team)$/;   // scrambled, or one of the totals
var MODES = { on: true, noauto: true, off: true };
var LOCK_MS = 3000;                                      // ask.js gives up after 4 seconds in all

function prop(k) {
  var v = PropertiesService.getScriptProperties().getProperty(k);
  return v && v.trim() ? v.trim() : null;
}

function out(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

function cozumelDay_(d) {
  return Utilities.formatDate(d || new Date(), TZ, 'yyyy-MM-dd');
}

// on · noauto · off. Not set = on; a word it does not know = noauto, the safe middle.
function modeOf_(raw) {
  var m = String(raw == null ? '' : raw).trim().toLowerCase();
  if (m === '') return 'on';
  return MODES[m] ? m : 'noauto';
}

/**
 * Everything is wrapped. An uncaught throw in a web app does not produce an error message: Apps
 * Script serves a generic Google HTML page, which ask.js cannot read. Returning the message as JSON
 * means the next failure explains itself in one request.
 */
function doPost(e) {
  try {
    var body;
    try { body = JSON.parse(e.postData.contents); }
    catch (err) { return out({ ok: false, error: 'bad json' }); }
    var all = PropertiesService.getScriptProperties().getProperties();
    var want = String(all.CIT_ASK_TOKEN || '').trim();
    if (!want) return out({ ok: false, error: 'CIT_ASK_TOKEN is not set in Script Properties' });
    if (!body || body.token !== want) return out({ ok: false, error: 'bad token' });
    if (body.action === 'hit') return out(hit_(body, modeOf_(all.ASK_MODE)));
    if (body.action === 'undo') return out(undo_(body));
    return out({ ok: false, error: 'unknown action' });
  } catch (err) {
    return out({ ok: false, error: String((err && err.message) || err) });
  }
}

/**
 * One question. Every key is checked against its limit; only if ALL are under do they ALL go up by
 * one, together, under the lock. So a refused question counts nowhere, and two questions arriving
 * at once cannot both take the last place.
 *
 * In:  { keys: ['ip:<h>', 'em:<h>', 'all:com', 'team'], limits: { ip, em, all, team }, day }
 *      `day` is ask.js's Cozumel day; this script uses its own and returns it.
 * Out: { ok: true, allowed: true, mode, day }
 *      { ok: true, allowed: false, which: 'ip' | 'em' | 'all' | 'team' | 'off', mode, day }
 *      { ok: false, error }
 */
function hit_(b, mode) {
  var day = cozumelDay_();
  if (mode === 'off') return { ok: true, allowed: false, which: 'off', mode: mode, day: day };

  var keys = b.keys, limits = b.limits || {};
  var bad = badKeys_(keys);
  if (bad) return { ok: false, error: bad };
  // The totals first (all:<site>, team), so a flood answers "the form is full" in the fewest reads.
  var total = function (k) { var kind = k.split(':')[0]; return kind === 'all' || kind === 'team' ? 0 : 1; };
  var order = keys.slice().sort(function (a, b) { return total(a) - total(b); });

  var lock = LockService.getScriptLock();
  if (!lock.tryLock(LOCK_MS)) return { ok: false, error: 'busy' };
  try {
    var props = PropertiesService.getScriptProperties();
    var stored = props.getProperties();
    var next = {};
    for (var j = 0; j < order.length; j++) {
      var kind = order[j].split(':')[0];
      var cap = Number(limits[kind]);
      if (!(cap > 0 && Math.floor(cap) === cap)) return { ok: true, allowed: false, which: kind, mode: mode, day: day };
      var name = day + '|' + order[j];
      var n = Number(stored[name]) || 0;
      if (n >= cap) return { ok: true, allowed: false, which: kind, mode: mode, day: day };
      next[name] = String(n + 1);
    }
    props.setProperties(next);
    return { ok: true, allowed: true, mode: mode, day: day };
  } finally {
    lock.releaseLock();
  }
}

/**
 * Give one question's counts back: the same keys as its hit, checked the same way. Under the lock,
 * today's count for each key goes down by one, never below 0. ask.js calls it only after the email to
 * hello@ failed, and does not wait for more than 2 seconds or read the answer.
 *
 * In:  { keys: [...] }    Out: { ok: true } | { ok: false, error }
 */
function undo_(b) {
  var keys = b.keys;
  var bad = badKeys_(keys);
  if (bad) return { ok: false, error: bad };
  var day = cozumelDay_();
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(LOCK_MS)) return { ok: false, error: 'busy' };
  try {
    var props = PropertiesService.getScriptProperties();
    var stored = props.getProperties();
    var next = {}, any = false;
    for (var i = 0; i < keys.length; i++) {
      var name = day + '|' + keys[i];
      var n = Number(stored[name]) || 0;
      if (n > 0) { next[name] = String(n - 1); any = true; }
    }
    if (any) props.setProperties(next);
    return { ok: true };
  } finally {
    lock.releaseLock();
  }
}

/** Why the keys are refused, or '' when every one is a known key in its scrambled form, once. */
function badKeys_(keys) {
  if (!Array.isArray(keys) || keys.length < 1 || keys.length > 8) return 'bad keys';
  var seen = {};
  for (var i = 0; i < keys.length; i++) {
    if (typeof keys[i] !== 'string' || !KEY_RE.test(keys[i])) return 'bad key';
    if (seen[keys[i]]) return 'repeated key';
    seen[keys[i]] = true;
  }
  return '';
}

/** Nightly: delete every count older than yesterday. The token and ASK_MODE are never touched. */
function cleanup() {
  var props = PropertiesService.getScriptProperties();
  var all = props.getProperties();
  var today = cozumelDay_(), yesterday = cozumelDay_(new Date(Date.now() - 864e5));
  var dropped = 0;
  Object.keys(all).forEach(function (k) {
    var m = /^(\d{4}-\d{2}-\d{2})\|/.exec(k);
    if (m && m[1] !== today && m[1] !== yesterday) { props.deleteProperty(k); dropped++; }
  });
  Logger.log('cleanup: ' + dropped + ' old counts deleted');
}

/** Run once from the editor. Safe to re-run: it replaces its own trigger, never adds a second. */
function setupTriggers() {
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (t.getHandlerFunction() === 'cleanup') ScriptApp.deleteTrigger(t);
  });
  ScriptApp.newTrigger('cleanup').timeBased().everyDays(1).atHour(3).inTimezone(TZ).create();
  Logger.log('nightly clean-up installed (3 AM Cozumel time)');
}

/** Says what is set, without printing the token. */
function checkSetup() {
  Logger.log('CIT_ASK_TOKEN: ' + (prop('CIT_ASK_TOKEN') ? 'set' : 'MISSING'));
  Logger.log('ASK_MODE: ' + modeOf_(prop('ASK_MODE')) + (prop('ASK_MODE') ? '' : ' (not set, so on)'));
  var has = ScriptApp.getProjectTriggers().some(function (t) { return t.getHandlerFunction() === 'cleanup'; });
  Logger.log('nightly clean-up: ' + (has ? 'installed' : 'MISSING, run setupTriggers'));
}

/** A browser opening the URL learns nothing. */
function doGet() {
  return out({ ok: true, note: 'The Cozumel Island Transfers Ask us counter. POST only.' });
}
