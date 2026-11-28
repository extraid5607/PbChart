// Angel One as a "bring your own broker" login: the visitor's own SmartAPI key + client code + PIN + authenticator code.
// Reuses the existing Angel REST client, candle limits and stream; only the login source differs from owner / publisher mode.
// UNVERIFIED against the live service, like everything under server/angel (see server/ENV.md).

import type { BrokerInfo } from '../../shared/protocol';
import { AngelCandleBackend } from '../angel/candles';
import type { TokenSource } from '../angel/candles';
import { AngelRest, type AngelTokens } from '../angel/rest';
import { UpstreamWs } from '../angel/ws';
import { TokenBucket } from '../util/bucket';
import { registerSecret } from '../util/log';
import { nextIst0030 } from '../util/time';
import { BrokerError } from './errors';
import type { BrokerDef, BrokerLink, UpstreamEvents, UpstreamLike } from './types';

export const ANGEL_INFO: BrokerInfo = {
  id: 'angel',
  name: 'Angel One',
  tagline: 'SmartAPI — free for Angel One clients',
  fields: [
    { key: 'apiKey', label: 'SmartAPI key', kind: 'secret', required: true, stays: 'server', pattern: '^[A-Za-z0-9_-]{6,64}$', maxLen: 64, help: 'The "API key" of your app on smartapi.angelone.in (My Apps).' },
    { key: 'clientCode', label: 'Client code', kind: 'text', required: true, stays: 'server', pattern: '^[A-Za-z0-9]{3,20}$', maxLen: 20, placeholder: 'e.g. A123456', help: 'Your Angel One login id.' },
    { key: 'pin', label: 'Login PIN', kind: 'secret', required: true, stays: 'server', pattern: '^[0-9A-Za-z]{4,20}$', maxLen: 20, inputMode: 'numeric', help: 'The PIN you use to log in to Angel One.' },
    {
      key: 'totp',
      label: 'Authenticator code or secret',
      kind: 'totp',
      required: true,
      stays: 'browser',
      pattern: '^([0-9]{6}|[A-Za-z2-7 =-]{16,128})$',
      maxLen: 128,
      inputMode: 'text',
      help: 'Paste the TOTP secret (the long text shown when you enabled the authenticator app) so ZeroTerminal can make the 6-digit code for you — the secret stays in this browser. Or type today\'s 6-digit code each time.',
    },
  ],
  steps: [
    'Create a SmartAPI app at smartapi.angelone.in and copy its API key.',
    'Enable TOTP in your Angel One profile; keep the secret text it shows next to the QR code.',
    'Use your client code and login PIN.',
  ],
  cost: 'Free for Angel One clients.',
  feed: 'stream',
  feedNote: 'Live tick stream (WebSocket).',
  loginLife: 'Until about 00:30 IST the next day — ZeroTerminal logs in again for you if details are saved on this device.',
  docsUrl: 'https://smartapi.angelone.in/docs',
  verified: 'none',
  caveats: ['Written from memory of the SmartAPI docs and not tested against a live account — check one chart against the Angel One app before trusting it.'],
};

/** The visitor's own Angel tokens as a TokenSource: no automatic re-login (the browser does that with the saved details). */
class FixedTokens implements TokenSource {
  readonly bucket: TokenBucket;
  private dead = false;
  constructor(
    private readonly tokens: AngelTokens,
    rps: number,
    burst: number,
    private readonly onDead: (reason: string) => void,
  ) {
    this.bucket = new TokenBucket(rps, burst);
  }
  get(): Promise<AngelTokens> {
    return this.dead ? Promise.reject(new BrokerError('login expired', 'auth')) : Promise.resolve(this.tokens);
  }
  invalidate(reason: string): void {
    if (this.dead) return;
    this.dead = true;
    this.onDead(reason);
  }
}

export const angelBroker: BrokerDef = {
  info: ANGEL_INFO,
  async connect(fields, ctx): Promise<BrokerLink> {
    const rest = new AngelRest(ctx.cfg, ctx.fetchImpl);
    const t = await rest
      .login({ apiKey: fields.apiKey, clientCode: fields.clientCode, pin: fields.pin, totp: fields.totp })
      .catch((e: unknown) => {
        // at login, a refusal in Angel's words (wrong PIN, wrong code, locked …) is a credentials problem: the visitor must change something
        if (e instanceof BrokerError && e.kind === 'bad_request') throw new BrokerError(e.message, 'auth', e.status, e.errorCode);
        throw e;
      });
    registerSecret(t.jwt);
    registerSecret(t.feed);
    let link: BrokerLink; // assigned just below; the callbacks only run later
    const src = new FixedTokens(t, ctx.cfg.rps, ctx.cfg.burst, (why) => link.onInvalid?.(why));
    link = {
      broker: 'angel',
      label: `Angel One · ${fields.clientCode}`,
      master: ctx.angelMaster,
      expiresAt: nextIst0030(Math.floor(ctx.now() / 1000)) * 1000,
      feedNote: ANGEL_INFO.feedNote,
      candles: new AngelCandleBackend(ctx.cfg, rest, src),
      ltp: async (rec) => {
        await src.bucket.take();
        return rest.ltp(await src.get(), rec);
      },
      makeUpstream: (events: UpstreamEvents): UpstreamLike => new UpstreamWs({ cfg: ctx.cfg, log: ctx.log, tokens: () => src.get(), now: ctx.now, events }),
      close: () => src.bucket.close(),
    };
    return link;
  },
};
