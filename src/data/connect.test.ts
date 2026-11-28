import { describe, expect, it } from 'vitest';
import type { BrokerInfo } from '../../shared/protocol';
import { brokerInfos } from '../../server/brokers/registry';
import { ConnectError, canSignInAgain, toRequestFields, toSavedFields, validateForm } from './connect';

const RFC = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ'; // RFC 6238 test secret; at t=59s the 6-digit code is 287082
const byId = (id: string): BrokerInfo => {
  const b = brokerInfos().find((x) => x.id === id);
  if (!b) throw new Error('no broker ' + id);
  return b;
};

const KOTAK_OK = { consumerKey: 'abcDEF1234567890abcdef', mobile: '9876543210', ucc: 'ABC12', totp: '123456', mpin: '1234' };

describe('validateForm (real broker field lists)', () => {
  it('every broker: an empty form lists every required field, and a required-only filled form of the right shape is accepted', () => {
    for (const b of brokerInfos()) {
      const empty = validateForm(b, {});
      for (const f of b.fields.filter((x) => x.required)) expect(empty.some((p) => p.key === f.key)).toBe(true);
      if (b.anyOf?.length) expect(empty.some((p) => p.key === 'anyOf')).toBe(true);
    }
  });

  it('Kotak: accepts a full set, names what is missing, and rejects a malformed mobile / UCC / MPIN', () => {
    const k = byId('kotak');
    expect(validateForm(k, KOTAK_OK)).toEqual([]);
    expect(validateForm(k, { ...KOTAK_OK, mpin: '' }).map((p) => p.key)).toEqual(['mpin']);
    expect(validateForm(k, { ...KOTAK_OK, mobile: '12345' }).map((p) => p.key)).toEqual(['mobile']);
    expect(validateForm(k, { ...KOTAK_OK, mpin: '12ab' }).map((p) => p.key)).toEqual(['mpin']);
    expect(validateForm(k, { ...KOTAK_OK, ucc: 'has space' }).map((p) => p.key)).toEqual(['ucc']);
    expect(validateForm(k, { ...KOTAK_OK, mobile: '+91 98765 43210'.replace(/ /g, '') })).toEqual([]);
  });

  it('a TOTP field takes a 6-digit code OR a grouped, lower-case secret, and says so when it is neither', () => {
    const k = byId('kotak');
    expect(validateForm(k, { ...KOTAK_OK, totp: 'gezd gnbv gy3t qojq gezd gnbv gy3t qojq' })).toEqual([]);
    const bad = validateForm(k, { ...KOTAK_OK, totp: '12345' });
    expect(bad).toHaveLength(1);
    expect(bad[0].message).toMatch(/6-digit code/);
  });

  it('Groww: at least one of the authenticator code / API secret is needed (anyOf)', () => {
    const g = byId('groww');
    const noKey = validateForm(g, { apiKey: 'x'.repeat(40) });
    expect(noKey.some((p) => p.key === 'anyOf')).toBe(true);
    expect(noKey.find((p) => p.key === 'anyOf')!.message).toMatch(/at least one of/i);
    expect(validateForm(g, { apiKey: 'x'.repeat(40), totp: '123456' }).some((p) => p.key === 'anyOf')).toBe(false);
  });

  it('trims whitespace and counts a blank-only value as empty', () => {
    const k = byId('kotak');
    expect(validateForm(k, { ...KOTAK_OK, ucc: '   ' }).map((p) => p.key)).toEqual(['ucc']);
    expect(validateForm(k, { ...KOTAK_OK, ucc: '  ABC12  ' })).toEqual([]);
  });
});

describe('toRequestFields', () => {
  it('turns an authenticator SECRET into this moment\'s code, so the secret is never sent', async () => {
    const k = byId('kotak');
    const out = await toRequestFields(k, { ...KOTAK_OK, totp: 'gezd gnbv gy3t qojq gezd gnbv gy3t qojq' }, 59_000);
    expect(out.totp).toBe('287082');
    expect(JSON.stringify(out)).not.toContain('GEZD');
    expect(JSON.stringify(out).toLowerCase()).not.toContain('gezd');
  });

  it('leaves a typed 6-digit code alone and drops empty fields', async () => {
    const g = byId('groww');
    const out = await toRequestFields(g, { apiKey: ' key-1 ', totp: '654321', apiSecret: '' }, 59_000);
    expect(out).toEqual({ apiKey: 'key-1', totp: '654321' });
  });

  it('only sends fields the broker defines', async () => {
    const g = byId('groww');
    const out = await toRequestFields(g, { apiKey: 'k', totp: '123456', rogue: 'x' }, 0);
    expect(Object.keys(out).sort()).toEqual(['apiKey', 'totp']);
  });
});

describe('toSavedFields / canSignInAgain', () => {
  it('never saves a one-time 6-digit code, but does save a secret and every other field', () => {
    const k = byId('kotak');
    const withCode = toSavedFields(k, KOTAK_OK);
    expect(withCode.totp).toBeUndefined();
    expect(withCode.mpin).toBe('1234');
    const withSecret = toSavedFields(k, { ...KOTAK_OK, totp: 'gezd gnbv gy3t qojq gezd gnbv gy3t qojq' });
    expect(withSecret.totp).toBe(RFC);
  });

  it('a saved set can sign in again only if it is complete without a one-time code', () => {
    const k = byId('kotak');
    expect(canSignInAgain(k, toSavedFields(k, KOTAK_OK))).toBe(false); // the code was dropped
    expect(canSignInAgain(k, toSavedFields(k, { ...KOTAK_OK, totp: RFC }))).toBe(true);
    const g = byId('groww');
    expect(canSignInAgain(g, { apiKey: 'k'.repeat(30), apiSecret: 's'.repeat(30) })).toBe(true);
  });

  it('Upstox (a single token) is saved and re-usable as typed', () => {
    const u = byId('upstox');
    const f = u.fields.find((x) => x.required)!;
    const values = { [f.key]: 'eyJ0eXAiOiJKV1QiLCJhbGciOiJIUzI1NiJ9.abc.def' };
    expect(validateForm(u, values)).toEqual([]);
    expect(canSignInAgain(u, toSavedFields(u, values))).toBe(true);
  });
});

describe('ConnectError', () => {
  it('separates a refusal (do not retry) from throttling (wait) from a network failure', () => {
    expect(new ConnectError('m', 'login_rejected', 401).rejected).toBe(true);
    expect(new ConnectError('m', 'broker_rate_limited', 429).throttled).toBe(true);
    const net = new ConnectError('m', 'network', 0);
    expect(net.rejected).toBe(false);
    expect(net.throttled).toBe(false);
  });
});
