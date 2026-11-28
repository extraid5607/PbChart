// "Remember on this device": the broker details a visitor typed, kept in THIS browser only so the next visit needs no typing.
//
// Two ways to keep them:
//   • plain      — stored as typed in localStorage. Convenient; anyone who can open this browser profile can read them.
//   • passphrase — AES-GCM encrypted with a key derived from a passphrase (PBKDF2-SHA-256). The passphrase is never stored; it is
//                  asked for once per visit. A forgotten passphrase cannot be recovered — the visitor just enters the details again.
// Nothing here is ever sent to a server. Storage failures (private windows, blocked storage) fall back to memory and are reported
// through `persistent` so the UI can say "this browser will not remember it" instead of pretending.

import { MemoryStorage, defaultStorage, type StorageLike } from '../ai/store';

export const BROKERS_KEY = 'zt.brokers.v1';
export const MIN_PASSPHRASE = 8;
const DEFAULT_ITERATIONS = 600_000;
const MAX_FIELDS = 12;
const MAX_VALUE = 4000;

export class WrongPassphrase extends Error {
  constructor() {
    super('That passphrase did not open the saved details.');
    this.name = 'WrongPassphrase';
  }
}
export class NeedsPassphrase extends Error {
  constructor() {
    super('These saved details are protected by a passphrase.');
    this.name = 'NeedsPassphrase';
  }
}

interface Sealed {
  salt: string;
  iv: string;
  ct: string;
  iter: number;
}
interface Entry {
  savedAt: number;
  /** a login with these details was refused by the broker: no automatic retry until the visitor changes something */
  rejectedAt?: number;
  plain?: Record<string, string>;
  enc?: Sealed;
}
interface FileShape {
  v: 1;
  last?: string;
  items: Record<string, Entry>;
}

export interface SavedSummary {
  broker: string;
  savedAt: number;
  encrypted: boolean;
  rejectedAt?: number;
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const KEY_RE = /^[A-Za-z][A-Za-z0-9]{0,30}$/;
const ID_RE = /^[a-z][a-z0-9_]{0,20}$/;

/** keep only well-formed string fields (the storage can be edited by hand or damaged) */
function cleanFields(v: unknown): Record<string, string> | null {
  if (!isObj(v)) return null;
  const out: Record<string, string> = {};
  for (const [k, x] of Object.entries(v)) {
    if (Object.keys(out).length >= MAX_FIELDS) break;
    if (KEY_RE.test(k) && typeof x === 'string' && x.length <= MAX_VALUE) out[k] = x;
  }
  return out;
}

const b64 = (u: Uint8Array): string => {
  let s = '';
  for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode(...u.subarray(i, i + 0x8000));
  return btoa(s);
};
const unb64 = (s: string): Uint8Array => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

export interface VaultOptions {
  storage?: StorageLike;
  now?: () => number;
  /** PBKDF2 rounds for NEW seals (tests use a small number) */
  iterations?: number;
  crypto?: Crypto;
}

export class BrokerVault {
  private readonly storage: StorageLike;
  private readonly now: () => number;
  private readonly iterations: number;
  private readonly crypto: Crypto | undefined;
  private listeners = new Set<() => void>();
  /** decrypted details, for this page visit only */
  private unlocked = new Map<string, Record<string, string>>();

  constructor(o: VaultOptions = {}) {
    this.storage = o.storage ?? defaultStorage();
    this.now = o.now ?? Date.now;
    this.iterations = o.iterations ?? DEFAULT_ITERATIONS;
    this.crypto = o.crypto ?? globalThis.crypto;
  }

  /** false when the browser would not keep anything (memory fallback): "remember" cannot work here */
  get persistent(): boolean {
    return !(this.storage instanceof MemoryStorage);
  }
  /** false when WebCrypto is missing: passphrase protection cannot be offered */
  get canEncrypt(): boolean {
    return !!this.crypto?.subtle;
  }

  onChange(cb: () => void): () => void {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  }
  private emit(): void {
    for (const l of [...this.listeners]) l();
  }

  // ---- file access -------------------------------------------------------------------------------------------------

  private read(): FileShape {
    try {
      const raw = this.storage.getItem(BROKERS_KEY);
      if (!raw) return { v: 1, items: {} };
      const j = JSON.parse(raw) as unknown;
      if (!isObj(j) || j.v !== 1 || !isObj(j.items)) return { v: 1, items: {} };
      const items: Record<string, Entry> = {};
      for (const [id, e] of Object.entries(j.items)) {
        if (!ID_RE.test(id) || !isObj(e) || typeof e.savedAt !== 'number') continue;
        const entry: Entry = { savedAt: e.savedAt };
        if (typeof e.rejectedAt === 'number') entry.rejectedAt = e.rejectedAt;
        if (isObj(e.enc) && typeof e.enc.salt === 'string' && typeof e.enc.iv === 'string' && typeof e.enc.ct === 'string' && typeof e.enc.iter === 'number') {
          entry.enc = { salt: e.enc.salt, iv: e.enc.iv, ct: e.enc.ct, iter: e.enc.iter };
        } else {
          const p = cleanFields(e.plain);
          if (!p) continue;
          entry.plain = p;
        }
        items[id] = entry;
      }
      return { v: 1, ...(typeof j.last === 'string' && ID_RE.test(j.last) && items[j.last] ? { last: j.last } : {}), items };
    } catch {
      return { v: 1, items: {} };
    }
  }

  private write(f: FileShape): void {
    try {
      if (Object.keys(f.items).length === 0) this.storage.removeItem(BROKERS_KEY);
      else this.storage.setItem(BROKERS_KEY, JSON.stringify(f));
    } catch {
      /* storage refused (full / blocked): the in-memory unlocked copy still works for this visit */
    }
    this.emit();
  }

  // ---- queries -----------------------------------------------------------------------------------------------------

  summary(): SavedSummary[] {
    const f = this.read();
    return Object.entries(f.items)
      .map(([broker, e]) => ({ broker, savedAt: e.savedAt, encrypted: !!e.enc, ...(e.rejectedAt !== undefined ? { rejectedAt: e.rejectedAt } : {}) }))
      .sort((a, b) => b.savedAt - a.savedAt);
  }
  has(broker: string): boolean {
    return broker in this.read().items;
  }
  last(): string | undefined {
    return this.read().last;
  }
  isEncrypted(broker: string): boolean {
    return !!this.read().items[broker]?.enc;
  }
  /** are the details readable right now without asking for a passphrase? */
  isReadable(broker: string): boolean {
    const e = this.read().items[broker];
    return !!e && (!e.enc || this.unlocked.has(broker));
  }

  // ---- save / open -------------------------------------------------------------------------------------------------

  /**
   * Remember `fields` for `broker`. With a passphrase they are encrypted; without, they are stored as typed.
   * Resolves to whether the browser really kept them (read back), so the UI never claims "saved" when storage refused.
   */
  async save(broker: string, fields: Record<string, string>, passphrase?: string): Promise<boolean> {
    if (!ID_RE.test(broker)) throw new Error('unknown broker');
    const clean = cleanFields(fields) ?? {};
    const f = this.read();
    const entry: Entry = { savedAt: this.now() };
    if (passphrase) {
      if (passphrase.length < MIN_PASSPHRASE) throw new Error(`Use a passphrase of at least ${MIN_PASSPHRASE} characters.`);
      entry.enc = await this.seal(broker, clean, passphrase);
    } else entry.plain = clean;
    f.items[broker] = entry;
    f.last = broker;
    this.unlocked.set(broker, clean);
    this.write(f);
    return this.has(broker);
  }

  /**
   * The saved details, or null when nothing is saved. Encrypted details need the passphrase the first time in a page visit
   * (NeedsPassphrase if it was not given; WrongPassphrase if it does not open them).
   */
  async open(broker: string, passphrase?: string): Promise<Record<string, string> | null> {
    const e = this.read().items[broker];
    if (!e) return null;
    if (e.plain) return { ...e.plain };
    const cached = this.unlocked.get(broker);
    if (cached) return { ...cached };
    if (!passphrase) throw new NeedsPassphrase();
    const fields = await this.unseal(broker, e.enc!, passphrase);
    this.unlocked.set(broker, fields);
    return { ...fields };
  }

  // ---- housekeeping ------------------------------------------------------------------------------------------------

  setLast(broker: string): void {
    const f = this.read();
    if (!f.items[broker]) return;
    f.last = broker;
    this.write(f);
  }

  markRejected(broker: string): void {
    const f = this.read();
    if (!f.items[broker]) return;
    f.items[broker].rejectedAt = this.now();
    this.write(f);
  }
  clearRejected(broker: string): void {
    const f = this.read();
    const e = f.items[broker];
    if (!e || e.rejectedAt === undefined) return;
    delete e.rejectedAt;
    this.write(f);
  }

  forget(broker: string): void {
    const f = this.read();
    delete f.items[broker];
    if (f.last === broker) delete f.last;
    this.unlocked.delete(broker);
    this.write(f);
  }
  forgetAll(): void {
    this.unlocked.clear();
    try {
      this.storage.removeItem(BROKERS_KEY);
    } catch {
      /* ignore */
    }
    this.emit();
  }

  // ---- crypto ------------------------------------------------------------------------------------------------------

  private async key(passphrase: string, salt: Uint8Array, iter: number, usage: 'encrypt' | 'decrypt'): Promise<CryptoKey> {
    const subtle = this.crypto?.subtle;
    if (!subtle) throw new Error('This browser cannot encrypt (WebCrypto is unavailable). Save without a passphrase, or do not save.');
    const base = await subtle.importKey('raw', new TextEncoder().encode(passphrase) as BufferSource, 'PBKDF2', false, ['deriveKey']);
    return subtle.deriveKey({ name: 'PBKDF2', salt: salt as BufferSource, iterations: iter, hash: 'SHA-256' }, base, { name: 'AES-GCM', length: 256 }, false, [usage]);
  }

  private async seal(broker: string, fields: Record<string, string>, passphrase: string): Promise<Sealed> {
    const c = this.crypto!;
    const salt = c.getRandomValues(new Uint8Array(16));
    const iv = c.getRandomValues(new Uint8Array(12));
    const key = await this.key(passphrase, salt, this.iterations, 'encrypt');
    // the broker id is authenticated too, so a sealed blob cannot be moved under another broker's name
    const ct = new Uint8Array(await c.subtle.encrypt({ name: 'AES-GCM', iv: iv as BufferSource, additionalData: new TextEncoder().encode(broker) as BufferSource }, key, new TextEncoder().encode(JSON.stringify(fields)) as BufferSource));
    return { salt: b64(salt), iv: b64(iv), ct: b64(ct), iter: this.iterations };
  }

  private async unseal(broker: string, s: Sealed, passphrase: string): Promise<Record<string, string>> {
    const c = this.crypto!;
    let plain: ArrayBuffer;
    try {
      if (!Number.isInteger(s.iter) || s.iter < 1000 || s.iter > 5_000_000) throw new Error('bad iteration count');
      const key = await this.key(passphrase, unb64(s.salt), s.iter, 'decrypt');
      plain = await c.subtle.decrypt({ name: 'AES-GCM', iv: unb64(s.iv) as BufferSource, additionalData: new TextEncoder().encode(broker) as BufferSource }, key, unb64(s.ct) as BufferSource);
    } catch {
      throw new WrongPassphrase();
    }
    const fields = cleanFields(JSON.parse(new TextDecoder().decode(plain)) as unknown);
    if (!fields) throw new WrongPassphrase();
    return fields;
  }
}
