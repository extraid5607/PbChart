// Minimal structured logging + secret redaction. Rule: tokens, PINs, TOTP secrets and cookies never reach the log.
// Ticks are never logged. Every error text that might contain broker/upstream content goes through `safeText`.

const secrets = new Set<string>();

/** Register a secret value (token, PIN, API key…) so `safeText` masks it wherever it shows up. Values < 4 chars are ignored. */
export function registerSecret(value: string | undefined | null): void {
  if (!value || value.length < 4) return;
  // re-registering moves it to the newest position; the set is capped so a busy hub (every visitor login adds a few) cannot grow it
  // without bound or make every log line scan thousands of old values. The oldest belong to logins that ended long ago.
  secrets.delete(value);
  secrets.add(value);
  if (secrets.size > MAX_SECRETS) {
    const oldest = secrets.values().next().value;
    if (oldest !== undefined) secrets.delete(oldest);
  }
}

const MAX_SECRETS = 2000;

export function unregisterSecret(value: string | undefined | null): void {
  if (value) secrets.delete(value);
}

const JWT_RE = /eyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]*/g;
const BEARER_RE = /\bBearer\s+[A-Za-z0-9._~+/=-]+/gi;
// key=value / "key":"value" / key: value, for sensitive keys
const KV_RE =
  /(\b(?:auth_?token|feed_?token|refresh_?token|jwt(?:token)?|access_?token|password|passwd|pin|totp|secret|api_?key|x-private-?key|x-feed-token|x-api-key|authorization|cookie)["']?\s*[:=]\s*["']?)([^"'\s,;&}]+)/gi;

/** Redact secrets from arbitrary text and clamp its length. Safe to call on error messages from the network. */
export function safeText(input: unknown, max = 300): string {
  let s: string;
  if (input instanceof Error) s = `${input.name}: ${input.message}`;
  else if (typeof input === 'string') s = input;
  else {
    try {
      s = JSON.stringify(input) ?? String(input);
    } catch {
      s = String(input);
    }
  }
  for (const sec of secrets) {
    if (s.includes(sec)) s = s.split(sec).join('[redacted]');
  }
  s = s.replace(JWT_RE, '[redacted-jwt]').replace(BEARER_RE, 'Bearer [redacted]').replace(KV_RE, '$1[redacted]');
  // strip query strings from URLs (callback URLs carry tokens)
  s = s.replace(/(https?:\/\/[^\s?"']+)\?[^\s"']*/g, '$1?[redacted]');
  s = s.replace(/[\u0000-\u001f\u007f]+/g, ' ');
  return s.length > max ? s.slice(0, max) + '…' : s;
}

export type LogFields = Record<string, string | number | boolean | undefined>;

export interface Logger {
  info(msg: string, fields?: LogFields): void;
  warn(msg: string, fields?: LogFields): void;
  error(msg: string, fields?: LogFields): void;
}

/** One log line, with every value redacted. Exported so tests can capture exactly what would be printed. */
export function formatLogLine(msg: string, fields?: LogFields): string {
  let out = `[hub] ${safeText(msg, 500)}`;
  if (fields) {
    for (const [k, v] of Object.entries(fields)) {
      if (v === undefined) continue;
      out += ` ${k}=${typeof v === 'string' ? safeText(v, 200) : String(v)}`;
    }
  }
  return out;
}

export const consoleLogger: Logger = {
  info: (m, f) => console.log(formatLogLine(m, f)),
  warn: (m, f) => console.warn(formatLogLine(m, f)),
  error: (m, f) => console.error(formatLogLine(m, f)),
};

export const silentLogger: Logger = { info() {}, warn() {}, error() {} };
