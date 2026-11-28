// TradingView-style Chart Settings modal: Symbol, Status line, Scales and lines, Canvas, Trading, Alerts, Events.

import { useState } from 'preact/hooks';
import { Bell, Calendar, CandlestickChart, Layers, ListFilter, Paintbrush, SlidersHorizontal } from 'lucide-preact';
import { DEFAULT_CHART_SETTINGS, patchWorkspace, updatePanel, workspace, type ChartSettings, type ScaleMode } from '../state/workspace';
import { dialog } from './store';
import { Dialog } from './ui';

type SectionId = 'symbol' | 'status' | 'scales' | 'canvas' | 'trading' | 'alerts' | 'events';

const SECTIONS: { id: SectionId; label: string; icon: preact.JSX.Element }[] = [
  { id: 'symbol', label: 'Symbol', icon: <CandlestickChart size={16} /> },
  { id: 'status', label: 'Status line', icon: <ListFilter size={16} /> },
  { id: 'scales', label: 'Scales and lines', icon: <SlidersHorizontal size={16} /> },
  { id: 'canvas', label: 'Canvas', icon: <Paintbrush size={16} /> },
  { id: 'trading', label: 'Trading', icon: <Layers size={16} /> },
  { id: 'alerts', label: 'Alerts', icon: <Bell size={16} /> },
  { id: 'events', label: 'Events', icon: <Calendar size={16} /> },
];

const TIMEZONES = [
  ['exchange', 'Exchange'],
  ['local', 'Local (Browser)'],
  ['UTC', 'UTC'],
  ['Asia/Kolkata', 'IST (Asia/Kolkata)'],
  ['America/New_York', 'New York'],
  ['Europe/London', 'London'],
  ['Asia/Tokyo', 'Tokyo'],
] as const;

export function ChartSettingsDialog() {
  const ws = workspace.value;
  const panel = ws.panels.find((p) => p.id === ws.active) ?? ws.panels[0];
  const [sec, setSec] = useState<SectionId>('symbol');
  const [draft, setDraft] = useState<ChartSettings>(() => ({ ...ws.chartSettings }));
  const [tz, setTz] = useState(ws.tz);
  const [scale, setScale] = useState<ScaleMode>(panel.scale);
  const [showVol, setShowVol] = useState(panel.showVolume);
  const [vp, setVp] = useState(panel.volumeProfile);
  const [hm, setHm] = useState(panel.heatmap);

  const set = <K extends keyof ChartSettings>(k: K, v: ChartSettings[K]) => setDraft((d) => ({ ...d, [k]: v }));

  const apply = () => {
    patchWorkspace({ chartSettings: draft, tz });
    updatePanel(panel.id, { scale, showVolume: showVol, volumeProfile: vp, heatmap: hm });
    dialog.value = null;
  };

  const resetDefaults = () => {
    setDraft({ ...DEFAULT_CHART_SETTINGS });
    setTz('local');
    setScale('normal');
    setShowVol(true);
    setVp(false);
    setHm(false);
  };

  return (
    <Dialog title="Settings" onClose={() => (dialog.value = null)} wide>
      <div class="cs-dialog">
        <nav class="cs-nav" aria-label="Settings sections">
          {SECTIONS.map((s) => (
            <button key={s.id} class={`cs-tab${sec === s.id ? ' on' : ''}`} onClick={() => setSec(s.id)}>
              {s.icon}
              <span>{s.label}</span>
            </button>
          ))}
        </nav>
        <div class="cs-body">
          {sec === 'symbol' ? (
            <div class="cs-sec">
              <div class="cs-head">Candles</div>
              <label class="check">
                <input type="checkbox" checked={draft.colorPrevClose} onChange={() => set('colorPrevClose', !draft.colorPrevClose)} />
                Color bars based on previous close
              </label>
              <div class="cs-row">
                <label class="check">
                  <input type="checkbox" checked={draft.showBody} onChange={() => set('showBody', !draft.showBody)} />
                  Body
                </label>
                <div class="cs-colors">
                  <input type="color" class="cs-swatch" value={draft.upColor} onInput={(e) => set('upColor', (e.currentTarget as HTMLInputElement).value)} aria-label="Up body color" />
                  <input type="color" class="cs-swatch" value={draft.downColor} onInput={(e) => set('downColor', (e.currentTarget as HTMLInputElement).value)} aria-label="Down body color" />
                </div>
              </div>
              <div class="cs-row">
                <label class="check">
                  <input type="checkbox" checked={draft.showBorders} onChange={() => set('showBorders', !draft.showBorders)} />
                  Borders
                </label>
                <div class="cs-colors">
                  <input type="color" class="cs-swatch" value={draft.borderUpColor} onInput={(e) => set('borderUpColor', (e.currentTarget as HTMLInputElement).value)} aria-label="Up border color" />
                  <input type="color" class="cs-swatch" value={draft.borderDownColor} onInput={(e) => set('borderDownColor', (e.currentTarget as HTMLInputElement).value)} aria-label="Down border color" />
                </div>
              </div>
              <div class="cs-row">
                <label class="check">
                  <input type="checkbox" checked={draft.showWick} onChange={() => set('showWick', !draft.showWick)} />
                  Wick
                </label>
                <div class="cs-colors">
                  <input type="color" class="cs-swatch" value={draft.wickUpColor} onInput={(e) => set('wickUpColor', (e.currentTarget as HTMLInputElement).value)} aria-label="Up wick color" />
                  <input type="color" class="cs-swatch" value={draft.wickDownColor} onInput={(e) => set('wickDownColor', (e.currentTarget as HTMLInputElement).value)} aria-label="Down wick color" />
                </div>
              </div>

              <div class="cs-head" style="margin-top:16px">Data modification</div>
              <div class="cs-row">
                <span class="cs-lbl">Precision</span>
                <select
                  class="select"
                  value={String(draft.precision)}
                  onChange={(e) => {
                    const v = (e.currentTarget as HTMLSelectElement).value;
                    set('precision', v === 'default' ? 'default' : Number(v));
                  }}
                >
                  <option value="default">Default</option>
                  <option value="0">1</option>
                  <option value="1">1/10</option>
                  <option value="2">1/100</option>
                  <option value="3">1/1000</option>
                  <option value="4">1/10000</option>
                  <option value="5">1/100000</option>
                  <option value="6">1/1000000</option>
                </select>
              </div>
              <div class="cs-row">
                <span class="cs-lbl">Timezone</span>
                <select class="select" value={tz} onChange={(e) => setTz((e.currentTarget as HTMLSelectElement).value)}>
                  {TIMEZONES.map(([v, l]) => (
                    <option key={v} value={v}>
                      {l}
                    </option>
                  ))}
                </select>
              </div>
            </div>
          ) : null}

          {sec === 'status' ? (
            <div class="cs-sec">
              <div class="cs-head">Symbol & values</div>
              <label class="check">
                <input type="checkbox" checked={draft.showTitle} onChange={() => set('showTitle', !draft.showTitle)} />
                Symbol title
              </label>
              <label class="check">
                <input type="checkbox" checked={draft.showOhlc} onChange={() => set('showOhlc', !draft.showOhlc)} />
                OHLC values
              </label>
              <label class="check">
                <input type="checkbox" checked={draft.showChange} onChange={() => set('showChange', !draft.showChange)} />
                Bar change values
              </label>
              <label class="check">
                <input type="checkbox" checked={draft.showVolLegend} onChange={() => set('showVolLegend', !draft.showVolLegend)} />
                Volume
              </label>
              <div class="cs-head" style="margin-top:14px">Indicators</div>
              <label class="check">
                <input type="checkbox" checked={draft.showIndTitles} onChange={() => set('showIndTitles', !draft.showIndTitles)} />
                Indicator titles
              </label>
              <label class="check">
                <input type="checkbox" checked={draft.showIndValues} onChange={() => set('showIndValues', !draft.showIndValues)} />
                Indicator values
              </label>
            </div>
          ) : null}

          {sec === 'scales' ? (
            <div class="cs-sec">
              <div class="cs-head">Price scale</div>
              <div class="cs-row">
                <span class="cs-lbl">Scale mode</span>
                <select class="select" value={scale} onChange={(e) => setScale((e.currentTarget as HTMLSelectElement).value as ScaleMode)}>
                  <option value="normal">Regular</option>
                  <option value="log">Logarithmic</option>
                  <option value="percent">Percentage</option>
                </select>
              </div>
              <label class="check">
                <input type="checkbox" checked={draft.showPriceLine} onChange={() => set('showPriceLine', !draft.showPriceLine)} />
                Last price line
              </label>
              <label class="check">
                <input type="checkbox" checked={draft.showCountdown} onChange={() => set('showCountdown', !draft.showCountdown)} />
                Countdown to bar close
              </label>
              <div class="cs-head" style="margin-top:14px">Grid lines</div>
              <label class="check">
                <input type="checkbox" checked={draft.vertGrid} onChange={() => set('vertGrid', !draft.vertGrid)} />
                Vertical grid lines
              </label>
              <label class="check">
                <input type="checkbox" checked={draft.horzGrid} onChange={() => set('horzGrid', !draft.horzGrid)} />
                Horizontal grid lines
              </label>
            </div>
          ) : null}

          {sec === 'canvas' ? (
            <div class="cs-sec">
              <div class="cs-head">Appearance</div>
              <div class="cs-row">
                <span class="cs-lbl">Background</span>
                <div class="cs-colors">
                  <input type="color" class="cs-swatch" value={draft.bgColor || (ws.theme === 'dark' ? '#0b0f17' : '#ffffff')} onInput={(e) => set('bgColor', (e.currentTarget as HTMLInputElement).value)} aria-label="Background color" />
                  {draft.bgColor ? (
                    <button class="btn" style="height:26px;padding:0 8px;font-size:11px" onClick={() => set('bgColor', '')}>
                      Theme default
                    </button>
                  ) : null}
                </div>
              </div>
              <div class="cs-row">
                <span class="cs-lbl">Crosshair line</span>
                <select class="select" value={draft.crosshairStyle} onChange={(e) => set('crosshairStyle', (e.currentTarget as HTMLSelectElement).value as ChartSettings['crosshairStyle'])}>
                  <option value="dashed">Dashed</option>
                  <option value="solid">Solid</option>
                  <option value="dotted">Dotted</option>
                </select>
              </div>
              <div class="cs-row">
                <span class="cs-lbl">Crosshair color</span>
                <div class="cs-colors">
                  <input type="color" class="cs-swatch" value={draft.crosshairColor || '#64748b'} onInput={(e) => set('crosshairColor', (e.currentTarget as HTMLInputElement).value)} aria-label="Crosshair color" />
                  {draft.crosshairColor ? (
                    <button class="btn" style="height:26px;padding:0 8px;font-size:11px" onClick={() => set('crosshairColor', '')}>
                      Auto
                    </button>
                  ) : null}
                </div>
              </div>
              <label class="check">
                <input type="checkbox" checked={draft.watermark} onChange={() => set('watermark', !draft.watermark)} />
                Symbol watermark
              </label>
            </div>
          ) : null}

          {sec === 'trading' ? (
            <div class="cs-sec">
              <div class="cs-head">Chart overlays</div>
              <label class="check">
                <input type="checkbox" checked={draft.showAlertLines} onChange={() => set('showAlertLines', !draft.showAlertLines)} />
                Show active alert price lines
              </label>
              <label class="check">
                <input type="checkbox" checked={showVol} onChange={() => setShowVol(!showVol)} />
                Show volume bars
              </label>
              <label class="check">
                <input type="checkbox" checked={vp} onChange={() => setVp(!vp)} />
                Volume profile (visible range)
              </label>
              <label class="check">
                <input type="checkbox" checked={hm} onChange={() => setHm(!hm)} />
                Depth heatmap (when supported)
              </label>
            </div>
          ) : null}

          {sec === 'alerts' ? (
            <div class="cs-sec">
              <div class="cs-head">Default alert preferences</div>
              <label class="check">
                <input type="checkbox" checked={draft.alertSound} onChange={() => set('alertSound', !draft.alertSound)} />
                Play sound when alert triggers
              </label>
              <label class="check">
                <input type="checkbox" checked={draft.alertNotify} onChange={() => set('alertNotify', !draft.alertNotify)} />
                Show browser notification
              </label>
              <div class="cs-row">
                <span class="cs-lbl">Default trigger</span>
                <select class="select" value={draft.alertTrigger} onChange={(e) => set('alertTrigger', (e.currentTarget as HTMLSelectElement).value as ChartSettings['alertTrigger'])}>
                  <option value="once">Only once</option>
                  <option value="every_crossing">Every crossing (every time line crosses)</option>
                  <option value="every_time">Every time (30 s cool-down)</option>
                </select>
              </div>
            </div>
          ) : null}

          {sec === 'events' ? (
            <div class="cs-sec">
              <div class="cs-head">Markers & session</div>
              <label class="check">
                <input type="checkbox" checked={draft.showShapes} onChange={() => set('showShapes', !draft.showShapes)} />
                Show indicator crossover & signal markers
              </label>
              <label class="check">
                <input type="checkbox" checked={draft.showSessionBadge} onChange={() => set('showSessionBadge', !draft.showSessionBadge)} />
                Show market status / live feed badge
              </label>
            </div>
          ) : null}
        </div>
      </div>
      <div class="cs-foot">
        <button class="btn" onClick={resetDefaults}>
          Template · Reset defaults
        </button>
        <div style="display:flex;gap:8px;margin-left:auto">
          <button class="btn" onClick={() => (dialog.value = null)}>
            Cancel
          </button>
          <button class="btn primary" onClick={apply}>
            Ok
          </button>
        </div>
      </div>
    </Dialog>
  );
}
