// Authentication pieces of the hub: cookies, the shared-feed unlock gate, the owner's broker session (auto login with TOTP,
// scheduled re-login) and per-visitor sessions for Publisher Login ("user" mode). Tokens live in memory only.

import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { HubConfig } from './config';
import { totp } from './totp';
import { backoffMs, TokenBucket } from './util/bucket';
import { registerSecret, safeText, type Logger } from './util/log';
import { nextIst0030 } from './util/time';
import { AngelError, type AngelRest, type AngelTokens } from './angel/rest';
import type { TokenSource } from './angel/candles';

// ---------------------------------------------------------------------------------------------------------------- cookies

export function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header || header.length > 4096) return out;
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i <= 0) continue;
    const k = part.slice(0, i).trim();
    let v = part.slice(i + 1).trim();
    if (v.startsWith('"') && v.endsWith('"') && v.length >= 2) v = v.slice(1, -1);
    if (!/^[A-Za-z0-9_.-]{1,40}$/.test(k) || k in out) continue; // first occurrence wins, odd names are ignored
    out[k] = v;
  }
  return out;
}

export interface CookieOpts {
  maxAgeSec?: number;
  secure: boolean;
  sameSite: 'Lax' | 'Strict' | 'None';
  path?: string;
}

/** Always HttpOnly. The value must already be cookie-safe (we only ever store base64url tokens). */
export function serializeCookie(name: string, value: string, o: CookieOpts): string {
  if (!/^[A-Za-z0-9_.-]+$/.test(name) || !/^[A-Za-z0-9_.~-]*$/.test(value)) throw new Error('unsafe cookie');
  let s = `${name}=${value}; Path=${o.path ?? '/'}; HttpOnly; SameSite=${o.sameSite}`;
  if (o.maxAgeSec !== undefined) s += `; Max-Age=${Math.max(0, Math.floor(o.maxAgeSec))}`;
  if (o.secure || o.sameSite === 'None') s += '; Secure';
  return s;
}

export const COOKIE_UNLOCK = 'zt_unlock';
export const COOKIE_SID = 'zt_sid';
export const COOKIE_STATE = 'zt_oauth';

// ---------------------------------------------------------------------------------------------------------------- unlock

const sha = (s: string): Buffer => createHash('sha256').update(s).digest();

/** Constant-time string equality (hash both sides so lengths do not leak). */
export function safeEqual(a: string, b: string): boolean {
  return timingSafeEqual(sha(a), sha(b));
}

export class UnlockGate {
  private readonly key: Buffer;
  constructor(
    private readonly code: string | undefined,
    secret: string | undefined,
    private readonly ttlMs: number,
    private readonly now: () => number = Date.now,
  ) {
    this.key = secret ? sha(`zt-cookie|${secret}`) : randomBytes(32);
  }

  /** is a code required at all? */
  get enabled(): boolean {
    return !!this.code;
  }

  checkCode(input: unknown): boolean {
    if (!this.code || typeof input !== 'string' || input.length > 200) return false;
    return safeEqual(input.trim(), this.code);
  }

  issue(): string {
    const exp = Math.floor((this.now() + this.ttlMs) / 1000);
    const nonce = randomBytes(6).toString('base64url');
    const body = `${exp}.${nonce}`;
    return `${body}.${this.sign(body)}`;
  }

  verify(token: string | undefined): boolean {
    if (!this.code) return true; // gate disabled
    if (!token || token.length > 200) return false;
    const parts = token.split('.');
    if (parts.length !== 3) return false;
    const [expS, nonce, sig] = parts;
    if (!/^\d{1,12}$/.test(expS) || !/^[A-Za-z0-9_-]{1,16}$/.test(nonce)) return false;
    const good = this.sign(`${expS}.${nonce}`);
    if (sig.length !== good.length || !timingSafeEqual(Buffer.from(sig), Buffer.from(good))) return false;
    return Number(expS) * 1000 > this.now();
  }

  private sign(body: string): string {
    return createHmac('sha256', this.key).update(body).digest('base64url');
  }
}

// ---------------------------------------------------------------------------------------------------------------- owner

export type OwnerState = 'idle' | 'logging_in' | 'ready' | 'error';

export class OwnerAuth implements TokenSource {
  readonly bucket: TokenBucket;
  state: OwnerState = 'idle';
  message: string | undefined;
  private tokens: AngelTokens | null = null;
  private loginP: Promise<AngelTokens> | null = null;
  private lastAttempt = 0;
  private fails = 0;
  private nextAttemptAt = 0;
  private timer: NodeJS.Timeout | null = null;
  private stopped = false;
  /** how long get() waits for an in-flight login */
  private readonly waitMs: number;

  constructor(
    private readonly cfg: HubConfig,
    private readonly rest: AngelRest,
    private readonly log: Logger,
    private readonly now: () => number = Date.now,
  ) {
    if (!cfg.owner) throw new Error('owner credentials missing');
    this.bucket = new TokenBucket(cfg.rps, cfg.burst);
    this.waitMs = Math.max(5_000, cfg.timing.restTimeoutMs * 2);
    registerSecret(cfg.owner.pin);
    registerSecret(cfg.owner.totpSecret);
    registerSecret(cfg.owner.apiKey);
  }

  get ready(): boolean {
    return this.state === 'ready' && !!this.tokens;
  }

  /** Kick off the first login (never throws). */
  start(): void {
    void this.ensure().catch(() => {});
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.bucket.close();
  }

  async get(): Promise<AngelTokens> {
    if (this.tokens && this.state === 'ready') return this.tokens;
    return this.ensure();
  }

  invalidate(reason: string): void {
    if (this.stopped) return;
    if (this.loginP) return; // already refreshing
    if (this.now() - this.lastAttempt < this.cfg.timing.loginMinGapMs) {
      this.log.info('re-login suppressed (too soon after the last attempt)', { reason });
      return;
    }
    this.log.warn('broker session rejected — logging in again', { reason: safeText(reason, 80) });
    this.tokens = null;
    this.state = 'idle';
    void this.ensure().catch(() => {});
  }

  private ensure(): Promise<AngelTokens> {
    if (this.loginP) return this.timeout(this.loginP);
    const wait = this.nextAttemptAt - this.now();
    if (wait > 0) {
      return Promise.reject(new AngelError(`broker login is failing (${this.message ?? 'unknown'}); next attempt in ${Math.ceil(wait / 1000)} s`, 'auth'));
    }
    return this.timeout(this.startLogin());
  }

  private startLogin(): Promise<AngelTokens> {
    this.lastAttempt = this.now();
    if (!this.tokens) this.state = 'logging_in'; // a scheduled refresh keeps serving the old tokens meanwhile
    const p = this.doLogin().finally(() => {
      this.loginP = null;
    });
    this.loginP = p;
    p.catch(() => {}); // failures reach whoever awaits get(); background callers must not cause an unhandled rejection
    return p;
  }

  private timeout(p: Promise<AngelTokens>): Promise<AngelTokens> {
    return new Promise<AngelTokens>((resolve, reject) => {
      const t = setTimeout(() => reject(new AngelError('broker login is taking too long', 'network')), this.waitMs);
      t.unref?.();
      p.then(
        (v) => {
          clearTimeout(t);
          resolve(v);
        },
        (e) => {
          clearTimeout(t);
          reject(e);
        },
      );
    });
  }

  private async doLogin(): Promise<AngelTokens> {
    const o = this.cfg.owner!;
    try {
      const code = totp(o.totpSecret, this.now() / 1000);
      const t = await this.rest.login({ apiKey: o.apiKey, clientCode: o.clientCode, pin: o.pin, totp: code });
      this.tokens = t;
      this.state = 'ready';
      this.message = undefined;
      this.fails = 0;
      this.nextAttemptAt = 0;
      this.log.info('broker login ok');
      this.scheduleRelogin();
      return t;
    } catch (e) {
      this.message = safeText(e instanceof Error ? e.message : e, 160);
      if (!this.tokens) this.state = 'error';
      this.fails++;
      const gap = this.cfg.timing.loginMinGapMs;
      const delay = Math.max(gap, Math.min(this.cfg.timing.loginBackoffMaxMs, backoffMs(this.fails - 1, gap, this.cfg.timing.loginBackoffMaxMs)));
      this.nextAttemptAt = this.now() + delay;
      this.log.warn('broker login failed', { reason: this.message, retryInS: Math.round(delay / 1000) });
      // keep trying in the background so the feed recovers without anyone asking
      this.armTimer(delay);
      throw e;
    }
  }

  private scheduleRelogin(): void {
    const t = this.cfg.timing;
    const next00 = nextIst0030(Math.floor(this.now() / 1000)) * 1000 - this.now();
    this.armTimer(Math.max(t.loginMinGapMs, Math.min(t.reloginEveryMs, next00)));
  }

  private armTimer(ms: number): void {
    if (this.stopped) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      if (this.stopped || this.loginP) return;
      this.nextAttemptAt = 0;
      void this.startLogin().catch(() => {});
    }, ms);
    this.timer.unref?.();
  }
}

// ---------------------------------------------------------------------------------------------------------------- user sessions

export class UserSession implements TokenSource {
  readonly bucket: TokenBucket;
  lastSeen: number;
  expired = false;
  /** number of live browser sockets bound to this session (managed by the hub) */
  sockets = 0;
  constructor(
    readonly id: string,
    readonly tokens: AngelTokens,
    cfg: HubConfig,
    readonly createdAt: number,
    private readonly onInvalid: (s: UserSession, reason: string) => void,
  ) {
    this.bucket = new TokenBucket(cfg.rps, cfg.burst);
    this.lastSeen = createdAt;
  }
  get(): Promise<AngelTokens> {
    if (this.expired) return Promise.reject(new AngelError('login expired', 'auth'));
    return Promise.resolve(this.tokens);
  }
  invalidate(reason: string): void {
    if (this.expired) return;
    this.expired = true;
    this.onInvalid(this, reason);
  }
}

export class UserSessions {
  private readonly m = new Map<string, UserSession>();
  private readonly states = new Map<string, number>(); // CSRF state -> expiry (ms)

  constructor(
    private readonly cfg: HubConfig,
    private readonly now: () => number,
    private readonly onInvalid: (s: UserSession, reason: string) => void,
  ) {}

  get size(): number {
    return this.m.size;
  }

  /** returns null when the session table is full */
  create(tokens: AngelTokens): UserSession | null {
    this.sweep();
    if (this.m.size >= this.cfg.limits.maxUserSessions) return null;
    const id = randomBytes(32).toString('base64url');
    const s = new UserSession(id, tokens, this.cfg, this.now(), this.onInvalid);
    this.m.set(id, s);
    registerSecret(tokens.jwt);
    registerSecret(tokens.feed);
    return s;
  }

  get(id: string | undefined): UserSession | undefined {
    if (!id || id.length > 64) return undefined;
    const s = this.m.get(id);
    if (!s) return undefined;
    if (s.expired || this.now() - s.createdAt > this.cfg.timing.userSessionTtlMs) {
      this.drop(id);
      return undefined;
    }
    s.lastSeen = this.now();
    return s;
  }

  drop(id: string): UserSession | undefined {
    const s = this.m.get(id);
    this.m.delete(id);
    s?.bucket.close();
    return s;
  }

  /** a one-time CSRF value bound to the login redirect (kept in an HttpOnly cookie as well) */
  newState(): string {
    this.sweep();
    if (this.states.size > 1000) return ''; // refuse to grow without bound
    const st = randomBytes(24).toString('base64url');
    this.states.set(st, this.now() + this.cfg.timing.oauthTtlMs);
    return st;
  }

  consumeState(st: string | undefined): boolean {
    if (!st) return false;
    const exp = this.states.get(st);
    this.states.delete(st);
    return exp !== undefined && exp > this.now();
  }

  sweep(): UserSession[] {
    const t = this.now();
    const gone: UserSession[] = [];
    for (const [id, s] of this.m) {
      if (s.expired || t - s.createdAt > this.cfg.timing.userSessionTtlMs) {
        gone.push(s);
        this.drop(id);
      }
    }
    for (const [k, exp] of this.states) if (exp <= t) this.states.delete(k);
    return gone;
  }

  all(): UserSession[] {
    return [...this.m.values()];
  }

  closeAll(): void {
    for (const id of [...this.m.keys()]) this.drop(id);
  }
}
