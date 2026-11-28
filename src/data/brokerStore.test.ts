import { describe, expect, it } from 'vitest';
import { MemoryStorage } from '../ai/store';
import { BROKERS_KEY, BrokerVault, NeedsPassphrase, WrongPassphrase } from './brokerStore';

const FIELDS = { apiKey: 'KEY-123456789012345678', mobile: '9876543210', ucc: 'ABC12', mpin: '1234', totp: 'JBSWY3DPEHPK3PXP' };

function vault(storage = new MemoryStorage(), now = () => 1_000) {
  return { storage, v: new BrokerVault({ storage, now, iterations: 1000 }) };
}

describe('BrokerVault — plain', () => {
  it('remembers details across visits and reports the broker as the last used', async () => {
    const { storage, v } = vault();
    expect(await v.open('kotak')).toBeNull();
    expect(await v.save('kotak', FIELDS)).toBe(true);
    const again = new BrokerVault({ storage, iterations: 1000 }); // a later page visit
    expect(await again.open('kotak')).toEqual(FIELDS);
    expect(again.last()).toBe('kotak');
    expect(again.summary()).toEqual([{ broker: 'kotak', savedAt: 1_000, encrypted: false }]);
    expect(again.isReadable('kotak')).toBe(true);
  });

  it('keeps each broker separately and forgets one or all', async () => {
    const { v } = vault();
    await v.save('kotak', FIELDS);
    await v.save('upstox', { token: 'T'.repeat(30) });
    expect(v.summary().map((s) => s.broker).sort()).toEqual(['kotak', 'upstox']);
    expect(v.last()).toBe('upstox');
    v.forget('upstox');
    expect(v.has('upstox')).toBe(false);
    expect(v.last()).toBeUndefined();
    expect(await v.open('kotak')).toEqual(FIELDS);
    v.forgetAll();
    expect(v.summary()).toEqual([]);
  });

  it('forgetting removes the stored text itself, not just a flag', async () => {
    const { storage, v } = vault();
    await v.save('kotak', FIELDS);
    expect(storage.getItem(BROKERS_KEY)).toContain('ABC12');
    v.forget('kotak');
    expect(storage.getItem(BROKERS_KEY)).toBeNull();
  });

  it('tracks a refused login so nothing retries it automatically, until it is cleared or re-saved', async () => {
    const { v } = vault();
    await v.save('kotak', FIELDS);
    v.markRejected('kotak');
    expect(v.summary()[0].rejectedAt).toBe(1_000);
    v.clearRejected('kotak');
    expect(v.summary()[0].rejectedAt).toBeUndefined();
    v.markRejected('kotak');
    await v.save('kotak', FIELDS); // saving new details starts fresh
    expect(v.summary()[0].rejectedAt).toBeUndefined();
  });

  it('notifies listeners', async () => {
    const { v } = vault();
    let n = 0;
    const off = v.onChange(() => n++);
    await v.save('kotak', FIELDS);
    v.forget('kotak');
    off();
    v.forgetAll();
    expect(n).toBe(2);
  });
});

describe('BrokerVault — passphrase', () => {
  it('stores nothing readable: no field value or key name appears in storage', async () => {
    const { storage, v } = vault();
    await v.save('kotak', FIELDS, 'correct horse battery');
    const raw = storage.getItem(BROKERS_KEY)!;
    for (const s of [...Object.values(FIELDS), 'mpin', 'apiKey', 'correct horse']) expect(raw).not.toContain(s);
    expect(v.isEncrypted('kotak')).toBe(true);
  });

  it('opens with the right passphrase in a later visit, and not without or with a wrong one', async () => {
    const { storage, v } = vault();
    await v.save('kotak', FIELDS, 'correct horse battery');
    expect(v.isReadable('kotak')).toBe(true); // this visit: already unlocked
    const later = new BrokerVault({ storage, iterations: 1000 });
    expect(later.isReadable('kotak')).toBe(false);
    await expect(later.open('kotak')).rejects.toBeInstanceOf(NeedsPassphrase);
    await expect(later.open('kotak', 'wrong passphrase')).rejects.toBeInstanceOf(WrongPassphrase);
    expect(await later.open('kotak', 'correct horse battery')).toEqual(FIELDS);
    expect(later.isReadable('kotak')).toBe(true);
    expect(await later.open('kotak')).toEqual(FIELDS); // unlocked for the rest of the visit
  });

  it('a sealed blob cannot be moved under another broker\'s name', async () => {
    const { storage, v } = vault();
    await v.save('kotak', FIELDS, 'correct horse battery');
    const f = JSON.parse(storage.getItem(BROKERS_KEY)!);
    f.items.groww = f.items.kotak;
    storage.setItem(BROKERS_KEY, JSON.stringify(f));
    const later = new BrokerVault({ storage, iterations: 1000 });
    await expect(later.open('groww', 'correct horse battery')).rejects.toBeInstanceOf(WrongPassphrase);
  });

  it('refuses a short passphrase and never falls back to storing plain text', async () => {
    const { storage, v } = vault();
    await expect(v.save('kotak', FIELDS, 'short')).rejects.toThrow(/at least 8/);
    expect(storage.getItem(BROKERS_KEY)).toBeNull();
  });

  it('a tampered ciphertext is a wrong-passphrase error, not a crash or wrong data', async () => {
    const { storage, v } = vault();
    await v.save('kotak', FIELDS, 'correct horse battery');
    const f = JSON.parse(storage.getItem(BROKERS_KEY)!);
    f.items.kotak.enc.ct = f.items.kotak.enc.ct.slice(0, -4) + 'AAAA';
    storage.setItem(BROKERS_KEY, JSON.stringify(f));
    await expect(new BrokerVault({ storage, iterations: 1000 }).open('kotak', 'correct horse battery')).rejects.toBeInstanceOf(WrongPassphrase);
  });
});

describe('BrokerVault — damaged or hostile storage', () => {
  it('ignores garbage, wrong versions and malformed entries instead of throwing', async () => {
    for (const raw of ['not json', '[]', '{"v":2,"items":{}}', '{"v":1,"items":{"kotak":{"savedAt":"x"}}}', '{"v":1,"items":{"../evil":{"savedAt":1,"plain":{"a":"b"}}}}']) {
      const s = new MemoryStorage();
      s.setItem(BROKERS_KEY, raw);
      const v = new BrokerVault({ storage: s });
      expect(v.summary()).toEqual([]);
      expect(await v.open('kotak')).toBeNull();
    }
  });
  it('drops non-string and oversized values and odd key names from saved fields', async () => {
    const s = new MemoryStorage();
    s.setItem(BROKERS_KEY, JSON.stringify({ v: 1, items: { kotak: { savedAt: 1, plain: { ucc: 'ABC', n: 5, 'bad key': 'x', big: 'y'.repeat(5000), __proto__: 'z' } } } }));
    expect(await new BrokerVault({ storage: s }).open('kotak')).toEqual({ ucc: 'ABC' });
  });
  it('says when the browser would not keep anything', () => {
    expect(new BrokerVault({ storage: new MemoryStorage() }).persistent).toBe(false);
    const real = { getItem: () => null, setItem: () => {}, removeItem: () => {} };
    expect(new BrokerVault({ storage: real }).persistent).toBe(true);
  });
  it('survives storage that throws on write', async () => {
    const v = new BrokerVault({
      storage: { getItem: () => null, setItem: () => { throw new Error('quota'); }, removeItem: () => {} },
      iterations: 1000,
    });
    await expect(v.save('kotak', FIELDS)).resolves.toBe(false); // nothing persisted, and save() says so instead of pretending
    expect(await v.open('kotak')).toBeNull();
  });
});
