// Run the whole Indian-feed stack offline: a mock Angel One broker + the hub in owner mode pointed at it.
//   npm run hub:mock        then open http://localhost:8787 (after `npm run build`) or run `npm run dev` for the client
// Every price is SYNTHETIC and the hub marks the session as SIMULATED (SessionInfo.mock).

import os from 'node:os';
import path from 'node:path';
import { loadConfig } from '../config';
import { createHub } from '../index';
import { consoleLogger } from '../util/log';
import { startMockBroker } from './angelMock';

const secret = 'JBSWY3DPEHPK3PXP';
const creds = { apiKey: 'mock-api-key', clientCode: 'MOCK001', pin: '1234', totpSecret: secret };

const mock = await startMockBroker({ ...creds, tickMs: Number(process.env.MOCK_TICK_MS ?? 200) });
const cfg = loadConfig({
  ANGEL_API_KEY: creds.apiKey,
  ANGEL_CLIENT_CODE: creds.clientCode,
  ANGEL_PIN: creds.pin,
  ANGEL_TOTP_SECRET: creds.totpSecret,
  ANGEL_BASE_URL: mock.baseUrl,
  ANGEL_WS_URL: mock.wsUrl,
  INSTRUMENT_MASTER_URL: mock.masterUrl,
  ANGEL_MOCK: '1',
  PORT: process.env.PORT ?? '8787',
  HOST: process.env.HOST ?? '127.0.0.1',
  DATA_DIR: path.join(os.tmpdir(), 'zeroterminal-mock-data'),
  ALLOWED_ORIGINS: process.env.ALLOWED_ORIGINS ?? 'http://localhost:5173,http://127.0.0.1:5173',
  ...(process.env.SHARED_FEED_CODE ? { SHARED_FEED_CODE: process.env.SHARED_FEED_CODE } : {}),
  ...(process.env.DIST_DIR ? { DIST_DIR: process.env.DIST_DIR } : {}),
});
const running = createHub(cfg, { log: consoleLogger });
const port = await running.listen();
consoleLogger.info(`MOCK hub ready on http://${cfg.host}:${port} — all Indian prices are SIMULATED`);

const stop = (): void => {
  void running.close().then(() => mock.close()).then(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000).unref();
};
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
