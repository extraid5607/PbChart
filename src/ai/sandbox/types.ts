// Messages and results of the indicator script sandbox.

import type { CandleArrays, IndicatorResult, InputDef, InputValues } from '../../indicators/types';

export const MAX_SOURCE_BYTES = 40 * 1024;

export type SandboxDescribeResult = { ok: true; name: string; overlay: boolean; inputs: InputDef[] } | { ok: false; error: string; line?: number };

export type SandboxRunResult = { ok: true; result: IndicatorResult } | { ok: false; error: string; line?: number };

/** parent -> worker (through the iframe relay) */
export type ToWorker =
  | { type: 'describe'; id: number; source: string }
  | { type: 'run'; id: number; source: string; candles: CandleArrays; inputs: InputValues };

/** worker -> parent */
export type FromWorker = ({ type: 'describe'; id: number } & SandboxDescribeResult) | ({ type: 'run'; id: number } & SandboxRunResult);
