// Indicator picker + per-instance settings for the active chart.

import { useEffect, useMemo, useState } from 'preact/hooks';
import { AlertTriangle, Pencil, Plus, Search, Settings2, Sparkles, Trash2, Eye, EyeOff } from 'lucide-preact';
import { scriptIndicators, scriptStore } from '../ai/runtime';
import { ALL_INDICATORS, CUSTOM_PREFIX, defaultInputs, getCustomInfo, getIndicatorDef, isCustomId } from '../indicators/registry';
import type { IndicatorDef, IndicatorGroup, InputDef } from '../indicators/types';
import { newUid, updatePanel, workspace, activePanel } from '../state/workspace';
import { dialog, indicatorTarget, openStudio } from './store';
import { Dialog } from './ui';

const GROUP_ORDER: IndicatorGroup[] = ['Trend', 'Momentum', 'Volatility', 'Volume', 'Structure', 'Smart Money', 'Custom'];

function InputField({ def, value, onChange }: { def: InputDef; value: number | boolean | string; onChange: (v: number | boolean | string) => void }) {
  if (def.type === 'bool')
    return (
      <label class="field" style="flex-direction:row;align-items:center;gap:8px">
        <input type="checkbox" checked={value === true} onChange={(e) => onChange((e.currentTarget as HTMLInputElement).checked)} />
        <span>{def.label}</span>
      </label>
    );
  if (def.type === 'select' || def.type === 'source')
    return (
      <div class="field">
        <label>{def.label}</label>
        <select class="select" value={String(value)} onChange={(e) => onChange((e.currentTarget as HTMLSelectElement).value)}>
          {(def.options ?? ['open', 'high', 'low', 'close', 'hl2', 'hlc3', 'ohlc4', 'volume']).map((o) => (
            <option key={o} value={o}>
              {o}
            </option>
          ))}
        </select>
      </div>
    );
  if (def.type === 'color')
    return (
      <div class="field">
        <label>{def.label}</label>
        <input type="color" class="input" style="padding:2px;height:34px" value={/^#[0-9a-f]{6}$/i.test(String(value)) ? String(value) : '#2962ff'} onInput={(e) => onChange((e.currentTarget as HTMLInputElement).value)} />
      </div>
    );
  return (
    <div class="field">
      <label>{def.label}</label>
      <input
        class="input num"
        type="number"
        value={Number(value)}
        min={def.min}
        max={def.max}
        step={def.step ?? (def.type === 'int' ? 1 : 0.1)}
        onChange={(e) => {
          const n = Number((e.currentTarget as HTMLInputElement).value);
          if (Number.isFinite(n)) onChange(n);
        }}
      />
    </div>
  );
}

export function IndicatorDialog() {
  const panel = activePanel.value;
  const ws = workspace.value;
  const [q, setQ] = useState('');
  const [open, setOpen] = useState<string | null>(null);
  const [, bump] = useState(0);
  // saved scripts and their load state change in the background
  useEffect(() => {
    const a = scriptStore.onChange(() => bump((n) => n + 1));
    const b = scriptIndicators.onChange(() => bump((n) => n + 1));
    return () => {
      a();
      b();
    };
  }, []);
  const needle0 = q.trim().toLowerCase();
  const customs = scriptStore.list().filter((s) => !needle0 || s.name.toLowerCase().includes(needle0));

  const groups = useMemo(() => {
    const needle = q.trim().toLowerCase();
    const list = ALL_INDICATORS.filter((d) => !needle || d.name.toLowerCase().includes(needle) || d.shortName.toLowerCase().includes(needle) || (d.description ?? '').toLowerCase().includes(needle));
    const out = new Map<IndicatorGroup, IndicatorDef[]>();
    for (const g of GROUP_ORDER) {
      const items = list.filter((d) => d.group === g);
      if (items.length) out.set(g, items);
    }
    return out;
  }, [q]);

  const add = (def: IndicatorDef) => {
    const inst = { uid: newUid(), defId: def.id, inputs: defaultInputs(def), visible: true };
    updatePanel(panel.id, { indicators: [...panel.indicators, inst] });
    setOpen(inst.uid);
  };
  const addCustom = (scriptId: string) => {
    const defId = CUSTOM_PREFIX + scriptId;
    const def = getIndicatorDef(defId); // may still be loading: then the defaults are filled in when it runs
    const inst = { uid: newUid(), defId, inputs: def ? defaultInputs(def) : {}, visible: true };
    updatePanel(panel.id, { indicators: [...panel.indicators, inst] });
    setOpen(inst.uid);
  };
  const patch = (uid: string, fn: (i: (typeof panel.indicators)[number]) => (typeof panel.indicators)[number]) => updatePanel(panel.id, { indicators: panel.indicators.map((i) => (i.uid === uid ? fn(i) : i)) });
  const remove = (uid: string) => updatePanel(panel.id, { indicators: panel.indicators.filter((i) => i.uid !== uid) });
  void ws;

  return (
    <Dialog title={`Indicators — ${panel.symbolId.split(':')[1] ?? ''} ${panel.interval}`} wide onClose={() => (dialog.value = null)}>
      <div class="ind-dialog">
        <div class="ind-col">
          <div class="search" style="height:42px">
            <Search size={16} />
            <input value={q} placeholder="Search indicators…" onInput={(e) => setQ((e.currentTarget as HTMLInputElement).value)} aria-label="Search indicators" autoFocus />
          </div>
          <div class="list" style="flex:1">
            {[...groups.entries()].map(([g, items]) => (
              <div key={g}>
                <div class="menu-title">{g}</div>
                {items.map((d) => (
                  <button key={d.id} class="row-item" onClick={() => add(d)} title={d.description}>
                    <div style="flex:1;min-width:0">
                      <div class="t">{d.name}</div>
                      {d.description ? <div class="d">{d.description}</div> : null}
                    </div>
                    <span class="tag">{d.overlay ? 'Overlay' : 'Pane'}</span>
                    <Plus size={15} />
                  </button>
                ))}
              </div>
            ))}
            <div>
              <div class="menu-title">Custom (your scripts)</div>
              {customs.map((sc) => (
                <button key={sc.id} class="row-item" onClick={() => addCustom(sc.id)} title={sc.prompt ?? sc.name}>
                  <div style="flex:1;min-width:0">
                    <div class="t">{sc.name}</div>
                    <div class="d">{sc.prompt ?? 'Your own script'}</div>
                  </div>
                  <span class="tag">Script</span>
                  <Plus size={15} />
                </button>
              ))}
              <button class="row-item" onClick={() => openStudio()}>
                <Sparkles size={15} />
                <div style="flex:1;min-width:0">
                  <div class="t">Build one with AI…</div>
                  <div class="d">Describe it in words, or write your own JavaScript</div>
                </div>
              </button>
            </div>
            {groups.size === 0 && customs.length === 0 ? <div class="empty">No indicators match “{q}”.</div> : null}
          </div>
        </div>
        <div class="ind-col" style="border-left:1px solid var(--border)">
          <div class="menu-title" style="padding:12px 14px 6px">
            On this chart ({panel.indicators.length})
          </div>
          <div class="list" style="flex:1">
            {panel.indicators.length === 0 ? <div class="empty">Nothing added yet. Pick an indicator on the left.</div> : null}
            {panel.indicators.map((inst) => {
              const def = getIndicatorDef(inst.defId);
              if (!def) {
                // a custom script that is loading, broken or deleted: still show it, so it can be removed
                const info = getCustomInfo(inst.defId);
                if (!info) return null;
                return (
                  <div key={inst.uid} class="ind-card">
                    <div class="ind-card-head">
                      <div class="row-item" style="flex:1;padding:6px 8px">
                        {info.state === 'error' || info.state === 'missing' ? <AlertTriangle size={15} /> : <Settings2 size={15} />}
                        <div style="min-width:0">
                          <div class="t">{info.name ?? 'Custom script'}</div>
                          <div class="d">{info.state === 'loading' ? 'Loading…' : info.state === 'missing' ? 'This script was deleted' : `${info.line ? 'Line ' + info.line + ': ' : ''}${info.error ?? 'does not work'}`}</div>
                        </div>
                      </div>
                      {info.state !== 'missing' ? (
                        <button class="ibtn" aria-label="Edit script" onClick={() => openStudio(inst.defId.slice(CUSTOM_PREFIX.length))}>
                          <Pencil size={15} />
                        </button>
                      ) : null}
                      <button class="ibtn" aria-label="Remove" onClick={() => remove(inst.uid)}>
                        <Trash2 size={15} />
                      </button>
                    </div>
                  </div>
                );
              }
              const isOpen = open === inst.uid;
              return (
                <div key={inst.uid} class="ind-card">
                  <div class="ind-card-head">
                    <button class="row-item" style="flex:1;padding:6px 8px" onClick={() => setOpen(isOpen ? null : inst.uid)} aria-expanded={isOpen}>
                      <Settings2 size={15} />
                      <span class="t">{def.name}</span>
                    </button>
                    {isCustomId(inst.defId) ? (
                      <button class="ibtn" aria-label="Edit script" title="Edit script" onClick={() => openStudio(inst.defId.slice(CUSTOM_PREFIX.length))}>
                        <Pencil size={15} />
                      </button>
                    ) : null}
                    <button class="ibtn" aria-label={inst.visible ? 'Hide' : 'Show'} onClick={() => patch(inst.uid, (i) => ({ ...i, visible: !i.visible }))}>
                      {inst.visible ? <Eye size={15} /> : <EyeOff size={15} />}
                    </button>
                    <button class="ibtn" aria-label="Remove" onClick={() => remove(inst.uid)}>
                      <Trash2 size={15} />
                    </button>
                  </div>
                  {isOpen ? (
                    <div class="form-grid" style="padding:4px 10px 12px">
                      {def.inputs.map((inp) => (
                        <InputField key={inp.key} def={inp} value={inst.inputs[inp.key] ?? inp.default} onChange={(v) => patch(inst.uid, (i) => ({ ...i, inputs: { ...i.inputs, [inp.key]: v } }))} />
                      ))}
                      <button class="btn" style="align-self:end" onClick={() => patch(inst.uid, (i) => ({ ...i, inputs: defaultInputs(def) }))}>
                        Reset
                      </button>
                    </div>
                  ) : null}
                </div>
              );
            })}
          </div>
        </div>
      </div>
    </Dialog>
  );
}

export function IndicatorSettingsDialog() {
  const target = indicatorTarget.value;
  const ws = workspace.value;
  const panel = target ? ws.panels.find((p) => p.id === target.panelId) : undefined;
  const inst = target && panel ? panel.indicators.find((i) => i.uid === target.uid) : undefined;
  const close = () => {
    indicatorTarget.value = null;
    dialog.value = null;
  };

  if (!panel || !inst) {
    return (
      <Dialog title="Indicator Settings" onClose={close}>
        <div class="empty">Indicator no longer exists on this chart.</div>
        <div class="dialog-foot">
          <button class="btn primary" onClick={close}>
            Close
          </button>
        </div>
      </Dialog>
    );
  }

  const def = getIndicatorDef(inst.defId);
  const custom = isCustomId(inst.defId) ? getCustomInfo(inst.defId) : undefined;
  const title = def?.name ?? custom?.name ?? inst.defId;

  const patch = (fn: (i: (typeof ws.panels)[number]['indicators'][number]) => (typeof ws.panels)[number]['indicators'][number]) => {
    updatePanel(panel.id, { indicators: panel.indicators.map((i) => (i.uid === inst.uid ? fn(i) : i)) });
  };
  const remove = () => {
    updatePanel(panel.id, { indicators: panel.indicators.filter((i) => i.uid !== inst.uid) });
    close();
  };

  return (
    <Dialog title={`${title} — Settings`} onClose={close}>
      <div style="display:flex;flex-direction:column;gap:14px">
        {def?.description ? <div class="muted" style="font-size:12px">{def.description}</div> : null}

        {!def && custom ? (
          <div class="empty" style="padding:12px">
            {custom.state === 'loading'
              ? 'Loading script…'
              : custom.state === 'missing'
                ? 'This custom script was deleted.'
                : `${custom.line ? 'Line ' + custom.line + ': ' : ''}${custom.error ?? 'Script error'}`}
          </div>
        ) : def && def.inputs.length === 0 ? (
          <div class="muted" style="padding:8px 0;font-size:12px">
            This indicator has no configurable parameters.
          </div>
        ) : def ? (
          <div class="form-grid">
            {def.inputs.map((inp) => (
              <InputField
                key={inp.key}
                def={inp}
                value={inst.inputs[inp.key] ?? inp.default}
                onChange={(v) => patch((i) => ({ ...i, inputs: { ...i.inputs, [inp.key]: v } }))}
              />
            ))}
          </div>
        ) : null}

        <div class="dialog-foot" style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap">
          <div style="display:flex;gap:8px;flex-wrap:wrap">
            {def && def.inputs.length > 0 ? (
              <button class="btn" onClick={() => patch((i) => ({ ...i, inputs: defaultInputs(def) }))}>
                Reset
              </button>
            ) : null}
            {isCustomId(inst.defId) && custom?.state !== 'missing' ? (
              <button class="btn" onClick={() => openStudio(inst.defId.slice(CUSTOM_PREFIX.length))}>
                <Pencil size={14} /> Edit script
              </button>
            ) : null}
            <button class="btn" onClick={remove}>
              <Trash2 size={14} /> Remove
            </button>
          </div>
          <div style="display:flex;gap:8px">
            <button class="btn" onClick={() => (dialog.value = 'indicators')}>
              All indicators
            </button>
            <button class="btn primary" onClick={close}>
              Done
            </button>
          </div>
        </div>
      </div>
    </Dialog>
  );
}
