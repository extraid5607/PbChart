// Angel One SmartAPI REST client (login, profile, candles, LTP). Everything here is written from recalled SDK behaviour and is
// UNVERIFIED against the live service — response shapes are parsed defensively and every doubt is isolated in this one file.

import type { CandleRow } from '../../shared/protocol';
import type { HubConfig } from '../config';
import { registerSecret, safeText } from '../util/log';
import { formatIstMinute } from '../util/time';
import { convertAngelRows } from './aggregate';
import type { InstrumentRecord } from './instruments';
import { NATIVE } from './limits';
import { BrokerError as AngelError, type BrokerErrorKind } from '../brokers/errors';

export interface AngelTokens {
  jwt: string;
  refresh: string;
  feed: string;
  apiKey: string;
  clientCode: string;
  /** ms */
  at: number;
}

// One shared error type for all brokers (see brokers/errors.ts); the Angel names are kept so existing imports keep working.
export { AngelError };
export type AngelErrorKind = BrokerErrorKind;

// UNVERIFIED: recalled error codes. AG800x = invalid/expired token family.
const AUTH_CODES = new Set(['AG8001', 'AG8002', 'AG8003', 'AB8050', 'AB8051']);
const AUTH_MSG = /invalid token|token (is )?expired|session expired|unauthori[sz]ed|invalid api ?key|not logged in/i;
const RATE_MSG = /access rate|rate limit|too many|exceed(ed|ing)? .*(limit|rate)|throttl/i;

interface Envelope {
  status?: boolean;
  message?: string;
  errorcode?: string;
  data?: unknown;
}

export class AngelRest {
  constructor(
    private readonly cfg: HubConfig,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  private headers(apiKey: string, jwt?: string): Record<string, string> {
    const a = this.cfg.angel;
    const h: Record<string, string> = {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      'X-UserType': 'USER',
      'X-SourceID': 'WEB',
      'X-ClientLocalIP': a.clientLocalIp,
      'X-ClientPublicIP': a.clientPublicIp,
      'X-MACAddress': a.mac,
      'X-PrivateKey': apiKey,
    };
    if (jwt) h.Authorization = `Bearer ${jwt}`;
    return h;
  }

  private async call(path: string, method: 'GET' | 'POST', apiKey: string, jwt: string | undefined, body?: unknown): Promise<Envelope> {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), this.cfg.timing.restTimeoutMs);
    let res: Response;
    try {
      res = await this.fetchImpl(this.cfg.angel.baseUrl + path, { method, headers: this.headers(apiKey, jwt), body: body === undefined ? undefined : JSON.stringify(body), signal: ctl.signal });
    } catch (e) {
      throw new AngelError(`network: ${safeText(e)}`, 'network');
    } finally {
      clearTimeout(timer);
    }
    let env: Envelope = {};
    let raw = '';
    try {
      raw = await res.text();
      env = raw ? (JSON.parse(raw) as Envelope) : {};
    } catch {
      if (res.ok) throw new AngelError('unreadable response from broker', 'server', res.status);
    }
    // Angel reports rate limiting in several ways (HTTP 403/429, plain text or JSON): look at the message first so a rate
    // limit is never mistaken for an expired login.
    const msg = safeText(env.message ?? (raw && !raw.trimStart().startsWith('{') ? raw : res.statusText) ?? '');
    const code = typeof env.errorcode === 'string' ? env.errorcode : undefined;
    if (res.status === 429 || RATE_MSG.test(msg)) throw new AngelError(msg || 'rate limited', 'rate', res.status, code);
    if (res.status === 401 || res.status === 403 || (code && AUTH_CODES.has(code)) || (env.status === false && AUTH_MSG.test(msg))) throw new AngelError(msg || 'unauthorised', 'auth', res.status, code);
    if (res.status >= 500) throw new AngelError(msg || `broker error ${res.status}`, 'server', res.status, code);
    if (!res.ok || env.status === false) throw new AngelError(msg || `request failed (${res.status})`, 'bad_request', res.status, code);
    return env;
  }

  async login(c: { apiKey: string; clientCode: string; pin: string; totp: string }): Promise<AngelTokens> {
    const env = await this.call('/rest/auth/angelbroking/user/v1/loginByPassword', 'POST', c.apiKey, undefined, { clientcode: c.clientCode, password: c.pin, totp: c.totp });
    const d = (env.data ?? {}) as Record<string, unknown>;
    const jwt = typeof d.jwtToken === 'string' ? d.jwtToken : '';
    const feed = typeof d.feedToken === 'string' ? d.feedToken : '';
    if (!jwt || !feed) throw new AngelError('login response had no tokens', 'bad_request');
    const refresh = typeof d.refreshToken === 'string' ? d.refreshToken : '';
    for (const s of [jwt, feed, refresh]) registerSecret(s);
    return { jwt, refresh, feed, apiKey: c.apiKey, clientCode: c.clientCode, at: Date.now() };
  }

  async profile(apiKey: string, jwt: string): Promise<{ clientCode: string }> {
    const env = await this.call('/rest/secure/angelbroking/user/v1/getProfile', 'GET', apiKey, jwt);
    const d = (env.data ?? {}) as Record<string, unknown>;
    const cc = typeof d.clientcode === 'string' ? d.clientcode : typeof d.clientCode === 'string' ? d.clientCode : '';
    if (!cc) throw new AngelError('profile had no client code', 'bad_request');
    return { clientCode: cc };
  }

  /** one getCandleData call for one native interval; the caller keeps [from,to] within the per-interval window */
  async candles(t: AngelTokens, rec: InstrumentRecord, nativeInterval: string, fromSec: number, toSec: number): Promise<{ rows: CandleRow[]; dropped: number }> {
    const nat = NATIVE[nativeInterval];
    if (!nat) throw new AngelError(`unsupported interval ${nativeInterval}`, 'bad_request');
    const env = await this.call('/rest/secure/angelbroking/historical/v1/getCandleData', 'POST', t.apiKey, t.jwt, {
      exchange: rec.exchange,
      symboltoken: rec.token,
      interval: nat.angel,
      fromdate: formatIstMinute(fromSec),
      todate: formatIstMinute(toSec),
    });
    return convertAngelRows(env.data);
  }

  async ltp(t: AngelTokens, rec: InstrumentRecord): Promise<number> {
    const env = await this.call('/rest/secure/angelbroking/order/v1/getLtpData', 'POST', t.apiKey, t.jwt, { exchange: rec.exchange, tradingsymbol: rec.tradingSymbol, symboltoken: rec.token });
    const d = (env.data ?? {}) as Record<string, unknown>;
    const v = Number(d.ltp);
    if (!Number.isFinite(v) || v <= 0) throw new AngelError('no price in ltp response', 'bad_request');
    return v;
  }

  /** Fetch FULL quotes (including opnInterest, tradeVolume, ltp) for up to 50 NFO/BFO tokens per request. */
  async fullQuotes(
    t: AngelTokens,
    exchSeg: string,
    tokens: readonly string[],
  ): Promise<Array<{ symbolToken: string; ltp: number; tradeVolume: number; opnInterest: number }>> {
    const out: Array<{ symbolToken: string; ltp: number; tradeVolume: number; opnInterest: number }> = [];
    for (let i = 0; i < tokens.length; i += 50) {
      const chunk = tokens.slice(i, i + 50);
      const env = await this.call('/rest/secure/angelbroking/market/v1/quote/', 'POST', t.apiKey, t.jwt, {
        mode: 'FULL',
        exchangeTokens: { [exchSeg]: chunk },
      });
      const fetched = (env.data as { fetched?: unknown } | null)?.fetched;
      if (!Array.isArray(fetched)) continue;
      for (const item of fetched) {
        if (!item || typeof item !== 'object') continue;
        const o = item as Record<string, unknown>;
        const symbolToken = typeof o.symbolToken === 'string' ? o.symbolToken : String(o.symbolToken ?? '');
        if (!symbolToken) continue;
        const ltp = Number(o.ltp);
        const tradeVolume = Number(o.tradeVolume);
        const opnInterest = Number(o.opnInterest);
        out.push({
          symbolToken,
          ltp: Number.isFinite(ltp) && ltp >= 0 ? ltp : 0,
          tradeVolume: Number.isFinite(tradeVolume) && tradeVolume >= 0 ? tradeVolume : 0,
          opnInterest: Number.isFinite(opnInterest) && opnInterest >= 0 ? opnInterest : 0,
        });
      }
    }
    return out;
  }
}
