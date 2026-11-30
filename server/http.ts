// Express app for the hub: JSON API under /api/in/*, /health, and (when a build exists) the static client.
// Security: helmet + explicit CSP, strict query validation, per-IP rate limits, Origin check on every state-changing request,
// CORS only for ALLOWED_ORIGINS, HttpOnly cookies, 4 KiB bodies, no secrets in any response or log line.

import { existsSync } from 'node:fs';
import path from 'node:path';
import compression from 'compression';
import express, { type NextFunction, type Request, type Response } from 'express';
import helmet from 'helmet';
import { COOKIE_SID, COOKIE_STATE, COOKIE_UNLOCK, parseCookies, serializeCookie, type CookieOpts } from './auth';
import { HttpError, type Hub } from './hub';
import { COOKIE_PERSONAL } from './personal';
import { clientIp, WindowLimiter } from './util/ip';
import { sleep } from './util/bucket';
import { CONNECT_HOSTS, SANDBOX_CSP } from '../shared/csp';

export { SANDBOX_CSP };

const num = (v: unknown): number => (typeof v === 'string' && /^\d{1,12}$/.test(v) ? Number(v) : NaN);

export function createApp(hub: Hub): express.Express {
  const cfg = hub.cfg;
  const L = cfg.limits;
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', cfg.trustProxy);
  app.set('etag', false);

  const httpLimit = new WindowLimiter(L.httpPerMin, 60_000, hub.now);
  const staticLimit = new WindowLimiter(L.staticPerMin, 60_000, hub.now);
  const unlockLimit = new WindowLimiter(L.unlockPerMin, 60_000, hub.now);
  const unlockFails = new WindowLimiter(L.unlockGlobalFailPerMin, 60_000, hub.now);
  const ipOf = (req: Request): string => clientIp(req, cfg.trustProxy);

  const https = (cfg.publicBaseUrl ?? '').startsWith('https:');
  app.use(
    helmet({
      contentSecurityPolicy: {
        useDefaults: false,
        directives: {
          'default-src': ["'self'"],
          'script-src': ["'self'"],
          'style-src': ["'self'", "'unsafe-inline'"], // Preact sets inline style attributes
          'img-src': ["'self'", 'data:', 'blob:'],
          'media-src': ["'self'", 'data:', 'blob:'],
          'font-src': ["'self'", 'data:'],
          'connect-src': ["'self'", ...CONNECT_HOSTS],
          'worker-src': ["'self'", 'blob:'],
          'frame-src': ["'self'", 'blob:'],
          'object-src': ["'none'"],
          'base-uri': ["'self'"],
          'form-action': ["'self'"],
          'frame-ancestors': ["'self'"],
          ...(https ? { 'upgrade-insecure-requests': [] } : {}),
        },
      },
      crossOriginResourcePolicy: { policy: cfg.allowedOrigins.length ? 'cross-origin' : 'same-origin' },
      crossOriginEmbedderPolicy: false,
      strictTransportSecurity: https ? undefined : false,
    }),
  );
  // The script sandbox page needs its own, different policy (inline bootstrap + eval for the Blob worker, but NO network). Set it
  // after helmet so it replaces the app-wide header for this one document. Keep in sync with the <meta> in public/sandbox.html.
  app.use((req, res, next) => {
    if (req.path === '/sandbox.html') res.setHeader('Content-Security-Policy', SANDBOX_CSP);
    next();
  });
  app.use(compression());

  // CORS: only for the explicit allow-list. Same-origin requests need no headers.
  app.use((req, res, next) => {
    const origin = req.headers.origin;
    if (origin && cfg.allowedOrigins.includes(origin)) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Access-Control-Allow-Credentials', 'true');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
      res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
      res.setHeader('Access-Control-Max-Age', '600');
      res.vary('Origin');
      if (req.method === 'OPTIONS') {
        res.status(204).end();
        return;
      }
    }
    next();
  });

  // Rate limit everything by IP (static is more generous than the API)
  app.use((req, res, next) => {
    const ip = ipOf(req);
    const isApi = req.path.startsWith('/api/');
    const ok = isApi ? httpLimit.hit('a|' + ip) : staticLimit.hit('s|' + ip);
    if (!ok) {
      res.setHeader('Retry-After', String(isApi ? httpLimit.retryAfterSec('a|' + ip) : staticLimit.retryAfterSec('s|' + ip)));
      return void res.status(429).json({ error: 'rate_limited', message: 'Too many requests. Slow down.' });
    }
    next();
  });

  // CSRF defence for everything that changes state: a browser request must come from an allowed origin
  app.use((req, _res, next) => {
    if (req.method !== 'GET' && req.method !== 'HEAD' && req.method !== 'OPTIONS' && !hub.originAllowed(req.headers.origin, req.headers.host)) {
      return next(new HttpError(403, 'forbidden_origin', 'Origin not allowed.'));
    }
    next();
  });

  const cookieBase = (): Pick<CookieOpts, 'secure' | 'sameSite'> => ({ secure: cfg.secureCookies, sameSite: cfg.sameSite });
  const noStore = (res: Response): void => void res.setHeader('Cache-Control', 'no-store');
  const json = express.json({ limit: L.maxBodyBytes, type: 'application/json' });

  app.get('/health', (_req, res) => {
    noStore(res);
    res.json({ uptime: Math.round(process.uptime()), ...hub.health() });
  });

  const api = express.Router();
  app.use('/api/in', api);

  api.get('/session', (req, res) => {
    noStore(res);
    res.json(hub.sessionInfo(hub.identityFromHeaders(req.headers.cookie)));
  });

  api.post('/unlock', json, async (req, res) => {
    noStore(res);
    if (cfg.mode !== 'owner' || !hub.gate.enabled) return void res.status(204).end(); // nothing to unlock
    const ip = ipOf(req);
    if (!unlockLimit.hit('u|' + ip) || unlockFails.peek('g') >= L.unlockGlobalFailPerMin) {
      res.setHeader('Retry-After', String(unlockLimit.retryAfterSec('u|' + ip)));
      return void res.status(429).json({ error: 'rate_limited', message: 'Too many attempts. Try again in a minute.' });
    }
    const code = (req.body as { code?: unknown } | undefined)?.code;
    if (!hub.gate.checkCode(code)) {
      unlockFails.hit('g');
      await sleep(250); // slows online guessing a little more
      return void res.status(401).json({ error: 'bad_code', message: 'Incorrect access code.' });
    }
    res.setHeader('Set-Cookie', serializeCookie(COOKIE_UNLOCK, hub.gate.issue(), { ...cookieBase(), maxAgeSec: cfg.timing.unlockTtlMs / 1000 }));
    res.status(204).end();
  });

  api.get('/login', (_req, res) => {
    noStore(res);
    const { redirect, state } = hub.beginLogin();
    // the state cookie must survive the cross-site redirect back from the broker: Lax (never Strict) is required for that
    const sameSite = cfg.sameSite === 'Strict' ? 'Lax' : cfg.sameSite;
    res.setHeader('Set-Cookie', serializeCookie(COOKIE_STATE, state, { secure: cfg.secureCookies, sameSite, maxAgeSec: cfg.timing.oauthTtlMs / 1000 }));
    res.redirect(302, redirect);
  });

  api.get('/callback', async (req, res) => {
    noStore(res);
    const cookies = parseCookies(req.headers.cookie);
    const clear = serializeCookie(COOKIE_STATE, '', { ...cookieBase(), maxAgeSec: 0 });
    try {
      const s = await hub.completeLogin(req.query as Record<string, unknown>, cookies[COOKIE_STATE]);
      res.setHeader('Set-Cookie', [serializeCookie(COOKIE_SID, s.id, { ...cookieBase(), maxAgeSec: cfg.timing.userSessionTtlMs / 1000 }), clear]);
      res.redirect(302, '/?india=connected');
    } catch (e) {
      const code = e instanceof HttpError ? e.code : 'login_failed';
      res.setHeader('Set-Cookie', clear);
      res.redirect(302, `/?india_error=${encodeURIComponent(code)}`);
    }
  });

  api.post('/logout', json, (req, res) => {
    noStore(res);
    hub.logout(hub.identityFromHeaders(req.headers.cookie));
    res.setHeader('Set-Cookie', [serializeCookie(COOKIE_SID, '', { ...cookieBase(), maxAgeSec: 0 }), serializeCookie(COOKIE_UNLOCK, '', { ...cookieBase(), maxAgeSec: 0 })]);
    res.status(204).end();
  });

  // ---- bring your own broker: the form is generated from this list, so adding a broker needs no client change
  api.get('/brokers', (_req, res) => {
    noStore(res);
    res.json({ enabled: cfg.personalLogin, brokers: cfg.personalLogin ? hub.brokerList() : [] });
  });

  api.post('/connect', json, async (req, res) => {
    noStore(res);
    const id = hub.identityFromHeaders(req.headers.cookie);
    const s = await hub.connectBroker(ipOf(req), req.body, id.personal);
    res.setHeader('Set-Cookie', serializeCookie(COOKIE_PERSONAL, s.id, { ...cookieBase(), maxAgeSec: cfg.timing.personalSessionTtlMs / 1000 }));
    res.json({ connected: hub.connectedInfo(s) });
  });

  api.post('/disconnect', json, (req, res) => {
    noStore(res);
    hub.disconnect(hub.identityFromHeaders(req.headers.cookie));
    res.setHeader('Set-Cookie', serializeCookie(COOKIE_PERSONAL, '', { ...cookieBase(), maxAgeSec: 0 }));
    res.status(204).end();
  });

  api.get('/search', (req, res) => {
    noStore(res);
    const q = typeof req.query.q === 'string' ? req.query.q.trim() : '';
    if (!q || q.length > 64) throw new HttpError(400, 'bad_query', 'q must be 1–64 characters');
    const limRaw = req.query.limit;
    const lim = limRaw === undefined ? 20 : num(limRaw);
    if (!Number.isInteger(lim) || lim < 1 || lim > 50) throw new HttpError(400, 'bad_query', 'limit must be 1–50');
    res.json(hub.search(hub.identityFromHeaders(req.headers.cookie), q, lim));
  });

  api.get('/candles', async (req, res) => {
    noStore(res);
    const { sym, interval, from, to } = req.query;
    if (typeof sym !== 'string' || typeof interval !== 'string') throw new HttpError(400, 'bad_query', 'sym and interval are required');
    const f = num(from);
    const t = num(to);
    if (!Number.isInteger(f) || !Number.isInteger(t)) throw new HttpError(400, 'bad_range', 'from and to must be UNIX seconds');
    res.json(await hub.candles(hub.identityFromHeaders(req.headers.cookie), sym, interval, f, t));
  });

  api.get('/quote', async (req, res) => {
    noStore(res);
    const sym = req.query.sym;
    if (typeof sym !== 'string') throw new HttpError(400, 'bad_query', 'sym is required');
    res.json(await hub.quote(hub.identityFromHeaders(req.headers.cookie), sym));
  });

  api.get('/oi', async (req, res) => {
    noStore(res);
    const sym = req.query.sym;
    const expiry = req.query.expiry;
    const spanRaw = req.query.span;
    if (typeof sym !== 'string') throw new HttpError(400, 'bad_query', 'sym is required');
    if (expiry !== undefined && typeof expiry !== 'string') throw new HttpError(400, 'bad_query', 'expiry must be YYYY-MM-DD');
    let maxStrikes: number | undefined;
    if (spanRaw !== undefined) {
      if (typeof spanRaw !== 'string' || !/^\d{1,3}$/.test(spanRaw)) throw new HttpError(400, 'bad_query', 'span must be numeric');
      const s = Number(spanRaw);
      maxStrikes = s === 0 ? 120 : Math.min(120, s * 2 + 1);
    }
    res.json(await hub.openInterest(hub.identityFromHeaders(req.headers.cookie), sym, expiry, maxStrikes));
  });

  api.use((_req, _res, next) => next(new HttpError(404, 'not_found', 'Unknown API route.')));

  // ---- Forex public endpoints (Swissquote live BBO + Yahoo candles)
  const fx = express.Router();
  app.use('/api/fx', fx);

  fx.get('/search', (req, res) => {
    noStore(res);
    const q = typeof req.query.q === 'string' ? req.query.q.trim() : '';
    if (!q || q.length > 64) throw new HttpError(400, 'bad_query', 'q must be 1–64 characters');
    const limRaw = req.query.limit;
    const lim = limRaw === undefined ? 20 : num(limRaw);
    if (!Number.isInteger(lim) || lim < 1 || lim > 50) throw new HttpError(400, 'bad_query', 'limit must be 1–50');
    res.json(hub.fxSearch(q, lim));
  });

  fx.get('/resolve', (req, res) => {
    noStore(res);
    const sym = req.query.sym;
    if (typeof sym !== 'string') throw new HttpError(400, 'bad_query', 'sym is required');
    res.json(hub.fxResolve(sym));
  });

  fx.get('/candles', async (req, res) => {
    noStore(res);
    const { sym, interval, from, to } = req.query;
    if (typeof sym !== 'string' || typeof interval !== 'string') throw new HttpError(400, 'bad_query', 'sym and interval are required');
    const f = num(from);
    const t = num(to);
    if (!Number.isInteger(f) || !Number.isInteger(t)) throw new HttpError(400, 'bad_range', 'from and to must be UNIX seconds');
    res.json(await hub.fxCandles(sym, interval, f, t));
  });

  fx.get('/quote', async (req, res) => {
    noStore(res);
    const sym = req.query.sym;
    if (typeof sym !== 'string') throw new HttpError(400, 'bad_query', 'sym is required');
    res.json(await hub.fxQuote(sym));
  });

  fx.get('/quotes', async (req, res) => {
    noStore(res);
    const raw = typeof req.query.syms === 'string' ? req.query.syms : '';
    const syms = raw.split(',').map((s) => s.trim()).filter(Boolean);
    if (syms.length === 0 || syms.length > 30) throw new HttpError(400, 'bad_query', 'syms must list 1–30 symbols');
    res.json(await hub.fxQuotesBatch(syms));
  });

  fx.use((_req, _res, next) => next(new HttpError(404, 'not_found', 'Unknown FX API route.')));

  // ---- US & World Stocks / Indices public endpoints (Yahoo Finance)
  const world = express.Router();
  app.use('/api/world', world);

  world.get('/search', async (req, res) => {
    noStore(res);
    const q = typeof req.query.q === 'string' ? req.query.q.trim() : '';
    if (q.length > 64) throw new HttpError(400, 'bad_query', 'q must be at most 64 characters');
    const limRaw = req.query.limit;
    const lim = limRaw === undefined ? 25 : num(limRaw);
    if (!Number.isInteger(lim) || lim < 1 || lim > 50) throw new HttpError(400, 'bad_query', 'limit must be 1–50');
    res.json(await hub.worldSearch(q, lim));
  });

  world.get('/resolve', async (req, res) => {
    noStore(res);
    const sym = req.query.sym;
    if (typeof sym !== 'string') throw new HttpError(400, 'bad_query', 'sym is required');
    res.json(await hub.worldResolve(sym));
  });

  world.get('/candles', async (req, res) => {
    noStore(res);
    const { sym, interval, from, to } = req.query;
    if (typeof sym !== 'string' || typeof interval !== 'string') throw new HttpError(400, 'bad_query', 'sym and interval are required');
    const f = num(from);
    const t = num(to);
    if (!Number.isInteger(f) || !Number.isInteger(t)) throw new HttpError(400, 'bad_range', 'from and to must be UNIX seconds');
    res.json(await hub.worldCandles(sym, interval, f, t));
  });

  world.get('/quote', async (req, res) => {
    noStore(res);
    const sym = req.query.sym;
    if (typeof sym !== 'string') throw new HttpError(400, 'bad_query', 'sym is required');
    res.json(await hub.worldQuote(sym));
  });

  world.get('/quotes', async (req, res) => {
    noStore(res);
    const raw = typeof req.query.syms === 'string' ? req.query.syms : '';
    const syms = raw.split(',').map((s) => s.trim()).filter(Boolean);
    if (syms.length === 0 || syms.length > 30) throw new HttpError(400, 'bad_query', 'syms must list 1–30 symbols');
    res.json(await hub.worldQuotesBatch(syms));
  });

  world.use((_req, _res, next) => next(new HttpError(404, 'not_found', 'Unknown World API route.')));

  // ---- static client (only if a build exists)
  const dist = path.resolve(cfg.distDir);
  const indexHtml = path.join(dist, 'index.html');
  if (existsSync(indexHtml)) {
    app.use(
      express.static(dist, {
        index: false,
        etag: true,
        setHeaders(res, file) {
          if (/[\\/]assets[\\/]/.test(file)) res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
          else res.setHeader('Cache-Control', 'no-cache');
        },
      }),
    );
    app.use((req, res, next) => {
      if ((req.method !== 'GET' && req.method !== 'HEAD') || req.path.startsWith('/api/') || req.path === '/health') return next();
      if (path.extname(req.path)) return next(); // a missing asset is a 404, not index.html
      res.setHeader('Cache-Control', 'no-cache');
      res.sendFile(indexHtml);
    });
  }

  // ---- errors
  app.use((_req, _res, next) => next(new HttpError(404, 'not_found', 'Not found.')));
  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (res.headersSent) return;
    if (err instanceof HttpError) return void res.status(err.status).json({ error: err.code, message: err.message });
    const e = err as { type?: string; status?: number };
    if (e?.type === 'entity.too.large') return void res.status(413).json({ error: 'too_large', message: 'Request body too large.' });
    if (e?.type === 'entity.parse.failed') return void res.status(400).json({ error: 'bad_json', message: 'Invalid JSON.' });
    hub.log.error('unhandled request error');
    res.status(500).json({ error: 'internal', message: 'Something went wrong.' });
  });

  return app;
}
