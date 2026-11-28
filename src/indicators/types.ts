// Contract shared by built-in indicators, Smart-Money overlays, and AI/user scripts.
// All numeric series are Float64Array with NaN meaning "no value" (gap / warm-up).

export interface CandleArrays {
  /** bar open times, UNIX seconds UTC */
  t: Float64Array;
  o: Float64Array;
  h: Float64Array;
  l: Float64Array;
  c: Float64Array;
  v: Float64Array;
  length: number;
  /** bar length in seconds (e.g. 300 for 5m) */
  intervalSec: number;
  /** IANA timezone used for session boundaries (VWAP resets etc.) */
  tz: string;
}

export type InputType = 'int' | 'float' | 'bool' | 'select' | 'color' | 'source';

export interface InputDef {
  key: string;
  label: string;
  type: InputType;
  default: number | boolean | string;
  min?: number;
  max?: number;
  step?: number;
  /** for type 'select' (and 'source': open|high|low|close|hl2|hlc3|ohlc4|volume) */
  options?: string[];
}

export type InputValues = Record<string, number | boolean | string>;

export type PlotStyle = 'line' | 'histogram' | 'area' | 'step' | 'circles' | 'cross';

export interface Plot {
  /** unique within the result; referenced by fills */
  id: string;
  title: string;
  data: Float64Array;
  color: string;
  style: PlotStyle;
  /** line width in px (1–4) */
  width?: number;
  lineStyle?: 'solid' | 'dashed' | 'dotted';
  /** per-bar colours for histograms/lines; null/undefined entry => `color` */
  colors?: (string | null)[];
  /** histogram base (default 0) */
  base?: number;
  /** hide from the legend value row */
  hidden?: boolean;
}

export interface HLine {
  value: number;
  color?: string;
  style?: 'solid' | 'dashed' | 'dotted';
  title?: string;
}

/** Filled band between two plots (Bollinger, Keltner, Ichimoku cloud, ...). */
export interface Fill {
  a: string; // plot id
  b: string; // plot id
  /** colour when a >= b */
  up: string;
  /** colour when a < b (defaults to `up`) */
  down?: string;
}

export interface BoxShape {
  kind: 'box';
  /** left/right edge times (UNIX s). t2 = null extends to the right edge of the chart */
  t1: number;
  t2: number | null;
  p1: number;
  p2: number;
  fill: string;
  border?: string;
  text?: string;
  textColor?: string;
}

export interface LineShape {
  kind: 'line';
  t1: number;
  p1: number;
  /** null extends to the right edge (horizontal ray when p2 === p1) */
  t2: number | null;
  p2: number;
  color: string;
  width?: number;
  style?: 'solid' | 'dashed' | 'dotted';
}

export interface LabelShape {
  kind: 'label';
  t: number;
  p: number;
  text: string;
  color?: string;
  bg?: string;
  /** where the label sits relative to (t,p) */
  position?: 'above' | 'below' | 'center' | 'right';
  /** font px (default 11) */
  size?: number;
}

export interface MarkerShape {
  kind: 'marker';
  t: number;
  shape: 'arrowUp' | 'arrowDown' | 'circle' | 'square';
  position: 'aboveBar' | 'belowBar';
  color: string;
  text?: string;
}

export type Shape = BoxShape | LineShape | LabelShape | MarkerShape;

export interface IndicatorResult {
  plots: Plot[];
  hlines?: HLine[];
  fills?: Fill[];
  /** zones, lines, labels, markers anchored in time/price space */
  shapes?: Shape[];
  /** recolour candles (index-aligned; null => leave unchanged). Overlay indicators only */
  barColors?: (string | null)[];
}

export type IndicatorGroup =
  | 'Trend'
  | 'Momentum'
  | 'Volatility'
  | 'Volume'
  | 'Structure'
  | 'Smart Money'
  | 'Custom';

export interface IndicatorDef {
  id: string;
  name: string;
  /** short label for the chart legend, e.g. "EMA" */
  shortName: string;
  group: IndicatorGroup;
  /** true = drawn on the price pane, false = own pane below */
  overlay: boolean;
  inputs: InputDef[];
  /** one-line description for the picker */
  description?: string;
  /**
   * Must be CAUSAL: value at bar i may only depend on bars <= i (no repainting),
   * except explicitly lagged constructs (pivots) which are emitted at the bar they are confirmed.
   */
  compute(c: CandleArrays, inputs: InputValues): IndicatorResult;
}

/** Instance of an indicator attached to a chart panel (persisted in the workspace). */
export interface IndicatorInstance {
  uid: string;
  /** built-in id, or `custom:<scriptId>` for user/AI scripts */
  defId: string;
  inputs: InputValues;
  visible: boolean;
  /** user colour overrides per plot id */
  colors?: Record<string, string>;
}
