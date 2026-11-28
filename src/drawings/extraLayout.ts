// Layout helpers for the extended TradingView-style drawing tools (trend variants, pitchforks, Fib/Gann, patterns,
// cycles, volume tools, shapes/brushes/arrows, annotations). Pure: takes Drawing + screen points + View.

import { clipLine, fibLevels, formatDuration, lineValueAt, measureStats } from './geometry';
import { EXT_FIB_LEVELS, type Drawing, type DrawingStyle } from './model';
import type { Layout, View } from './layout';

type Pt = { x: number; y: number };

const alpha = (hex: string, a: number): string => {
  const m = /^#([0-9a-f]{6})$/i.exec(hex);
  if (!m) return hex;
  const n = parseInt(m[1], 16);
  return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${a})`;
};

const addHandles = (L: Layout, P: Pt[]) => {
  for (let i = 0; i < P.length; i++) L.handles.push({ id: `p${i}`, x: P[i].x, y: P[i].y });
};

const addClipped = (L: Layout, x1: number, y1: number, x2: number, y2: number, v: View, extL: boolean, extR: boolean, color: string, width: number, dash?: number[]) => {
  const seg = clipLine(x1, y1, x2, y2, v.w, v.h, extL, extR);
  if (seg) L.lines.push({ x1: seg[0], y1: seg[1], x2: seg[2], y2: seg[3], color, width, dash, hit: true });
};

const addArrowHead = (L: Layout, x1: number, y1: number, x2: number, y2: number, color: string, width: number, size = 10) => {
  const ang = Math.atan2(y2 - y1, x2 - x1);
  for (const d of [-0.45, 0.45]) {
    L.lines.push({ x1: x2, y1: y2, x2: x2 - Math.cos(ang + d) * size, y2: y2 - Math.sin(ang + d) * size, color, width, hit: true });
  }
};

const addCurveSegments = (L: Layout, pts: Pt[], color: string, width: number, dash?: number[]) => {
  for (let i = 0; i + 1 < pts.length; i++) {
    L.lines.push({ x1: pts[i].x, y1: pts[i].y, x2: pts[i + 1].x, y2: pts[i + 1].y, color, width, dash, hit: true });
  }
};

const addBadge = (L: Layout, x: number, y: number, text: string, fg: string, bg: string, size = 12, align: 'left' | 'center' | 'right' = 'left') => {
  const w = Math.max(28, text.length * size * 0.62 + 14);
  const lx = align === 'center' ? x - w / 2 : align === 'right' ? x - w : x;
  L.polys.push({ pts: [lx, y - size, lx + w, y - size, lx + w, y + size * 0.7, lx, y + size * 0.7], fill: 'rgba(0,0,0,0)', hit: true });
  L.labels.push({ x, y, text, fg, bg, align, size, bold: true });
};

const addPattern = (L: Layout, P: Pt[], tags: string[], color: string, width: number, fill?: string, dash?: number[], showLabels = true) => {
  addCurveSegments(L, P, color, width, dash);
  if (fill && P.length >= 3) {
    if (P.length === 5) {
      L.polys.push({ pts: [P[0].x, P[0].y, P[1].x, P[1].y, P[2].x, P[2].y], fill, hit: true });
      L.polys.push({ pts: [P[2].x, P[2].y, P[3].x, P[3].y, P[4].x, P[4].y], fill, hit: true });
    } else {
      L.polys.push({ pts: P.flatMap((q) => [q.x, q.y]), fill, hit: true });
    }
  }
  if (showLabels) {
    for (let i = 0; i < P.length; i++) {
      const tag = tags[i] ?? `${i}`;
      const dy = i > 0 && P[i].y < P[i - 1].y ? -12 : 12;
      L.labels.push({ x: P[i].x, y: P[i].y + dy, text: tag, fg: '#ffffff', bg: alpha(color, 0.85), align: 'center', size: 11, bold: true });
    }
  }
  addHandles(L, P);
};

export function layoutExtraDrawing(d: Drawing, P: Pt[], v: View, s: DrawingStyle, dash: number[] | undefined, L: Layout): void {
  const col = s.color;
  const w = s.width;
  const size = s.fontSize ?? 12;

  switch (d.tool) {
    // ---- 2. Trend Line Tools
    case 'infoline': {
      const [a, b] = P;
      const [pa, pb] = d.points;
      const ms = measureStats(pa, pb, v.interval);
      const deg = (-Math.atan2(b.y - a.y, b.x - a.x) * 180) / Math.PI;
      L.lines.push({ x1: a.x, y1: a.y, x2: b.x, y2: b.y, color: col, width: w, dash, hit: true });
      const sign = ms.dPrice >= 0 ? '+' : '−';
      L.labels.push({
        x: (a.x + b.x) / 2,
        y: Math.min(a.y, b.y) - 14,
        text: `${sign}${v.fmt(Math.abs(ms.dPrice))} (${sign}${Math.abs(ms.dPct).toFixed(2)}%) · ${Math.abs(ms.bars)} bars · ${deg.toFixed(1)}°`,
        fg: '#ffffff',
        bg: alpha(col, 0.9),
        align: 'center',
        size: 11,
      });
      addHandles(L, P);
      break;
    }
    case 'extline': {
      addClipped(L, P[0].x, P[0].y, P[1].x, P[1].y, v, true, true, col, w, dash);
      addHandles(L, P);
      break;
    }
    case 'angle': {
      const [a, b] = P;
      const deg = (-Math.atan2(b.y - a.y, b.x - a.x) * 180) / Math.PI;
      L.lines.push({ x1: a.x, y1: a.y, x2: b.x, y2: b.y, color: col, width: w, dash, hit: true });
      L.lines.push({ x1: a.x, y1: a.y, x2: a.x + Math.max(40, Math.abs(b.x - a.x)), y2: a.y, color: col, width: 1, dash: [4, 4] });
      L.labels.push({ x: a.x + 28, y: a.y + (b.y < a.y ? -14 : 14), text: `${deg.toFixed(1)}°`, fg: '#ffffff', bg: alpha(col, 0.85), align: 'left', size: 11 });
      addHandles(L, P);
      break;
    }
    case 'regression': {
      const [a, b] = P;
      const [pa, pb] = d.points;
      const tMin = Math.min(pa.t, pb.t);
      const tMax = Math.max(pa.t, pb.t);
      const bars = (v.candles ?? []).filter((c) => c.t >= tMin && c.t <= tMax);
      let y1 = a.y;
      let y2 = b.y;
      let devPx = 28;
      if (bars.length >= 2) {
        const n = bars.length;
        let sx = 0;
        let sy = 0;
        let sxx = 0;
        let sxy = 0;
        for (let i = 0; i < n; i++) {
          sx += i;
          sy += bars[i].c;
          sxx += i * i;
          sxy += i * bars[i].c;
        }
        const denom = n * sxx - sx * sx || 1;
        const slope = (n * sxy - sx * sy) / denom;
        const intercept = (sy - slope * sx) / n;
        let varSum = 0;
        for (let i = 0; i < n; i++) {
          const err = bars[i].c - (intercept + slope * i);
          varSum += err * err;
        }
        const stdev = Math.sqrt(varSum / n) * 2;
        const pStart = intercept;
        const pEnd = intercept + slope * (n - 1);
        const xs = v.X(bars[0].t);
        const xe = v.X(bars[n - 1].t);
        const ys1 = v.Y(pStart);
        const ys2 = v.Y(pEnd);
        const yu = v.Y(pStart + stdev);
        if (xs !== null && xe !== null && ys1 !== null && ys2 !== null) {
          L.lines.push({ x1: xs, y1: ys1, x2: xe, y2: ys2, color: col, width: w, dash: [4, 3], hit: true });
          if (yu !== null) devPx = Math.abs(ys1 - yu);
          L.polys.push({ pts: [xs, ys1 - devPx, xe, ys2 - devPx, xe, ys2 + devPx, xs, ys1 + devPx], fill: s.fill ?? alpha(col, 0.1), hit: true });
          L.lines.push({ x1: xs, y1: ys1 - devPx, x2: xe, y2: ys2 - devPx, color: col, width: 1, hit: true });
          L.lines.push({ x1: xs, y1: ys1 + devPx, x2: xe, y2: ys2 + devPx, color: col, width: 1, hit: true });
          addHandles(L, P);
          break;
        }
      }
      L.polys.push({ pts: [a.x, y1 - devPx, b.x, y2 - devPx, b.x, y2 + devPx, a.x, y1 + devPx], fill: s.fill ?? alpha(col, 0.1), hit: true });
      L.lines.push({ x1: a.x, y1, x2: b.x, y2, color: col, width: w, dash: [4, 3], hit: true });
      L.lines.push({ x1: a.x, y1: y1 - devPx, x2: b.x, y2: y2 - devPx, color: col, width: 1, hit: true });
      L.lines.push({ x1: a.x, y1: y1 + devPx, x2: b.x, y2: y2 + devPx, color: col, width: 1, hit: true });
      addHandles(L, P);
      break;
    }
    case 'flatchannel': {
      const [a, b, c] = P;
      const flatY = c.y;
      L.polys.push({ pts: [a.x, a.y, b.x, b.y, b.x, flatY, a.x, flatY], fill: s.fill ?? alpha(col, 0.1), hit: true });
      addClipped(L, a.x, a.y, b.x, b.y, v, !!s.extendLeft, !!s.extendRight, col, w, dash);
      addClipped(L, a.x, flatY, b.x, flatY, v, !!s.extendLeft, !!s.extendRight, col, w, dash);
      addHandles(L, P);
      break;
    }
    case 'disjoint': {
      const [a, b, c, dPt] = P;
      L.polys.push({ pts: [a.x, a.y, b.x, b.y, dPt.x, dPt.y, c.x, c.y], fill: s.fill ?? alpha(col, 0.1), hit: true });
      L.lines.push({ x1: a.x, y1: a.y, x2: b.x, y2: b.y, color: col, width: w, dash, hit: true });
      L.lines.push({ x1: c.x, y1: c.y, x2: dPt.x, y2: dPt.y, color: col, width: w, dash, hit: true });
      addHandles(L, P);
      break;
    }
    case 'pitchfork':
    case 'pitchfork_in':
    case 'schiff':
    case 'mod_schiff': {
      const [a, b, c] = P;
      const midBC = { x: (b.x + c.x) / 2, y: (b.y + c.y) / 2 };
      let origin = a;
      if (d.tool === 'schiff') origin = { x: a.x, y: (a.y + b.y) / 2 };
      else if (d.tool === 'mod_schiff') origin = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
      else if (d.tool === 'pitchfork_in') origin = { x: a.x, y: a.y };
      const dx = midBC.x - origin.x;
      const dy = midBC.y - origin.y;
      L.lines.push({ x1: b.x, y1: b.y, x2: c.x, y2: c.y, color: col, width: 1, dash: [4, 4], hit: true });
      addClipped(L, origin.x, origin.y, midBC.x, midBC.y, v, false, true, col, w, dash);
      if (d.tool === 'pitchfork_in') {
        const mb = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
        const mc = { x: (a.x + c.x) / 2, y: (a.y + c.y) / 2 };
        addClipped(L, mb.x, mb.y, mb.x + dx, mb.y + dy, v, false, true, col, 1, dash);
        addClipped(L, mc.x, mc.y, mc.x + dx, mc.y + dy, v, false, true, col, 1, dash);
      } else {
        addClipped(L, b.x, b.y, b.x + dx, b.y + dy, v, false, true, col, w, dash);
        addClipped(L, c.x, c.y, c.x + dx, c.y + dy, v, false, true, col, w, dash);
      }
      addHandles(L, P);
      break;
    }

    // ---- 3. Fibonacci & Gann
    case 'fib_ext': {
      const [a, b, c] = P;
      const [pa, pb, pc] = d.points;
      const diff = pb.p - pa.p;
      const xl = Math.min(a.x, b.x, c.x);
      const xr = Math.max(c.x + 120, b.x);
      L.lines.push({ x1: a.x, y1: a.y, x2: b.x, y2: b.y, color: '#9ca3af', width: 1, dash: [4, 4], hit: true });
      L.lines.push({ x1: b.x, y1: b.y, x2: c.x, y2: c.y, color: '#9ca3af', width: 1, dash: [4, 4], hit: true });
      for (const lv of EXT_FIB_LEVELS) {
        const pr = pc.p + diff * lv;
        const y = v.Y(pr);
        if (y === null) continue;
        L.lines.push({ x1: xl, y1: y, x2: xr, y2: y, color: col, width: 1, hit: true });
        L.labels.push({ x: xr + 4, y: y - 5, text: `${lv} (${v.fmt(pr)})`, fg: col, bg: 'transparent', align: 'left', size: 11 });
      }
      addHandles(L, P);
      break;
    }
    case 'fib_channel': {
      const [a, b, c] = P;
      const [pa, pb, pc] = d.points;
      const off = pc.p - lineValueAt(pa.t, pa.p, pb.t, pb.p, pc.t);
      for (const lv of [0, 0.382, 0.5, 0.618, 1, 1.618]) {
        const y1 = v.Y(pa.p + off * lv);
        const y2 = v.Y(pb.p + off * lv);
        if (y1 !== null && y2 !== null) addClipped(L, a.x, y1, b.x, y2, v, !!s.extendLeft, !!s.extendRight, col, lv === 0 || lv === 1 ? w : 1, dash);
      }
      addHandles(L, P);
      break;
    }
    case 'fib_time': {
      const [a, b] = P;
      const unit = b.x - a.x;
      L.lines.push({ x1: a.x, y1: 0, x2: a.x, y2: v.h, color: col, width: 1, dash: [4, 4], hit: true });
      for (const f of [1, 2, 3, 5, 8, 13, 21, 34]) {
        const x = a.x + unit * f;
        if (x < 0 || x > v.w) continue;
        L.lines.push({ x1: x, y1: 0, x2: x, y2: v.h, color: col, width: 1, hit: true });
        L.labels.push({ x: x + 3, y: 18, text: String(f), fg: col, bg: 'transparent', align: 'left', size: 11 });
      }
      addHandles(L, P);
      break;
    }
    case 'fib_trend_time': {
      const [a, b, c] = P;
      const unit = b.x - a.x;
      L.lines.push({ x1: a.x, y1: a.y, x2: b.x, y2: b.y, color: '#9ca3af', width: 1, dash: [4, 4], hit: true });
      for (const f of [0.382, 0.5, 0.618, 1, 1.618, 2.618]) {
        const x = c.x + unit * f;
        if (x < 0 || x > v.w) continue;
        L.lines.push({ x1: x, y1: 0, x2: x, y2: v.h, color: col, width: 1, hit: true });
        L.labels.push({ x: x + 3, y: 18, text: String(f), fg: col, bg: 'transparent', align: 'left', size: 11 });
      }
      addHandles(L, P);
      break;
    }
    case 'fib_fan': {
      const [a, b] = P;
      L.lines.push({ x1: a.x, y1: a.y, x2: b.x, y2: b.y, color: '#9ca3af', width: 1, dash: [4, 4], hit: true });
      for (const lv of [0.25, 0.382, 0.5, 0.618, 0.75, 1]) {
        const ty = a.y + (b.y - a.y) * lv;
        addClipped(L, a.x, a.y, b.x, ty, v, false, true, col, 1, dash);
      }
      addHandles(L, P);
      break;
    }
    case 'fib_circles': {
      const [a, b] = P;
      const rad = Math.hypot(b.x - a.x, b.y - a.y);
      L.lines.push({ x1: a.x, y1: a.y, x2: b.x, y2: b.y, color: '#9ca3af', width: 1, dash: [4, 4], hit: true });
      for (const lv of [0.382, 0.5, 0.618, 1, 1.618]) {
        const r = rad * lv;
        const pts: Pt[] = [];
        for (let k = 0; k <= 40; k++) {
          const ang = (k / 40) * Math.PI * 2;
          pts.push({ x: a.x + Math.cos(ang) * r, y: a.y + Math.sin(ang) * r });
        }
        addCurveSegments(L, pts, col, 1, dash);
      }
      addHandles(L, P);
      break;
    }
    case 'fib_spiral': {
      const [a, b] = P;
      const baseR = Math.max(8, Math.hypot(b.x - a.x, b.y - a.y) * 0.15);
      const pts: Pt[] = [];
      for (let i = 0; i <= 72; i++) {
        const th = i * 0.22;
        const r = baseR * Math.exp(0.14 * th);
        pts.push({ x: a.x + Math.cos(th) * r, y: a.y + Math.sin(th) * r });
      }
      addCurveSegments(L, pts, col, w, dash);
      addHandles(L, P);
      break;
    }
    case 'fib_arcs': {
      const [a, b] = P;
      const rad = Math.hypot(b.x - a.x, b.y - a.y);
      const dir = b.y >= a.y ? 1 : -1;
      L.lines.push({ x1: a.x, y1: a.y, x2: b.x, y2: b.y, color: '#9ca3af', width: 1, dash: [4, 4], hit: true });
      for (const lv of [0.382, 0.5, 0.618, 1]) {
        const r = rad * lv;
        const pts: Pt[] = [];
        for (let k = 0; k <= 28; k++) {
          const ang = (k / 28) * Math.PI * dir;
          pts.push({ x: b.x + Math.cos(ang) * r, y: b.y + Math.sin(ang) * r });
        }
        addCurveSegments(L, pts, col, 1, dash);
      }
      addHandles(L, P);
      break;
    }
    case 'fib_wedge': {
      const [a, b, c] = P;
      L.lines.push({ x1: a.x, y1: a.y, x2: b.x, y2: b.y, color: col, width: w, hit: true });
      L.lines.push({ x1: a.x, y1: a.y, x2: c.x, y2: c.y, color: col, width: w, hit: true });
      const rad = (Math.hypot(b.x - a.x, b.y - a.y) + Math.hypot(c.x - a.x, c.y - a.y)) / 2;
      const ang1 = Math.atan2(b.y - a.y, b.x - a.x);
      const ang2 = Math.atan2(c.y - a.y, c.x - a.x);
      for (const lv of [0.236, 0.382, 0.5, 0.618, 0.786, 1]) {
        const r = rad * lv;
        const pts: Pt[] = [];
        for (let k = 0; k <= 16; k++) {
          const ang = ang1 + (ang2 - ang1) * (k / 16);
          pts.push({ x: a.x + Math.cos(ang) * r, y: a.y + Math.sin(ang) * r });
        }
        addCurveSegments(L, pts, col, 1, dash);
      }
      addHandles(L, P);
      break;
    }
    case 'pitchfan': {
      const [a, b, c] = P;
      L.lines.push({ x1: b.x, y1: b.y, x2: c.x, y2: c.y, color: '#9ca3af', width: 1, dash: [4, 4], hit: true });
      for (const lv of [0, 0.25, 0.5, 0.75, 1]) {
        addClipped(L, a.x, a.y, b.x + (c.x - b.x) * lv, b.y + (c.y - b.y) * lv, v, false, true, col, lv === 0.5 ? w : 1, dash);
      }
      addHandles(L, P);
      break;
    }
    case 'gann_box':
    case 'gann_sq_fixed':
    case 'gann_sq': {
      const [a, b] = P;
      const x1 = Math.min(a.x, b.x);
      const x2 = Math.max(a.x, b.x);
      const y1 = Math.min(a.y, b.y);
      const y2 = Math.max(a.y, b.y);
      L.polys.push({ pts: [x1, y1, x2, y1, x2, y2, x1, y2], fill: s.fill ?? alpha(col, 0.06), hit: true });
      for (const lv of [0, 0.25, 0.5, 0.75, 1]) {
        const x = x1 + (x2 - x1) * lv;
        const y = y1 + (y2 - y1) * lv;
        L.lines.push({ x1: x, y1, x2: x, y2, color: col, width: lv === 0 || lv === 1 ? w : 1, hit: true });
        L.lines.push({ x1, y1: y, x2, y2: y, color: col, width: lv === 0 || lv === 1 ? w : 1, hit: true });
      }
      L.lines.push({ x1, y1, x2, y2, color: col, width: 1, dash: [4, 4], hit: true });
      L.lines.push({ x1, y1: y2, x2, y2: y1, color: col, width: 1, dash: [4, 4], hit: true });
      addHandles(L, P);
      break;
    }
    case 'gann_fan': {
      const [a, b] = P;
      const dx = b.x - a.x;
      const dy = b.y - a.y;
      for (const ratio of [8, 4, 3, 2, 1, 0.5, 0.333, 0.25, 0.125]) {
        addClipped(L, a.x, a.y, a.x + dx, a.y + dy * ratio, v, false, true, col, ratio === 1 ? w : 1, dash);
      }
      addHandles(L, P);
      break;
    }

    // ---- 4. Patterns & Cycles
    case 'xabcd':
      addPattern(L, P, ['X', 'A', 'B', 'C', 'D'], col, w, s.fill, dash, s.showLabels !== false);
      break;
    case 'cypher':
      addPattern(L, P, ['X', 'A', 'B', 'C', 'D'], col, w, s.fill, dash, s.showLabels !== false);
      break;
    case 'head_shoulders':
      addPattern(L, P, ['1', 'LS', 'N1', 'H', 'N2', 'RS', '7'], col, w, s.fill, dash, s.showLabels !== false);
      if (P.length >= 5) addClipped(L, P[2].x, P[2].y, P[4].x, P[4].y, v, true, true, '#ef4444', 1.5, [5, 4]);
      break;
    case 'abcd':
      addPattern(L, P, ['A', 'B', 'C', 'D'], col, w, undefined, dash, s.showLabels !== false);
      break;
    case 'triangle_pat':
      addPattern(L, P, ['A', 'B', 'C', 'D'], col, w, s.fill, dash, s.showLabels !== false);
      break;
    case 'three_drives':
      addPattern(L, P, ['1', 'A', '2', 'B', '3', 'C'], col, w, undefined, dash, s.showLabels !== false);
      break;
    case 'elliott_impulse':
      addPattern(L, P, ['0', '1', '2', '3', '4', '5'], col, w, undefined, dash, s.showLabels !== false);
      break;
    case 'elliott_abc':
      addPattern(L, P, ['0', 'A', 'B', 'C'], col, w, undefined, dash, s.showLabels !== false);
      break;
    case 'elliott_abcde':
      addPattern(L, P, ['0', 'A', 'B', 'C', 'D', 'E'], col, w, undefined, dash, s.showLabels !== false);
      break;
    case 'elliott_wxy':
      addPattern(L, P, ['0', 'W', 'X', 'Y'], col, w, undefined, dash, s.showLabels !== false);
      break;
    case 'elliott_wxyz':
      addPattern(L, P, ['0', 'W', 'X', 'Y', 'X', 'Z'], col, w, undefined, dash, s.showLabels !== false);
      break;
    case 'cyclic': {
      const step = Math.max(8, Math.abs(P[1].x - P[0].x));
      const start = Math.min(P[0].x, P[1].x);
      for (let x = start; x <= v.w; x += step) {
        if (x >= 0) L.lines.push({ x1: x, y1: 0, x2: x, y2: v.h, color: col, width: 1, dash, hit: true });
      }
      addHandles(L, P);
      break;
    }
    case 'time_cycles': {
      const step = Math.max(12, Math.abs(P[1].x - P[0].x));
      const start = Math.min(P[0].x, P[1].x);
      const r = step / 2;
      for (let cx = start + r; cx - r <= v.w; cx += step) {
        const pts: Pt[] = [];
        for (let k = 0; k <= 20; k++) {
          const ang = Math.PI + (k / 20) * Math.PI;
          pts.push({ x: cx + Math.cos(ang) * r, y: v.h + Math.sin(ang) * r });
        }
        addCurveSegments(L, pts, col, w, dash);
      }
      addHandles(L, P);
      break;
    }
    case 'sine': {
      const [a, b] = P;
      const half = Math.max(10, Math.abs(b.x - a.x));
      const amp = (a.y - b.y) / 2;
      const midY = (a.y + b.y) / 2;
      const pts: Pt[] = [];
      for (let x = Math.max(0, a.x - half); x <= Math.min(v.w, a.x + half * 6); x += 4) {
        const phase = ((x - a.x) / half) * Math.PI - Math.PI / 2;
        pts.push({ x, y: midY - Math.sin(phase) * amp });
      }
      addCurveSegments(L, pts, col, w, dash);
      addHandles(L, P);
      break;
    }

    // ---- 5. Forecasting & Measurement
    case 'forecast': {
      const [a, b] = P;
      const [pa, pb] = d.points;
      const ms = measureStats(pa, pb, v.interval);
      const c = ms.dPrice >= 0 ? '#22c55e' : '#ef4444';
      L.lines.push({ x1: a.x, y1: a.y, x2: b.x, y2: b.y, color: c, width: 2, hit: true });
      addArrowHead(L, a.x, a.y, b.x, b.y, c, 2, 10);
      L.labels.push({
        x: b.x + 8,
        y: b.y,
        text: `${v.fmt(pb.p)} (${ms.dPct >= 0 ? '+' : ''}${ms.dPct.toFixed(2)}%)`,
        fg: '#ffffff',
        bg: alpha(c, 0.9),
        align: 'left',
        size: 11,
      });
      addHandles(L, P);
      break;
    }
    case 'bars_pattern':
    case 'ghost': {
      const [a, b] = P;
      const [pa, pb] = d.points;
      const tMin = Math.min(pa.t, pb.t);
      const tMax = Math.max(pa.t, pb.t);
      const bars = (v.candles ?? []).filter((c) => c.t >= tMin && c.t <= tMax);
      const dx = Math.abs(b.x - a.x);
      if (bars.length >= 2) {
        const pts: Pt[] = [];
        const baseP = bars[0].c;
        const shiftP = pb.p - baseP;
        const xOff = Math.max(a.x, b.x);
        for (let i = 0; i < bars.length; i++) {
          const bx = xOff + (i / (bars.length - 1)) * dx;
          const by = v.Y(bars[i].c + shiftP);
          if (by !== null) pts.push({ x: bx, y: by });
        }
        addCurveSegments(L, pts, col, w, d.tool === 'ghost' ? [3, 3] : undefined);
      }
      L.lines.push({ x1: a.x, y1: a.y, x2: b.x, y2: b.y, color: col, width: 1, dash: [4, 4], hit: true });
      addHandles(L, P);
      break;
    }
    case 'projection': {
      const [a, b, c] = P;
      L.polys.push({ pts: [a.x, a.y, b.x, b.y, c.x, c.y], fill: s.fill ?? alpha(col, 0.14), hit: true });
      L.lines.push({ x1: a.x, y1: a.y, x2: b.x, y2: b.y, color: col, width: w, hit: true });
      L.lines.push({ x1: b.x, y1: b.y, x2: c.x, y2: c.y, color: col, width: w, dash: [4, 4], hit: true });
      addHandles(L, P);
      break;
    }
    case 'avwap': {
      const [a] = P;
      const [pa] = d.points;
      const bars = (v.candles ?? []).filter((c) => c.t >= pa.t);
      if (bars.length >= 1) {
        let pv = 0;
        let vv = 0;
        const pts: Pt[] = [];
        for (const bar of bars) {
          const typ = (bar.h + bar.l + bar.c) / 3;
          const vol = bar.v > 0 ? bar.v : 1;
          pv += typ * vol;
          vv += vol;
          const x = v.X(bar.t);
          const y = v.Y(pv / vv);
          if (x !== null && y !== null) pts.push({ x, y });
        }
        addCurveSegments(L, pts, col, w, dash);
        if (pts.length) {
          const last = pts[pts.length - 1];
          L.labels.push({ x: last.x + 6, y: last.y, text: `AVWAP ${v.fmt(pv / vv)}`, fg: '#0b1220', bg: alpha(col, 0.92), align: 'left', size: 11, bold: true });
        }
      } else {
        L.lines.push({ x1: a.x, y1: a.y, x2: v.w, y2: a.y, color: col, width: w, dash, hit: true });
      }
      addHandles(L, P);
      break;
    }
    case 'frvp':
    case 'avp': {
      const tStart = d.tool === 'frvp' ? Math.min(d.points[0].t, d.points[1].t) : d.points[0].t;
      const tEnd = d.tool === 'frvp' ? Math.max(d.points[0].t, d.points[1].t) : Number.MAX_SAFE_INTEGER;
      const xStart = d.tool === 'frvp' ? Math.min(P[0].x, P[1].x) : P[0].x;
      const xEnd = d.tool === 'frvp' ? Math.max(P[0].x, P[1].x) : v.w;
      const bars = (v.candles ?? []).filter((c) => c.t >= tStart && c.t <= tEnd);
      if (bars.length > 0) {
        let minP = Infinity;
        let maxP = -Infinity;
        for (const bar of bars) {
          if (bar.l < minP) minP = bar.l;
          if (bar.h > maxP) maxP = bar.h;
        }
        const rows = 24;
        const step = (maxP - minP) / rows || 1;
        const buckets = new Float64Array(rows);
        for (const bar of bars) {
          const idx = Math.min(rows - 1, Math.max(0, Math.floor(((bar.h + bar.l + bar.c) / 3 - minP) / step)));
          buckets[idx] += bar.v > 0 ? bar.v : 1;
        }
        let maxV = 0;
        let pocIdx = 0;
        for (let i = 0; i < rows; i++) {
          if (buckets[i] > maxV) {
            maxV = buckets[i];
            pocIdx = i;
          }
        }
        const maxW = Math.max(40, Math.min(180, (xEnd - xStart) * 0.45));
        for (let i = 0; i < rows; i++) {
          if (buckets[i] <= 0 || maxV <= 0) continue;
          const yBot = v.Y(minP + i * step);
          const yTop = v.Y(minP + (i + 1) * step);
          if (yBot === null || yTop === null) continue;
          const bw = (buckets[i] / maxV) * maxW;
          const fill = i === pocIdx ? alpha('#ef4444', 0.65) : s.fill ?? alpha(col, 0.3);
          L.polys.push({ pts: [xStart, yTop, xStart + bw, yTop, xStart + bw, yBot, xStart, yBot], fill, hit: true });
        }
        const pocY = v.Y(minP + (pocIdx + 0.5) * step);
        if (pocY !== null) L.lines.push({ x1: xStart, y1: pocY, x2: xEnd, y2: pocY, color: '#ef4444', width: 1.5, dash: [4, 3], hit: true });
      }
      L.lines.push({ x1: xStart, y1: 0, x2: xStart, y2: v.h, color: col, width: 1, dash: [4, 4], hit: true });
      addHandles(L, P);
      break;
    }
    case 'price_range': {
      const [a, b] = P;
      const [pa, pb] = d.points;
      const ms = measureStats(pa, pb, v.interval);
      const c = ms.dPrice >= 0 ? '#2962ff' : '#ef4444';
      L.polys.push({ pts: [a.x, a.y, b.x, a.y, b.x, b.y, a.x, b.y], fill: alpha(c, 0.14), hit: true });
      const sign = ms.dPrice >= 0 ? '+' : '−';
      L.labels.push({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2, text: `${sign}${v.fmt(Math.abs(ms.dPrice))} (${sign}${Math.abs(ms.dPct).toFixed(2)}%)`, fg: '#ffffff', bg: alpha(c, 0.92), align: 'center', size: 11 });
      addHandles(L, P);
      break;
    }
    case 'date_range': {
      const [a, b] = P;
      const [pa, pb] = d.points;
      const ms = measureStats(pa, pb, v.interval);
      L.polys.push({ pts: [a.x, a.y, b.x, a.y, b.x, b.y, a.x, b.y], fill: alpha(col, 0.14), hit: true });
      L.labels.push({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2, text: `${Math.abs(ms.bars)} bars · ${formatDuration(ms.seconds)}`, fg: '#ffffff', bg: alpha(col, 0.92), align: 'center', size: 11 });
      addHandles(L, P);
      break;
    }

    // ---- 6. Shapes, Brushes & Arrows
    case 'brush':
    case 'highlighter': {
      const c = d.tool === 'highlighter' ? alpha(col, 0.4) : col;
      const lw = d.tool === 'highlighter' ? Math.max(8, w * 2) : w;
      addCurveSegments(L, P, c, lw, dash);
      if (P.length >= 2) L.handles.push({ id: 'p0', x: P[0].x, y: P[0].y }, { id: `p${P.length - 1}`, x: P[P.length - 1].x, y: P[P.length - 1].y });
      break;
    }
    case 'arrow':
    case 'arrow_mark': {
      const [a, b] = P;
      L.lines.push({ x1: a.x, y1: a.y, x2: b.x, y2: b.y, color: col, width: w, dash, hit: true });
      addArrowHead(L, a.x, a.y, b.x, b.y, col, w, d.tool === 'arrow_mark' ? 14 : 10);
      addHandles(L, P);
      break;
    }
    case 'arrow_up':
    case 'arrow_down': {
      const [a] = P;
      addBadge(L, a.x, a.y, d.tool === 'arrow_up' ? '▲' : '▼', col, 'transparent', size, 'center');
      break;
    }
    case 'rot_rect': {
      const [a, b, c] = P;
      const vx = b.x - a.x;
      const vy = b.y - a.y;
      const len = Math.hypot(vx, vy) || 1;
      const nx = -vy / len;
      const ny = vx / len;
      const hProj = (c.x - a.x) * nx + (c.y - a.y) * ny;
      const ox = nx * hProj;
      const oy = ny * hProj;
      const corners: Pt[] = [a, b, { x: b.x + ox, y: b.y + oy }, { x: a.x + ox, y: a.y + oy }];
      L.polys.push({ pts: corners.flatMap((q) => [q.x, q.y]), fill: s.fill ?? alpha(col, 0.14), hit: true });
      addCurveSegments(L, [...corners, corners[0]], col, w, dash);
      addHandles(L, P);
      break;
    }
    case 'path':
    case 'polyline': {
      if (d.tool === 'polyline' && P.length >= 3) {
        L.polys.push({ pts: P.flatMap((q) => [q.x, q.y]), fill: s.fill ?? alpha(col, 0.12), hit: true });
        addCurveSegments(L, [...P, P[0]], col, w, dash);
      } else {
        addCurveSegments(L, P, col, w, dash);
      }
      addHandles(L, P);
      break;
    }
    case 'circle':
    case 'ellipse': {
      const [a, b] = P;
      const cx = d.tool === 'circle' ? a.x : (a.x + b.x) / 2;
      const cy = d.tool === 'circle' ? a.y : (a.y + b.y) / 2;
      const rx = d.tool === 'circle' ? Math.hypot(b.x - a.x, b.y - a.y) : Math.abs(b.x - a.x) / 2;
      const ry = d.tool === 'circle' ? rx : Math.abs(b.y - a.y) / 2;
      const pts: Pt[] = [];
      for (let k = 0; k <= 40; k++) {
        const ang = (k / 40) * Math.PI * 2;
        pts.push({ x: cx + Math.cos(ang) * rx, y: cy + Math.sin(ang) * ry });
      }
      L.polys.push({ pts: pts.flatMap((q) => [q.x, q.y]), fill: s.fill ?? alpha(col, 0.1), hit: true });
      addCurveSegments(L, pts, col, w, dash);
      addHandles(L, P);
      break;
    }
    case 'triangle': {
      L.polys.push({ pts: P.flatMap((q) => [q.x, q.y]), fill: s.fill ?? alpha(col, 0.14), hit: true });
      addCurveSegments(L, [...P, P[0]], col, w, dash);
      addHandles(L, P);
      break;
    }
    case 'arc':
    case 'curve': {
      const [a, b, c] = P;
      const pts: Pt[] = [];
      for (let i = 0; i <= 24; i++) {
        const t = i / 24;
        const mt = 1 - t;
        pts.push({ x: mt * mt * a.x + 2 * mt * t * c.x + t * t * b.x, y: mt * mt * a.y + 2 * mt * t * c.y + t * t * b.y });
      }
      addCurveSegments(L, pts, col, w, dash);
      addHandles(L, P);
      break;
    }
    case 'double_curve': {
      const [a, b, c1, c2] = P;
      const pts: Pt[] = [];
      for (let i = 0; i <= 28; i++) {
        const t = i / 28;
        const mt = 1 - t;
        pts.push({
          x: mt ** 3 * a.x + 3 * mt ** 2 * t * c1.x + 3 * mt * t ** 2 * c2.x + t ** 3 * b.x,
          y: mt ** 3 * a.y + 3 * mt ** 2 * t * c1.y + 3 * mt * t ** 2 * c2.y + t ** 3 * b.y,
        });
      }
      addCurveSegments(L, pts, col, w, dash);
      addHandles(L, P);
      break;
    }

    // ---- 7. Annotations & Media
    case 'callout': {
      const [a, b] = P;
      L.lines.push({ x1: a.x, y1: a.y, x2: b.x, y2: b.y, color: col, width: 1.5, hit: true });
      addBadge(L, b.x, b.y, d.text || 'Callout', '#ffffff', alpha(col, 0.9), size, 'center');
      addHandles(L, P);
      break;
    }
    case 'price_label':
      addBadge(L, P[0].x, P[0].y, v.fmt(d.points[0].p), '#ffffff', alpha(col, 0.92), size, 'left');
      break;
    case 'flag':
      L.lines.push({ x1: P[0].x, y1: P[0].y, x2: P[0].x, y2: P[0].y + 22, color: col, width: 2, hit: true });
      addBadge(L, P[0].x + 2, P[0].y, '⚑', col, 'transparent', size, 'left');
      break;
    case 'icon':
      addBadge(L, P[0].x, P[0].y, d.text || '🚀', '#ffffff', 'transparent', size, 'center');
      break;
    default: {
      const prefix: Record<string, string> = {
        anchored_text: 'Text',
        note: '📝 Note',
        price_note: `📝 ${v.fmt(d.points[0].p)}`,
        pin: '📌 Pin',
        table: '⊞ Table',
        comment: '💬 Comment',
        signpost: '🪧 Sign',
        image: '🖼 Image',
        x_post: '𝕏 Post',
        idea: '💡 Idea',
      };
      const label = d.text ? (d.tool === 'price_note' ? `${v.fmt(d.points[0].p)} · ${d.text}` : d.text) : prefix[d.tool] ?? 'Note';
      addBadge(L, P[0].x, P[0].y, label, '#ffffff', alpha(col, 0.88), size, 'left');
      break;
    }
  }
}
