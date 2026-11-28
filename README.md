# ZeroTerminal

A premium, fast, multi-market charting terminal you can host for free — TradingView-style charts for **crypto** (Binance, real data) and
**Indian markets** (NSE/BSE through your own broker account — Upstox, Kotak Neo, Groww or Angel One), with drawing tools, replay, alerts, multi-chart layouts, order flow
(footprint, volume profile, depth heatmap), Smart-Money indicators and an **AI indicator studio** that writes indicators for you.

Built for one creator and his students. Desktop-first, works on phones. English UI.

> **Educational tool, not investment advice.** Every chart shows its feed state (LIVE / DELAYED / STALE / CLOSED / OFFLINE / SIMULATED).
> If it is not LIVE, do not trade off it. Demo data is always labelled **SIMULATED — NOT REAL PRICES**.

---

## What you get

| Area | What it does |
|---|---|
| **Charts** | Candles, hollow candles, Heikin-Ashi, bars, line, area, baseline, **footprint**; log/percent scales; 1m–1W; up to 6 charts in a grid with synced crosshair/time/symbol/interval; dark/light theme; time-zone switch |
| **Data** | **Crypto:** Binance exact klines + live WebSocket, straight from the browser (no server needed). **India:** your own broker (Upstox, Kotak Neo, Groww, Angel One) through the optional feed hub — pick a broker, fill in what it asks for once, and this device remembers it (live prices → candles, history from the broker). **Demo:** simulated feed so the app always works |
| **Drawing tools** | Trend line, ray, horizontal/vertical line, parallel channel, rectangle, Fib retracement, long/short position, measure, text note, with magnet, undo/redo, per-symbol persistence |
| **Replay** | Pick a bar, replay candle by candle at 0.5×–30× |
| **Alerts** | Price, trend-line and indicator-level alerts (checked when a bar closes) with sound + toast; built-in indicators only. **Run only while the tab is open** |
| **Indicators** | 35 built-in (MAs, RSI, MACD, Bollinger, Supertrend, ADX, VWAP, …) plus **Smart Money** (market structure, order blocks, fair-value gaps). All our own code, no Pine Script |
| **Order flow** | Footprint (bid×ask per price, delta, imbalances), volume profile, depth heatmap (Binance real depth, NSE cash stocks via the hub) |
| **AI indicator studio** | Describe an indicator in words → an AI model writes it → it is tested in a locked sandbox → the AI repairs its own mistakes → one click puts it on the chart. Or write your own JavaScript |

## Quick start

Requirements: **Node 22+**.

```bash
npm install
npm run dev            # http://localhost:5173  (crypto + demo work immediately)
```

Production build and tests:

```bash
npm run build          # type-check + build to dist/
npm test               # 1,000+ unit/integration tests
npm run typecheck
```

Indian live data needs the optional **feed hub** (a small Node server) and your own broker credentials in **environment variables** —
see [`server/ENV.md`](server/ENV.md). You can try the whole Indian path **without** a broker account:

```bash
npm run build && npm run hub:mock   # mock Angel One on http://localhost:8787, prices are synthetic and labelled SIMULATED
```

**Never put API keys or passwords in frontend code, in a commit, or in a chat message.** Keys that belong to the *server's owner* go in
server environment variables. Keys that belong to a *visitor* are typed into the **Connect broker** screen (next section).

## Indian live data — each person connects their own broker

Open **Connect broker** (the locked-chart button, the feed badge, or *More → Connect broker*), pick a broker and fill in what it asks
for. The form is built from the hub's own list, so every field says what it is, where to find it, and **whether it stays in your
browser or is sent to the server**.

| Broker | You fill in | Prices | Cost (as far as we know — confirm with the broker) | Login |
|---|---|---|---|---|
| **Upstox** | Analytics Token | live ticks + depth | free with an Upstox account | ~1 year |
| **Kotak Neo** | Consumer key, mobile, UCC, authenticator code or secret, MPIN | live ticks | included with a Neo account | 1 trading day |
| **Groww** | API key + authenticator code/secret *or* API secret | **near-live** (polled about every 1.5 s, no depth) | **paid Trade API plan** (about ₹499/month when written) | until ~6 AM IST |
| **Angel One** | API key, client code, PIN, authenticator code or secret | live ticks + depth | free for clients | to ~00:30 IST |

**Remember on this device.** Ticked by default. Your details are saved in this browser's own storage (`localStorage`) and **never
uploaded for storage**; next visit the app signs in by itself. Optionally **lock them with a passphrase** (PBKDF2-SHA-256, 600,000
rounds → AES-256-GCM); the passphrase is never stored, so a forgotten one cannot be recovered — use *Forget saved details* and enter
them again. **Forget** removes them from the device; **Disconnect** ends the session on the server but keeps the saved details.
Tick *Remember* only on your own phone or computer: anyone using that browser profile can read details that are not passphrase-locked.

**Authenticator codes.** You can type today's 6-digit code, or paste the *secret* shown when you set up the authenticator. The secret is turned
into a code **inside your browser** and only the code is sent. A one-time code is never saved, so automatic sign-in on later visits works
only when you saved the secret (or the broker needs no code, like an Upstox token). Kotak/Angel/Groww-by-code sign in again by themselves
only with a saved secret.

**Protecting your broker account.** A login the broker *refuses* is never retried automatically (that could lock a Kotak account); automatic
tries are spaced out and capped (3 per 10 minutes), stop for the visit after any refusal or "slow down" reply, and stop after you press
*Disconnect*. The server also limits sign-ins (6 per minute per IP, 5 per 10 minutes per account).

**Trust, plainly.** Browsers cannot talk to brokers' live feeds directly, so the *hub* signs in for you. The values marked "sent to the
server" travel over HTTPS to the hub, which uses them to sign in and keeps them **in memory only** while you are connected (never on
disk, never in logs, redacted if they would ever be logged). The person running the hub could change its code, so **connect only through
a hub you run yourself or trust fully.** Running your own is free (see `docs/DEPLOY.md`).

## Hosting for free → [`docs/DEPLOY.md`](docs/DEPLOY.md)

* **Crypto + demo only:** any static host (Cloudflare Pages, Netlify, GitHub Pages) — upload `dist/`.
* **Indian live data:** run the hub on a free Node host (e.g. Render) — it serves the client too.

## The AI indicator studio

Open it with the ✨ button in the top bar (or **Indicators → Build one with AI**).

1. Add **your own** AI key once (Anthropic, Google Gemini or OpenAI). The key stays in your browser and is sent only to that company,
   directly from your browser — it never goes to the ZeroTerminal server. Untick *Remember on this device* on shared computers.
2. Describe the indicator. The script is tested in the sandbox on test data; if it fails, the exact error is sent back to the AI, which
   fixes it (up to 2 repairs). You can edit the code by hand at any time.
3. **Add to chart.** Saved scripts live in your browser (`localStorage`) and appear under *Indicators → Custom*.

**Why running AI-written code is safe here** — the code runs in a Web Worker inside an `<iframe sandbox="allow-scripts">` with its own
Content-Security-Policy (`connect-src 'none'`). Measured in a real browser (`scripts/test-sandbox.mjs`, 24 checks):

* the **CSP is the load-bearing wall**: with *nothing* else in place it blocks every network call a hostile script tries (fetch, XHR,
  WebSocket, EventSource, dynamic `import()`, nested workers, `sendBeacon`…); a control run without it proves the test can see a leak;
* the same holds on a plain static host that sends **no** headers (the policy also ships as a `<meta>` tag);
* hiding dangerous globals (`fetch`, `localStorage`, …) is only *defence in depth* — on its own it was **not** enough (dynamic
  `import()` cannot be hidden), which is why the CSP matters;
* an infinite loop is killed after the time limit (the whole iframe is replaced), results are re-validated on the main thread, and
  scripts cannot read cookies, storage or the page.

Scripts use a small documented API (`indicator({ name, overlay, inputs, compute })`, `candles`, `inputs`, `ta.*`) — see
[`docs/specs/ai.md`](docs/specs/ai.md).

## Project layout

```
src/            client (Preact + TypeScript)
  data/         providers: Binance, India (via hub), simulated; candle store; session/time logic; broker sign-in (connect, personal, brokerStore = saved details, totp)
  chart/        Lightweight-Charts controller, overlays, drawings, order-flow renderers
  indicators/   built-in indicators and the `ta` library
  analytics/    footprint, volume profile, depth heatmap, Smart-Money engine
  ai/           AI studio: LLM client, prompts, sandbox host/worker, script store, custom-indicator engine
  app/          UI components    state/ workspace, alerts, persistence
server/         optional feed hub (Express + ws): per-broker adapters in server/brokers (Upstox, Kotak Neo, Groww, Angel One), sessions, rate limits, security headers
shared/         code shared by client and hub (wire protocol, CSP)
scripts/        real-browser tests (puppeteer + Chrome): smoke, interact, orderflow, india-e2e, connect-e2e, test-sandbox, ai-e2e
docs/specs/     the design specs the code was written against
```

## Tests

`npm test` runs the unit/integration suite (indicators vs. reference values, candle store, session maths, order book, footprint,
hub security, sandbox sanitiser, AI studio logic …). Browser tests need Chrome (`/usr/bin/google-chrome`) and a build:

```bash
npm run build
node scripts/smoke.mjs && node scripts/interact.mjs && node scripts/orderflow.mjs
node scripts/india-e2e.mjs        # real UI ↔ real hub ↔ MOCK broker
node scripts/connect-e2e.mjs      # Connect screen ↔ real hub ↔ FAKE Groww: sign-in, saved details, auto re-login, passphrase lock, Forget, phone width
node scripts/test-sandbox.mjs     # sandbox security + correctness
node scripts/ai-e2e.mjs           # saved scripts, hostile script, mocked AI provider, under the hub's real CSP
```

## Honest limitations — read before relying on it

**Not verified against the real services (the build environment could not reach them):**

* **Upstox, Kotak Neo and Groww (and the Connect screen's save/auto-login against them)** — written from each broker's published docs and
  official SDKs and tested against fakes only; **never run against a live account.** Specifically unverified: Kotak's history/quote/instrument
  CSV shapes and index names; Upstox 1-hour bar alignment and daily-bar labelling; Groww's candle windows, time format and index prices.
  Because of that the hub refuses candle sets whose times look shifted, and blocks a stream whose first price disagrees (±25 %) with the
  broker's own quote — a wrong chart is better replaced by an error. **Check each broker's chart against its own app on the first live day.**
* **Angel One** — login, instrument master, candle and WebSocket handling were written from documentation knowledge and tested
  against a **mock** broker only. Binary frame layouts, **price divisors (paise vs rupees)**, per-interval **maximum days per candle
  request**, error codes and the Publisher-Login URL are *unverified*; wrong values are corrected by env settings
  (`ANGEL_MAX_DAYS_JSON`, `ANGEL_WS_AUTH_BEARER`, …) — see `server/ENV.md`. **Check an Indian chart against your broker app on the first
  live day.**
* **Binance** adapters (REST klines, trade/depth streams, local order book) are unit-tested with fixtures but were not run against the
  live service. Binance is unavailable in some countries; the app then says so instead of showing stale prices.
* **MCX hours** are unverified; **NSE/BSE holidays are not modelled** (market-closed follows weekday hours only).
* Default model names for Google and OpenAI in the AI studio are unverified — type the current name in the settings.

**By design:**

* **Alerts only run while the browser tab is open.** There is no server-side alerting.
* **Footprint / heatmap start empty** and fill only from live data received while the chart is open (no history to scroll back to).
* **Footprint on Indian markets is an estimate** (tick rule on quote updates), not real trades; the chart says so. Indian depth exists
  only for NSE cash stocks through the hub. Crypto footprint uses real trades.
* **Volume profile** is computed from candles (each candle's volume spread over its range) — an approximation.
* **Shared-feed terms risk:** in "owner" mode one Angel One login feeds many viewers. Check your broker's terms before sharing it with
  students; "user" mode (each person logs in with their own account) avoids that.
* **Free hosting sleeps:** the hub on a free plan spins down after idle time and takes about a minute to wake. A restart forgets every
  broker session; the app signs in again by itself from details saved on the device (needs a saved authenticator secret where the broker uses one).
* **Groww is near-live, not tick-by-tick** (its own tick stream is not implemented), has no market depth, and needs Groww's paid plan.
* **Details saved in the browser are only as private as the device.** Without a passphrase they are readable by anyone with access to that
  browser profile; the page ships a strict Content-Security-Policy (no third-party scripts), but no browser storage is safe on a shared computer.
* **AI scripts** are only as good as the AI's understanding of the indicator; they run on closed + live candles with the same
  no-look-ahead rules as built-ins, but verify them. The AI key is stored in your browser if you tick *Remember*.
* Demo data is **simulated** and always labelled so.

## Licence & credits

Charts: **TradingView Lightweight Charts™** (Apache-2.0) © TradingView, Inc. — the attribution logo on each chart is kept on purpose,
as the licence requires. UI: Preact, Lucide icons, Inter and JetBrains Mono. Server: Express, ws, helmet. The reference repository
study (`morluto/rea`) informed behaviour and architecture only; no proprietary code, assets, branding or paid indicators were copied.
All indicators are original implementations.
