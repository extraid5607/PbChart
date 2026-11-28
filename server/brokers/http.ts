// One small HTTP helper for every broker adapter: timeouts, one error type, secret-free messages. Adapters never put a token or
// a URL with credentials into an error message — only the short `what` label and the broker's own (redacted) explanation.

import { safeText } from '../util/log';
import { BrokerError, kindFromStatus } from './errors';

export interface CallOptions {
  method?: 'GET' | 'POST';
  headers?: Record<string, string>;
  /** JSON body */
  json?: unknown;
  /** raw body (e.g. form data); ignored when `json` is set */
  body?: string;
  timeoutMs: number;
  /** short, secret-free name used in error messages, e.g. "Upstox candles" */
  what: string;
}

/** The first human-readable message found in the usual error envelopes ({errors:[{message}]}, {message}, {error}, {emsg} …). */
export function detailOf(j: unknown): string {
  if (!j || typeof j !== 'object') return '';
  const o = j as Record<string, unknown>;
  const errs = o.errors;
  if (Array.isArray(errs) && errs[0] && typeof errs[0] === 'object') {
    const m = (errs[0] as Record<string, unknown>).message;
    if (typeof m === 'string') return m;
  }
  for (const k of ['message', 'emsg', 'errMsg', 'error_description', 'error', 'Error']) {
    const v = o[k];
    if (typeof v === 'string') return v;
    if (v && typeof v === 'object') {
      const e = v as Record<string, unknown>;
      if (typeof e.displayMessage === 'string' && e.displayMessage) return e.displayMessage; // Groww's {error:{code,message,displayMessage}}
      if (typeof e.message === 'string') return e.message;
    }
  }
  return '';
}

async function send(f: typeof fetch, url: string, o: CallOptions): Promise<Response> {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), o.timeoutMs);
  try {
    return await f(url, {
      method: o.method ?? (o.json !== undefined || o.body !== undefined ? 'POST' : 'GET'),
      headers: { ...(o.json !== undefined ? { 'Content-Type': 'application/json' } : {}), ...o.headers },
      body: o.json !== undefined ? JSON.stringify(o.json) : o.body,
      signal: ctl.signal,
    });
  } catch (e) {
    // never include the URL or the error text of a failed fetch: both can echo query strings
    const aborted = (e as { name?: string } | undefined)?.name === 'AbortError';
    throw new BrokerError(`${o.what}: ${aborted ? 'timed out' : 'could not connect'}`, 'network');
  } finally {
    clearTimeout(timer);
  }
}

/** GET/POST and parse JSON. Non-2xx → BrokerError with a kind derived from the status. */
export async function callJson(f: typeof fetch, url: string, o: CallOptions): Promise<unknown> {
  const res = await send(f, url, o);
  let raw = '';
  let json: unknown;
  try {
    raw = await res.text();
    json = raw ? JSON.parse(raw) : undefined;
  } catch {
    json = undefined;
  }
  if (res.ok) {
    if (json === undefined) throw new BrokerError(`${o.what}: unreadable response`, 'server', res.status);
    return json;
  }
  const detail = safeText(detailOf(json) || (raw && !raw.trimStart().startsWith('<') && raw.length < 200 ? raw : ''), 160);
  throw new BrokerError(`${o.what} failed (HTTP ${res.status})${detail ? `: ${detail}` : ''}`, kindFromStatus(res.status), res.status);
}

/** Download a (possibly large) file as bytes, with a size cap. */
export async function fetchBytes(f: typeof fetch, url: string, o: { timeoutMs: number; what: string; maxBytes: number }): Promise<Buffer> {
  const res = await send(f, url, { method: 'GET', timeoutMs: o.timeoutMs, what: o.what });
  if (!res.ok) throw new BrokerError(`${o.what} failed (HTTP ${res.status})`, kindFromStatus(res.status), res.status);
  const len = Number(res.headers.get('content-length') ?? 0);
  if (len > o.maxBytes) throw new BrokerError(`${o.what}: file too large`, 'server');
  let buf: Buffer;
  try {
    buf = Buffer.from(await res.arrayBuffer());
  } catch {
    throw new BrokerError(`${o.what}: download interrupted`, 'network');
  }
  if (buf.length > o.maxBytes) throw new BrokerError(`${o.what}: file too large`, 'server');
  return buf;
}
