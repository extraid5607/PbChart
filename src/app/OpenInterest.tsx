import { useEffect, useMemo, useState } from 'preact/hooks';
import { RefreshCw, Plug } from 'lucide-preact';
import type { OpenInterestSnapshot, OptionChainStrike } from '../../shared/protocol';
import { ConnectError } from '../data/connect';
import { workspace } from '../state/workspace';
import { data, dialog, useSymbol } from './store';

const INDEX_CHOICES: Array<{ id: string; label: string }> = [
  { id: 'NSE:NIFTY', label: 'NIFTY' },
  { id: 'NSE:BANKNIFTY', label: 'BANKNIFTY' },
  { id: 'NSE:FINNIFTY', label: 'FINNIFTY' },
  { id: 'NSE:MIDCPNIFTY', label: 'MIDCP' },
  { id: 'BSE:SENSEX', label: 'SENSEX' },
  { id: 'BSE:BANKEX', label: 'BANKEX' },
];

type ViewMode = 'both' | 'total' | 'chg';
type StrikeSpan = 5 | 10 | 15 | 20 | 0;

export function formatOiCount(n: number): string {
  const abs = Math.abs(n);
  if (!Number.isFinite(abs) || abs === 0) return '0';
  if (abs >= 1e7) return `${(abs / 1e7).toFixed(2)} Cr`;
  if (abs >= 1e5) return `${(abs / 1e5).toFixed(2)} L`;
  if (abs >= 1e3) return `${(abs / 1e3).toFixed(1)} K`;
  return String(Math.round(abs));
}

export function formatOiAxis(n: number): string {
  const abs = Math.abs(n);
  if (abs === 0) return '0';
  const sign = n < 0 ? '−' : '';
  if (abs >= 1e7) return `${sign}${(abs / 1e7).toFixed(1)}Cr`;
  if (abs >= 1e5) return `${sign}${(abs / 1e5).toFixed(0)}L`;
  if (abs >= 1e3) return `${sign}${(abs / 1e3).toFixed(0)}K`;
  return `${sign}${Math.round(abs)}`;
}

export function formatOiSigned(n: number): string {
  if (!Number.isFinite(n) || n === 0) return '0';
  return `${n > 0 ? '+' : '−'}${formatOiCount(n)}`;
}

function atmStrikeOf(strikes: OptionChainStrike[], spot: number): number {
  if (strikes.length === 0) return 0;
  if (!(spot > 0)) return strikes[Math.floor(strikes.length / 2)]!.strike;
  let best = strikes[0]!.strike;
  let bestDiff = Math.abs(best - spot);
  for (const s of strikes) {
    const d = Math.abs(s.strike - spot);
    if (d < bestDiff) {
      best = s.strike;
      bestDiff = d;
    }
  }
  return best;
}

function niceCeil(v: number): number {
  if (v <= 0) return 1;
  const pow = 10 ** Math.floor(Math.log10(v));
  const f = v / pow;
  const step = f <= 1 ? 1 : f <= 2 ? 2 : f <= 2.5 ? 2.5 : f <= 5 ? 5 : 10;
  return step * pow;
}

/** Spot X coordinate interpolated smoothly across sorted strikes. */
function spotXCoord(strikes: OptionChainStrike[], spot: number, plotX: number, colW: number): number | null {
  if (!(spot > 0) || strikes.length === 0) return null;
  if (spot <= strikes[0]!.strike) return plotX + colW * 0.5;
  const lastIdx = strikes.length - 1;
  if (spot >= strikes[lastIdx]!.strike) return plotX + lastIdx * colW + colW * 0.5;
  for (let i = 0; i < lastIdx; i++) {
    const a = strikes[i]!.strike;
    const b = strikes[i + 1]!.strike;
    if (spot >= a && spot <= b) {
      const frac = b > a ? (spot - a) / (b - a) : 0;
      return plotX + (i + frac + 0.5) * colW;
    }
  }
  return null;
}

interface ChartProps {
  variant: 'total' | 'chg';
  strikes: OptionChainStrike[];
  spot: number;
  atm: number;
  hoveredStrike: number | null;
  onHoverStrike: (strike: number | null) => void;
}

function StrikeOiChart({ variant, strikes, spot, atm, hoveredStrike, onHoverStrike }: ChartProps) {
  const isChg = variant === 'chg';
  const yAxisW = 46;
  const padR = 10;
  const padT = 18;
  const padB = 28;
  const plotH = 148;
  const minColW = strikes.length <= 21 ? 22 : 24;
  const svgW = Math.max(460, yAxisW + strikes.length * minColW + padR);
  const colW = (svgW - yAxisW - padR) / Math.max(1, strikes.length);
  const svgH = padT + plotH + padB;

  let maxPos = 0;
  let maxNeg = 0;
  for (const s of strikes) {
    const pe = isChg ? s.peOiChg : s.peOi;
    const ce = isChg ? s.ceOiChg : s.ceOi;
    if (pe > maxPos) maxPos = pe;
    if (ce > maxPos) maxPos = ce;
    if (pe < 0 && -pe > maxNeg) maxNeg = -pe;
    if (ce < 0 && -ce > maxNeg) maxNeg = -ce;
  }
  const topScale = niceCeil(Math.max(1, maxPos));
  const botScale = maxNeg > 0 ? niceCeil(maxNeg) : 0;
  const spanTotal = topScale + botScale;
  const zeroY = padT + (topScale / spanTotal) * plotH;

  const yOf = (val: number) => padT + ((topScale - val) / spanTotal) * plotH;
  const ticks = botScale > 0 ? [topScale, topScale * 0.5, 0, -botScale * 0.5, -botScale] : [topScale, topScale * 0.5, 0];

  const spotX = spotXCoord(strikes, spot, yAxisW, colW);
  const barGap = Math.max(1.5, Math.min(3, colW * 0.08));
  const barW = Math.max(4, Math.min(13, (colW - barGap * 3) / 2));

  const labelEvery = strikes.length > 26 ? 3 : strikes.length > 16 ? 2 : 1;
  const activeStrike = hoveredStrike ?? atm;
  const activeRow = strikes.find((s) => s.strike === activeStrike) ?? strikes[Math.floor(strikes.length / 2)];

  return (
    <div class="oi-chart-card">
      <div class="oi-chart-head">
        <span class="oi-chart-title">{isChg ? 'OI Change (Today)' : 'Open Interest (Total)'}</span>
        <div class="oi-legend">
          <span class="oi-leg-item">
            <i class="oi-dot pe" /> Put OI
          </span>
          <span class="oi-leg-item">
            <i class="oi-dot ce" /> Call OI
          </span>
        </div>
      </div>

      {activeRow && (
        <div class="oi-tip-bar num">
          <span class="oi-tip-k">Strike {activeRow.strike.toLocaleString('en-IN')}</span>
          <span class="up">
            PE: {isChg ? formatOiSigned(activeRow.peOiChg) : formatOiCount(activeRow.peOi)}
            {isChg ? '' : ` (${formatOiSigned(activeRow.peOiChg)})`}
          </span>
          <span class="dn">
            CE: {isChg ? formatOiSigned(activeRow.ceOiChg) : formatOiCount(activeRow.ceOi)}
            {isChg ? '' : ` (${formatOiSigned(activeRow.ceOiChg)})`}
          </span>
        </div>
      )}

      <div class="oi-chart-scroll">
        <svg
          class="oi-svg"
          style={`min-width:${svgW}px`}
          viewBox={`0 0 ${svgW} ${svgH}`}
          width={svgW}
          height={svgH}
          role="img"
          aria-label={isChg ? 'Horizontal Strike OI Change Chart' : 'Horizontal Strike Open Interest Chart'}
          onPointerLeave={() => onHoverStrike(null)}>
          {/* Y-axis horizontal gridlines */}
          {ticks.map((t, idx) => {
            const y = yOf(t);
            const isZero = t === 0;
            return (
              <g key={idx}>
                <line
                  x1={yAxisW}
                  x2={svgW - padR}
                  y1={y}
                  y2={y}
                  class={isZero ? 'oi-zero-line' : 'oi-grid-line'}
                />
                <text x={yAxisW - 5} y={y + 3} text-anchor="end" class="oi-axis-txt">
                  {formatOiAxis(t)}
                </text>
              </g>
            );
          })}

          {/* Grouped vertical bars per strike: PUT first (left), CALL second (right) */}
          {strikes.map((s, i) => {
            const cx = yAxisW + i * colW + colW * 0.5;
            const peVal = isChg ? s.peOiChg : s.peOi;
            const ceVal = isChg ? s.ceOiChg : s.ceOi;
            const peY = yOf(peVal);
            const ceY = yOf(ceVal);
            const peTop = Math.min(peY, zeroY);
            const peH = Math.max(peVal !== 0 ? 1.5 : 0, Math.abs(zeroY - peY));
            const ceTop = Math.min(ceY, zeroY);
            const ceH = Math.max(ceVal !== 0 ? 1.5 : 0, Math.abs(zeroY - ceY));
            const peX = cx - barGap * 0.5 - barW;
            const ceX = cx + barGap * 0.5;
            const isActive = s.strike === activeStrike;
            const isAtm = s.strike === atm;
            const showTick = i % labelEvery === 0 || isAtm || isActive;

            return (
              <g
                key={s.strike}
                onPointerEnter={() => onHoverStrike(s.strike)}
                onClick={() => onHoverStrike(s.strike)}
                style="cursor:crosshair">
                <rect
                  x={yAxisW + i * colW}
                  y={padT}
                  width={colW}
                  height={plotH}
                  class={isActive ? 'oi-col-hit active' : 'oi-col-hit'}
                />
                {/* Put OI Bar FIRST */}
                {peH > 0 && (
                  <rect
                    x={peX}
                    y={peTop}
                    width={barW}
                    height={peH}
                    rx={1.5}
                    class={`oi-vbar pe${peVal < 0 ? ' neg' : ''}`}
                  />
                )}
                {/* Call OI Bar SECOND */}
                {ceH > 0 && (
                  <rect
                    x={ceX}
                    y={ceTop}
                    width={barW}
                    height={ceH}
                    rx={1.5}
                    class={`oi-vbar ce${ceVal < 0 ? ' neg' : ''}`}
                  />
                )}
                {showTick && (
                  <text
                    x={cx}
                    y={padT + plotH + 15}
                    text-anchor="middle"
                    class={`oi-axis-txt${isAtm ? ' atm' : isActive ? ' active' : ''}`}>
                    {s.strike}
                  </text>
                )}
              </g>
            );
          })}

          {/* Spot price dashed line */}
          {spotX !== null && (
            <g class="oi-spot-group">
              <line x1={spotX} x2={spotX} y1={padT - 2} y2={padT + plotH} class="oi-spot-line" />
              <rect x={Math.min(svgW - padR - 54, Math.max(yAxisW, spotX - 27))} y={2} width={54} height={14} rx={4} class="oi-spot-pill" />
              <text x={Math.min(svgW - padR - 27, Math.max(yAxisW + 27, spotX))} y={12} text-anchor="middle" class="oi-spot-txt">
                {spot.toLocaleString('en-IN', { maximumFractionDigits: 1 })}
              </text>
            </g>
          )}
        </svg>
      </div>
    </div>
  );
}

export function OpenInterestPanel() {
  const activePanel = workspace.value.panels.find((p) => p.id === workspace.value.active) ?? workspace.value.panels[0];
  const activeSym = useSymbol(activePanel?.symbolId ?? '');

  const [symId, setSymId] = useState<string>(() => {
    const s = activeSym;
    if (s?.provider === 'india' && s.exchange !== 'GIFT' && s.kind !== 'future') return s.id;
    return 'NSE:NIFTY';
  });
  const [expiry, setExpiry] = useState<string>('');
  const [view, setView] = useState<ViewMode>('both');
  const [span, setSpan] = useState<StrikeSpan>(10);
  const [snap, setSnap] = useState<OpenInterestSnapshot | null>(null);
  const [loading, setLoading] = useState<boolean>(false);
  const [err, setErr] = useState<{ code: string; message: string } | null>(null);
  const [hoveredStrike, setHoveredStrike] = useState<number | null>(null);
  const [tick, setTick] = useState(0);

  useEffect(() => {
    if (activeSym?.provider === 'india' && activeSym.exchange !== 'GIFT' && activeSym.kind !== 'future') {
      setSymId(activeSym.id);
      setExpiry('');
    }
  }, [activeSym?.id]);

  useEffect(() => {
    return data.india.client.onChange(() => setTick((t) => t + 1));
  }, []);

  useEffect(() => {
    let alive = true;
    const load = async (initial: boolean) => {
      if (initial) setLoading(true);
      try {
        const res = await data.india.openInterest(symId, expiry || undefined, span);
        if (!alive) return;
        setSnap(res);
        setErr(null);
      } catch (e) {
        if (!alive) return;
        if (e instanceof ConnectError) {
          setErr({ code: e.code, message: e.message });
        } else {
          setErr({ code: 'error', message: e instanceof Error ? e.message : 'Failed to load Open Interest.' });
        }
      } finally {
        if (alive && initial) setLoading(false);
      }
    };
    void load(true);
    const id = setInterval(() => void load(false), 10_000);
    return () => {
      alive = false;
      clearInterval(id);
    };
  }, [symId, expiry, span, tick]);

  const choices = useMemo(() => {
    if (activeSym?.provider === 'india' && activeSym.exchange !== 'GIFT' && activeSym.kind !== 'future' && !INDEX_CHOICES.some((c) => c.id === activeSym.id)) {
      return [...INDEX_CHOICES, { id: activeSym.id, label: activeSym.ticker }];
    }
    return INDEX_CHOICES;
  }, [activeSym?.id, activeSym?.ticker, activeSym?.provider, activeSym?.exchange, activeSym?.kind]);

  const { visibleStrikes, atm, totals } = useMemo(() => {
    if (!snap || snap.strikes.length === 0) {
      return {
        visibleStrikes: [] as OptionChainStrike[],
        atm: 0,
        totals: { peOi: 0, ceOi: 0, peChg: 0, ceChg: 0, totalOi: 0, totalChg: 0, netChg: 0, pcr: 0, maxPain: 0 },
      };
    }
    const atmVal = atmStrikeOf(snap.strikes, snap.spot);
    let rows = snap.strikes;
    if (span > 0 && rows.length > span * 2 + 1) {
      const idx = rows.findIndex((s) => s.strike === atmVal);
      const center = idx >= 0 ? idx : Math.floor(rows.length / 2);
      const start = Math.max(0, center - span);
      const end = Math.min(rows.length, center + span + 1);
      rows = rows.slice(start, end);
    }
    let peOi = 0;
    let ceOi = 0;
    let peChg = 0;
    let ceChg = 0;
    for (const s of rows) {
      peOi += s.peOi;
      ceOi += s.ceOi;
      peChg += s.peOiChg;
      ceChg += s.ceOiChg;
    }
    let bestPain = rows[0]!.strike;
    let bestLoss = Infinity;
    for (const cand of rows) {
      let loss = 0;
      for (const r of rows) {
        if (cand.strike > r.strike && r.ceOi > 0) loss += (cand.strike - r.strike) * r.ceOi;
        if (cand.strike < r.strike && r.peOi > 0) loss += (r.strike - cand.strike) * r.peOi;
      }
      if (loss < bestLoss) {
        bestLoss = loss;
        bestPain = cand.strike;
      }
    }
    return {
      visibleStrikes: rows,
      atm: atmVal,
      totals: {
        peOi,
        ceOi,
        peChg,
        ceChg,
        totalOi: peOi + ceOi,
        totalChg: peChg + ceChg,
        netChg: peChg - ceChg,
        pcr: ceOi > 0 ? peOi / ceOi : 0,
        maxPain: bestPain,
      },
    };
  }, [snap, span]);

  const needsBroker = err?.code === 'broker_required' || err?.code === 'oi_unsupported' || err?.code === 'login_required';

  return (
    <div class="oi-root">
      <div class="oi-top">
        <div class="oi-chips" role="tablist" aria-label="Index underlying">
          {choices.map((c) => (
            <button
              key={c.id}
              class={`oi-chip${symId === c.id ? ' on' : ''}`}
              onClick={() => {
                setSymId(c.id);
                setExpiry('');
                setHoveredStrike(null);
              }}>
              {c.label}
            </button>
          ))}
        </div>

        <div class="oi-controls">
          <select
            class="select oi-exp"
            aria-label="Expiry date"
            value={expiry || snap?.expiry || ''}
            disabled={!snap || snap.expiries.length === 0}
            onChange={(e) => setExpiry((e.target as HTMLSelectElement).value)}>
            {(snap?.expiries ?? []).map((ex) => (
              <option key={ex} value={ex}>
                Exp {ex}
              </option>
            ))}
            {(!snap || snap.expiries.length === 0) && <option value="">Nearest expiry</option>}
          </select>

          <div class="seg oi-mode">
            <button class={view === 'both' ? 'on' : ''} onClick={() => setView('both')}>
              Both
            </button>
            <button class={view === 'total' ? 'on' : ''} onClick={() => setView('total')}>
              Total OI
            </button>
            <button class={view === 'chg' ? 'on' : ''} onClick={() => setView('chg')}>
              OI Chg
            </button>
          </div>

          <div class="seg oi-span" title="Strikes above and below ATM">
            {([5, 10, 15, 20, 0] as StrikeSpan[]).map((n) => (
              <button key={n} class={span === n ? 'on' : ''} onClick={() => setSpan(n)}>
                {n === 0 ? 'All' : n}
              </button>
            ))}
          </div>

          <button class="ibtn" title="Refresh OI now" aria-label="Refresh Open Interest" onClick={() => setTick((t) => t + 1)}>
            <RefreshCw size={14} class={loading ? 'spin-i' : ''} />
          </button>
        </div>
      </div>

      {needsBroker && (
        <div class="oi-notice">
          <div class="oi-notice-t">Connect your Indian broker for live Option Chain OI</div>
          <p class="oi-notice-p">{err?.message}</p>
          <p class="oi-notice-p muted">Supports Angel One, Kotak Neo, Upstox, and Groww. Connect any of them once to view live Strike OI, OI Change, Total OI, PCR, and Max Pain.</p>
          <button class="pill primary" onClick={() => (dialog.value = 'connect')}>
            <Plug size={14} /> Connect broker
          </button>
        </div>
      )}

      {err && !needsBroker && (
        <div class="note-box">
          <span>{err.message}</span>
        </div>
      )}

      {snap && (
        <>
          {/* PUT OI FIRST, then CALL OI — scoped strictly to selected strike range */}
          <div class="oi-kpis">
            <div class="oi-kpi pe">
              <span class="oi-k-lbl">Total Put OI</span>
              <span class="oi-k-val up num">{formatOiCount(totals.peOi)}</span>
              <span class={`oi-k-sub num ${totals.peChg >= 0 ? 'up' : 'dn'}`}>Chg {formatOiSigned(totals.peChg)}</span>
            </div>
            <div class="oi-kpi ce">
              <span class="oi-k-lbl">Total Call OI</span>
              <span class="oi-k-val dn num">{formatOiCount(totals.ceOi)}</span>
              <span class={`oi-k-sub num ${totals.ceChg >= 0 ? 'dn' : 'up'}`}>Chg {formatOiSigned(totals.ceChg)}</span>
            </div>
            <div class="oi-kpi">
              <span class="oi-k-lbl">Total OI (PE+CE)</span>
              <span class="oi-k-val num">{formatOiCount(totals.totalOi)}</span>
              <span class="oi-k-sub num muted">Chg {formatOiSigned(totals.totalChg)}</span>
            </div>
            <div class="oi-kpi">
              <span class="oi-k-lbl">PCR · Max Pain</span>
              <span class={`oi-k-val num ${totals.pcr >= 1 ? 'up' : 'dn'}`}>{totals.pcr.toFixed(2)}</span>
              <span class="oi-k-sub num muted">
                MP {totals.maxPain > 0 ? totals.maxPain.toLocaleString('en-IN') : '—'} · Net {formatOiSigned(totals.netChg)}
              </span>
            </div>
          </div>

          <div class="oi-charts-wrap">
            {(view === 'both' || view === 'chg') && (
              <StrikeOiChart
                variant="chg"
                strikes={visibleStrikes}
                spot={snap.spot}
                atm={atm}
                hoveredStrike={hoveredStrike}
                onHoverStrike={setHoveredStrike}
              />
            )}
            {(view === 'both' || view === 'total') && (
              <StrikeOiChart
                variant="total"
                strikes={visibleStrikes}
                spot={snap.spot}
                atm={atm}
                hoveredStrike={hoveredStrike}
                onHoverStrike={setHoveredStrike}
              />
            )}
          </div>

          <div class="oi-foot muted">
            <span>
              Source: {snap.broker.toUpperCase()} · {visibleStrikes.length} strikes
            </span>
            <span>Updated {new Date(snap.updatedAt).toLocaleTimeString([], { hour12: false })}</span>
          </div>
        </>
      )}

      {!snap && !err && loading && <div class="oi-loading muted">Loading Option Chain Open Interest…</div>}
    </div>
  );
}
