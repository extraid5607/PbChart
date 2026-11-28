// Makes saved scripts usable as chart indicators ("custom:<scriptId>").
//
// The chart asks indicators for their values SYNCHRONOUSLY (every tick), but a script runs asynchronously in the sandbox. So each
// custom indicator is an IndicatorDef whose compute() answers instantly from a cache and, when the candles have changed, starts one
// background run and tells the chart when it is done:
//   • exact cache hit            → the result computed for exactly these candles;
//   • candles moved on a little  → the previous result, re-aligned bar by bar by TIME (new bars are NaN until the run finishes).
//                                  It is only reused if every older bar has the same close — a result computed for another symbol
//                                  or timeframe can never be shown (no wrong values, even for a few milliseconds);
//   • nothing usable             → an empty result (the chart draws nothing) until the first run finishes.
// At most one run per (script, inputs, candle series) is in flight; newer candles replace the waiting request (latest wins), runs are
// at least MIN_GAP_MS apart, and a script that errors is not retried for BLOCK_MS (so a broken script cannot hammer the sandbox).

import { CUSTOM_PREFIX } from '../indicators/registry';
import type { CandleArrays, IndicatorDef, IndicatorResult, InputValues } from '../indicators/types';
import type { ScriptStore, StoredScript } from './store';
import type { SandboxLike, ScriptMeta } from './studio';

export const MIN_GAP_MS = 120;
export const BLOCK_MS = 15_000;
const MAX_RUNS_PER_SCRIPT = 8;

interface Snapshot {
  t: Float64Array;
  c: Float64Array;
  n: number;
  /** cheap identity of a candle series: length, first/last time, the whole last bar, and the close at a few sample points */
  sig: string;
}

/** Candle arrays are not mutated by their owners after creation (the chart builds fresh ones every time), so references are kept. */
export function snapshotOf(c: CandleArrays): Snapshot {
  const n = c.length;
  let sig = `${n}|${c.t[0]}|${c.t[n - 1]}|${c.o[n - 1]},${c.h[n - 1]},${c.l[n - 1]},${c.c[n - 1]},${c.v[n - 1]}`;
  for (let k = 1; k <= 8; k++) sig += `|${c.c[Math.floor(((n - 1) * k) / 9)]}`;
  return { t: c.t, c: c.c, n, sig };
}

/**
 * Re-index a result computed for older candles onto the current ones, matching bars by time. Returns null when it cannot be proven
 * that both series are the same price history (some older bar has a different close, or nothing overlaps).
 * The newest old bar is exempt from the check: it is the live bar and its close keeps changing.
 */
export function alignResult(res: IndicatorResult, at: Pick<Snapshot, 't' | 'c' | 'n'>, c: CandleArrays): IndicatorResult | null {
  const n = c.length;
  const m = at.n;
  const map = new Int32Array(n).fill(-1);
  let j = 0;
  let verified = 0;
  let matched = 0;
  let identity = n === m;
  for (let i = 0; i < n; i++) {
    const ti = c.t[i];
    while (j < m && at.t[j] < ti) j++;
    if (j < m && at.t[j] === ti) {
      if (j < m - 1) {
        if (at.c[j] !== c.c[i]) return null; // a different price history: never reuse
        verified++;
      }
      map[i] = j;
      matched++;
      if (j !== i) identity = false;
    } else identity = false;
  }
  if (matched === 0 || (verified === 0 && m > 1)) return null;
  if (identity) return res;
  const remap = (src: Float64Array): Float64Array => {
    const out = new Float64Array(n).fill(NaN);
    for (let i = 0; i < n; i++) if (map[i] >= 0) out[i] = src[map[i]];
    return out;
  };
  const remapList = <T>(list: (T | null)[] | undefined): (T | null)[] | undefined => {
    if (!list || list.length !== m) return undefined;
    const out: (T | null)[] = new Array(n);
    for (let i = 0; i < n; i++) out[i] = map[i] >= 0 ? list[map[i]] : null;
    return out;
  };
  const out: IndicatorResult = { plots: res.plots.map((p) => ({ ...p, data: remap(p.data), colors: remapList(p.colors) as (string | null)[] | undefined })) };
  if (res.hlines) out.hlines = res.hlines;
  if (res.fills) out.fills = res.fills;
  if (res.shapes) out.shapes = res.shapes;
  if (res.barColors) out.barColors = remapList(res.barColors) as (string | null)[];
  return out;
}

interface Run {
  inputsJson: string;
  /** which candle series this run belongs to (first bar time + its close + interval): survives live ticks, not a symbol switch */
  sid: string;
  /** latest finished result and the candles it was computed for */
  res: IndicatorResult | null;
  at: Snapshot | null;
  /** newest request waiting for its turn */
  want: { candles: CandleArrays; inputs: InputValues; snap: Snapshot } | null;
  inflight: boolean;
  inflightSig: string;
  lastStart: number;
  timer: ReturnType<typeof setTimeout> | null;
  blockedUntil: number;
  error: string | null;
  errorLine?: number;
  used: number;
}

interface Entry {
  script: StoredScript;
  state: 'describing' | 'ready' | 'error';
  meta?: ScriptMeta;
  def?: IndicatorDef;
  error?: string;
  line?: number;
  runs: Run[];
  /** bumped when the script's code changes: answers from older generations are ignored */
  generation: number;
}

export type ScriptStatus = { state: 'missing' } | { state: 'loading' } | { state: 'ok' } | { state: 'error'; error: string; line?: number };

export interface ScriptIndicatorOptions {
  now?: () => number;
  minGapMs?: number;
  blockMs?: number;
}

export class ScriptIndicators {
  private entries = new Map<string, Entry>();
  private scripts = new Map<string, StoredScript>();
  private loaded = false;
  private listeners = new Set<() => void>();
  private notifyQueued = false;
  private off: (() => void) | null = null;
  private disposed = false;
  private readonly now: () => number;
  private readonly minGap: number;
  private readonly blockMs: number;

  constructor(
    private readonly store: ScriptStore,
    private readonly sandbox: SandboxLike,
    opts: ScriptIndicatorOptions = {},
  ) {
    this.now = opts.now ?? Date.now;
    this.minGap = opts.minGapMs ?? MIN_GAP_MS;
    this.blockMs = opts.blockMs ?? BLOCK_MS;
    this.off = store.onChange(() => this.refresh());
  }

  dispose(): void {
    this.disposed = true;
    this.off?.();
    for (const e of this.entries.values()) for (const r of e.runs) if (r.timer) clearTimeout(r.timer);
    this.entries.clear();
    this.listeners.clear();
  }

  onChange(cb: () => void): () => void {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  }

  /** the IndicatorDef for `custom:<scriptId>`, or undefined while the script is still being loaded / when it is broken or gone */
  resolve(defId: string): IndicatorDef | undefined {
    if (!defId.startsWith(CUSTOM_PREFIX)) return undefined;
    return this.entry(defId.slice(CUSTOM_PREFIX.length))?.def;
  }

  status(defId: string): ScriptStatus {
    const id = defId.slice(CUSTOM_PREFIX.length);
    const e = this.entry(id);
    if (!e) return { state: 'missing' };
    if (e.state === 'describing') return { state: 'loading' };
    if (e.state === 'error') return { state: 'error', error: e.error ?? 'The script does not work.', line: e.line };
    const bad = e.runs.find((r) => r.error && r.blockedUntil > this.now());
    if (bad) return { state: 'error', error: bad.error!, line: bad.errorLine };
    return { state: 'ok' };
  }

  /** the user's saved name of a script (for placeholders while it loads) */
  nameOf(defId: string): string | undefined {
    return this.scripts.get(defId.slice(CUSTOM_PREFIX.length))?.name;
  }

  // ---------------------------------------------------------------------------------------------------------- loading

  private refresh(): void {
    if (this.disposed) return;
    const list = this.store.list();
    this.loaded = true;
    const next = new Map(list.map((s) => [s.id, s]));
    let changed = false;
    for (const [id, e] of this.entries) {
      const s = next.get(id);
      if (!s || s.code !== e.script.code) {
        for (const r of e.runs) if (r.timer) clearTimeout(r.timer);
        this.entries.delete(id); // removed or edited: forget everything computed from the old code
        changed = true;
      } else if (s.name !== e.script.name) {
        e.script = s;
        if (e.state === 'ready' && e.meta) e.def = this.makeDef(e, e.meta);
        changed = true;
      }
    }
    this.scripts = next;
    if (changed) this.notify();
  }

  private entry(id: string): Entry | undefined {
    if (!this.loaded) this.refresh();
    const existing = this.entries.get(id);
    if (existing) return existing;
    const script = this.scripts.get(id);
    if (!script) return undefined;
    const e: Entry = { script, state: 'describing', runs: [], generation: 1 };
    this.entries.set(id, e);
    void this.describe(e);
    return e;
  }

  private async describe(e: Entry): Promise<void> {
    const gen = e.generation;
    let d;
    try {
      d = await this.sandbox.describe(e.script.code);
    } catch (err) {
      d = { ok: false as const, error: err instanceof Error ? err.message : String(err), line: undefined };
    }
    if (this.disposed || gen !== e.generation || this.entries.get(e.script.id) !== e) return;
    if (d.ok) {
      e.meta = { name: d.name, overlay: d.overlay, inputs: d.inputs };
      e.def = this.makeDef(e, e.meta);
      e.state = 'ready';
    } else {
      e.state = 'error';
      e.error = d.error;
      e.line = d.line;
    }
    this.notify();
  }

  private makeDef(e: Entry, meta: ScriptMeta): IndicatorDef {
    const label = e.script.name || meta.name;
    return {
      id: CUSTOM_PREFIX + e.script.id,
      name: label,
      shortName: label.length > 18 ? label.slice(0, 17) + '…' : label,
      group: 'Custom',
      overlay: meta.overlay,
      inputs: meta.inputs,
      description: 'Your script',
      compute: (c, inputs) => this.compute(e, c, inputs),
    };
  }

  // ---------------------------------------------------------------------------------------------------------- compute

  private compute(e: Entry, c: CandleArrays, inputs: InputValues): IndicatorResult {
    if (c.length === 0 || this.disposed) return { plots: [] };
    const now = this.now();
    const ij = JSON.stringify(inputs);
    const snap = snapshotOf(c);

    let exact: Run | undefined;
    let aligned: IndicatorResult | null = null;
    let base: Run | undefined;
    for (const r of e.runs) {
      if (r.inputsJson !== ij || !r.res || !r.at) continue;
      if (r.at.sig === snap.sig) {
        exact = r;
        break;
      }
      if (!base) {
        const a = alignResult(r.res, r.at, c);
        if (a) {
          base = r;
          aligned = a;
        }
      }
    }
    if (exact) {
      exact.used = now;
      return exact.res!;
    }
    const sid = `${c.t[0]}|${c.c[0]}|${c.intervalSec}`;
    // a run without a finished result yet (first load, or failing) is found again by its series id, so a failing script is remembered
    const run = base ?? e.runs.find((r) => r.inputsJson === ij && r.sid === sid) ?? this.newRun(e, ij, sid);
    run.sid = sid;
    run.used = now;
    this.request(e, run, c, inputs, snap);
    if (run.error && run.blockedUntil > now) return { plots: [] }; // failing: never show stale values next to an error
    return aligned ?? { plots: [] };
  }

  private newRun(e: Entry, inputsJson: string, sid: string): Run {
    const run: Run = { inputsJson, sid, res: null, at: null, want: null, inflight: false, inflightSig: '', lastStart: 0, timer: null, blockedUntil: 0, error: null, used: this.now() };
    if (e.runs.length >= MAX_RUNS_PER_SCRIPT) {
      const idle = e.runs.filter((r) => !r.inflight).sort((a, b) => a.used - b.used)[0];
      if (idle) {
        if (idle.timer) clearTimeout(idle.timer);
        e.runs.splice(e.runs.indexOf(idle), 1);
      }
    }
    e.runs.push(run);
    return run;
  }

  private request(e: Entry, run: Run, c: CandleArrays, inputs: InputValues, snap: Snapshot): void {
    if (run.inflight && run.inflightSig === snap.sig) return;
    if (run.want && run.want.snap.sig === snap.sig) return;
    if (run.at && run.at.sig === snap.sig && !run.error) return;
    run.want = { candles: c, inputs, snap };
    if (run.blockedUntil > this.now()) return;
    this.pump(e, run);
  }

  private pump(e: Entry, run: Run): void {
    if (this.disposed || run.inflight || !run.want) return;
    const wait = this.minGap - (this.now() - run.lastStart);
    if (wait > 0) {
      if (!run.timer)
        run.timer = setTimeout(() => {
          run.timer = null;
          this.pump(e, run);
        }, wait);
      return;
    }
    const job = run.want;
    run.want = null;
    run.inflight = true;
    run.inflightSig = job.snap.sig;
    run.lastStart = this.now();
    const gen = e.generation;
    const done = (r: { ok: true; result: IndicatorResult } | { ok: false; error: string; line?: number }): void => {
      run.inflight = false;
      run.inflightSig = '';
      if (this.disposed || gen !== e.generation || this.entries.get(e.script.id) !== e) return;
      if (r.ok) {
        run.res = r.result;
        run.at = job.snap;
        run.error = null;
        run.errorLine = undefined;
      } else {
        run.error = r.error;
        run.errorLine = r.line;
        run.blockedUntil = this.now() + this.blockMs;
        run.want = null;
      }
      this.notify();
      if (run.want) this.pump(e, run);
    };
    this.sandbox.run(e.script.code, job.candles, job.inputs).then(done, (err) => done({ ok: false, error: err instanceof Error ? err.message : String(err) }));
  }

  private notify(): void {
    if (this.notifyQueued || this.disposed) return;
    this.notifyQueued = true;
    queueMicrotask(() => {
      this.notifyQueued = false;
      for (const cb of [...this.listeners]) {
        try {
          cb();
        } catch {
          /* a listener must not break the engine */
        }
      }
    });
  }
}
