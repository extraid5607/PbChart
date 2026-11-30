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

type MetricMode = 'total' | 'chg';
type StrikeSpan = 10 | 20 | 0;

export function formatOiCount(n: number): string {
  const abs = Math.abs(n);
  if (!Number.isFinite(abs) || abs === 0) return '0';
  if (abs >= 1e7) return `${(abs / 1e7).toFixed(2)} Cr`;
  if (abs >= 1e5) return `${(abs / 1e5).toFixed(2)} L`;
  if (abs >= 1e3) return `${(abs / 1e3).toFixed(1)} K`;
  return String(Math.round(abs));
}

export function formatOiSigned(n: number): string {
  if (!Number.isFinite(n) || n === 0) return '0';
  const sign = n > 0 ? '+' : '−';
  return `${sign}${formatOiCount(n)}`;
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

export function OpenInterestPanel() {
  const activePanel = workspace.value.panels.find((p) => p.id === workspace.value.active) ?? workspace.value.panels[0];
  const activeSym = useSymbol(activePanel?.symbolId ?? '');

  // If the active chart symbol is an Indian symbol (index or stock), offer it in the picker
  const [symId, setSymId] = useState<string>(() => {
    const s = activeSym;
    if (s?.provider === 'india' && s.exchange !== 'GIFT' && s.kind !== 'future') return s.id;
    return 'NSE:NIFTY';
  });
  const [expiry, setExpiry] = useState<string>('');
  const [mode, setMode] = useState<MetricMode>('total');
  const [span, setSpan] = useState<StrikeSpan>(10);
  const [snap, setSnap] = useState<OpenInterestSnapshot | null>(null);
  const [loading, setLoading] = useState<boolean>(false);
  const [err, setErr] = useState<{ code: string; message: string } | null>(null);
  const [tick, setTick] = useState(0);

  // Sync automatically if user switches to a known Indian index on the chart
  useEffect(() => {
    if (activeSym?.provider === 'india' && activeSym.exchange !== 'GIFT' && activeSym.kind !== 'future') {
      setSymId(activeSym.id);
      setExpiry('');
    }
  }, [activeSym?.id]);

  // Re-fetch automatically when broker session state changes (e.g. user connects Upstox/Groww)
  useEffect(() => {
    return data.india.client.onChange(() => setTick((t) => t + 1));
  }, []);

  useEffect(() => {
    let alive = true;
    const load = async (initial: boolean) => {
      if (initial) setLoading(true);
      try {
        const res = await data.india.openInterest(symId, expiry || undefined);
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
  }, [symId, expiry, tick]);

  const choices = useMemo(() => {
    if (activeSym?.provider === 'india' && activeSym.exchange !== 'GIFT' && activeSym.kind !== 'future' && !INDEX_CHOICES.some((c) => c.id === activeSym.id)) {
      return [...INDEX_CHOICES, { id: activeSym.id, label: activeSym.ticker }];
    }
    return INDEX_CHOICES;
  }, [activeSym?.id, activeSym?.ticker, activeSym?.provider, activeSym?.exchange, activeSym?.kind]);

  const { visibleStrikes, atm, maxVal } = useMemo(() => {
    if (!snap || snap.strikes.length === 0) return { visibleStrikes: [] as OptionChainStrike[], atm: 0, maxVal: 1 };
    const atmVal = atmStrikeOf(snap.strikes, snap.spot);
    let rows = snap.strikes;
    if (span > 0 && rows.length > span * 2 + 1) {
      const idx = rows.findIndex((s) => s.strike === atmVal);
      const center = idx >= 0 ? idx : Math.floor(rows.length / 2);
      const start = Math.max(0, center - span);
      const end = Math.min(rows.length, center + span + 1);
      rows = rows.slice(start, end);
    }
    let m = 1;
    for (const s of rows) {
      const ceV = mode === 'total' ? s.ceOi : Math.abs(s.ceOiChg);
      const peV = mode === 'total' ? s.peOi : Math.abs(s.peOiChg);
      if (ceV > m) m = ceV;
      if (peV > m) m = peV;
    }
    return { visibleStrikes: rows, atm: atmVal, maxVal: m };
  }, [snap, mode, span]);

  const needsBroker = err?.code === 'broker_required' || err?.code === 'oi_unsupported' || err?.code === 'login_required';
  const netOiChg = snap ? snap.totalPeOiChg - snap.totalCeOiChg : 0;
  const totalOi = snap ? snap.totalCeOi + snap.totalPeOi : 0;
  const totalOiChg = snap ? snap.totalCeOiChg + snap.totalPeOiChg : 0;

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
            <button class={mode === 'total' ? 'on' : ''} onClick={() => setMode('total')}>
              Total OI
            </button>
            <button class={mode === 'chg' ? 'on' : ''} onClick={() => setMode('chg')}>
              OI Chg
            </button>
          </div>

          <div class="seg oi-span">
            <button class={span === 10 ? 'on' : ''} onClick={() => setSpan(10)} title="ATM +/- 10 strikes">
              ±10
            </button>
            <button class={span === 20 ? 'on' : ''} onClick={() => setSpan(20)} title="ATM +/- 20 strikes">
              ±20
            </button>
            <button class={span === 0 ? 'on' : ''} onClick={() => setSpan(0)} title="All strikes">
              All
            </button>
          </div>

          <button class="ibtn" title="Refresh OI now" aria-label="Refresh Open Interest" onClick={() => setTick((t) => t + 1)}>
            <RefreshCw size={14} class={loading ? 'spin-i' : ''} />
          </button>
        </div>
      </div>

      {needsBroker && (
        <div class="oi-notice">
          <div class="oi-notice-t">Connect Upstox or Groww for live Option Chain OI</div>
          <p class="oi-notice-p">{err?.message}</p>
          <p class="oi-notice-p muted">Public NSE option chain endpoints block automated servers; Upstox provides a free read-only Analytics Token that includes full strike-by-strike OI and OI Change.</p>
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
          <div class="oi-kpis">
            <div class="oi-kpi">
              <span class="oi-k-lbl">Total Call OI</span>
              <span class="oi-k-val dn num">{formatOiCount(snap.totalCeOi)}</span>
              <span class={`oi-k-sub num ${snap.totalCeOiChg >= 0 ? 'dn' : 'up'}`}>Chg {formatOiSigned(snap.totalCeOiChg)}</span>
            </div>
            <div class="oi-kpi">
              <span class="oi-k-lbl">Total Put OI</span>
              <span class="oi-k-val up num">{formatOiCount(snap.totalPeOi)}</span>
              <span class={`oi-k-sub num ${snap.totalPeOiChg >= 0 ? 'up' : 'dn'}`}>Chg {formatOiSigned(snap.totalPeOiChg)}</span>
            </div>
            <div class="oi-kpi">
              <span class="oi-k-lbl">Total OI (CE+PE)</span>
              <span class="oi-k-val num">{formatOiCount(totalOi)}</span>
              <span class="oi-k-sub num muted">Chg {formatOiSigned(totalOiChg)}</span>
            </div>
            <div class="oi-kpi">
              <span class="oi-k-lbl">PCR · Max Pain</span>
              <span class={`oi-k-val num ${snap.pcr >= 1 ? 'up' : 'dn'}`}>{snap.pcr.toFixed(2)}</span>
              <span class="oi-k-sub num muted">
                MP {snap.maxPain > 0 ? snap.maxPain.toLocaleString('en-IN') : '—'} · Net {formatOiSigned(netOiChg)}
              </span>
            </div>
          </div>

          <div class="oi-head-bar">
            <span class="oi-hb-ce">CALL ({mode === 'total' ? 'OI / Chg' : 'OI Chg'})</span>
            <span class="oi-hb-k">STRIKE{snap.spot > 0 ? ` · ${snap.spot.toLocaleString('en-IN', { maximumFractionDigits: 1 })}` : ''}</span>
            <span class="oi-hb-pe">PUT ({mode === 'total' ? 'OI / Chg' : 'OI Chg'})</span>
          </div>

          <div class="oi-list" role="table" aria-label="Strike Open Interest">
            {visibleStrikes.map((s) => {
              const ceMain = mode === 'total' ? s.ceOi : s.ceOiChg;
              const peMain = mode === 'total' ? s.peOi : s.peOiChg;
              const ceWidth = Math.min(100, Math.round((Math.abs(ceMain) / maxVal) * 100));
              const peWidth = Math.min(100, Math.round((Math.abs(peMain) / maxVal) * 100));
              const isAtm = s.strike === atm;
              return (
                <div key={s.strike} class={`oi-row${isAtm ? ' atm' : ''}`} role="row">
                  <div class="oi-side ce" role="cell">
                    <div
                      class={`oi-bar ce${mode === 'chg' && s.ceOiChg < 0 ? ' unwind' : ''}`}
                      style={`width:${ceWidth}%`}
                    />
                    <div class="oi-cell-txt num">
                      <span class="oi-main">{mode === 'total' ? formatOiCount(s.ceOi) : formatOiSigned(s.ceOiChg)}</span>
                      <span class="oi-sub">{mode === 'total' ? formatOiSigned(s.ceOiChg) : `OI ${formatOiCount(s.ceOi)}`}</span>
                    </div>
                  </div>

                  <div class={`oi-strike num${isAtm ? ' atm' : ''}`} role="cell">
                    {s.strike.toLocaleString('en-IN')}
                  </div>

                  <div class="oi-side pe" role="cell">
                    <div
                      class={`oi-bar pe${mode === 'chg' && s.peOiChg < 0 ? ' unwind' : ''}`}
                      style={`width:${peWidth}%`}
                    />
                    <div class="oi-cell-txt num">
                      <span class="oi-main">{mode === 'total' ? formatOiCount(s.peOi) : formatOiSigned(s.peOiChg)}</span>
                      <span class="oi-sub">{mode === 'total' ? formatOiSigned(s.peOiChg) : `OI ${formatOiCount(s.peOi)}`}</span>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>

          <div class="oi-foot muted">
            <span>Source: {snap.broker.toUpperCase()}</span>
            <span>Updated {new Date(snap.updatedAt).toLocaleTimeString([], { hour12: false })}</span>
          </div>
        </>
      )}

      {!snap && !err && loading && (
        <div class="oi-loading muted">Loading Option Chain Open Interest…</div>
      )}
    </div>
  );
}
