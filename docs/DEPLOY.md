# Deploying ZeroTerminal for free

There are two ways to host it. Pick by what you need:

| You need | Host | Cost | Indian live data |
|---|---|---|---|
| Crypto charts + demo, all tools, AI studio | **Static host** (Cloudflare Pages, Netlify, GitHub Pages) | free | no |
| Everything, including NSE/BSE live data | **Feed hub on a free Node host** (Render) — serves the site too | free, sleeps when idle | yes (needs your Angel One login) |

Nothing here needs a paid always-on server. The trade-off of free hosting is only that the hub **sleeps** when nobody uses it.

> **Secrets rule:** broker credentials go into the host's **environment variables** (Render → *Environment*), never into the code, a
> commit, a screenshot, or a chat. Rotate anything that ever leaked.

---

## Option A — static site (crypto + demo)

1. Build: `npm ci` then `npm run build` → the site is the **`dist/`** folder.
2. Upload `dist/`:
   * **Cloudflare Pages:** create a project → *Upload assets* (drag `dist/`) or connect your Git repo with build command
     `npm ci && npm run build` and output directory `dist`.
   * **Netlify:** same idea (build command `npm run build`, publish directory `dist`), or drag `dist/` onto the Netlify drop page.
   * **GitHub Pages:** push `dist/` to a `gh-pages` branch (use a repo-relative base if the site is not at the domain root:
     `npx vite build --base=/your-repo/`).
3. Open the URL. Crypto charts talk to Binance directly from the browser; Indian symbols show as locked (there is no hub).

What protects this deployment without a server:
* A **Content-Security-Policy** is built into `index.html` (`<meta>`): no third-party scripts; the only network hosts allowed are
  Binance, your AI provider, and the site itself.
* `public/_headers` adds `nosniff` / no-referrer headers on hosts that read it (Cloudflare Pages, Netlify).
* The script sandbox page has its **own** policy (`connect-src 'none'`), also as a `<meta>`, so AI-written scripts cannot use the
  network even on a host that sends no headers (verified by `scripts/test-sandbox.mjs`).
* Do **not** add a site-wide `Content-Security-Policy` *header* in your host's settings: it would also apply to `/sandbox.html` and
  stop the script sandbox from starting (the studio would say "The script sandbox did not start").

**Binance is blocked in some countries** (and some networks). The chart then shows an offline/blocked state rather than stale
prices. If that is the case for your students, they need a network where Binance is reachable.

---

## Option B — the feed hub on Render (adds Indian live data)

> **Easiest for students — no server-side secrets at all.** Deploy the hub **without** any `ANGEL_*` variables (just `NODE_VERSION`,
> `TRUST_PROXY=1`, `PUBLIC_BASE_URL`). Everyone then opens **Connect broker**, picks Upstox / Kotak Neo / Groww / Angel One, fills in their
> own details once, and their device remembers them. Nothing of yours is shared, so the shared-feed terms question does not arise.
> Read the **trust note** in the README first: visitors' keys pass through your server, so tell them who runs it.

The hub is a small Node server (`server/`). It logs in to Angel One with credentials **you** hold, keeps one live stream, relays ticks to
the browsers, and serves the built site from the same address (same origin → no CORS, first-party cookies).

### 1. Put the code in a Git repository
Render deploys from GitHub/GitLab. **Do not commit `.env` files** (`.gitignore` already excludes them).

### 2. Create the service
Render dashboard → **New → Web Service** → pick the repo.

| Setting | Value |
|---|---|
| Runtime | Node |
| Build command | `npm ci --include=dev && npm run build` (the build tools are dev dependencies; Render may set `NODE_ENV=production`, which would skip them) |
| Start command | `npm start` |
| Instance type | **Free** |
| Environment | `NODE_VERSION` = `22` (the project needs Node 22+) |

### 3. Set environment variables (Render → *Environment*)
Choose **one** mode. Full table: [`server/ENV.md`](../server/ENV.md).

**Owner mode** — you and students share *your* Angel One session:
`ANGEL_API_KEY`, `ANGEL_CLIENT_CODE`, `ANGEL_PIN`, `ANGEL_TOTP_SECRET` (all four), plus **`SHARED_FEED_CODE`** — a passphrase (16+ random
characters) visitors enter once. Without it, anyone who finds the URL can use your data stream.

**User mode** — every visitor logs in with their own Angel One account (Publisher Login): `ANGEL_PUBLISHER_API_KEY`,
`PUBLIC_BASE_URL=https://<your-service>.onrender.com`; register `<PUBLIC_BASE_URL>/api/in/callback` as the redirect URL in the Angel
One developer portal.

Also set **`TRUST_PROXY=1`** (Render is one proxy deep; this makes per-IP limits see the real client) and `PUBLIC_BASE_URL` (marks cookies `Secure`).

> **Shared-feed terms risk.** Owner mode lets many people watch data from one broker login. Read Angel One's terms about sharing
> market data before inviting students; user mode avoids the question entirely.

### 4. Deploy and check
* Open `https://<your-service>.onrender.com/health` → should answer OK.
* Open the site, search an NSE symbol (e.g. `RELIANCE`). The badge should say LIVE during market hours.
* **First live day: compare a few candles and the last price with your broker app.** Price divisors, candle limits and WebSocket
  headers were written from documentation knowledge and tested only against a mock (see the README's limitations). If something is
  off, the fixes are environment settings, not code: `ANGEL_MAX_DAYS_JSON`, `ANGEL_WS_AUTH_BEARER=1`, `ANGEL_BASE_URL` …

### Free-plan behaviour (Render, as documented at the time of writing — check their pricing page)
* A free web service **spins down after 15 minutes without traffic** and takes **about a minute** to wake up. Open sessions with live
  WebSocket traffic count as activity.
* Free instance hours are limited per month (750 per workspace); a spun-down service does not use hours.
* The filesystem is ephemeral — fine: the hub only caches the instrument list and never writes credentials to disk.
* Alerts run in the browser tab, so a sleeping hub does not "miss" alerts for people who have the tab open — but nobody gets alerts
  when no tab is open (by design).

### Visitors' broker sessions on the free plan
* A restart (every wake-up after sleep, and every deploy) **forgets all visitor broker sessions**. Their browsers sign in again by themselves
  if they saved their details — for Kotak, Angel One and Groww-by-code that needs the **authenticator secret** saved (a typed 6-digit code
  cannot be reused). Details locked with a passphrase wait for the passphrase.
* The hub keeps at most 60 visitor sessions at once; each is a small amount of memory plus a live stream or a 1.5 s polling loop (Groww).
* Brokers' own limits apply per visitor account, not to you.

### Run it on your own machine instead
```bash
cp .env.example .env     # (create your own file; never commit it)
npm ci && npm run build
npx tsx --env-file=.env server/index.ts      # http://localhost:8787
```
Try without a broker account: `npm run hub:mock` (synthetic prices, clearly labelled **SIMULATED**).

---

## After deploying — 5-minute checklist
- [ ] Site loads; a crypto chart shows **LIVE** (if Binance is reachable) and the demo symbol shows **SIMULATED**.
- [ ] (Hub) `/health` is OK; an NSE chart shows LIVE in market hours; candles match your broker app.
- [ ] (Owner mode) `SHARED_FEED_CODE` is set; an incognito window is asked for it.
- [ ] (Bring-your-own-broker) Open **Connect broker**, sign in with one real account, compare a chart with that broker's app, reload and confirm it signs in by itself, then try *Disconnect* and *Forget*.
- [ ] Open the AI studio, add your own key, build an indicator, **Add to chart** (tests the sandbox on your host).
- [ ] The *About* dialog shows the TradingView Lightweight Charts attribution (required by its licence).
