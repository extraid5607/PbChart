// Formatting helpers: time zones, prices, volumes, colours. Pure, no chart dependency.

import type { Interval, SymbolInfo } from '../types';
import { INTERVAL_SECONDS } from '../types';

const dtfCache = new Map<string, Intl.DateTimeFormat>();

function dtf(tz: string, key: string, opts: Intl.DateTimeFormatOptions): Intl.DateTimeFormat {
  const k = `${tz}|${key}`;
  let f = dtfCache.get(k);
  if (!f) {
    try {
      f = new Intl.DateTimeFormat('en-GB', { ...opts, timeZone: tz === 'local' ? undefined : tz });
    } catch {
      f = new Intl.DateTimeFormat('en-GB', { ...opts, timeZone: 'UTC' }); // unknown zone string
    }
    dtfCache.set(k, f);
  }
  return f;
}

/** Daily and larger bars are labelled in the EXCHANGE time zone (a 00:00 UTC bar must not become "yesterday"). */
export function resolveTz(userTz: string, sym: Pick<SymbolInfo, 'tz'>, interval: Interval): string {
  if (userTz === 'exchange' || INTERVAL_SECONDS[interval] >= 86400) return sym.tz;
  return userTz;
}

export const TICK = { Year: 0, Month: 1, DayOfMonth: 2, Time: 3, TimeWithSeconds: 4 } as const;

export function formatTick(tSec: number, tz: string, type: number): string {
  const d = new Date(tSec * 1000);
  switch (type) {
    case TICK.Year:
      return dtf(tz, 'y', { year: 'numeric' }).format(d);
    case TICK.Month:
      return dtf(tz, 'm', { month: 'short' }).format(d);
    case TICK.DayOfMonth:
      return dtf(tz, 'd', { day: 'numeric' }).format(d);
    case TICK.TimeWithSeconds:
      return dtf(tz, 'tss', { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false }).format(d);
    default:
      return dtf(tz, 't', { hour: '2-digit', minute: '2-digit', hour12: false }).format(d);
  }
}

/** crosshair/tooltip time, e.g. "Mon 15 Jan '24  10:30" (time omitted for daily+) */
export function formatCrosshairTime(tSec: number, tz: string, withTime: boolean): string {
  const d = new Date(tSec * 1000);
  const parts = dtf(tz, withTime ? 'ct' : 'cd', withTime
    ? { weekday: 'short', day: '2-digit', month: 'short', year: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false }
    : { weekday: 'short', day: '2-digit', month: 'short', year: '2-digit' }).formatToParts(d);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? '';
  const date = `${get('weekday')} ${get('day')} ${get('month')} '${get('year')}`;
  return withTime ? `${date}  ${get('hour')}:${get('minute')}` : date;
}

export function formatPrice(p: number | null | undefined, precision: number): string {
  if (p === null || p === undefined || !Number.isFinite(p)) return '—';
  return p.toLocaleString('en-US', { minimumFractionDigits: precision, maximumFractionDigits: precision });
}

export function formatVolume(v: number | null | undefined): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return '—';
  const a = Math.abs(v);
  if (a >= 1e9) return (v / 1e9).toFixed(2) + 'B';
  if (a >= 1e6) return (v / 1e6).toFixed(2) + 'M';
  if (a >= 1e3) return (v / 1e3).toFixed(2) + 'K';
  return v.toFixed(a < 10 ? 2 : 0);
}

export function formatPct(p: number | null | undefined): string {
  if (p === null || p === undefined || !Number.isFinite(p)) return '—';
  return (p >= 0 ? '+' : '') + p.toFixed(2) + '%';
}

export function formatCountdown(sec: number): string {
  const s = Math.max(0, Math.floor(sec));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  const mm = String(m).padStart(2, '0');
  const ss = String(r).padStart(2, '0');
  return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}

/** '#rrggbb' or '#rgb' → 'rgba(r,g,b,a)'; other colour strings are returned unchanged */
export function withAlpha(color: string, a: number): string {
  const m = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(color.trim());
  if (!m) return color;
  let h = m[1];
  if (h.length === 3) h = h.split('').map((c) => c + c).join('');
  const n = parseInt(h, 16);
  return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${a})`;
}

export interface Palette {
  bg: string;
  grid: string;
  text: string;
  up: string;
  down: string;
  crosshair: string;
  border: string;
  accent: string;
  panel: string;
  warn: string;
}

/** Reads the active theme from the CSS variables in styles/theme.css (single source of truth). */
export function readPalette(): Palette {
  const cs = typeof document !== 'undefined' ? getComputedStyle(document.documentElement) : null;
  const v = (name: string, fallback: string) => (cs?.getPropertyValue(name).trim() || fallback);
  return {
    bg: v('--chart-bg', '#0d1119'),
    grid: v('--chart-grid', 'rgba(255,255,255,0.05)'),
    text: v('--chart-text', '#8b97ad'),
    up: v('--up', '#26d9a0'),
    down: v('--down', '#f0626f'),
    crosshair: v('--crosshair', '#6b7894'),
    border: v('--border', '#1e2636'),
    accent: v('--accent', '#2ee6b0'),
    panel: v('--panel', '#121722'),
    warn: v('--warn', '#f5b942'),
  };
}
