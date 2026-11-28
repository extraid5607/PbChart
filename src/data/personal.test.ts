import { describe, expect, it, vi } from 'vitest';
import type { BrokerInfo, ConnectedInfo, SessionInfo } from '../../shared/protocol';
import { brokerInfos } from '../../server/brokers/registry';
import { BrokerVault, WrongPassphrase } from './brokerStore';
import { ConnectError, FormError } from './connect';
import { AUTO_GAP_MS, AUTO_MAX, PersonalLogin, type PersonalHub } from './personal';
import { MemoryStorage } from '../ai/store';

const RFC = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
const info = (id: string): BrokerInfo => brokerInfos().find((b) => b.id === id)!;
const KOTAK = info('kotak');
const KOTAK_SECRET = { consumerKey: 'abcDEF1234567890abcdef', mobile: '9876543210', ucc: 'ABC12', totp: RFC, mpin: '1234' };
const KOTAK_CODE = { ...KOTAK_SECRET, totp: '123456' };

class FakeHub implements PersonalHub {
  session: SessionInfo | null = { mode: 'none', feed: 'login_required', needsCode: false, marketOpen: true, serverTime: 0, personalLogin: true };
  listeners = new Set<() => void>();
  connects: Array<{ broker: string; fields: Record<string, string> }> = [];
  next: Array<ConnectError | 'ok'> = [];
  disconnects = 0;
  async brokers() {
    return { enabled: true, brokers: brokerInfos() };
  }
  async connect(broker: string, fields: Record<string, string>): Promise<ConnectedInfo> {
    this.connects.push({ broker, fields });
    const r = this.next.shift() ?? 'ok';
    if (r !== 'ok') throw r;
    const c: ConnectedInfo = { broker: broker as ConnectedInfo['broker'], name: broker, label: broker };
    this.session = { ...this.session!, feed: 'ready', connected: c };
    this.emit();
    return c;
  }
  async disconnect() {
    this.disconnects++;
    this.session = { ...this.session!, feed: 'login_required', connected: undefined };
    this.emit();
  }
  onChange(cb: () => void) {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  }
  emit() {
    for (const l of [...this.listeners]) l();
  }
  /** the server forgot us (restart) */
  lose() {
    this.session = { ...this.session!, feed: 'login_required', connected: undefined };
    this.emit();
  }
}

function rig(clockStart = 1_000_000) {
  let t = clockStart;
  const hub = new FakeHub();
  const vault = new BrokerVault({ storage: new MemoryStorageShim(), now: () => t, iterations: 1000, crypto: globalThis.crypto });
  const p = new PersonalLogin(hub, vault, () => t);
  current = p;
  return { hub, vault, p, tick: (ms: number) => (t += ms), now: () => t };
}
// the vault treats a MemoryStorage as "not persistent"; for the logic tests a plain in-memory object that is NOT that class is used
class MemoryStorageShim {
  private m = new Map<string, string>();
  getItem(k: string) { return this.m.get(k) ?? null; }
  setItem(k: string, v: string) { this.m.set(k, v); }
  removeItem(k: string) { this.m.delete(k); }
}
void MemoryStorage;

// WebCrypto answers on another thread, so "wait a tick" is not enough: wait until no sign-in is in progress
let current: PersonalLogin | null = null;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const settle = async (...more: PersonalLogin[]) => {
  await sleep(0);
  for (let i = 0; i < 400 && [current, ...more].some((p) => p?.working); i++) await sleep(2);
  await sleep(0);
};

describe('automatic sign-in', () => {
  it('signs in once from saved details that include an authenticator secret, converting it to a code (secret never sent)', async () => {
    const { hub, vault, p, now } = rig();
    await vault.save('kotak', KOTAK_SECRET);
    p.start();
    await settle();
    expect(hub.connects).toHaveLength(1);
    expect(hub.connects[0].broker).toBe('kotak');
    expect(hub.connects[0].fields.totp).toMatch(/^\d{6}$/);
    expect(JSON.stringify(hub.connects[0].fields)).not.toContain(RFC);
    expect(hub.connects[0].fields.mpin).toBe('1234');
    expect(p.state.phase).toBe('connected');
    // later emits (pongs) do not sign in again
    for (let i = 0; i < 5; i++) hub.emit();
    await settle();
    expect(hub.connects).toHaveLength(1);
    void now;
  });

  it('does nothing when nothing is saved, when the server has own-broker login switched off, or when already connected', async () => {
    const a = rig();
    a.p.start();
    await settle();
    expect(a.hub.connects).toHaveLength(0);

    const b = rig();
    await b.vault.save('kotak', KOTAK_SECRET);
    b.hub.session = { ...b.hub.session!, personalLogin: false };
    b.p.start();
    await settle();
    expect(b.hub.connects).toHaveLength(0);

    const c = rig();
    await c.vault.save('kotak', KOTAK_SECRET);
    c.hub.session = { ...c.hub.session!, connected: { broker: 'groww', name: 'Groww', label: 'x' } };
    c.p.start();
    await settle();
    expect(c.hub.connects).toHaveLength(0);
    expect(c.p.state.phase).toBe('connected');
  });

  it('a REFUSED login is marked, never retried automatically, and survives a reload', async () => {
    const { hub, vault, p, tick } = rig();
    await vault.save('kotak', KOTAK_SECRET);
    hub.next = [new ConnectError('Kotak refused the login', 'login_rejected', 401)];
    p.start();
    await settle();
    expect(p.state.phase).toBe('rejected');
    expect(vault.summary()[0].rejectedAt).toBeDefined();
    tick(10 * 60_000);
    for (let i = 0; i < 5; i++) hub.emit();
    await settle();
    expect(hub.connects).toHaveLength(1);

    // a new page visit: still no automatic attempt
    const hub2 = new FakeHub();
    const p2 = new PersonalLogin(hub2, vault, () => 1);
    p2.start();
    await settle(p2);
    expect(hub2.connects).toHaveLength(0);
    expect(p2.state.phase).toBe('rejected');
  });

  it('a throttle stops automatic attempts for the visit', async () => {
    const { hub, vault, p, tick } = rig();
    await vault.save('kotak', KOTAK_SECRET);
    hub.next = [new ConnectError('slow down', 'broker_rate_limited', 429)];
    p.start();
    await settle();
    tick(5 * 60_000);
    hub.emit();
    await settle();
    expect(hub.connects).toHaveLength(1);
    expect(p.state.phase).toBe('failed');
  });

  it('a temporary failure retries — spaced out and at most AUTO_MAX times per 10 minutes', async () => {
    const { hub, vault, p, tick } = rig();
    await vault.save('kotak', KOTAK_SECRET);
    hub.next = Array.from({ length: 10 }, () => new ConnectError('unreachable', 'broker_unreachable', 502));
    p.start();
    await settle();
    expect(hub.connects).toHaveLength(1);
    hub.emit(); // too soon
    await settle();
    expect(hub.connects).toHaveLength(1);
    for (let i = 0; i < 6; i++) {
      tick(AUTO_GAP_MS + 1);
      hub.emit();
      await settle();
    }
    expect(hub.connects).toHaveLength(AUTO_MAX);
    tick(11 * 60_000); // window passes → allowed again
    hub.emit();
    await settle();
    expect(hub.connects).toHaveLength(AUTO_MAX + 1);
  });

  it('signs in again when the server forgets the session (restart), but not after an explicit Disconnect', async () => {
    const { hub, vault, p, tick } = rig();
    await vault.save('kotak', KOTAK_SECRET);
    p.start();
    await settle();
    expect(hub.connects).toHaveLength(1);
    tick(AUTO_GAP_MS + 1);
    hub.lose();
    await settle();
    expect(hub.connects).toHaveLength(2);

    await p.signOut();
    expect(hub.disconnects).toBe(1);
    tick(AUTO_GAP_MS + 1);
    hub.emit();
    await settle();
    expect(hub.connects).toHaveLength(2);
    expect(p.state.phase).toBe('idle');
  });

  it('saved details that hold only a one-time code cannot sign in alone: asks for a fresh code, sends nothing', async () => {
    const { hub, vault, p } = rig();
    await vault.save('kotak', { ...KOTAK_CODE, totp: '' });
    p.start();
    await settle();
    expect(hub.connects).toHaveLength(0);
    expect(p.state.phase).toBe('needs_code');
  });

  it('passphrase-protected details wait for the passphrase; a wrong one is refused; the right one signs in', async () => {
    const { hub, vault, p } = rig();
    await vault.save('kotak', KOTAK_SECRET, 'correct horse battery');
    // fresh page visit: the vault has to be re-opened
    const vault2 = new BrokerVault({ storage: (vault as unknown as { storage: MemoryStorageShim }).storage, iterations: 1000 });
    const p2 = new PersonalLogin(hub, vault2);
    p2.start();
    await settle(p2);
    expect(hub.connects).toHaveLength(0);
    expect(p2.state.phase).toBe('locked');
    await expect(p2.unlock('wrong passphrase!!')).rejects.toBeInstanceOf(WrongPassphrase);
    expect(hub.connects).toHaveLength(0);
    await p2.unlock('correct horse battery');
    expect(hub.connects).toHaveLength(1);
    expect(p2.state.phase).toBe('connected');
    void p;
  });

  it('single flight: several updates during a slow sign-in make one request', async () => {
    const { hub, vault, p } = rig();
    await vault.save('kotak', KOTAK_SECRET);
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const orig = hub.connect.bind(hub);
    hub.connect = async (b, f) => {
      await gate;
      return orig(b, f);
    };
    p.start();
    for (let i = 0; i < 5; i++) hub.emit();
    await settle();
    release();
    await settle();
    expect(hub.connects).toHaveLength(1);
  });
});

describe('signIn (the form)', () => {
  it('rejects a badly filled form before sending anything', async () => {
    const { hub, p } = rig();
    await expect(p.signIn(KOTAK, { ...KOTAK_CODE, mpin: '' }, { remember: false })).rejects.toBeInstanceOf(FormError);
    expect(hub.connects).toHaveLength(0);
  });

  it('saves only AFTER the broker accepts, never a one-time code, and says whether next time is hands-free', async () => {
    const { hub, vault, p } = rig();
    const r = await p.signIn(KOTAK, KOTAK_CODE, { remember: true });
    expect(hub.connects[0].fields.totp).toBe('123456');
    expect(r.saved).toBe(true);
    expect(r.reusable).toBe(false); // a typed code was not saved: next visit needs a fresh one
    expect(await vault.open('kotak')).toMatchObject({ mpin: '1234', mobile: '9876543210' });
    expect((await vault.open('kotak'))!.totp).toBeUndefined();

    const r2 = await p.signIn(KOTAK, KOTAK_SECRET, { remember: true });
    expect(r2.reusable).toBe(true);
    expect((await vault.open('kotak'))!.totp).toBe(RFC);
  });

  it('a refused login saves nothing and is reported with the server\'s words', async () => {
    const { hub, vault, p } = rig();
    hub.next = [new ConnectError('wrong MPIN', 'login_rejected', 401)];
    await expect(p.signIn(KOTAK, KOTAK_CODE, { remember: true })).rejects.toMatchObject({ code: 'login_rejected', message: 'wrong MPIN' });
    expect(vault.has('kotak')).toBe(false);
    expect(p.state.phase).toBe('idle');
  });

  it('"remember" off removes any details saved for that broker; success clears a refused mark', async () => {
    const { vault, p } = rig();
    await vault.save('kotak', KOTAK_SECRET);
    vault.markRejected('kotak');
    await p.signIn(KOTAK, KOTAK_SECRET, { remember: true });
    expect(vault.summary()[0].rejectedAt).toBeUndefined();
    await p.signIn(KOTAK, KOTAK_SECRET, { remember: false });
    expect(vault.has('kotak')).toBe(false);
  });

  it('encrypts when a passphrase is given, and checks its length before sending anything', async () => {
    const { hub, vault, p } = rig();
    await expect(p.signIn(KOTAK, KOTAK_SECRET, { remember: true, passphrase: 'short' })).rejects.toBeInstanceOf(FormError);
    expect(hub.connects).toHaveLength(0);
    await p.signIn(KOTAK, KOTAK_SECRET, { remember: true, passphrase: 'a long enough phrase' });
    expect(vault.isEncrypted('kotak')).toBe(true);
    expect(JSON.stringify(vault.summary())).not.toContain('1234');
  });

  it('a successful manual sign-in re-enables automatic sign-in after an earlier Disconnect', async () => {
    const { hub, vault, p, tick } = rig();
    await vault.save('kotak', KOTAK_SECRET);
    p.start();
    await settle();
    await p.signOut();
    await p.signIn(KOTAK, KOTAK_SECRET, { remember: true });
    const n = hub.connects.length;
    tick(AUTO_GAP_MS + 1);
    hub.lose();
    await settle();
    expect(hub.connects.length).toBe(n + 1);
  });

  it('a network failure leaves the form usable (idle) and does not mark anything refused', async () => {
    const { hub, vault, p } = rig();
    await vault.save('kotak', KOTAK_SECRET);
    hub.next = [new ConnectError('offline', 'network', 0)];
    await expect(p.signIn(KOTAK, KOTAK_SECRET, { remember: true })).rejects.toBeInstanceOf(ConnectError);
    expect(vault.summary()[0].rejectedAt).toBeUndefined();
    vi.useRealTimers();
  });
});
