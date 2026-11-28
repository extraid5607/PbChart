// Turns a Drawing into screen-space primitives (lines, polygons, labels, handles) for a given View.
// Used by BOTH the renderer and hit-testing, so what you click is exactly what you see. Pure: no DOM, no chart.

import { clipLine, distToSegment, fibLevels, formatDuration, lineValueAt, measureStats, pointInPoly, positionStats } from './geometry';
import type { Candle } from '../types';
import { FIB_LEVELS, type Drawing, type Point } from './model';
import { layoutExtraDrawing } from './extraLayout';

export interface View {
  /** pane size in CSS px */
  w: number;
  h: number;
  X: (t: number) => number | null;
  Y: (p: number) => number | null;
  interval: number;
  fmt: (p: number) => string;
  candles?: readonly Candle[];
}

export interface RLine {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  color: string;
  width: number;
  dash?: number[];
  hit?: boolean;
}
export interface RPoly {
  pts: number[];
  fill: string;
  hit?: boolean;
}
export interface RLabel {
  x: number;
  y: number;
  text: string;
  fg: string;
  bg: string;
  align: 'left' | 'center' | 'right';
  size: number;
  bold?: boolean;
}
export interface Handle {
  id: string;
  x: number;
  y: number;
}
export interface Layout {
  lines: RLine[];
  polys: RPoly[];
  labels: RLabel[];
  handles: Handle[];
}

const DASH = { solid: undefined, dashed: [6, 4], dotted: [1.5, 3] } as const;
const FIB_COLORS: Record<number, string> = { 0: '#9ca3af', 0.236: '#ef4444', 0.382: '#f59e0b', 0.5: '#22c55e', 0.618: '#14b8a6', 0.786: '#3b82f6', 1: '#9ca3af', 1.272: '#a855f7', 1.618: '#ec4899', 2.618: '#f97316' };
export const UP_BLUE = '#2962ff';
export const DOWN_RED = '#ef4444';
const GREEN = '#22c55e';

const alpha = (hex: string, a: number): string => {
  const m = /^#([0-9a-f]{6})$/i.exec(hex);
  if (!m) return hex;
  const n = parseInt(m[1], 16);
  return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${a})`;
};

const rectPoly = (x1: number, y1: number, x2: number, y2: number): number[] => [x1, y1, x2, y1, x2, y2, x1, y2];

export function emptyLayout(): Layout {
  return { lines: [], polys: [], labels: [], handles: [] };
}

/** default stop/target for a freshly clicked position tool: `risk` (default 1% of price) below/above, 2× that as target, 20 bars wide */
export function defaultPosition(entry: Point, side: 'long' | 'short', interval: number, riskOverride?: number): Point[] {
  const risk = riskOverride && riskOverride > 0 ? riskOverride : entry.p * 0.01;
  const sign = side === 'long' ? 1 : -1;
  return [{ ...entry }, { t: entry.t, p: entry.p - sign * risk }, { t: entry.t + interval * 20, p: entry.p + sign * risk * 2 }];
}

export function layoutDrawing(d: Drawing, v: View): Layout {
  const L = emptyLayout();
  const s = d.style;
  const dash = s.lineStyle === 'solid' ? undefined : [...DASH[s.lineStyle]!];
  const size = s.fontSize ?? 12;

  // one-axis tools only need one coordinate
  if (d.tool === 'hline') {
    const y = v.Y(d.points[0].p);
    if (y !== null) L.lines.push({ x1: 0, y1: y, x2: v.w, y2: y, color: s.color, width: s.width, dash, hit: true });
    return L;
  }
  if (d.tool === 'hray') {
    const x = v.X(d.points[0].t);
    const y = v.Y(d.points[0].p);
    if (x !== null && y !== null) {
      L.lines.push({ x1: Math.max(0, x), y1: y, x2: v.w, y2: y, color: s.color, width: s.width, dash, hit: true });
      L.handles.push({ id: 'p0', x, y });
    }
    return L;
  }
  if (d.tool === 'vline') {
    const x = v.X(d.points[0].t);
    if (x !== null) L.lines.push({ x1: x, y1: 0, x2: x, y2: v.h, color: s.color, width: s.width, dash, hit: true });
    return L;
  }
  if (d.tool === 'crossline') {
    const x = v.X(d.points[0].t);
    const y = v.Y(d.points[0].p);
    if (x !== null && y !== null) {
      L.lines.push({ x1: 0, y1: y, x2: v.w, y2: y, color: s.color, width: s.width, dash, hit: true });
      L.lines.push({ x1: x, y1: 0, x2: x, y2: v.h, color: s.color, width: s.width, dash, hit: true });
      L.handles.push({ id: 'p0', x, y });
    }
    return L;
  }

  const sp = d.points.map((p) => ({ x: v.X(p.t), y: v.Y(p.p) }));
  if (sp.some((q) => q.x === null || q.y === null)) return L;
  const P = sp as { x: number; y: number }[];

  switch (d.tool) {
    case 'trendline':
    case 'ray': {
      const [a, b] = P;
      const seg = clipLine(a.x, a.y, b.x, b.y, v.w, v.h, !!s.extendLeft, d.tool === 'ray' ? true : !!s.extendRight);
      if (seg) L.lines.push({ x1: seg[0], y1: seg[1], x2: seg[2], y2: seg[3], color: s.color, width: s.width, dash, hit: true });
      L.handles.push({ id: 'p0', x: a.x, y: a.y }, { id: 'p1', x: b.x, y: b.y });
      break;
    }
    case 'rect': {
      const [a, b] = P;
      L.polys.push({ pts: rectPoly(a.x, a.y, b.x, b.y), fill: s.fill ?? alpha(s.color, 0.14), hit: true });
      const edges: [number, number, number, number][] = [
        [a.x, a.y, b.x, a.y],
        [b.x, a.y, b.x, b.y],
        [b.x, b.y, a.x, b.y],
        [a.x, b.y, a.x, a.y],
      ];
      for (const e of edges) L.lines.push({ x1: e[0], y1: e[1], x2: e[2], y2: e[3], color: s.color, width: s.width, dash, hit: true });
      L.handles.push({ id: 'a', x: a.x, y: a.y }, { id: 'b', x: b.x, y: b.y }, { id: 'c', x: b.x, y: a.y }, { id: 'd', x: a.x, y: b.y });
      break;
    }
    case 'fib': {
      const [a, b] = P;
      const [pa, pb] = d.points;
      const levels = fibLevels(pa.p, pb.p, s.levels && s.levels.length ? s.levels : FIB_LEVELS);
      const xl = Math.min(a.x, b.x);
      const xr = s.extendRight ? v.w : Math.max(a.x, b.x);
      const ys: { y: number; level: number; price: number }[] = [];
      for (const lv of levels) {
        const y = v.Y(lv.price);
        if (y !== null) ys.push({ y, level: lv.level, price: lv.price });
      }
      for (let i = 0; i + 1 < ys.length; i++) {
        const c = FIB_COLORS[ys[i + 1].level] ?? s.color;
        L.polys.push({ pts: rectPoly(xl, ys[i].y, xr, ys[i + 1].y), fill: alpha(c.startsWith('#') ? c : '#9ca3af', 0.08), hit: true });
      }
      for (const y of ys) {
        const c = FIB_COLORS[y.level] ?? s.color;
        L.lines.push({ x1: xl, y1: y.y, x2: xr, y2: y.y, color: c, width: 1, hit: true });
        if (s.showLabels !== false) L.labels.push({ x: xl + 4, y: y.y - 7, text: `${y.level} (${v.fmt(y.price)})`, fg: c, bg: 'transparent', align: 'left', size: 11 });
      }
      L.lines.push({ x1: a.x, y1: a.y, x2: b.x, y2: b.y, color: '#9ca3af', width: 1, dash: [4, 4], hit: true });
      L.handles.push({ id: 'p0', x: a.x, y: a.y }, { id: 'p1', x: b.x, y: b.y });
      break;
    }
    case 'long':
    case 'short': {
      const side = d.tool;
      const [e, st, tg] = d.points;
      const x0 = P[0].x;
      const x1 = P[2].x;
      const yE = P[0].y;
      const yS = P[1].y;
      const yT = P[2].y;
      const stats = positionStats(e.p, st.p, tg.p, side);
      L.polys.push({ pts: rectPoly(x0, yE, x1, yT), fill: alpha(GREEN, 0.16), hit: true });
      L.polys.push({ pts: rectPoly(x0, yE, x1, yS), fill: alpha(DOWN_RED, 0.16), hit: true });
      L.lines.push({ x1: x0, y1: yE, x2: x1, y2: yE, color: '#cbd5e1', width: 1.5, hit: true });
      L.lines.push({ x1: x0, y1: yS, x2: x1, y2: yS, color: DOWN_RED, width: 1, hit: true });
      L.lines.push({ x1: x0, y1: yT, x2: x1, y2: yT, color: GREEN, width: 1, hit: true });
      const cx = (x0 + x1) / 2;
      L.labels.push({ x: cx, y: (yE + yT) / 2, text: `Target ${v.fmt(tg.p)}  (${stats.rewardPct >= 0 ? '+' : ''}${stats.rewardPct.toFixed(2)}%)`, fg: '#ffffff', bg: alpha('#15803d', 0.9), align: 'center', size: 11 });
      L.labels.push({ x: cx, y: (yE + yS) / 2, text: `Stop ${v.fmt(st.p)}  (${stats.riskPct >= 0 ? '-' : '+'}${Math.abs(stats.riskPct).toFixed(2)}%)`, fg: '#ffffff', bg: alpha('#b91c1c', 0.9), align: 'center', size: 11 });
      L.labels.push({ x: cx, y: yE, text: `${side === 'long' ? 'Long' : 'Short'}  ·  R:R ${stats.valid ? stats.rr.toFixed(2) : '—'}`, fg: '#0b1220', bg: 'rgba(226,232,240,0.95)', align: 'center', size: 11, bold: true });
      L.handles.push({ id: 'e', x: x0, y: yE }, { id: 'stop', x: x1, y: yS }, { id: 'tgt', x: x1, y: yT }, { id: 'w', x: x1, y: yE });
      break;
    }
    case 'text': {
      const [a] = P;
      const text = d.text || 'Text';
      const w = text.length * size * 0.6 + 12;
      L.polys.push({ pts: rectPoly(a.x - 2, a.y - size, a.x + w, a.y + size * 0.6), fill: 'rgba(0,0,0,0)', hit: true });
      L.labels.push({ x: a.x, y: a.y, text, fg: s.color, bg: 'transparent', align: 'left', size, bold: true });
      break;
    }
    case 'measure': {
      const [a, b] = P;
      const [pa, pb] = d.points;
      const ms = measureStats(pa, pb, v.interval);
      const color = ms.dPrice >= 0 ? UP_BLUE : DOWN_RED;
      L.polys.push({ pts: rectPoly(a.x, a.y, b.x, b.y), fill: alpha(color, 0.14), hit: true });
      L.lines.push({ x1: a.x, y1: a.y, x2: b.x, y2: b.y, color, width: 1.5, hit: true });
      const sign = ms.dPrice >= 0 ? '+' : '−';
      L.labels.push({
        x: (a.x + b.x) / 2,
        y: ms.dPrice >= 0 ? Math.min(a.y, b.y) - 16 : Math.max(a.y, b.y) + 16,
        text: `${sign}${v.fmt(Math.abs(ms.dPrice))} (${sign}${Math.abs(ms.dPct).toFixed(2)}%) · ${Math.abs(ms.bars)} bars · ${formatDuration(ms.seconds)}`,
        fg: '#ffffff',
        bg: alpha(color, 0.92),
        align: 'center',
        size: 11,
      });
      L.handles.push({ id: 'p0', x: a.x, y: a.y }, { id: 'p1', x: b.x, y: b.y });
      break;
    }
    case 'channel': {
      const [a, b, c] = P;
      const [pa, pb, pc] = d.points;
      const off = pc.p - lineValueAt(pa.t, pa.p, pb.t, pb.p, pc.t);
      const yo = v.Y(pa.p + off);
      const yb2 = v.Y(pb.p + off);
      if (yo === null || yb2 === null) break;
      const extL = !!s.extendLeft;
      const extR = !!s.extendRight;
      L.polys.push({ pts: [a.x, a.y, b.x, b.y, b.x, yb2, a.x, yo], fill: s.fill ?? alpha(s.color, 0.1), hit: true });
      const main = clipLine(a.x, a.y, b.x, b.y, v.w, v.h, extL, extR);
      const par = clipLine(a.x, yo, b.x, yb2, v.w, v.h, extL, extR);
      const mid = clipLine(a.x, (a.y + yo) / 2, b.x, (b.y + yb2) / 2, v.w, v.h, extL, extR);
      if (main) L.lines.push({ x1: main[0], y1: main[1], x2: main[2], y2: main[3], color: s.color, width: s.width, dash, hit: true });
      if (par) L.lines.push({ x1: par[0], y1: par[1], x2: par[2], y2: par[3], color: s.color, width: s.width, dash, hit: true });
      if (mid) L.lines.push({ x1: mid[0], y1: mid[1], x2: mid[2], y2: mid[3], color: s.color, width: 1, dash: [4, 4] });
      L.handles.push({ id: 'p0', x: a.x, y: a.y }, { id: 'p1', x: b.x, y: b.y }, { id: 'p2', x: c.x, y: c.y });
      break;
    }
    default:
      layoutExtraDrawing(d, P, v, s, dash, L);
  }
  return L;
}

// ------------------------------------------------------------------ hit testing

export function hitBody(L: Layout, x: number, y: number, tol: number): boolean {
  for (const ln of L.lines) if (ln.hit && distToSegment(x, y, ln.x1, ln.y1, ln.x2, ln.y2) <= tol) return true;
  for (const pg of L.polys) if (pg.hit && pointInPoly(x, y, pg.pts)) return true;
  return false;
}

export function hitHandle(L: Layout, x: number, y: number, radius: number): Handle | null {
  let best: Handle | null = null;
  let bd = radius;
  for (const h of L.handles) {
    const dd = Math.hypot(h.x - x, h.y - y);
    if (dd <= bd) {
      bd = dd;
      best = h;
    }
  }
  return best;
}

// ------------------------------------------------------------------ editing

export function moveDrawing(d: Drawing, dt: number, dp: number): Drawing {
  if (d.tool === 'hline') return { ...d, points: d.points.map((p) => ({ t: p.t, p: p.p + dp })) };
  if (d.tool === 'vline') return { ...d, points: d.points.map((p) => ({ t: p.t + dt, p: p.p })) };
  return { ...d, points: d.points.map((p) => ({ t: p.t + dt, p: p.p + dp })) };
}

/** Moves one handle to (t,p), returning the edited drawing. */
export function applyHandle(d: Drawing, id: string, t: number, p: number, interval: number): Drawing {
  const pts = d.points.map((q) => ({ ...q }));
  switch (d.tool) {
    case 'rect':
      if (id === 'a') pts[0] = { t, p };
      else if (id === 'b') pts[1] = { t, p };
      else if (id === 'c') {
        pts[1].t = t;
        pts[0].p = p;
      } else if (id === 'd') {
        pts[0].t = t;
        pts[1].p = p;
      }
      break;
    case 'long':
    case 'short':
      if (id === 'stop') pts[1].p = p;
      else if (id === 'tgt') pts[2].p = p;
      else if (id === 'w') pts[2].t = Math.max(t, pts[0].t + interval);
      break;
    default: {
      const i = Number(id.slice(1));
      if (Number.isInteger(i) && pts[i]) pts[i] = { t, p };
    }
  }
  return { ...d, points: pts };
}
