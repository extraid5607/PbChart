// Content-Security-Policy building blocks shared by the hub (server/http.ts, as a header), the build (vite.config.ts, as a <meta> tag
// in index.html so plain static hosts are protected too) and the tests. One list, so they cannot drift apart.

/** Hosts the browser client talks to directly: crypto feeds, and the user's own AI provider (AI studio, bring-your-own-key). */
export const CONNECT_HOSTS = [
  'https://api.binance.com',
  'https://data-api.binance.vision',
  'wss://stream.binance.com:9443',
  'wss://data-stream.binance.vision',
  'https://api.anthropic.com',
  'https://generativelanguage.googleapis.com',
  'https://api.openai.com',
] as const;

/** the app's policy (without frame-ancestors, which browsers ignore in a <meta> tag) */
export function appCsp(extraConnect: readonly string[] = []): string {
  return [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline'", // Preact sets inline style attributes
    "img-src 'self' data: blob:",
    "media-src 'self' data: blob:",
    "font-src 'self' data:",
    `connect-src 'self' ${[...CONNECT_HOSTS, ...extraConnect].join(' ')}`,
    "worker-src 'self' blob:",
    "frame-src 'self' blob:",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
  ].join('; ');
}

/**
 * Policy of public/sandbox.html, the page that runs user/AI-written indicator code: no network at all, only what it needs to start a
 * Blob worker. The same text (minus frame-ancestors) is in that page's own <meta> tag — tests/csp.test.ts keeps them equal.
 */
export const SANDBOX_CSP_META =
  "default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval'; worker-src blob:; connect-src 'none'; img-src 'none'; style-src 'none'; font-src 'none'; media-src 'none'; object-src 'none'; form-action 'none'; base-uri 'none'";
/** as an HTTP header (frame-ancestors only works there) */
export const SANDBOX_CSP = `${SANDBOX_CSP_META}; frame-ancestors 'self'`;
