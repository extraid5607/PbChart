// A fake Groww for tests and the offline demo: serves the few endpoints the hub uses, from memory, with SYNTHETIC prices.
// It is injected as the hub's `fetchImpl`, so nothing touches the network. Never point a real deployment at this.

import { totp } from '../totp';

export const GROWW_MOCK = {
  apiKey: 'GROWWAPIKEY-0123456789ABCDEF',
  apiSecret: 'APISECRET-ZYXWVUTSRQ',
  token: 'ACCESSTOKEN-0123456789-SECRET',
  totpSecret: 'JBSWY3DPEHPK3PXP',
};

export const GROWW_MOCK_CSV = [
  'exchange,exchange_token,trading_symbol,groww_symbol,name,instrument_type,segment,series,tick_size',
  'NSE,2885,RELIANCE,NSE-RELIANCE,Reliance Industries Ltd,EQ,CASH,EQ,5',
  'NSE,11536,TCS,NSE-TCS,Tata Consultancy Services Ltd,EQ,CASH,EQ,5',
  'NSE,26000,NIFTY,NSE-NIFTY,Nifty 50,IDX,CASH,,0',
].join('\n');

export interface GrowwMockState {
  calls: Array<{ url: string; body: unknown }>;
  ltpCalls: number;
  price: number;
  tokenRequests: Array<{ key_type: string; totp?: string }>;
}

export function fakeGroww(): { fetchImpl: typeof fetch; st: GrowwMockState } {
  const st: GrowwMockState = { calls: [], ltpCalls: 0, price: 2901.5, tokenRequests: [] };
  const json = (status: number, body: unknown): Response => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = String(input);
    const u = new URL(url);
    const h = Object.fromEntries([...new Headers(init?.headers).entries()]);
    const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as unknown) : undefined;
    st.calls.push({ url, body });
    if (u.pathname.endsWith('/instrument.csv')) return new Response(GROWW_MOCK_CSV);
    if (u.pathname === '/v1/token/api/access') {
      if (h.authorization !== `Bearer ${GROWW_MOCK.apiKey}`) return json(401, { error: { message: 'Invalid API key' } });
      const b = body as { key_type: string; totp?: string };
      st.tokenRequests.push(b);
      if (b.key_type === 'totp') {
        // this moment's code (± one step for a boundary)
        const now = Date.now() / 1000;
        if (![-30, 0, 30].some((d) => totp(GROWW_MOCK.totpSecret, now + d) === b.totp)) return json(400, { error: { message: 'bad', displayMessage: 'Invalid TOTP code' } });
      } else return json(400, { error: { displayMessage: 'This test server only knows the code login' } });
      return json(200, { token: GROWW_MOCK.token, expiry: null });
    }
    if (h.authorization !== `Bearer ${GROWW_MOCK.token}`) return json(401, { error: { message: 'Invalid token' } });
    if (u.pathname === '/v1/live-data/ltp') {
      st.ltpCalls++;
      const keys = (u.searchParams.get('exchange_symbols') ?? '').split(',');
      return json(200, { status: 'SUCCESS', payload: Object.fromEntries(keys.map((k) => [k, st.price])) });
    }
    if (u.pathname === '/v1/historical/candles') {
      // honour the requested window (IST wall-clock "YYYY-MM-DD HH:MM:SS") with a 5-minute grid, so the hub's own time checks pass at any hour
      const istSec = (v: string | null): number | null => {
        const m = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})$/.exec(v ?? '');
        return m ? Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]) / 1000 - 19800 : null;
      };
      const start = istSec(u.searchParams.get('start_time'));
      const end = istSec(u.searchParams.get('end_time'));
      if (start === null || end === null) return json(400, { error: { displayMessage: 'bad window' } });
      // only NSE session bars (Mon–Fri 09:15–15:30 IST), newest first, at most 60
      const inSession = (t: number): boolean => {
        const ist = new Date((t + 19800) * 1000);
        const mins = ist.getUTCHours() * 60 + ist.getUTCMinutes();
        const dow = ist.getUTCDay();
        return dow >= 1 && dow <= 5 && mins >= 9 * 60 + 15 && mins < 15 * 60 + 30;
      };
      const last = Math.floor(Math.min(end, Date.now() / 1000) / 300) * 300 - 300;
      const candles: number[][] = [];
      for (let t = last; t >= start && candles.length < 60; t -= 300) if (inSession(t)) candles.unshift([t, 100 + candles.length, 102 + candles.length, 99 + candles.length, 101 + candles.length, 1000]);
      return json(200, { payload: { candles } });
    }
    return json(404, { message: 'nope' });
  }) as typeof fetch;
  return { fetchImpl, st };
}
