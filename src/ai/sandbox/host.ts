// Main-thread side of the indicator script sandbox.
//
//   app ──postMessage──▶ <iframe sandbox="allow-scripts" src="sandbox.html"> ──relay──▶ Blob Worker (runs the script)
//
// • The iframe has an opaque origin (no allow-same-origin) and its own CSP (connect-src 'none'): the script cannot use the
//   network, cookies, storage or the app's DOM/JS.
// • A watchdog destroys the whole iframe if a call does not finish in time (kills `while(true){}` too); the next call starts a
//   fresh one. Calls are serialised so a late answer can never be mistaken for the next call's answer.
// • Everything coming back is validated AGAIN here (sanitizeResult): the worker is not trusted.

import type { CandleArrays, InputValues } from '../../indicators/types';
import { sanitizeDefinition, sanitizeResult } from './sanitize';
import { MAX_SOURCE_BYTES, type FromWorker, type SandboxDescribeResult, type SandboxRunResult } from './types';

export interface SandboxOptions {
  /** where the sandbox page lives (default: sandbox.html next to the app) */
  pageUrl?: string;
  /** the bundled worker code (default: the build's virtual module, loaded on first use) */
  workerSource?: string | (() => Promise<string>);
  document?: Document;
}

type Pending = { id: number; resolve: (m: FromWorker | { type: 'fatal'; error: string }) => void };

export class IndicatorSandbox {
  private frame: HTMLIFrameElement | null = null;
  private ready: Promise<void> | null = null;
  private nextId = 1;
  private pending: Pending | null = null;
  private tail: Promise<unknown> = Promise.resolve();
  private disposed = false;
  private readonly onMsg = (e: MessageEvent): void => this.receive(e);
  /** how many times the iframe had to be replaced (timeouts, crashes) — for tests */
  restarts = 0;

  constructor(private readonly opts: SandboxOptions = {}) {}

  describe(source: string, timeoutMs = 1500): Promise<SandboxDescribeResult> {
    const bad = this.checkSource(source);
    if (bad) return Promise.resolve({ ok: false, error: bad });
    return this.enqueue(async (): Promise<SandboxDescribeResult> => {
      const r = await this.call({ type: 'describe', source }, timeoutMs);
      if (r.type !== 'describe') return { ok: false, error: r.type === 'fatal' ? r.error : 'unexpected reply from the sandbox' };
      if (!r.ok) return { ok: false, error: String(r.error).slice(0, 300), line: r.line };
      try {
        // second, independent validation of the definition (the worker is not trusted)
        const d = sanitizeDefinition({ name: r.name, overlay: r.overlay, inputs: r.inputs, compute: () => 0 });
        return { ok: true, name: d.name, overlay: d.overlay, inputs: d.inputs };
      } catch (e) {
        return { ok: false, error: e instanceof Error ? e.message : String(e) };
      }
    });
  }

  run(source: string, candles: CandleArrays, inputs: InputValues, timeoutMs = 2000): Promise<SandboxRunResult> {
    const bad = this.checkSource(source);
    if (bad) return Promise.resolve({ ok: false, error: bad });
    return this.enqueue(async (): Promise<SandboxRunResult> => {
      // copies: the app's own arrays must never be detached or mutated by the script
      const copy: CandleArrays = {
        t: candles.t.slice(), o: candles.o.slice(), h: candles.h.slice(), l: candles.l.slice(), c: candles.c.slice(), v: candles.v.slice(),
        length: candles.length, intervalSec: candles.intervalSec, tz: candles.tz,
      };
      const r = await this.call({ type: 'run', source, candles: copy, inputs }, timeoutMs);
      if (r.type !== 'run') return { ok: false, error: r.type === 'fatal' ? r.error : 'unexpected reply from the sandbox' };
      if (!r.ok) return { ok: false, error: String(r.error).slice(0, 300), line: r.line };
      try {
        return { ok: true, result: sanitizeResult(r.result, candles.length, true) };
      } catch (e) {
        return { ok: false, error: e instanceof Error ? e.message : String(e) };
      }
    });
  }

  dispose(): void {
    this.disposed = true;
    this.destroyFrame();
  }

  // ---------------------------------------------------------------- internals

  private checkSource(source: unknown): string | null {
    if (typeof source !== 'string') return 'Script is empty.';
    if (source.trim() === '') return 'Script is empty.';
    if (new TextEncoder().encode(source).length > MAX_SOURCE_BYTES) return `Script is too long (limit ${MAX_SOURCE_BYTES / 1024} KB).`;
    return null;
  }

  private enqueue<T>(job: () => Promise<T>): Promise<T> {
    const next = this.tail.then(job, job);
    this.tail = next.catch(() => undefined);
    return next;
  }

  private doc(): Document {
    return this.opts.document ?? document;
  }

  private async workerSource(): Promise<string> {
    const w = this.opts.workerSource;
    if (typeof w === 'string') return w;
    if (typeof w === 'function') return w();
    return (await import('virtual:sandbox-worker-source')).default;
  }

  private ensureFrame(): Promise<void> {
    if (this.disposed) return Promise.reject(new Error('sandbox disposed'));
    if (this.ready) return this.ready;
    const doc = this.doc();
    const frame = doc.createElement('iframe');
    frame.setAttribute('sandbox', 'allow-scripts'); // NO allow-same-origin: opaque origin
    frame.setAttribute('aria-hidden', 'true');
    frame.tabIndex = -1;
    frame.style.cssText = 'position:fixed;width:0;height:0;border:0;opacity:0;pointer-events:none;left:-9999px;top:0';
    this.frame = frame;
    const base = (import.meta as { env?: { BASE_URL?: string } }).env?.BASE_URL ?? '/';
    frame.src = this.opts.pageUrl ?? `${base}sandbox.html`;
    const ready = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending = null;
        reject(new Error('The script sandbox did not start (is sandbox.html being served?).'));
      }, 5000);
      this.pending = {
        id: 0,
        resolve: (m) => {
          clearTimeout(timer);
          if (m.type === 'fatal') reject(new Error(m.error));
          else resolve();
        },
      };
    });
    this.ready = ready;
    ready.catch(() => {
      if (this.ready === ready) this.destroyFrame();
    });
    globalThis.addEventListener('message', this.onMsg);
    doc.body.appendChild(frame);
    // handshake: the page says 'hello' → we send the worker source → the page says 'ready'
    return ready;
  }

  private receive(e: MessageEvent): void {
    const f = this.frame;
    if (!f || e.source !== f.contentWindow) return; // only our own iframe
    const m = e.data as { type?: string; id?: number; error?: string } | null;
    if (!m || typeof m !== 'object') return;
    if (m.type === 'hello') {
      void this.workerSource()
        .then((src) => f.contentWindow?.postMessage({ type: 'init', source: src }, '*'))
        .catch((err) => this.pending?.resolve({ type: 'fatal', error: String(err) }));
      return;
    }
    const p = this.pending;
    if (!p) return;
    if (m.type === 'ready' && p.id === 0) {
      this.pending = null;
      p.resolve({ type: 'ready' } as never);
      return;
    }
    if (m.type === 'fatal') {
      this.pending = null;
      p.resolve({ type: 'fatal', error: String(m.error ?? 'sandbox error') });
      return;
    }
    if ((m.type === 'describe' || m.type === 'run') && m.id === p.id) {
      this.pending = null;
      p.resolve(m as FromWorker);
    }
  }

  private destroyFrame(): void {
    globalThis.removeEventListener('message', this.onMsg);
    this.frame?.remove();
    this.frame = null;
    this.ready = null;
    this.pending = null;
  }

  private async call(msg: { type: 'describe'; source: string } | { type: 'run'; source: string; candles: CandleArrays; inputs: InputValues }, timeoutMs: number): Promise<FromWorker | { type: 'fatal'; error: string }> {
    try {
      await this.ensureFrame();
    } catch (e) {
      return { type: 'fatal', error: e instanceof Error ? e.message : String(e) };
    }
    const frame = this.frame;
    if (!frame?.contentWindow) return { type: 'fatal', error: 'The script sandbox is not available.' };
    const id = this.nextId++;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        // the script is stuck (or crashed the worker): throw the whole iframe away; the next call builds a fresh one
        this.restarts++;
        this.destroyFrame();
        resolve({ type: 'fatal', error: `Script exceeded ${timeoutMs / 1000} s and was stopped (infinite loop or too slow?).` });
      }, timeoutMs);
      this.pending = {
        id,
        resolve: (m) => {
          clearTimeout(timer);
          if (m.type === 'fatal') {
            this.restarts++;
            this.destroyFrame();
          }
          resolve(m);
        },
      };
      try {
        frame.contentWindow!.postMessage({ ...msg, id }, '*');
      } catch (e) {
        clearTimeout(timer);
        this.pending = null;
        resolve({ type: 'fatal', error: e instanceof Error ? e.message : String(e) });
      }
    });
  }
}

