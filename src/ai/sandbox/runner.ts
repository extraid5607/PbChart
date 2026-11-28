// Pure script runner shared by the sandbox worker and the unit tests: evaluates an indicator script, validates what it returns and
// turns every failure into a short, user-readable {ok:false} reply. It touches no globals (the worker shadows those separately in
// workerEntry.ts), so it can be tested in Node.

import { sanitizeInputs } from '../../indicators/inputs';
import { ta } from '../../indicators/ta';
import type { CandleArrays } from '../../indicators/types';
import { ScriptError, errorLine, sanitizeDefinition, sanitizeResult, type Definition } from './sanitize';
import type { FromWorker, ToWorker } from './types';

interface Loaded {
  def: Definition;
  compute: (arg: { candles: CandleArrays; inputs: Record<string, unknown>; ta: typeof ta }) => unknown;
}

function message(e: unknown): string {
  const m = e instanceof Error ? `${e.name === 'Error' ? '' : e.name + ': '}${e.message}` : String(e);
  return m.length > 240 ? m.slice(0, 240) + '…' : m;
}

function load(source: string, blocked: readonly string[]): Loaded {
  const registered: unknown[] = [];
  const indicator = (d: unknown): void => {
    registered.push(d);
  };
  let fn: (...a: unknown[]) => unknown;
  try {
    // "use strict" on the same line keeps the user's line numbers intact (the Function header is 2 lines); strict mode also makes
    // `this` undefined in the script.
    fn = new Function('indicator', 'ta', ...blocked, '"use strict";' + source) as (...a: unknown[]) => unknown;
  } catch (e) {
    throw new ScriptError(`Syntax error: ${message(e)}`);
  }
  try {
    fn.call(undefined, indicator, ta, ...blocked.map(() => undefined));
  } catch (e) {
    if (e instanceof ScriptError) throw e;
    throw new ScriptError(message(e), errorLine(e));
  }
  if (registered.length === 0) throw new ScriptError('The script must call indicator({ name, overlay, inputs, compute }) exactly once (it was never called).');
  if (registered.length > 1) throw new ScriptError(`indicator() must be called exactly once (it was called ${registered.length} times).`);
  const def = sanitizeDefinition(registered[0]);
  const compute = (registered[0] as { compute: Loaded['compute'] }).compute;
  return { def, compute };
}

function candlesOk(c: unknown): c is CandleArrays {
  const x = c as Partial<CandleArrays> | null;
  return !!x && Number.isInteger(x.length) && [x.t, x.o, x.h, x.l, x.c, x.v].every((a) => a instanceof Float64Array && a.length === x.length);
}

/** `blocked` = global names to shadow with `undefined` inside the script's function scope */
export function handle(msg: ToWorker, blocked: readonly string[] = []): FromWorker {
  try {
    const loaded = load(msg.source, blocked);
    if (msg.type === 'describe') return { type: 'describe', id: msg.id, ok: true, name: loaded.def.name, overlay: loaded.def.overlay, inputs: loaded.def.inputs };
    if (!candlesOk(msg.candles)) throw new ScriptError('internal error: malformed candle data');
    const inputs = sanitizeInputs(loaded.def.inputs, msg.inputs as Record<string, unknown>);
    let out: unknown;
    try {
      out = loaded.compute({ candles: msg.candles, inputs, ta });
    } catch (e) {
      if (e instanceof ScriptError) throw e;
      throw new ScriptError(message(e), errorLine(e));
    }
    if (out && typeof (out as { then?: unknown }).then === 'function') throw new ScriptError('compute() must return its result directly — it cannot be async or return a Promise.');
    return { type: 'run', id: msg.id, ok: true, result: sanitizeResult(out, msg.candles.length, loaded.def.overlay) };
  } catch (e) {
    const err = e instanceof ScriptError ? e : new ScriptError(message(e));
    return { type: msg.type, id: msg.id, ok: false, error: err.message, line: err.line } as FromWorker;
  }
}
