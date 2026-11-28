// Independent, deliberately naive reference implementations used ONLY by the tests.
// They work on plain number[] with NaN = no value, are written straight from the textbook definition
// (loops over explicit windows, no shared helpers with ta.ts) and must never be imported by app code.

export type N = number[];
const nan = (n: number): N => new Array<number>(n).fill(NaN);
const isN = (x: number) => Number.isNaN(x);

export function refSMA(x: ArrayLike<number>, len: number): N {
  const out = nan(x.length);
  for (let i = len - 1; i < x.length; i++) {
    let s = 0;
    let ok = true;
    for (let j = i - len + 1; j <= i; j++) {
      if (isN(x[j])) ok = false;
      s += x[j];
    }
    if (ok) out[i] = s / len;
  }
  return out;
}

function refRecursive(x: ArrayLike<number>, len: number, alpha: number): N {
  const out = nan(x.length);
  let runStart = -1;
  let prev = NaN;
  for (let i = 0; i < x.length; i++) {
    if (isN(x[i])) {
      runStart = -1;
      prev = NaN;
      continue;
    }
    if (runStart < 0) runStart = i;
    const k = i - runStart + 1;
    if (k < len) continue;
    if (k === len) {
      let s = 0;
      for (let j = runStart; j <= i; j++) s += x[j];
      prev = s / len;
    } else {
      prev = alpha * x[i] + (1 - alpha) * prev;
    }
    out[i] = prev;
  }
  return out;
}
export const refEMA = (x: ArrayLike<number>, len: number): N => refRecursive(x, len, 2 / (len + 1));
export const refRMA = (x: ArrayLike<number>, len: number): N => refRecursive(x, len, 1 / len);

export function refStdev(x: ArrayLike<number>, len: number): N {
  const out = nan(x.length);
  for (let i = len - 1; i < x.length; i++) {
    const w: number[] = [];
    for (let j = i - len + 1; j <= i; j++) w.push(x[j]);
    if (w.some(isN)) continue;
    const m = w.reduce((a, b) => a + b, 0) / len;
    out[i] = Math.sqrt(w.reduce((a, b) => a + (b - m) * (b - m), 0) / len);
  }
  return out;
}

export function refHighest(x: ArrayLike<number>, len: number): N {
  const out = nan(x.length);
  for (let i = len - 1; i < x.length; i++) {
    let m = -Infinity;
    let ok = true;
    for (let j = i - len + 1; j <= i; j++) {
      if (isN(x[j])) ok = false;
      m = Math.max(m, x[j]);
    }
    if (ok) out[i] = m;
  }
  return out;
}
export function refLowest(x: ArrayLike<number>, len: number): N {
  const out = nan(x.length);
  for (let i = len - 1; i < x.length; i++) {
    let m = Infinity;
    let ok = true;
    for (let j = i - len + 1; j <= i; j++) {
      if (isN(x[j])) ok = false;
      m = Math.min(m, x[j]);
    }
    if (ok) out[i] = m;
  }
  return out;
}

export function refTR(h: ArrayLike<number>, l: ArrayLike<number>, c: ArrayLike<number>): N {
  const out = nan(h.length);
  for (let i = 0; i < h.length; i++) {
    out[i] = i === 0 ? h[0] - l[0] : Math.max(h[i] - l[i], Math.abs(h[i] - c[i - 1]), Math.abs(l[i] - c[i - 1]));
  }
  return out;
}

/** Wilder ATR written the textbook way: seed = mean of first `len` TRs, then (prev*(len-1)+tr)/len. */
export function refATR(h: ArrayLike<number>, l: ArrayLike<number>, c: ArrayLike<number>, len: number): N {
  const t = refTR(h, l, c);
  const out = nan(h.length);
  let a = 0;
  for (let i = 0; i < t.length; i++) {
    if (i < len - 1) continue;
    if (i === len - 1) {
      a = 0;
      for (let j = 0; j < len; j++) a += t[j];
      a /= len;
    } else a = (a * (len - 1) + t[i]) / len;
    out[i] = a;
  }
  return out;
}

/** Classic Wilder RSI: first averages are plain means of the first `len` gains/losses. */
export function refRSI(x: ArrayLike<number>, len: number): N {
  const out = nan(x.length);
  let g = 0;
  let ls = 0;
  for (let i = 1; i < x.length; i++) {
    const d = x[i] - x[i - 1];
    const gain = Math.max(d, 0);
    const loss = Math.max(-d, 0);
    if (i < len) {
      g += gain;
      ls += loss;
      continue;
    }
    if (i === len) {
      g = (g + gain) / len;
      ls = (ls + loss) / len;
    } else {
      g = (g * (len - 1) + gain) / len;
      ls = (ls * (len - 1) + loss) / len;
    }
    out[i] = ls === 0 ? 100 : 100 - 100 / (1 + g / ls);
  }
  return out;
}

export function refMACD(x: ArrayLike<number>, fast: number, slow: number, sig: number) {
  const f = refEMA(x, fast);
  const s = refEMA(x, slow);
  const m = f.map((v, i) => v - s[i]);
  const sg = refEMA(m, sig);
  return { macd: m, signal: sg, hist: m.map((v, i) => v - sg[i]) };
}

export function refBB(x: ArrayLike<number>, len: number, mult: number) {
  const basis = refSMA(x, len);
  const sd = refStdev(x, len);
  return { basis, upper: basis.map((b, i) => b + mult * sd[i]), lower: basis.map((b, i) => b - mult * sd[i]) };
}

export function refStoch(
  h: ArrayLike<number>,
  l: ArrayLike<number>,
  c: ArrayLike<number>,
  kLen: number,
  kSmooth: number,
  dLen: number,
) {
  const hh = refHighest(h, kLen);
  const ll = refLowest(l, kLen);
  const raw = c.length ? Array.from({ length: c.length }, (_, i) => (hh[i] - ll[i] > 0 ? (100 * (c[i] - ll[i])) / (hh[i] - ll[i]) : NaN)) : [];
  const k = refSMA(raw, kSmooth);
  return { k, d: refSMA(k, dLen) };
}

/** ADX with TradingView seeding: TR smoothed from bar 0, DM from bar 1, ADX = rma(DX). */
export function refADX(h: ArrayLike<number>, l: ArrayLike<number>, c: ArrayLike<number>, len: number) {
  const n = c.length;
  const tr = refTR(h, l, c);
  const pdm = nan(n);
  const mdm = nan(n);
  for (let i = 1; i < n; i++) {
    const up = h[i] - h[i - 1];
    const dn = l[i - 1] - l[i];
    pdm[i] = up > dn && up > 0 ? up : 0;
    mdm[i] = dn > up && dn > 0 ? dn : 0;
  }
  const wilder = (x: N, firstIdx: number): N => {
    const o = nan(n);
    let a = 0;
    for (let i = firstIdx + len - 1; i < n; i++) {
      if (i === firstIdx + len - 1) {
        a = 0;
        for (let j = firstIdx; j <= i; j++) a += x[j];
        a /= len;
      } else a = (a * (len - 1) + x[i]) / len;
      o[i] = a;
    }
    return o;
  };
  const trS = wilder(tr, 0);
  const pS = wilder(pdm, 1);
  const mS = wilder(mdm, 1);
  const plusDI = nan(n);
  const minusDI = nan(n);
  const dx = nan(n);
  for (let i = 0; i < n; i++) {
    if (isN(pS[i]) || isN(trS[i])) continue;
    plusDI[i] = (100 * pS[i]) / trS[i];
    minusDI[i] = (100 * mS[i]) / trS[i];
    const s = plusDI[i] + minusDI[i];
    dx[i] = Math.abs(plusDI[i] - minusDI[i]) / (s === 0 ? 1 : s);
  }
  const first = dx.findIndex((v) => !isN(v));
  const adxS = first < 0 ? nan(n) : wilder(dx, first);
  return { plusDI, minusDI, adx: adxS.map((v) => 100 * v) };
}

/** SuperTrend written Pine-style: direction inferred by comparing the previous line with the previous upper band. */
export function refSupertrend(h: ArrayLike<number>, l: ArrayLike<number>, c: ArrayLike<number>, len: number, mult: number) {
  const n = c.length;
  const atr = refATR(h, l, c, len);
  const upper = nan(n);
  const lower = nan(n);
  const line = nan(n);
  const dir = nan(n); // 1 = up, -1 = down (contract convention)
  for (let i = 0; i < n; i++) {
    if (isN(atr[i])) continue;
    const mid = (h[i] + l[i]) / 2;
    let u = mid + mult * atr[i];
    let lo = mid - mult * atr[i];
    const pu = isN(upper[i - 1] ?? NaN) ? 0 : upper[i - 1];
    const pl = isN(lower[i - 1] ?? NaN) ? 0 : lower[i - 1];
    if (!isN(atr[i - 1] ?? NaN)) {
      lo = lo > pl || c[i - 1] < pl ? lo : pl;
      u = u < pu || c[i - 1] > pu ? u : pu;
    }
    upper[i] = u;
    lower[i] = lo;
    let d: number;
    if (isN(atr[i - 1] ?? NaN)) d = -1;
    else if (line[i - 1] === upper[i - 1]) d = c[i] > u ? 1 : -1;
    else d = c[i] < lo ? -1 : 1;
    dir[i] = d;
    line[i] = d === 1 ? lo : u;
  }
  return { line, dir };
}

/** Per-bar local-date key via Intl (slow but obviously correct); VWAP restarts whenever the key changes. */
export function refVWAP(
  t: ArrayLike<number>,
  h: ArrayLike<number>,
  l: ArrayLike<number>,
  c: ArrayLike<number>,
  v: ArrayLike<number>,
  tz: string,
): N {
  const f = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' });
  const out = nan(c.length);
  let key = '';
  let pv = 0;
  let vv = 0;
  for (let i = 0; i < c.length; i++) {
    const k = f.format(new Date(t[i] * 1000));
    if (k !== key) {
      key = k;
      pv = 0;
      vv = 0;
    }
    pv += ((h[i] + l[i] + c[i]) / 3) * v[i];
    vv += v[i];
    out[i] = vv > 0 ? pv / vv : NaN;
  }
  return out;
}

/** Brute-force pivot: strict on the right, non-strict on the left (see ta.ts). Value placed at p+right. */
export function refPivot(x: ArrayLike<number>, left: number, right: number, high: boolean): N {
  const out = nan(x.length);
  for (let p = left; p + right < x.length; p++) {
    let ok = true;
    for (let j = p - left; j <= p + right && ok; j++) {
      if (j === p) continue;
      if (isN(x[j])) ok = false;
      else if (j < p) ok = high ? x[p] >= x[j] : x[p] <= x[j];
      else ok = high ? x[p] > x[j] : x[p] < x[j];
    }
    if (ok && !isN(x[p])) out[p + right] = x[p];
  }
  return out;
}

export function refCCI(x: ArrayLike<number>, len: number): N {
  const out = nan(x.length);
  for (let i = len - 1; i < x.length; i++) {
    const w: number[] = [];
    for (let j = i - len + 1; j <= i; j++) w.push(x[j]);
    const m = w.reduce((a, b) => a + b, 0) / len;
    const md = w.reduce((a, b) => a + Math.abs(b - m), 0) / len;
    out[i] = md === 0 ? NaN : (x[i] - m) / (0.015 * md);
  }
  return out;
}

export function refOBV(c: ArrayLike<number>, v: ArrayLike<number>): N {
  const out = nan(c.length);
  let acc = 0;
  for (let i = 1; i < c.length; i++) {
    acc += Math.sign(c[i] - c[i - 1]) * v[i];
    out[i] = acc;
  }
  return out;
}

export function refMFI(h: ArrayLike<number>, l: ArrayLike<number>, c: ArrayLike<number>, v: ArrayLike<number>, len: number): N {
  const out = nan(c.length);
  const tp = Array.from({ length: c.length }, (_, i) => (h[i] + l[i] + c[i]) / 3);
  for (let i = len; i < c.length; i++) {
    let pos = 0;
    let neg = 0;
    for (let j = i - len + 1; j <= i; j++) {
      const flow = tp[j] * v[j];
      if (tp[j] > tp[j - 1]) pos += flow;
      else if (tp[j] < tp[j - 1]) neg += flow;
    }
    out[i] = neg === 0 ? 100 : 100 - 100 / (1 + pos / neg);
  }
  return out;
}
