// Process entry point and test factory for the ZeroTerminal feed hub.
//   npm start                      -> reads the environment (see server/ENV.md) and serves API + WebSocket + built client
//   createHub(loadConfig(env))     -> used by the integration tests (ephemeral ports, in-process)

import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { pathToFileURL } from 'node:url';
import { ConfigError, describeConfig, loadConfig, type HubConfig } from './config';
import { createApp } from './http';
import { Hub, type HubDeps } from './hub';
import { consoleLogger } from './util/log';

export interface RunningHub {
  hub: Hub;
  server: http.Server;
  /** start listening (cfg.port, 0 = ephemeral); resolves with the bound port */
  listen(): Promise<number>;
  close(): Promise<void>;
}

export function createHub(config: HubConfig, deps: HubDeps = {}): RunningHub {
  const hub = new Hub(config, deps);
  const app = createApp(hub);
  const server = http.createServer(app);
  server.headersTimeout = 20_000;
  server.requestTimeout = 30_000;
  server.keepAliveTimeout = 65_000; // longer than common proxy idle timeouts
  hub.attach(server);
  return {
    hub,
    server,
    listen: () =>
      new Promise<number>((resolve, reject) => {
        server.once('error', reject);
        server.listen(config.port, config.host, () => {
          server.off('error', reject);
          resolve((server.address() as AddressInfo).port);
        });
      }),
    close: async () => {
      await hub.close();
      server.closeAllConnections?.();
      await new Promise<void>((r) => server.close(() => r()));
    },
  };
}

async function main(): Promise<void> {
  // Enable the free delayed Indian market feed by default when running the server directly (unless explicitly disabled with FREE_INDIA_FEED=0).
  if (process.env.FREE_INDIA_FEED === undefined) process.env.FREE_INDIA_FEED = '1';
  let cfg: HubConfig;
  try {
    cfg = loadConfig(process.env);
  } catch (e) {
    if (e instanceof ConfigError) {
      console.error(`[hub] configuration error: ${e.message}`);
      process.exit(1);
    }
    throw e;
  }
  const log = consoleLogger;
  log.info(describeConfig(cfg));
  for (const w of cfg.warnings) log.warn(`config: ${w}`);
  const running = createHub(cfg, { log });
  const port = await running.listen();
  log.info(`listening on ${cfg.host}:${port}`);

  let stopping = false;
  const stop = (sig: string): void => {
    if (stopping) return;
    stopping = true;
    log.info(`${sig} received — shutting down`);
    const force = setTimeout(() => process.exit(0), 5_000);
    force.unref?.();
    void running.close().then(() => process.exit(0));
  };
  process.on('SIGTERM', () => stop('SIGTERM'));
  process.on('SIGINT', () => stop('SIGINT'));
  process.on('unhandledRejection', (r) => log.error('unhandled rejection', { err: String(r instanceof Error ? r.message : r).slice(0, 200) }));
}

const entry = process.argv[1];
if (entry && import.meta.url === pathToFileURL(entry).href) {
  void main();
}
