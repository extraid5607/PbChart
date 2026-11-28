import { describe, expect, it } from 'vitest';
import { ConfigError, loadConfig } from './config';

const OWNER = { ANGEL_API_KEY: 'k', ANGEL_CLIENT_CODE: 'A123', ANGEL_PIN: '1234', ANGEL_TOTP_SECRET: 'JBSWY3DPEHPK3PXP' };

describe('loadConfig mode selection', () => {
  it('none when nothing is configured', () => {
    const c = loadConfig({});
    expect(c.mode).toBe('none');
    expect(c.port).toBe(8787);
    expect(c.angel.baseUrl).toBe('https://apiconnect.angelone.in');
    expect(c.angel.wsUrl).toBe('wss://smartapisocket.angelone.in/smart-stream');
    expect(c.subLimit).toBe(900);
    expect(c.rps).toBe(2);
    expect(c.burst).toBe(3);
    expect(c.maxDays['1m']).toBe(30);
  });
  it('owner when all four vars are present', () => {
    const c = loadConfig({ ...OWNER });
    expect(c.mode).toBe('owner');
    expect(c.owner?.clientCode).toBe('A123');
    expect(c.sharedFeedCode).toBeUndefined();
  });
  it('partial owner vars do not select owner mode and produce a warning naming only the missing variables', () => {
    const c = loadConfig({ ANGEL_API_KEY: 'k', ANGEL_PIN: 'secretpin' });
    expect(c.mode).toBe('none');
    const w = c.warnings.join(' ');
    expect(w).toContain('ANGEL_CLIENT_CODE');
    expect(w).not.toContain('secretpin');
  });
  it('user mode needs both publisher key and PUBLIC_BASE_URL', () => {
    expect(loadConfig({ ANGEL_PUBLISHER_API_KEY: 'p' }).mode).toBe('none');
    expect(loadConfig({ PUBLIC_BASE_URL: 'https://hub.example.com' }).mode).toBe('none');
    const c = loadConfig({ ANGEL_PUBLISHER_API_KEY: 'p', PUBLIC_BASE_URL: 'https://hub.example.com/x/' });
    expect(c.mode).toBe('user');
    expect(c.publicBaseUrl).toBe('https://hub.example.com');
    expect(c.secureCookies).toBe(true);
  });
  it('owner wins over user', () => {
    const c = loadConfig({ ...OWNER, ANGEL_PUBLISHER_API_KEY: 'p', PUBLIC_BASE_URL: 'http://localhost:8787' });
    expect(c.mode).toBe('owner');
    expect(c.secureCookies).toBe(false);
  });
});

describe('loadConfig validation', () => {
  it('rejects a non-base32 TOTP secret without echoing it', () => {
    try {
      loadConfig({ ...OWNER, ANGEL_TOTP_SECRET: 'not*base32!' });
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(ConfigError);
      expect((e as Error).message).not.toContain('not*base32');
    }
  });
  it('SHARED_FEED_CODE only applies to owner mode', () => {
    expect(loadConfig({ ...OWNER, SHARED_FEED_CODE: 'a-long-feed-code' }).sharedFeedCode).toBe('a-long-feed-code');
    const c = loadConfig({ SHARED_FEED_CODE: 'a-long-feed-code' });
    expect(c.sharedFeedCode).toBeUndefined();
    expect(c.warnings.some((w) => w.includes('SHARED_FEED_CODE'))).toBe(true);
  });
  it('ALLOWED_ORIGINS are normalised and "*" is refused', () => {
    expect(loadConfig({ ALLOWED_ORIGINS: 'https://a.example.com/path, http://localhost:5173' }).allowedOrigins).toEqual(['https://a.example.com', 'http://localhost:5173']);
    expect(() => loadConfig({ ALLOWED_ORIGINS: '*' })).toThrow(ConfigError);
    expect(() => loadConfig({ ALLOWED_ORIGINS: 'not a url' })).toThrow(ConfigError);
  });
  it('TRUST_PROXY', () => {
    expect(loadConfig({}).trustProxy).toBe(0);
    expect(loadConfig({ TRUST_PROXY: 'true' }).trustProxy).toBe(1);
    expect(loadConfig({ TRUST_PROXY: '2' }).trustProxy).toBe(2);
    expect(loadConfig({ TRUST_PROXY: 'false' }).trustProxy).toBe(0);
    expect(() => loadConfig({ TRUST_PROXY: 'maybe' })).toThrow(ConfigError);
  });
  it('numeric env', () => {
    const c = loadConfig({ PORT: '9000', ANGEL_RPS: '1.5', ANGEL_BURST: '5', ANGEL_SUB_LIMIT: '100' });
    expect([c.port, c.rps, c.burst, c.subLimit]).toEqual([9000, 1.5, 5, 100]);
    expect(() => loadConfig({ PORT: '99999' })).toThrow(ConfigError);
    expect(() => loadConfig({ ANGEL_RPS: '0' })).toThrow(ConfigError);
  });
  it('ANGEL_MAX_DAYS_JSON merges over the defaults and validates', () => {
    const c = loadConfig({ ANGEL_MAX_DAYS_JSON: '{"1m":15,"5m":50}' });
    expect(c.maxDays['1m']).toBe(15);
    expect(c.maxDays['5m']).toBe(50);
    expect(c.maxDays['15m']).toBe(200);
    expect(() => loadConfig({ ANGEL_MAX_DAYS_JSON: '{"7m":5}' })).toThrow(ConfigError);
    expect(() => loadConfig({ ANGEL_MAX_DAYS_JSON: '{"1m":0}' })).toThrow(Error);
    expect(() => loadConfig({ ANGEL_MAX_DAYS_JSON: '[1]' })).toThrow(Error);
  });
  it('flags a non-Angel base URL that is not marked as mock', () => {
    expect(loadConfig({ ANGEL_BASE_URL: 'http://127.0.0.1:9' }).warnings.some((w) => w.includes('SIMULATED'))).toBe(true);
    const c = loadConfig({ ANGEL_BASE_URL: 'http://127.0.0.1:9', ANGEL_MOCK: '1' });
    expect(c.mock).toBe(true);
    expect(c.warnings.some((w) => w.includes('SIMULATED'))).toBe(false);
  });
  it('overrides deep-merge nested objects', () => {
    const c = loadConfig({}, { timing: { unsubDebounceMs: 50 }, limits: { unlockPerMin: 3 }, port: 0 });
    expect(c.timing.unsubDebounceMs).toBe(50);
    expect(c.timing.upstreamPingMs).toBe(10000);
    expect(c.limits.unlockPerMin).toBe(3);
    expect(c.port).toBe(0);
  });
});
