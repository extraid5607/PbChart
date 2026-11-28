// "Bring your own broker" on the browser side: signing in with the form, remembering the details on this device, and signing in
// again by itself on later visits — carefully.
//
// The care is about not locking someone out of their broker:
//  * a login the broker REFUSED is never repeated automatically (the details are marked refused until the person fixes them);
//  * automatic attempts are spaced out and capped (3 per 10 minutes), and stop for the rest of the visit on any refusal / throttle;
//  * an explicit "Disconnect" stops automatic sign-in for the rest of the visit;
//  * encrypted details are never opened without the passphrase, which is asked for in the Connect screen.
// A one-time 6-digit code is never saved, so automatic sign-in only works for details that include an authenticator SECRET (or a
// broker that needs no code, like an Upstox token).

import type { BrokerInfo, ConnectedInfo, SessionInfo } from '../../shared/protocol';
import { BrokerVault, MIN_PASSPHRASE } from './brokerStore';
import { ConnectError, FormError, canSignInAgain, toRequestFields, toSavedFields, validateForm } from './connect';

export interface PersonalHub {
  readonly session: SessionInfo | null;
  onChange(cb: () => void): () => void;
  brokers(): Promise<{ enabled: boolean; brokers: BrokerInfo[] }>;
  connect(broker: string, fields: Record<string, string>): Promise<ConnectedInfo>;
  disconnect(): Promise<void>;
}

export type PersonalPhase =
  | 'idle' // nothing to do (nothing saved, or already handled)
  | 'connecting' // signing in right now
  | 'connected'
  | 'locked' // saved details are passphrase-protected: ask for it
  | 'needs_code' // saved details have no authenticator secret: the person must type a fresh code
  | 'rejected' // the broker refused the saved details: they need fixing, will not be retried
  | 'failed'; // a temporary problem (server asleep, broker unreachable…)

export interface PersonalState {
  phase: PersonalPhase;
  broker?: string;
  message?: string;
}

export const AUTO_GAP_MS = 30_000;
export const AUTO_WINDOW_MS = 10 * 60_000;
export const AUTO_MAX = 3;

export interface SignInOptions {
  remember: boolean;
  /** encrypt the saved details with this passphrase (never stored) */
  passphrase?: string;
}

export interface SignInResult {
  connected: ConnectedInfo;
  /** null = not asked to remember; true/false = whether this browser really kept the details */
  saved: boolean | null;
  /** can the saved details sign in on the next visit with no typing? */
  reusable: boolean;
}

export class PersonalLogin {
  state: PersonalState = { phase: 'idle' };
  private listeners = new Set<() => void>();
  private busy = 0;
  private halted = false;
  private attempts: number[] = [];
  private catalog: BrokerInfo[] | null = null;
  private off: (() => void) | null = null;

  constructor(
    private readonly hub: PersonalHub,
    readonly vault: BrokerVault,
    private readonly now: () => number = Date.now,
  ) {}

  /** is a sign-in in progress right now? */
  get working(): boolean {
    return this.busy > 0;
  }

  /** begin watching the hub; safe to call twice */
  start(): void {
    if (this.off) return;
    this.off = this.hub.onChange(() => void this.check());
    void this.check();
  }

  stop(): void {
    this.off?.();
    this.off = null;
  }

  onChange(cb: () => void): () => void {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  }

  private set(next: PersonalState): void {
    const a = this.state;
    if (a.phase === next.phase && a.broker === next.broker && a.message === next.message) return;
    this.state = next;
    for (const l of [...this.listeners]) l();
  }

  /** the brokers this server offers (fetched once; a failure is not cached) */
  async catalogue(): Promise<BrokerInfo[]> {
    if (this.catalog) return this.catalog;
    const r = await this.hub.brokers();
    this.catalog = r.enabled ? r.brokers : [];
    return this.catalog;
  }

  private async infoOf(broker: string): Promise<BrokerInfo | undefined> {
    return (await this.catalogue()).find((b) => b.id === broker);
  }

  // ---- automatic sign-in -------------------------------------------------------------------------------------------

  /** Called on every hub update; does nothing unless a saved login should be used right now. */
  async check(): Promise<void> {
    const s = this.hub.session;
    if (!s) return;
    if (s.connected) {
      this.set({ phase: 'connected', broker: s.connected.broker });
      return;
    }
    if (this.state.phase === 'connected') this.set({ phase: 'idle' }); // the server forgot us (restart / expiry): fall through and re-login
    if (!s.personalLogin || s.mock || this.busy > 0 || this.halted) return;

    const broker = this.vault.last();
    if (!broker) return;
    const entry = this.vault.summary().find((x) => x.broker === broker);
    if (!entry) return;
    if (entry.rejectedAt !== undefined) {
      this.set({ phase: 'rejected', broker, message: 'The broker refused these saved details last time.' });
      return;
    }
    if (!this.vault.isReadable(broker)) {
      this.set({ phase: 'locked', broker });
      return;
    }
    const now = this.now();
    this.attempts = this.attempts.filter((t) => now - t < AUTO_WINDOW_MS);
    if (this.attempts.length >= AUTO_MAX) return;
    if (this.attempts.length > 0 && now - this.attempts[this.attempts.length - 1] < AUTO_GAP_MS) return;
    await this.attempt(broker, true);
  }

  private async attempt(broker: string, automatic: boolean): Promise<void> {
    this.busy++;
    try {
      let info: BrokerInfo | undefined;
      try {
        info = await this.infoOf(broker);
      } catch (e) {
        this.set({ phase: 'failed', broker, message: e instanceof Error ? e.message : 'Could not reach the server.' });
        return;
      }
      if (!info) {
        this.halted = true;
        this.set({ phase: 'failed', broker, message: 'This server does not offer that broker any more.' });
        return;
      }
      let saved: Record<string, string> | null;
      try {
        saved = await this.vault.open(broker);
      } catch {
        this.set({ phase: 'locked', broker });
        return;
      }
      if (!saved || !canSignInAgain(info, saved)) {
        this.halted = true;
        this.set({ phase: 'needs_code', broker, message: 'Saved details need a fresh authenticator code.' });
        return;
      }
      if (automatic) this.attempts.push(this.now());
      this.set({ phase: 'connecting', broker });
      try {
        const fields = await toRequestFields(info, saved, this.now());
        const c = await this.hub.connect(broker, fields);
        this.set({ phase: 'connected', broker: c.broker });
      } catch (e) {
        this.fail(broker, e);
      }
    } finally {
      this.busy--;
    }
  }

  private fail(broker: string, e: unknown): void {
    if (e instanceof ConnectError) {
      if (e.rejected) {
        this.vault.markRejected(broker);
        this.halted = true;
        this.set({ phase: 'rejected', broker, message: e.message });
      } else if (e.retryable) this.set({ phase: 'failed', broker, message: e.message });
      else {
        // throttled, or a refusal retrying cannot fix
        this.halted = true;
        this.set({ phase: 'failed', broker, message: e.message });
      }
      return;
    }
    this.halted = true;
    this.set({ phase: 'failed', broker, message: e instanceof Error ? e.message : 'Sign-in failed.' });
  }

  // ---- what the Connect screen calls --------------------------------------------------------------------------------

  /**
   * Sign in with what the person typed. Nothing is saved unless the broker accepts the login (so a typo is never remembered).
   * Throws FormError (nothing sent) or ConnectError (the server's own words).
   */
  async signIn(info: BrokerInfo, values: Record<string, string>, opts: SignInOptions): Promise<SignInResult> {
    const problems = validateForm(info, values);
    if (opts.remember && opts.passphrase !== undefined && opts.passphrase !== '') {
      if (opts.passphrase.length < MIN_PASSPHRASE) problems.push({ key: 'passphrase', message: `Use a passphrase of at least ${MIN_PASSPHRASE} characters.` });
      else if (!this.vault.canEncrypt) problems.push({ key: 'passphrase', message: 'This browser cannot encrypt. Save without a passphrase, or do not save.' });
    }
    if (problems.length > 0) throw new FormError(problems);

    this.busy++;
    this.set({ phase: 'connecting', broker: info.id });
    try {
      const fields = await toRequestFields(info, values, this.now());
      let connected: ConnectedInfo;
      try {
        connected = await this.hub.connect(info.id, fields);
      } catch (e) {
        this.set({ phase: 'idle' });
        throw e;
      }
      let saved: boolean | null = null;
      let reusable = false;
      if (opts.remember) {
        const keep = toSavedFields(info, values);
        reusable = canSignInAgain(info, keep);
        saved = await this.vault.save(info.id, keep, opts.passphrase || undefined);
        this.vault.clearRejected(info.id);
      } else this.vault.forget(info.id);
      this.halted = false;
      this.attempts = [];
      this.set({ phase: 'connected', broker: connected.broker });
      return { connected, saved, reusable };
    } finally {
      this.busy--;
    }
  }

  /** open passphrase-protected details and sign in with them (WrongPassphrase if it does not open them) */
  async unlock(passphrase: string, broker = this.vault.last()): Promise<void> {
    if (!broker) throw new Error('Nothing is saved on this device.');
    await this.vault.open(broker, passphrase);
    this.halted = false;
    this.vault.clearRejected(broker);
    this.set({ phase: 'idle', broker });
    await this.attempt(broker, false);
    if (this.state.phase === 'failed' || this.state.phase === 'rejected') throw new Error(this.state.message ?? 'Sign-in failed.');
  }

  /** end the broker session on the server. Saved details stay on this device, but nothing signs in again by itself this visit. */
  async signOut(): Promise<void> {
    this.halted = true;
    await this.hub.disconnect();
    this.set({ phase: 'idle' });
  }

  /** remove the saved details for a broker from this device */
  forget(broker: string): void {
    this.vault.forget(broker);
    if (this.state.broker === broker && this.state.phase !== 'connected') this.set({ phase: 'idle' });
  }
}
