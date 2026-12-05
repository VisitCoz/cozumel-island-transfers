# CLAUDE.md — cozumel-island-transfers

Booking site for Cozumel Island Transfers. **This repo takes real money** (Stripe Checkout through Netlify functions).
One code, two Netlify sites, both deployed on push: branch `main` → Netlify `cozu` → **cozumelislandtransfers.com (LIVE)**; branch `cozumeltransfers` → Netlify `cozumeltransfers` → **cozumeltransfers.org (TEST, but public: its checkout uses a live Stripe key and charges real cards)**.
Keep this file identical on every branch: the checked-out branch's copy is the one that loads.

## Branches, pushes, deploys
- Every change lands on `cozumeltransfers` (.org) first. `main` (.com) changes only by promotion: merge `cozumeltransfers` into `main`, and only when Mike says "promote".
- No need to ask: edit HTML/CSS/JS in the project root, `assets/`, `meet/`, `data/` and `scripts/`; edit `netlify.toml`, `.gitignore` and `README.md`; `git add` and `git commit`; `git push origin cozumeltransfers`; a local preview server (`python3 -m http.server`, `npx serve`).
- Ask first: any push or merge to `main`; removing or renaming a public URL (keep a 301 in `netlify.toml`); editing `.claude/settings.json`.
- The two branches hold the SAME files, so the promotion merge is the whole job. Never make a file differ between them: per-site behaviour reads `SITE_URL` (functions) or `location.hostname` (pages).
- Every canonical, sitemap and `llms.txt` URL says .com on BOTH sites, so the test site never competes with the live one on Google.
- On .org, `daily-manifest.js` and `deploy-succeeded.js` (IndexNow) do nothing, and `stripe-webhook.js` is inert: Stripe only calls .com's, and .org has no webhook secret. That is by design: don't add a secret or a second webhook.
- Every local checkout of this repo (`~/code/cozumel-island-transfers` and its sibling worktrees) is on its own branch and goes stale: `git fetch` and read `origin/<branch>` before diagnosing live code. Stage explicit paths, never `git add -A`: sessions share working trees.
- Deploy only by git push. Never `netlify deploy` (CLI, Drop or zip) from a checkout: `publish = "."` ships the working tree as it is, uncommitted and untracked files included, to a public URL (straight to the live site with `--prod`) and skips promote.

## Money rules
- Prices and the return URL are server-side only: never read them from the request body. `netlify/functions/_cit.js` is what charges the card; every other surface (the visible table, JSON-LD, meta tags, `llms.txt`) must change with it.
- Prepay is refused wherever `ADMISSION[dest].verified` is false, and `index.html` hides the option in exactly those cases: change both sides together, or a guest ticks a box she is never charged for.
- Priced in USD, charged in MXN at a fixed 19.5 (from 5 Dec 2026, Mike), rounded to the whole peso: `FX_MXN_PER_USD` lives in `create-checkout.js` and is twinned in `index.html`. Change both together, and only on Mike's word. The price card and the pay screen state the peso amount before the guest pays, so her statement matches the page: keep that whenever either screen changes.
- There is no database. Every booking carries its date in Stripe metadata, so Stripe's own search is the query layer (`bookingsOn(date)` in `_cit.js`). Mike rejected the Google Sheet: don't reintroduce a spreadsheet. `apps_script/cit_bookings` is dormant and wakes only if `BOOKINGS_URL` + `BOOKINGS_TOKEN` are set: leave them unset.
- Never set `TEST_PRICE_USD` in Netlify: its override is still live in `create-checkout.js`. Leave the retired `TEST_CURRENCY` unset too (its override was removed 2026-09-23).
- Never add a build step that writes prices (the old `build.js` would have cut every advertised price ~27%).
- `netlify env:get` returns nothing for `STRIPE_SECRET_KEY` and `STRIPE_WEBHOOK_SECRET` because they are marked secret: not missing, never re-set them.

## Code facts
- Zero npm dependencies: Node 18+ built-ins only.
- Adding or renaming a destination is three copies: `DEST` and the grid markup in `index.html`, plus `DESTINATIONS` in `_cit.js`. Miss the third and checkout refuses a destination the server does not know.
- After any edit to `meet/meet.css`, run `scripts/bump-meet-css.sh` and commit (Netlify caches it for four hours).
- When `ships-today` or `port-rate` changes its rule or response shape, bump its `?v=` key in `index.html` (6 h and 10 min caches).
- .com's Cloudflare proxy is load-bearing (Cloudflare serves the only HTTPS): never set its records to DNS only. .org stays DNS-only (Netlify serves its certificate).
- Ask Mike before changing the legal name or the phone shown on the pages.
