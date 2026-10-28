# cozumel-island-transfers

Booking site for Cozumel Island Transfers. One code, two Netlify sites, both deployed on push:
branch `main` → cozumelislandtransfers.com; branch `cozumeltransfers` → cozumeltransfers.org (test).

- Pages: static HTML, CSS and JS at the repo root, `assets/` and `meet/`.
- Payments: Stripe Checkout through the Netlify functions in `netlify/functions/`; keys live only in Netlify environment variables.
- Deploy: git push. There is no build step and no manual or drag-and-drop deploy.
- Working rules for this repo: `CLAUDE.md`.
