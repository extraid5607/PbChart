# ZeroTerminal feed hub — environment variables

The hub is **optional**. Crypto (Binance) works from the static site alone. You only need the hub for **Indian market live data**,
because Angel One's stream needs request headers a browser cannot set, and its secrets must never be in the browser.

**Never put these values in the frontend, in a commit, or in a chat message.** Set them in your host's environment settings
(Render/Fly/Railway "Environment" tab) or in a local `.env` file that is git-ignored.

Run locally with a file: `npx tsx --env-file=.env server/index.ts` (or `npm start` after you add `--env-file` yourself).

## Pick one mode

| Mode | When | Variables |
|---|---|---|
| **owner** | You (and students you trust) share **your** Angel One session. One login, one stream, many viewers. | `ANGEL_API_KEY`, `ANGEL_CLIENT_CODE`, `ANGEL_PIN`, `ANGEL_TOTP_SECRET` (all four) |
| **user** | Every visitor connects **their own** Angel One account (Publisher Login). Nothing of yours is shared. | `ANGEL_PUBLISHER_API_KEY`, `PUBLIC_BASE_URL` |
| **none** | No Indian data. Crypto and the SIMULATED demo still work. | nothing |

**Visitors can also bring their own broker in any mode** (see "Visitors bringing their own broker" below). With *none* mode and no
credentials at all, that is the simplest setup for students: you run an empty hub, everybody connects their own account.

Setting variables of both modes is a startup error. Setting only some owner variables is a startup error that names the missing ones.

### Owner mode extras
- `SHARED_FEED_CODE` — a passphrase visitors must enter once (stored as an HttpOnly cookie for 30 days). **Strongly recommended**: without it, anyone who finds the URL can use your Angel One session's data stream. Use 16+ random characters.
- `COOKIE_SECRET` — optional HMAC key for the unlock cookie. If unset it is derived from your owner credentials.
- `ANGEL_TOTP_SECRET` is the base32 text shown when you enable authenticator-app TOTP in your Angel One profile (not the 6-digit code).

### User mode extras
- `PUBLIC_BASE_URL` — the public `https://…` address of the hub. It is used for the broker redirect and to mark cookies `Secure`.
- Register `<PUBLIC_BASE_URL>/api/in/callback` as the redirect URL of your Publisher Login app in the Angel One developer portal.
- `ANGEL_PUBLISHER_LOGIN_URL` — optional override of the login page address (UNVERIFIED default).

## Visitors bringing their own broker (Upstox, Kotak Neo, Groww, Angel One)
On by default in every mode. Visitors sign in from the **Connect broker** screen; their credentials are held **in the hub's memory only**
(never on disk or in logs) for the length of their session (max 12 h, or the broker's own expiry if shorter), and a visitor's own login always
takes priority over any shared feed. Nothing here is a *server secret* — there is nothing to set unless you want to change something:

| Variable | Default | Notes |
|---|---|---|
| `PERSONAL_LOGIN` | `1` | `0` switches visitor broker logins off (the Connect screen then only offers what the mode allows). |
| `UPSTOX_API_BASE` / `UPSTOX_ASSETS_BASE` | `https://api.upstox.com` / `https://assets.upstox.com` | Overrides for tests only. |
| `KOTAK_SESSION_BASE` / `KOTAK_CONFIG_URL` / `KOTAK_FEED_URL` | Kotak's official SDK values | Overrides if Kotak moves its hosts. Only Kotak hosts are trusted for the per-user base address the login returns. |
| `GROWW_API_BASE` / `GROWW_INSTRUMENTS_URL` | `https://api.groww.in` / Groww's public instruments CSV | Overrides for tests only. |

Fixed limits (not configurable): 6 sign-ins per minute per IP; 5 per 10 minutes per broker account (successful ones count too — protects a
visitor's account from loops); at most 60 concurrent visitor sessions; broker-requests are paced per session; at most 150 symbols are polled
for a Groww visitor. A hub restart forgets all visitor sessions — their browsers sign in again by themselves when they saved the details.

**Trust model:** the visitor's key/MPIN/PIN pass through this server once to sign in. Tell visitors who runs the hub; recommend that people
who do not know the operator run their own. Authenticator *secrets* are turned into one-time codes in the visitor's browser and never reach the hub.

**Groww costs money** on the visitor's side (a paid Trade API plan); the Connect screen says so before they type anything.

## Web and security
| Variable | Default | Notes |
|---|---|---|
| `PORT` | `8787` | Most hosts inject this. |
| `HOST` | `0.0.0.0` | |
| `ALLOWED_ORIGINS` | same origin only | Comma-separated extra browser origins (CORS + WebSocket Origin check), e.g. a Cloudflare Pages URL if the client is hosted separately. |
| `TRUST_PROXY` | `0` | Number of reverse proxies in front (Render = 1). Needed so per-IP limits see the real client IP. |
| `COOKIE_SAMESITE` | `lax` | `none` only for a cross-site client; requires https. |
| `DIST_DIR` | `./dist` | Built client served by the hub (skip if you host the client elsewhere). |

**Recommended deployment:** let the hub serve the built client too (same origin). It needs no CORS, and cookies stay first-party.

## Tuning and endpoints
| Variable | Default | Notes |
|---|---|---|
| `ANGEL_RPS` / `ANGEL_BURST` | `2` / `3` | Candle requests per second to Angel (per account). Raise only if Angel allows it. |
| `ANGEL_SUB_LIMIT` | `900` | Max (token, mode) stream subscriptions per broker session. |
| `ANGEL_MAX_DAYS_JSON` | built-in table | Per-interval max days per `getCandleData` call, e.g. `{"1m":30}`. **The built-in table is from memory and unverified**; if Angel rejects a range, lower the value here. |
| `ANGEL_BASE_URL` / `ANGEL_WS_URL` | Angel production | Overridden by the mock launcher. |
| `ANGEL_WS_AUTH_BEARER` | off | Set `1` if the stream wants `Authorization: Bearer <jwt>` instead of the raw token (UNVERIFIED which). |
| `ANGEL_CLIENT_LOCAL_IP`, `ANGEL_CLIENT_PUBLIC_IP`, `ANGEL_MAC` | placeholders | Sent in the `X-Client…` headers Angel asks for. |
| `INSTRUMENT_MASTER_URL` / `INSTRUMENT_MASTER_FILE` | Angel's file | The symbol list (refreshed daily, cached in `DATA_DIR`). A cache written from another URL is never reused. |
| `DATA_DIR` | `./data` | Instrument cache only. No credentials are ever written to disk. |

## Test without a broker account
```bash
npm run build
npm run hub:mock             # mock Angel One + hub on http://localhost:8787
npm run hub:mock:personal    # empty hub + a FAKE Groww: try the Connect screen at http://localhost:8788
```
Every Indian price in these modes is synthetic. The first shows **SIMULATED DATA — NOT REAL PRICES**; the second is only for trying the
Connect screen — type Groww API key `GROWWAPIKEY-0123456789ABCDEF` and authenticator secret `JBSWY3DPEHPK3PXP` (fake test values).
Never point a real deployment at it.

## What is verified and what is not
Verified by tests (`npm test`): the hub's own logic — fan-out, reference counting, reconnects, chunking, aggregation, login
flows, rate limits, hostile input — against the mock broker.

**Not verified against the real Upstox, Kotak Neo or Groww services either** — each adapter (`server/brokers/*`) was written from the
broker's published docs/SDK and tested against fakes. Two safety nets exist because of that: candle sets with shifted or out-of-range
times are refused, and a stream's first price must agree (±25 %) with the broker's own quote. Compare one chart per broker with its own app.

**Not verified against the real Angel One service** (the build sandbox could not reach it): login and profile response shapes,
the stream's upgrade headers, binary frame layouts and price divisors, per-interval candle limits, error codes, the Publisher
Login URL. Each of these is isolated in `server/angel/*` with an `UNVERIFIED` comment. First real run: start the hub, open
`/health`, then compare one chart against Angel One's own app before trusting it.
