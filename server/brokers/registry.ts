// Every broker a visitor can connect. Adding one = writing a BrokerDef (see types.ts) and listing it here; the browser form is
// generated from `info`, so no client change is needed for a new broker.

import type { BrokerId, BrokerInfo } from '../../shared/protocol';
import { angelBroker } from './angel';
import { growwBroker } from './groww';
import { kotakBroker } from './kotak';
import { upstoxBroker } from './upstox';
import type { BrokerDef } from './types';

export const BROKERS: readonly BrokerDef[] = [upstoxBroker, kotakBroker, growwBroker, angelBroker];

export function getBroker(id: unknown): BrokerDef | undefined {
  return typeof id === 'string' ? BROKERS.find((b) => b.info.id === (id as BrokerId)) : undefined;
}

export function brokerInfos(): BrokerInfo[] {
  return BROKERS.map((b) => b.info);
}
