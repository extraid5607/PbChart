// Drawing model: types, tool definitions, validation of persisted data. No DOM, no chart.

export type ToolCategory = 'lines' | 'fibgann' | 'patterns' | 'forecast' | 'shapes' | 'annotations';

export type ToolId =
  | 'cursor'
  // 2. Trend Line Tools
  | 'trendline'
  | 'ray'
  | 'infoline'
  | 'extline'
  | 'angle'
  | 'hline'
  | 'hray'
  | 'vline'
  | 'crossline'
  | 'channel'
  | 'regression'
  | 'flatchannel'
  | 'disjoint'
  | 'pitchfork'
  | 'pitchfork_in'
  | 'schiff'
  | 'mod_schiff'
  // 3. Fibonacci & Gann Tools
  | 'fib'
  | 'fib_ext'
  | 'fib_channel'
  | 'fib_time'
  | 'fib_fan'
  | 'fib_trend_time'
  | 'fib_circles'
  | 'fib_spiral'
  | 'fib_arcs'
  | 'fib_wedge'
  | 'pitchfan'
  | 'gann_box'
  | 'gann_sq_fixed'
  | 'gann_sq'
  | 'gann_fan'
  // 4. Patterns & Cycles
  | 'xabcd'
  | 'cypher'
  | 'head_shoulders'
  | 'abcd'
  | 'triangle_pat'
  | 'three_drives'
  | 'elliott_impulse'
  | 'elliott_abc'
  | 'elliott_abcde'
  | 'elliott_wxy'
  | 'elliott_wxyz'
  | 'cyclic'
  | 'time_cycles'
  | 'sine'
  // 5. Forecasting & Measurement Tools
  | 'long'
  | 'short'
  | 'forecast'
  | 'bars_pattern'
  | 'ghost'
  | 'projection'
  | 'avwap'
  | 'frvp'
  | 'avp'
  | 'price_range'
  | 'date_range'
  | 'measure'
  // 6. Geometric Shapes, Brushes & Arrows
  | 'brush'
  | 'highlighter'
  | 'arrow'
  | 'arrow_mark'
  | 'arrow_up'
  | 'arrow_down'
  | 'rect'
  | 'rot_rect'
  | 'path'
  | 'circle'
  | 'ellipse'
  | 'polyline'
  | 'triangle'
  | 'arc'
  | 'curve'
  | 'double_curve'
  // 7. Annotation & Content Tools
  | 'text'
  | 'anchored_text'
  | 'note'
  | 'price_note'
  | 'pin'
  | 'table'
  | 'callout'
  | 'comment'
  | 'price_label'
  | 'signpost'
  | 'flag'
  | 'image'
  | 'x_post'
  | 'idea'
  | 'icon';

export type LineStyleName = 'solid' | 'dashed' | 'dotted';

export interface Point {
  /** UNIX seconds (may lie beyond the last bar: drawings extend into the future) */
  t: number;
  p: number;
}

export interface DrawingStyle {
  color: string;
  width: number;
  lineStyle: LineStyleName;
  fill?: string;
  extendLeft?: boolean;
  extendRight?: boolean;
  fontSize?: number;
  levels?: number[];
  showLabels?: boolean;
}

export interface Drawing {
  id: string;
  tool: Exclude<ToolId, 'cursor'>;
  points: Point[];
  style: DrawingStyle;
  text?: string;
  locked?: boolean;
  hidden?: boolean;
  createdAt: number;
}

export const PALETTE = ['#2962ff', '#f59e0b', '#22c55e', '#ef4444', '#a855f7', '#e5e7eb'];
export const FIB_LEVELS = [0, 0.236, 0.382, 0.5, 0.618, 0.786, 1];
export const EXT_FIB_LEVELS = [0, 0.382, 0.5, 0.618, 1, 1.272, 1.618, 2.618];

export interface ToolDef {
  label: string;
  cat: ToolCategory;
  sub: string;
  /** clicks needed to complete (position tools complete on one click and derive the other points) */
  points: number;
  hint: string;
  style: DrawingStyle;
  freehand?: boolean;
  poly?: boolean;
  isText?: boolean;
}

const base = (color: string, extra: Partial<DrawingStyle> = {}): DrawingStyle => ({ color, width: 2, lineStyle: 'solid', ...extra });

type DefOpts = Partial<Pick<ToolDef, 'freehand' | 'poly' | 'isText'>>;
const def = (cat: ToolCategory, sub: string, label: string, points: number, hint: string, style: DrawingStyle, opts: DefOpts = {}): ToolDef => ({
  cat,
  sub,
  label,
  points,
  hint,
  style,
  ...opts,
});

export const TOOL_DEFS: Record<Exclude<ToolId, 'cursor'>, ToolDef> = {
  // 2. Trend Line Tools
  trendline: def('lines', 'Lines', 'Trend line', 2, 'Click the start, then the end (or drag)', base(PALETTE[0])),
  ray: def('lines', 'Lines', 'Ray', 2, 'Click the start, then a point to extend through', base(PALETTE[0], { extendRight: true })),
  infoline: def('lines', 'Lines', 'Info line', 2, 'Click start and end to measure angle, bars & price change', base(PALETTE[0], { showLabels: true })),
  extline: def('lines', 'Lines', 'Extended line', 2, 'Click two points for an infinite line', base(PALETTE[0], { extendLeft: true, extendRight: true })),
  angle: def('lines', 'Lines', 'Trend angle', 2, 'Click origin, then drag to measure angle', base(PALETTE[0], { showLabels: true })),
  hline: def('lines', 'Lines', 'Horizontal line', 1, 'Click to place a price level', base(PALETTE[1], { lineStyle: 'dashed', width: 1 })),
  hray: def('lines', 'Lines', 'Horizontal ray', 1, 'Click to place a horizontal ray extending right', base(PALETTE[1], { extendRight: true })),
  vline: def('lines', 'Lines', 'Vertical line', 1, 'Click to place a time marker', base(PALETTE[5], { lineStyle: 'dashed', width: 1 })),
  crossline: def('lines', 'Lines', 'Crossline', 1, 'Click to place horizontal & vertical cross lines', base(PALETTE[1], { lineStyle: 'dashed', width: 1 })),
  channel: def('lines', 'Channels', 'Parallel channel', 3, 'Click two points for the line, then one for the width', base(PALETTE[0], { width: 2, fill: 'rgba(41,98,255,0.10)' })),
  regression: def('lines', 'Channels', 'Regression trend', 2, 'Click start and end bars for linear regression channel', base('#38bdf8', { width: 1.5, fill: 'rgba(56,189,248,0.10)' })),
  flatchannel: def('lines', 'Channels', 'Flat top/bottom', 3, 'Click base trend points, then flat boundary level', base(PALETTE[0], { width: 1.5, fill: 'rgba(41,98,255,0.10)' })),
  disjoint: def('lines', 'Channels', 'Disjoint channel', 4, 'Click two points for line 1, then two for line 2', base(PALETTE[0], { width: 1.5, fill: 'rgba(41,98,255,0.10)' })),
  pitchfork: def('lines', 'Pitchforks', 'Classic pitchfork', 3, 'Click pivot A, then swing B and swing C', base('#38bdf8', { width: 1.5 })),
  pitchfork_in: def('lines', 'Pitchforks', 'Inside pitchfork', 3, 'Click pivot A, then swing B and swing C', base('#a855f7', { width: 1.5 })),
  schiff: def('lines', 'Pitchforks', 'Schiff pitchfork', 3, 'Click pivot A, then swing B and swing C', base('#f59e0b', { width: 1.5 })),
  mod_schiff: def('lines', 'Pitchforks', 'Modified Schiff pitchfork', 3, 'Click pivot A, then swing B and swing C', base('#22c55e', { width: 1.5 })),

  // 3. Fibonacci & Gann Tools
  fib: def('fibgann', 'Fibonacci', 'Fib retracement', 2, 'Click the swing start, then the swing end', base('#9ca3af', { width: 1, levels: FIB_LEVELS, showLabels: true })),
  fib_ext: def('fibgann', 'Fibonacci', 'Trend-based fib extension', 3, 'Click swing start, swing end, then retracement point', base('#9ca3af', { width: 1, levels: EXT_FIB_LEVELS, showLabels: true })),
  fib_channel: def('fibgann', 'Fibonacci', 'Fib channel', 3, 'Click trend base (2 points), then channel width', base('#9ca3af', { width: 1, levels: [0, 0.382, 0.5, 0.618, 1, 1.618], showLabels: true })),
  fib_time: def('fibgann', 'Fibonacci', 'Fib time zone', 2, 'Click unit interval start and end', base('#f59e0b', { width: 1, showLabels: true })),
  fib_fan: def('fibgann', 'Fibonacci', 'Fib speed resistance fan', 2, 'Click origin and swing target', base('#38bdf8', { width: 1, levels: [0.25, 0.382, 0.5, 0.618, 0.75, 1], showLabels: true })),
  fib_trend_time: def('fibgann', 'Fibonacci', 'Trend-based fib time', 3, 'Click wave start, wave end, and projection start', base('#a855f7', { width: 1, showLabels: true })),
  fib_circles: def('fibgann', 'Fibonacci', 'Fib circles', 2, 'Click center, then outer reference point', base('#22c55e', { width: 1, levels: [0.382, 0.5, 0.618, 1, 1.618], showLabels: true })),
  fib_spiral: def('fibgann', 'Fibonacci', 'Fib spiral', 2, 'Click spiral center, then scale point', base('#ec4899', { width: 1.5 })),
  fib_arcs: def('fibgann', 'Fibonacci', 'Fib speed resistance arcs', 2, 'Click swing start, then swing end', base('#f59e0b', { width: 1, levels: [0.382, 0.5, 0.618, 1], showLabels: true })),
  fib_wedge: def('fibgann', 'Fibonacci', 'Fib wedge', 3, 'Click apex, upper leg, and lower leg', base('#38bdf8', { width: 1, levels: [0.236, 0.382, 0.5, 0.618, 0.786, 1] })),
  pitchfan: def('fibgann', 'Fibonacci', 'Pitchfan', 3, 'Click pivot A, then points B and C', base('#a855f7', { width: 1 })),
  gann_box: def('fibgann', 'Gann', 'Gann box', 2, 'Click start corner and opposite corner', base('#38bdf8', { width: 1, fill: 'rgba(56,189,248,0.06)' })),
  gann_sq_fixed: def('fibgann', 'Gann', 'Gann square fixed', 2, 'Click start corner and opposite corner', base('#f59e0b', { width: 1, fill: 'rgba(245,158,11,0.06)' })),
  gann_sq: def('fibgann', 'Gann', 'Gann square', 2, 'Click start corner and opposite corner', base('#a855f7', { width: 1, fill: 'rgba(168,85,247,0.06)' })),
  gann_fan: def('fibgann', 'Gann', 'Gann fan', 2, 'Click anchor point and 1×1 reference point', base('#22c55e', { width: 1, showLabels: true })),

  // 4. Patterns & Cycles
  xabcd: def('patterns', 'Patterns', 'XABCD pattern', 5, 'Click X, A, B, C, and D pivots', base('#a855f7', { width: 1.5, fill: 'rgba(168,85,247,0.14)', showLabels: true })),
  cypher: def('patterns', 'Patterns', 'Cypher pattern', 5, 'Click X, A, B, C, and D pivots', base('#06b6d4', { width: 1.5, fill: 'rgba(6,182,212,0.14)', showLabels: true })),
  head_shoulders: def('patterns', 'Patterns', 'Head and shoulders', 7, 'Click 7 pivots (Left, L-Shoulder, Neck, Head, Neck, R-Shoulder, Right)', base('#f59e0b', { width: 1.5, fill: 'rgba(245,158,11,0.12)', showLabels: true })),
  abcd: def('patterns', 'Patterns', 'ABCD pattern', 4, 'Click A, B, C, and D pivots', base('#38bdf8', { width: 1.5, showLabels: true })),
  triangle_pat: def('patterns', 'Patterns', 'Triangle pattern', 4, 'Click A, B, C, and D pivots', base('#22c55e', { width: 1.5, fill: 'rgba(34,197,94,0.12)', showLabels: true })),
  three_drives: def('patterns', 'Patterns', 'Three drives pattern', 6, 'Click 6 pivots for the three drives', base('#ec4899', { width: 1.5, showLabels: true })),
  elliott_impulse: def('patterns', 'Patterns', 'Elliott impulse (12345)', 6, 'Click origin 0, then waves 1, 2, 3, 4, 5', base('#2962ff', { width: 1.8, showLabels: true })),
  elliott_abc: def('patterns', 'Patterns', 'Elliott correction (ABC)', 4, 'Click origin 0, then waves A, B, C', base('#f59e0b', { width: 1.8, showLabels: true })),
  elliott_abcde: def('patterns', 'Patterns', 'Elliott triangle (ABCDE)', 6, 'Click origin 0, then waves A, B, C, D, E', base('#22c55e', { width: 1.8, showLabels: true })),
  elliott_wxy: def('patterns', 'Patterns', 'Elliott double combo (WXY)', 4, 'Click origin 0, then waves W, X, Y', base('#a855f7', { width: 1.8, showLabels: true })),
  elliott_wxyz: def('patterns', 'Patterns', 'Elliott triple combo (WXYXZ)', 6, 'Click origin 0, then waves W, X, Y, X, Z', base('#ec4899', { width: 1.8, showLabels: true })),
  cyclic: def('patterns', 'Cycles', 'Cyclic lines', 2, 'Click first and second cycle markers', base('#38bdf8', { width: 1, lineStyle: 'dashed' })),
  time_cycles: def('patterns', 'Cycles', 'Time cycles', 2, 'Click cycle start and end on the time axis', base('#a855f7', { width: 1.5 })),
  sine: def('patterns', 'Cycles', 'Sine line', 2, 'Click trough and peak to project sine wave', base('#22c55e', { width: 1.5 })),

  // 5. Forecasting & Measurement Tools
  long: def('forecast', 'Projection', 'Long position', 1, 'Click the entry; drag handles to set stop & target', base(PALETTE[2], { width: 1 })),
  short: def('forecast', 'Projection', 'Short position', 1, 'Click the entry; drag handles to set stop & target', base(PALETTE[3], { width: 1 })),
  forecast: def('forecast', 'Projection', 'Forecast', 2, 'Click start and target price/date', base('#22c55e', { width: 1.5, showLabels: true })),
  bars_pattern: def('forecast', 'Projection', 'Bars pattern', 2, 'Click pattern start and end bars to project forward', base('#38bdf8', { width: 1.5 })),
  ghost: def('forecast', 'Projection', 'Ghost feed', 2, 'Click reference start and end to project ghost candles', base('#9ca3af', { width: 1.2 })),
  projection: def('forecast', 'Projection', 'Projection', 3, 'Click A, B, and C to project target zone', base('#a855f7', { width: 1.5, fill: 'rgba(168,85,247,0.12)' })),
  avwap: def('forecast', 'Volume-based', 'Anchored VWAP', 1, 'Click any bar to anchor real cumulative VWAP', base('#f59e0b', { width: 2, showLabels: true })),
  frvp: def('forecast', 'Volume-based', 'Fixed range volume profile', 2, 'Click range start and end to compute volume profile', base('#38bdf8', { width: 1, fill: 'rgba(56,189,248,0.28)' })),
  avp: def('forecast', 'Volume-based', 'Anchored volume profile', 1, 'Click start bar to compute volume profile to latest', base('#22c55e', { width: 1, fill: 'rgba(34,197,94,0.28)' })),
  price_range: def('forecast', 'Measurers', 'Price range', 2, 'Click start and end to measure price change', base('#2962ff', { width: 1.5 })),
  date_range: def('forecast', 'Measurers', 'Date range', 2, 'Click start and end to measure bars & duration', base('#2962ff', { width: 1.5 })),
  measure: def('forecast', 'Measurers', 'Date and price range', 2, 'Click the start, then the end (or drag)', base(PALETTE[0], { width: 1 })),

  // 6. Geometric Shapes, Brushes & Arrows
  brush: def('shapes', 'Brushes', 'Brush', 2, 'Click and drag to draw freehand', base('#22c55e', { width: 2 }), { freehand: true }),
  highlighter: def('shapes', 'Brushes', 'Highlighter', 2, 'Click and drag to highlight over chart', base('#f59e0b', { width: 6 }), { freehand: true }),
  arrow: def('shapes', 'Arrows', 'Arrow', 2, 'Click start and arrowhead tip', base(PALETTE[0], { width: 2 })),
  arrow_mark: def('shapes', 'Arrows', 'Arrow marker', 2, 'Click start and bold arrow tip', base(PALETTE[1], { width: 3 })),
  arrow_up: def('shapes', 'Arrows', 'Arrow mark up', 1, 'Click to place an upward arrow mark', base(PALETTE[2], { fontSize: 18 })),
  arrow_down: def('shapes', 'Arrows', 'Arrow mark down', 1, 'Click to place a downward arrow mark', base(PALETTE[3], { fontSize: 18 })),
  rect: def('shapes', 'Shapes', 'Rectangle', 2, 'Click one corner, then the opposite (or drag)', base(PALETTE[0], { width: 1, fill: 'rgba(41,98,255,0.14)' })),
  rot_rect: def('shapes', 'Shapes', 'Rotated rectangle', 3, 'Click two base corners, then height', base(PALETTE[0], { width: 1.5, fill: 'rgba(41,98,255,0.14)' })),
  path: def('shapes', 'Shapes', 'Path', 2, 'Click points to add segments · double-click or Enter to finish', base(PALETTE[0], { width: 2 }), { poly: true }),
  circle: def('shapes', 'Shapes', 'Circle', 2, 'Click center, then drag radius', base(PALETTE[0], { width: 1.5, fill: 'rgba(41,98,255,0.10)' })),
  ellipse: def('shapes', 'Shapes', 'Ellipse', 2, 'Click bounding corners for ellipse', base(PALETTE[4], { width: 1.5, fill: 'rgba(168,85,247,0.10)' })),
  polyline: def('shapes', 'Shapes', 'Polyline', 2, 'Click vertices · double-click or Enter to finish', base(PALETTE[2], { width: 1.5, fill: 'rgba(34,197,94,0.10)' }), { poly: true }),
  triangle: def('shapes', 'Shapes', 'Triangle', 3, 'Click three vertices for triangle', base(PALETTE[1], { width: 1.5, fill: 'rgba(245,158,11,0.12)' })),
  arc: def('shapes', 'Shapes', 'Arc', 3, 'Click start, end, and curve height', base(PALETTE[0], { width: 1.5 })),
  curve: def('shapes', 'Shapes', 'Curve', 3, 'Click start, end, and control point', base('#38bdf8', { width: 2 })),
  double_curve: def('shapes', 'Shapes', 'Double curve', 4, 'Click start, end, control 1, and control 2', base('#a855f7', { width: 2 })),

  // 7. Annotation & Content Tools
  text: def('annotations', 'Text & Labels', 'Text', 1, 'Click to place text', base(PALETTE[5], { fontSize: 14 }), { isText: true }),
  anchored_text: def('annotations', 'Text & Labels', 'Anchored text', 1, 'Click to place anchored text', base(PALETTE[5], { fontSize: 14 }), { isText: true }),
  note: def('annotations', 'Text & Labels', 'Note', 1, 'Click to place a note badge', base('#f59e0b', { fontSize: 12 }), { isText: true }),
  price_note: def('annotations', 'Text & Labels', 'Price note', 1, 'Click to place a price note', base('#38bdf8', { fontSize: 12 }), { isText: true }),
  pin: def('annotations', 'Text & Labels', 'Pin', 1, 'Click to place a chart pin', base('#ef4444', { fontSize: 13 }), { isText: true }),
  table: def('annotations', 'Text & Labels', 'Table', 1, 'Click to place a compact table note', base('#9ca3af', { fontSize: 11 }), { isText: true }),
  callout: def('annotations', 'Text & Labels', 'Callout', 2, 'Click anchor point, then text box position', base('#38bdf8', { fontSize: 12 }), { isText: true }),
  comment: def('annotations', 'Text & Labels', 'Comment', 1, 'Click to place a comment bubble', base('#22c55e', { fontSize: 12 }), { isText: true }),
  price_label: def('annotations', 'Text & Labels', 'Price label', 1, 'Click to pin a price label', base('#2962ff', { fontSize: 12 })),
  signpost: def('annotations', 'Text & Labels', 'Signpost', 1, 'Click to place a signpost', base('#f59e0b', { fontSize: 12 }), { isText: true }),
  flag: def('annotations', 'Text & Labels', 'Flag mark', 1, 'Click to place a flag marker', base('#ef4444', { fontSize: 14 })),
  image: def('annotations', 'Media & Icons', 'Image note', 1, 'Click to place an image/media card', base('#a855f7', { fontSize: 12 }), { isText: true }),
  x_post: def('annotations', 'Media & Icons', 'X post', 1, 'Click to place an X post card', base('#38bdf8', { fontSize: 12 }), { isText: true }),
  idea: def('annotations', 'Media & Icons', 'Idea', 1, 'Click to place a trade idea marker', base('#f59e0b', { fontSize: 12 }), { isText: true }),
  icon: def('annotations', 'Media & Icons', 'Icons & stickers', 1, 'Click to place an icon/emoji sticker', base('#22d3a5', { fontSize: 22 })),
};

export const TOOL_IDS = Object.keys(TOOL_DEFS) as Exclude<ToolId, 'cursor'>[];

export const CHART_ICONS = ['🚀', '🎯', '🔥', '💎', '⚠️', '✅', '❌', '📌', '📈', '📉', '💰', '⚡', '👀', '🏆', '🔔', '⭐', '🟢', '🔴', '⬆️', '⬇️'];

let seq = 0;
export const newDrawingId = (): string => `d${Date.now().toString(36)}${(seq++).toString(36)}`;

export function cloneDrawing(d: Drawing): Drawing {
  return { ...d, points: d.points.map((p) => ({ ...p })), style: { ...d.style, levels: d.style.levels ? [...d.style.levels] : undefined } };
}

const fin = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n);
const COLOR_OK = /^(#[0-9a-f]{3,8}|rgba?\([0-9.,%\s/-]+\)|hsla?\([0-9.,%\s/-]+\))$/i;

/** Accepts anything from storage and returns only well-formed drawings (never throws). */
export function validateDrawings(raw: unknown): Drawing[] {
  if (!Array.isArray(raw)) return [];
  const out: Drawing[] = [];
  for (const r of raw.slice(0, 500)) {
    if (typeof r !== 'object' || r === null) continue;
    const o = r as Record<string, unknown>;
    const tool = o.tool as Drawing['tool'];
    const defItem = TOOL_DEFS[tool];
    if (!defItem || typeof o.id !== 'string' || !Array.isArray(o.points)) continue;
    const pts = o.points
      .filter((p): p is Point => typeof p === 'object' && p !== null && fin((p as Point).t) && fin((p as Point).p))
      .slice(0, 1000)
      .map((p) => ({ t: p.t, p: p.p }));
    if (defItem.freehand || defItem.poly) {
      if (pts.length < 2) continue;
    } else {
      const need = tool === 'long' || tool === 'short' ? 3 : defItem.points;
      if (pts.length !== need) continue;
    }
    const s = typeof o.style === 'object' && o.style !== null ? (o.style as Record<string, unknown>) : {};
    const style: DrawingStyle = { ...defItem.style };
    if (typeof s.color === 'string' && COLOR_OK.test(s.color)) style.color = s.color;
    if (fin(s.width)) style.width = Math.min(6, Math.max(1, Math.round(s.width)));
    if (s.lineStyle === 'solid' || s.lineStyle === 'dashed' || s.lineStyle === 'dotted') style.lineStyle = s.lineStyle;
    if (typeof s.fill === 'string' && COLOR_OK.test(s.fill)) style.fill = s.fill;
    if (typeof s.extendLeft === 'boolean') style.extendLeft = s.extendLeft;
    if (typeof s.extendRight === 'boolean') style.extendRight = s.extendRight;
    if (fin(s.fontSize)) style.fontSize = Math.min(48, Math.max(8, s.fontSize));
    if (Array.isArray(s.levels)) style.levels = s.levels.filter(fin).slice(0, 20);
    if (typeof s.showLabels === 'boolean') style.showLabels = s.showLabels;
    out.push({
      id: o.id,
      tool,
      points: pts,
      style,
      text: typeof o.text === 'string' ? o.text.slice(0, 500) : undefined,
      locked: o.locked === true,
      hidden: o.hidden === true,
      createdAt: fin(o.createdAt) ? o.createdAt : Date.now(),
    });
  }
  return out;
}
