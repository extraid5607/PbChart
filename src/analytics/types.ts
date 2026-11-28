// Output types of src/analytics (owned by the lead). Producers: src/analytics/*. Consumers: renderers.
// Prices are real prices (not ticks). Times: bars use UNIX seconds, streams use UNIX ms.

// ---------- Volume profile ----------
export interface VolumeProfileRow {
  pLow: number;
  pHigh: number;
  /** total volume attributed to this row */
  vol: number;
  /** up-candle / aggressor-buy volume (split by candle direction when trades are unavailable) */
  buyVol: number;
  sellVol: number;
}

export interface VolumeProfile {
  /** ascending by price, contiguous, equal height */
  rows: VolumeProfileRow[];
  rowHeight: number;
  pMin: number;
  pMax: number;
  totalVol: number;
  /** index into rows of the Point of Control (max volume row) */
  pocIndex: number;
  /** value area (default 70% of volume around POC) as prices */
  vah: number;
  val: number;
}

// ---------- Footprint ----------
export interface FootprintLevel {
  /** integer price bucket = round(price / rowSize) */
  idx: number;
  /** price at the bucket centre/lower edge (idx * rowSize) */
  price: number;
  /** volume traded by SELL aggressors (hit the bid) — shown on the left */
  bid: number;
  /** volume traded by BUY aggressors (lifted the ask) — shown on the right */
  ask: number;
}

export interface FootprintBar {
  /** bar open time, UNIX seconds */
  t: number;
  o: number;
  h: number;
  l: number;
  c: number;
  /** ascending by price */
  levels: FootprintLevel[];
  /** total ask - total bid */
  delta: number;
  volume: number;
  /** max-volume level price */
  pocPrice: number;
  /** running cumulative delta (sum of delta over bars retained in the aggregator up to and including this bar) */
  cumDelta: number;
  /** prices where a diagonal buy imbalance exists (ask at p >= ratio * bid at p - 1 row) */
  buyImbalances: number[];
  /** prices where a diagonal sell imbalance exists */
  sellImbalances: number[];
  /** true when any trade in the bar was inferred (tick rule) instead of exchange-reported */
  approx: boolean;
}

// ---------- Depth heatmap ----------
export interface HeatmapGrid {
  /** time of column 0 (UNIX ms) and width of each column (ms) */
  t0: number;
  colMs: number;
  cols: number;
  /** lowest price row's lower edge and the price height of each row */
  pLow: number;
  rowSize: number;
  rows: number;
  /** cols*rows, index = col*rows + row, resting quantity (base units); row 0 = lowest price */
  data: Float32Array;
  maxQty: number;
}
