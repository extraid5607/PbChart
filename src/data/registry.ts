// Routes symbol ids to providers and merges symbol search across them.

import type { MarketProvider, ProviderId, SymbolInfo } from '../types';
import { BinanceProvider } from './binance';
import { ForexProvider } from './forex';
import { DataHub } from './hub';
import { BrokerVault } from './brokerStore';
import { IndiaProvider, type IndiaProviderOptions } from './india';
import { PersonalLogin } from './personal';
import { SimProvider } from './sim';
import { WorldProvider } from './world';

const PREFIX_TO_PROVIDER: Record<string, ProviderId> = {
  BINANCE: 'binance',
  NSE: 'india',
  BSE: 'india',
  NFO: 'india',
  MCX: 'india',
  FX: 'forex',
  US: 'world',
  WORLD: 'world',
};

export function providerIdOf(symbolId: string): ProviderId | null {
  const prefix = symbolId.split(':')[0]?.toUpperCase() ?? '';
  return PREFIX_TO_PROVIDER[prefix] ?? null;
}

export class ProviderRegistry {
  constructor(readonly providers: Record<ProviderId, MarketProvider>) {}

  provider(id: ProviderId): MarketProvider {
    return this.providers[id];
  }

  providerForSymbol = (sym: SymbolInfo): MarketProvider => this.providers[sym.provider];

  async resolve(id: string): Promise<SymbolInfo | null> {
    const pid = providerIdOf(id);
    if (!pid) return null;
    try {
      return await this.providers[pid].resolve(id);
    } catch {
      return null;
    }
  }

  /** Searches the selected providers in parallel; results are interleaved so one market can't drown the others. */
  async search(query: string, opts: { providers?: ProviderId[]; limit?: number } = {}): Promise<SymbolInfo[]> {
    const ids = opts.providers ?? (Object.keys(this.providers) as ProviderId[]);
    const limit = opts.limit ?? 30;
    const per = await Promise.all(ids.map((id) => this.providers[id].search(query, limit).catch(() => [] as SymbolInfo[])));
    const out: SymbolInfo[] = [];
    for (let i = 0; out.length < limit && per.some((p) => i < p.length); i++) {
      for (const p of per) if (i < p.length && out.length < limit) out.push(p[i]);
    }
    return out;
  }
}

export interface AppData {
  registry: ProviderRegistry;
  hub: DataHub;
  india: IndiaProvider;
  /** your own broker login: the Connect screen's logic + automatic sign-in from details saved on this device */
  personal: PersonalLogin;
  binance: BinanceProvider;
  forex: ForexProvider;
  world: WorldProvider;
  sim: SimProvider;
}

export function createAppData(opts: { india?: IndiaProviderOptions } = {}): AppData {
  const binance = new BinanceProvider();
  const india = new IndiaProvider(opts.india);
  const forex = new ForexProvider();
  const world = new WorldProvider();
  const sim = new SimProvider();
  const registry = new ProviderRegistry({ binance, india, forex, world, sim });
  const hub = new DataHub(registry.providerForSymbol);
  const personal = new PersonalLogin(india.client, new BrokerVault());
  return { registry, hub, india, personal, binance, forex, world, sim };
}

/** Where to start when the user has no saved workspace. */
export const DEFAULT_SYMBOL_ID = 'BINANCE:BTCUSDT';
