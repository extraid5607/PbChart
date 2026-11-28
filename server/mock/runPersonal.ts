// Offline demo/e2e hub for "bring your own broker": no broker credentials on the server, visitors sign in from the Connect screen,
// and the broker behind it is a FAKE Groww (server/mock/growwMock.ts) with SYNTHETIC prices.
//   Fake details to type in the Connect screen:  Groww → API key GROWWAPIKEY-0123456789ABCDEF, authenticator secret JBSWY3DPEHPK3PXP
// Never use this for real money or a real deployment.

import os from 'node:os';
import path from 'node:path';
import { loadConfig } from '../config';
import { createHub } from '../index';
import { consoleLogger } from '../util/log';
import { MOCK_SYMBOLS } from './angelMock';
import { fakeGroww } from './growwMock';

const cfg = loadConfig(
  {
    PORT: process.env.PORT ?? '8788',
    HOST: process.env.HOST ?? '127.0.0.1',
    DATA_DIR: path.join(os.tmpdir(), 'zeroterminal-personal-mock'),
    ALLOWED_ORIGINS: process.env.ALLOWED_ORIGINS ?? 'http://localhost:5173,http://127.0.0.1:5173',
    ...(process.env.DIST_DIR ? { DIST_DIR: process.env.DIST_DIR } : {}),
  } as NodeJS.ProcessEnv,
  {
    timing: { pollMs: Number(process.env.MOCK_POLL_MS ?? 400) } as never,
    // the browser test signs in many times in a row; the real limits (6/min per IP, 5 per 10 min per account) stay on otherwise
    ...(process.env.MOCK_RELAXED ? { limits: { connectPerMin: 100, connectPerAccount10Min: 100 } } : {}),
  },
);
const fake = fakeGroww();
// drift the fake price a little each call so the chart visibly moves
const orig = fake.fetchImpl;
// the shared (not-signed-in) symbol list is Angel One's public instrument master; serve a small synthetic one
const sharedMaster = MOCK_SYMBOLS.map((m) => ({ token: m.token, symbol: m.symbol, name: m.name, expiry: '', strike: '-1.000000', lotsize: '1', instrumenttype: m.index ? 'AMXIDX' : '', exch_seg: m.seg, tick_size: m.index ? '-1.000000' : '5.000000' }));
const fetchImpl = (async (...a: Parameters<typeof fetch>) => {
  if (String(a[0]).includes('OpenAPIScripMaster.json')) return new Response(JSON.stringify(sharedMaster), { headers: { 'content-type': 'application/json' } });
  fake.st.price = Math.round((fake.st.price + (Math.random() - 0.5) * 2) * 20) / 20;
  return orig(...a);
}) as typeof fetch;
const running = createHub(cfg, { log: consoleLogger, fetchImpl });
const port = await running.listen();
consoleLogger.info(`PERSONAL-LOGIN mock hub on http://${cfg.host}:${port} — FAKE Groww behind it, every price is SYNTHETIC`);
const stop = (): void => {
  void running.close().then(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000).unref();
};
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
