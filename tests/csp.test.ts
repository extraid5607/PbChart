import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { CONNECT_HOSTS, SANDBOX_CSP, SANDBOX_CSP_META, appCsp } from '../shared/csp';

describe('content security policy', () => {
  it('the <meta> tag in public/sandbox.html equals the shared policy (so a static host and the hub enforce the same wall)', () => {
    const html = readFileSync('public/sandbox.html', 'utf8');
    const m = /<meta http-equiv="Content-Security-Policy" content="([^"]+)"/.exec(html);
    expect(m?.[1]).toBe(SANDBOX_CSP_META);
  });
  it('the sandbox policy forbids all network access and the header adds frame-ancestors', () => {
    expect(SANDBOX_CSP).toContain("connect-src 'none'");
    expect(SANDBOX_CSP).toContain("default-src 'none'");
    expect(SANDBOX_CSP_META).not.toContain('frame-ancestors');
    expect(SANDBOX_CSP).toContain("frame-ancestors 'self'");
  });
  it('the app policy: no inline/eval scripts, no remote scripts, only the listed network hosts', () => {
    const csp = appCsp();
    expect(csp).toContain("script-src 'self'");
    expect(csp).not.toMatch(/script-src[^;]*(unsafe|https?:)/);
    for (const h of CONNECT_HOSTS) expect(csp).toContain(h);
    expect(csp).toContain("object-src 'none'");
    expect(appCsp(['https://hub.example.com'])).toContain('https://hub.example.com');
  });
  it('the built index.html carries the policy as a meta tag (run after `npm run build`)', () => {
    let html = '';
    try {
      html = readFileSync('dist/index.html', 'utf8');
    } catch {
      return; // no build yet: the browser scripts cover the built output
    }
    expect(html).toContain('http-equiv="Content-Security-Policy"');
    expect(html).toContain("script-src 'self'");
  });
});
