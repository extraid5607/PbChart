// Compact number formatting for footprint cells and profile labels.

export function fmtQty(v: number): string {
  if (!Number.isFinite(v)) return '';
  const a = Math.abs(v);
  const trim = (x: number, d: number): string => Number(x.toFixed(d)).toString();
  if (a >= 1e9) return trim(v / 1e9, a >= 1e10 ? 0 : 1) + 'B';
  if (a >= 1e6) return trim(v / 1e6, a >= 1e7 ? 0 : 1) + 'M';
  if (a >= 1e4) return trim(v / 1e3, 0) + 'K';
  if (a >= 1e3) return trim(v / 1e3, 1) + 'K';
  if (a >= 100) return trim(v, 0);
  if (a >= 10) return trim(v, 1);
  if (a >= 1) return trim(v, 2);
  if (a >= 0.01) return trim(v, 3);
  if (a === 0) return '0';
  return v.toPrecision(2);
}

export function fmtSigned(v: number): string {
  if (!Number.isFinite(v)) return '';
  return (v > 0 ? '+' : v < 0 ? '−' : '') + fmtQty(Math.abs(v));
}
