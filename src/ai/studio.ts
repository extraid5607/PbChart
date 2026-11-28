// The AI Studio engine: asks the model for a script, validates it in the sandbox, and — if it fails — sends the exact error back to
// the model so it can repair its own code, a couple of times. Pure logic: the LLM call and the sandbox are injected, so it is tested
// with fakes.

import { inputDefaults } from '../indicators/inputs';
import type { CandleArrays, IndicatorResult, InputDef } from '../indicators/types';
import { extractCode, extractExplanation, generateText, type ChatTurn, type LlmSettings } from './llm';
import { buildSystemPrompt, repairPrompt } from './prompts';
import type { SandboxDescribeResult, SandboxRunResult } from './sandbox/types';

/** the part of IndicatorSandbox the studio needs (so tests can pass a fake) */
export interface SandboxLike {
  describe(source: string, timeoutMs?: number): Promise<SandboxDescribeResult>;
  run(source: string, candles: CandleArrays, inputs: Record<string, number | boolean | string>, timeoutMs?: number): Promise<SandboxRunResult>;
}

export interface ScriptMeta {
  name: string;
  overlay: boolean;
  inputs: InputDef[];
}

export type Validation = { ok: true; meta: ScriptMeta; preview: IndicatorResult; warnings: string[] } | { ok: false; error: string; line?: number };

/** Deterministic pseudo-market (random walk with drifting trend and volume) used to dry-run scripts. Same arguments → same bars. */
export function syntheticCandles(n = 400, seed = 20240601): CandleArrays {
  let x = seed >>> 0;
  const rnd = (): number => ((x = (Math.imul(x, 1664525) + 1013904223) >>> 0) / 4294967296);
  const t = new Float64Array(n);
  const o = new Float64Array(n);
  const h = new Float64Array(n);
  const l = new Float64Array(n);
  const c = new Float64Array(n);
  const v = new Float64Array(n);
  let price = 100;
  let drift = 0;
  const t0 = 1_700_000_000 - (1_700_000_000 % 300);
  for (let i = 0; i < n; i++) {
    if (i % 40 === 0) drift = (rnd() - 0.5) * 0.4; // regime changes so trend/range indicators see both
    const open = price;
    const close = Math.max(1, open + drift + (rnd() - 0.5) * 2);
    t[i] = t0 + i * 300;
    o[i] = open;
    c[i] = close;
    h[i] = Math.max(open, close) + rnd() * 0.8;
    l[i] = Math.min(open, close) - rnd() * 0.8;
    v[i] = 100 + Math.floor(rnd() * 900) * (rnd() > 0.93 ? 4 : 1); // occasional volume spikes
    price = close;
  }
  return { t, o, h, l, c, v, length: n, intervalSec: 300, tz: 'UTC' };
}

function allNaN(a: Float64Array): boolean {
  for (let i = 0; i < a.length; i++) if (!Number.isNaN(a[i])) return false;
  return true;
}

/** describe + dry-run a script on synthetic data with its default inputs */
export async function validateScript(code: string, sandbox: SandboxLike, candles: CandleArrays = syntheticCandles(400)): Promise<Validation> {
  const d = await sandbox.describe(code);
  if (!d.ok) return { ok: false, error: d.error, line: d.line };
  const meta: ScriptMeta = { name: d.name, overlay: d.overlay, inputs: d.inputs };
  const r = await sandbox.run(code, candles, inputDefaults(d.inputs));
  if (!r.ok) return { ok: false, error: r.error, line: r.line };
  const warnings: string[] = [];
  const res = r.result;
  if (res.plots.length > 0 && res.plots.every((p) => allNaN(p.data))) {
    return { ok: false, error: `Every plot is empty (all NaN) on ${candles.length} test bars — check the warm-up lengths and conditions.` };
  }
  const draws = res.plots.length > 0 || (res.shapes?.length ?? 0) > 0 || (res.hlines?.length ?? 0) > 0 || (res.barColors?.length ?? 0) > 0;
  if (!draws) warnings.push('On the test data this script drew nothing — it may need different settings, or its condition never triggers.');
  return { ok: true, meta, preview: res, warnings };
}

export class StudioError extends Error {
  constructor(
    message: string,
    /** the last script the model produced (so the user can fix it by hand) */
    readonly lastCode: string,
    readonly attempts: number,
    readonly line?: number,
  ) {
    super(message);
    this.name = 'StudioError';
  }
}

export interface BuildOptions {
  settings: LlmSettings;
  prompt: string;
  history?: ChatTurn[];
  sandbox: SandboxLike;
  /** how many times the model may repair a failing script (default 2) */
  maxRepairs?: number;
  onProgress?: (msg: string) => void;
  signal?: AbortSignal;
}

export interface BuildResult {
  code: string;
  explanation: string;
  meta: ScriptMeta;
  repairs: number;
  preview: IndicatorResult;
  warnings: string[];
  /** the conversation so far, to pass back as `history` for the next refinement */
  turns: ChatTurn[];
}

export interface BuildDeps {
  generate?: typeof generateText;
}

export async function buildIndicator(opts: BuildOptions, deps: BuildDeps = {}): Promise<BuildResult> {
  const generate = deps.generate ?? generateText;
  const maxRepairs = Math.max(0, Math.min(5, opts.maxRepairs ?? 2));
  const system = buildSystemPrompt();
  const turns: ChatTurn[] = [...(opts.history ?? []), { role: 'user', content: opts.prompt }];
  const say = opts.onProgress ?? (() => undefined);
  let lastCode = '';
  let lastError = '';
  let lastLine: number | undefined;

  for (let attempt = 0; attempt <= maxRepairs; attempt++) {
    if (opts.signal?.aborted) throw new StudioError('Cancelled.', lastCode, attempt);
    say(attempt === 0 ? 'Writing the indicator…' : `Fixing it (attempt ${attempt} of ${maxRepairs}): ${lastError.slice(0, 80)}`);
    const text = await generate(opts.settings, system, turns, opts.signal);
    const code = extractCode(text);
    lastCode = code;
    say('Testing it in the sandbox…');
    const v = await validateScript(code, opts.sandbox);
    if (v.ok) {
      turns.push({ role: 'assistant', content: text });
      return { code, explanation: extractExplanation(text), meta: v.meta, repairs: attempt, preview: v.preview, warnings: v.warnings, turns };
    }
    lastError = v.error;
    lastLine = v.line;
    turns.push({ role: 'assistant', content: text }, { role: 'user', content: repairPrompt(v.error, v.line) });
  }
  throw new StudioError(`The AI could not produce a working script after ${maxRepairs + 1} tries. Last problem: ${lastError}`, lastCode, maxRepairs + 1, lastLine);
}
