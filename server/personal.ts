// "Bring your own broker" sessions. One visitor, one broker login, held in the hub's memory only. The session id is an
// unguessable random value carried in an HttpOnly cookie; nothing about a session is ever written to disk or logged.

import { randomBytes } from 'node:crypto';
import type { HubConfig } from './config';
import type { BrokerLink } from './brokers/types';

export const COOKIE_PERSONAL = 'zt_ps';

export class PersonalSession {
  lastSeen: number;
  expired = false;
  /** number of live browser sockets bound to this session (managed by the hub) */
  sockets = 0;
  constructor(
    readonly id: string,
    readonly link: BrokerLink,
    readonly createdAt: number,
    private readonly onInvalid: (s: PersonalSession, reason: string) => void,
  ) {
    this.lastSeen = createdAt;
  }

  /** the broker rejected the login on the stream or a REST call: the session is over */
  invalidate(reason: string): void {
    if (this.expired) return;
    this.expired = true;
    this.onInvalid(this, reason);
  }
}

export class PersonalSessions {
  private readonly m = new Map<string, PersonalSession>();

  constructor(
    private readonly cfg: HubConfig,
    private readonly now: () => number,
    private readonly onInvalid: (s: PersonalSession, reason: string) => void,
  ) {}

  get size(): number {
    return this.m.size;
  }

  /** returns null when the table is full */
  create(link: BrokerLink): PersonalSession | null {
    this.sweep();
    if (this.m.size >= this.cfg.limits.maxPersonalSessions) return null;
    const id = randomBytes(32).toString('base64url');
    const s = new PersonalSession(id, link, this.now(), this.onInvalid);
    this.m.set(id, s);
    return s;
  }

  endOf(s: PersonalSession): number {
    const ttl = s.createdAt + this.cfg.timing.personalSessionTtlMs;
    return s.link.expiresAt !== undefined ? Math.min(ttl, s.link.expiresAt) : ttl;
  }

  get(id: string | undefined): PersonalSession | undefined {
    if (!id || id.length > 64) return undefined;
    const s = this.m.get(id);
    if (!s) return undefined;
    if (s.expired || this.now() >= this.endOf(s)) {
      this.drop(id);
      return undefined;
    }
    s.lastSeen = this.now();
    return s;
  }

  drop(id: string): PersonalSession | undefined {
    const s = this.m.get(id);
    this.m.delete(id);
    try {
      s?.link.close();
    } catch {
      /* closing must never throw into the caller */
    }
    return s;
  }

  /** remove sessions whose login ended; returns them so the hub can tell their browsers */
  sweep(): PersonalSession[] {
    const t = this.now();
    const gone: PersonalSession[] = [];
    for (const [id, s] of this.m) {
      if (s.expired || t >= this.endOf(s)) {
        gone.push(s);
        this.drop(id);
      }
    }
    return gone;
  }

  closeAll(): void {
    for (const id of [...this.m.keys()]) this.drop(id);
  }
}
