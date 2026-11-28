// Page used by scripts/test-sandbox.mjs (bundled with esbuild): exposes the real IndicatorSandbox host to the test driver.
import { IndicatorSandbox } from '../src/ai/sandbox/host';

const w = window as unknown as Record<string, unknown>;
const mkSandbox = (page: string, worker: string) => new IndicatorSandbox({ pageUrl: page, workerSource: () => fetch(worker).then((r) => r.text()) });
/** the real thing, and three variants used to find out WHICH wall stops an attack (see scripts/test-sandbox.mjs) */
const boxes: Record<string, IndicatorSandbox> = {
  full: mkSandbox('/sandbox.html', '/worker.js'), // CSP + shadowed globals (what ships)
  cspOnly: mkSandbox('/sandbox.html', '/worker-raw.js'), // CSP, nothing removed from the worker's globals
  shadowOnly: mkSandbox('/sandbox-nocsp.html', '/worker.js'), // no CSP, globals shadowed
  metaOnly: mkSandbox('/sandbox-meta-only.html', '/worker-raw.js'), // what a plain static host serves: the page's <meta> CSP, no header, nothing shadowed
  none: mkSandbox('/sandbox-nocsp.html', '/worker-raw.js'), // control: neither wall
};
w.sandbox = boxes.full;
const mk = (o: { t: number[]; o: number[]; h: number[]; l: number[]; c: number[]; v: number[] }) => ({
  t: Float64Array.from(o.t), o: Float64Array.from(o.o), h: Float64Array.from(o.h), l: Float64Array.from(o.l), c: Float64Array.from(o.c), v: Float64Array.from(o.v),
  length: o.t.length, intervalSec: 300, tz: 'UTC',
});
w.mkCandles = mk;
/** puppeteer flattens typed arrays and drops NaN, so hand the results over as plain arrays with NaN → null */
function plain(v: unknown): unknown {
  return JSON.parse(JSON.stringify(v, (_k, x) => (ArrayBuffer.isView(x) ? Array.from(x as unknown as ArrayLike<number>) : typeof x === 'number' && !Number.isFinite(x) ? null : x)));
}
w.runPlain = async (src: string, c: Parameters<typeof mk>[0], inputs: Record<string, unknown>, timeout?: number, which = 'full') =>
  plain(await boxes[which].run(src, mk(c), inputs as never, timeout));
w.describePlain = async (src: string, timeout?: number) => plain(await boxes.full.describe(src, timeout));
w.ready = true;
