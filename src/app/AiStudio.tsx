// AI indicator studio: describe an indicator in words (or paste/write JavaScript), test it in the sandbox, save it, put it on the chart.

import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { AlertTriangle, Check, KeyRound, Loader2, Pencil, Play, Plus, Save, Sparkles, Trash2, X } from 'lucide-preact';
import { DEFAULT_MODELS, LlmError, MODEL_PRESETS, PROVIDER_LABELS, type LlmProvider } from '../ai/llm';
import { refinePrompt } from '../ai/prompts';
import { EXAMPLES } from '../ai/examples';
import { llmSettings, sandbox, scriptStore } from '../ai/runtime';
import { StudioError, buildIndicator, validateScript, type Validation } from '../ai/studio';
import { inputDefaults } from '../indicators/inputs';
import { CUSTOM_PREFIX } from '../indicators/registry';
import { activePanel, newUid, updatePanel } from '../state/workspace';
import { aiScript, dialog, toast } from './store';
import { Dialog } from './ui';

const BLANK = `indicator({
  name: 'My indicator',
  overlay: false,
  inputs: [{ key: 'len', label: 'Length', type: 'int', default: 14, min: 2, max: 200 }],
  compute({ candles, inputs, ta }) {
    const r = ta.rsi(candles.c, inputs.len);
    return { plots: [{ id: 'r', title: 'RSI', data: r, color: '#a855f7', style: 'line', width: 2 }] };
  },
});`;

function describeResult(v: Extract<Validation, { ok: true }>): string {
  const r = v.preview;
  const bits: string[] = [];
  if (r.plots.length) bits.push(`${r.plots.length} line${r.plots.length > 1 ? 's' : ''}`);
  const shapes = r.shapes?.length ?? 0;
  if (shapes) bits.push(`${shapes} shape${shapes > 1 ? 's' : ''}`);
  if (r.hlines?.length) bits.push(`${r.hlines.length} level${r.hlines.length > 1 ? 's' : ''}`);
  if (r.barColors?.length) bits.push('candle colours');
  return bits.length ? `draws ${bits.join(', ')} on the test data` : 'drew nothing on the test data';
}

function useSettings() {
  const [s, setS] = useState(() => llmSettings.get());
  useEffect(() => llmSettings.onChange(() => setS(llmSettings.get())), []);
  return s;
}

function useScripts() {
  const [list, setList] = useState(() => scriptStore.list());
  useEffect(() => scriptStore.onChange(() => setList(scriptStore.list())), []);
  return list;
}

function SettingsBox() {
  const s = useSettings();
  const [show, setShow] = useState(false);
  return (
    <div class="ai-settings">
      <button class="btn" onClick={() => setShow(!show)} aria-expanded={show}>
        <KeyRound size={14} /> {s.apiKey ? `${PROVIDER_LABELS[s.provider]} · key saved` : 'Add your AI key'}
      </button>
      {show || !s.apiKey ? (
        <div class="ai-settings-body">
          <div class="form-grid">
            <div class="field">
              <label>Provider</label>
              <select class="select" value={s.provider} onChange={(e) => llmSettings.set({ provider: (e.currentTarget as HTMLSelectElement).value as LlmProvider })}>
                {(Object.keys(PROVIDER_LABELS) as LlmProvider[]).map((p) => (
                  <option key={p} value={p}>
                    {PROVIDER_LABELS[p]}
                  </option>
                ))}
              </select>
            </div>
            <div class="field">
              <label>Model</label>
              <input class="input" value={s.model} placeholder={DEFAULT_MODELS[s.provider]} onChange={(e) => llmSettings.set({ model: (e.currentTarget as HTMLInputElement).value })} aria-label="Model name" />
            </div>
            <div style="grid-column: span 2; display:flex; flex-wrap:wrap; gap:6px; align-items:center">
              <span class="muted" style="font-size:11px">Quick pick:</span>
              {MODEL_PRESETS[s.provider].map((m) => (
                <button
                  key={m}
                  type="button"
                  class={`oi-chip${s.model.trim() === m ? ' on' : ''}`}
                  onClick={() => llmSettings.set({ model: m })}>
                  {m}
                </button>
              ))}
            </div>
            <div class="field" style="grid-column: span 2">
              <label>API key</label>
              <input class="input" type="password" autocomplete="off" spellcheck={false} value={s.apiKey} placeholder="paste your own key here" onChange={(e) => llmSettings.set({ apiKey: (e.currentTarget as HTMLInputElement).value })} aria-label="API key" />
            </div>
          </div>
          <label class="field" style="flex-direction:row;align-items:center;gap:8px;margin-top:8px">
            <input type="checkbox" checked={s.remember} onChange={(e) => llmSettings.set({ remember: (e.currentTarget as HTMLInputElement).checked })} />
            <span>Remember the key on this device (untick on a shared computer)</span>
          </label>
          <p class="muted ai-note">
            Your key stays in this browser and is sent only to the company you picked, straight from your browser. It never goes to ZeroTerminal&rsquo;s server. Use a key with a spending limit. Model names change — if you get &ldquo;model not found&rdquo;, type the current name above
            {s.provider !== 'anthropic' ? ' (the default for this provider is unverified)' : ''}.
          </p>
          {s.apiKey ? (
            <button class="btn danger" onClick={() => llmSettings.clearKey()}>
              Remove key
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

export function AiStudio() {
  const panel = activePanel.value;
  const settings = useSettings();
  const scripts = useScripts();
  const [id, setId] = useState<string | null>(null);
  const [name, setName] = useState('My indicator');
  const [code, setCode] = useState(BLANK);
  const [prompt, setPrompt] = useState('');
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState<null | string>(null);
  const [genError, setGenError] = useState<string | null>(null);
  const [val, setVal] = useState<Validation | null>(null);
  const [checking, setChecking] = useState(false);
  const abort = useRef<AbortController | null>(null);
  const seq = useRef(0);
  const area = useRef<HTMLTextAreaElement>(null);
  const gutter = useRef<HTMLPreElement>(null);

  // open a saved script when asked to
  useEffect(() => {
    const sid = aiScript.value;
    if (!sid) return;
    const s = scriptStore.get(sid);
    if (s) {
      setId(s.id);
      setName(s.name);
      setCode(s.code);
      setPrompt(s.prompt ?? '');
    }
    aiScript.value = null;
  }, []);

  // test the script (debounced) whenever the code changes
  useEffect(() => {
    if (busy) return;
    const my = ++seq.current;
    setChecking(true);
    const timer = setTimeout(() => {
      void validateScript(code, sandbox).then((v) => {
        if (my !== seq.current) return;
        setVal(v);
        setChecking(false);
      });
    }, 500);
    return () => clearTimeout(timer);
  }, [code, busy]);

  useEffect(() => () => abort.current?.abort(), []);

  const lines = useMemo(() => Array.from({ length: Math.max(1, code.split('\n').length) }, (_, i) => i + 1).join('\n'), [code]);
  const hasKey = settings.apiKey.length > 0;
  const fresh = code.trim() === '' || code === BLANK;

  const generate = async () => {
    const p = prompt.trim();
    if (!p || busy) return;
    if (!hasKey) {
      setGenError('Add your AI key first (button above).');
      return;
    }
    setGenError(null);
    setNote('');
    const ctl = new AbortController();
    abort.current = ctl;
    setBusy('Starting…');
    try {
      const r = await buildIndicator({
        settings,
        prompt: fresh ? p : refinePrompt(p, code),
        sandbox,
        signal: ctl.signal,
        onProgress: (m) => setBusy(m),
      });
      setCode(r.code);
      setName(r.meta.name);
      setNote(r.explanation + (r.repairs ? `  (the AI fixed its own script ${r.repairs}×)` : ''));
      setVal({ ok: true, meta: r.meta, preview: r.preview, warnings: r.warnings });
    } catch (e) {
      if (e instanceof StudioError) {
        if (e.lastCode) setCode(e.lastCode);
        setGenError(e.message + ' You can fix the script by hand below.');
      } else if (e instanceof LlmError) setGenError(e.kind === 'aborted' ? 'Cancelled.' : e.message);
      else setGenError('Something went wrong: ' + (e instanceof Error ? e.message : String(e)).slice(0, 200));
    } finally {
      setBusy(null);
      abort.current = null;
    }
  };

  const save = (): string | null => {
    try {
      const s = scriptStore.save({ id: id ?? undefined, name: name || (val?.ok ? val.meta.name : 'My indicator'), code, prompt: prompt || undefined });
      setId(s.id);
      return s.id;
    } catch (e) {
      toast('Could not save', e instanceof Error ? e.message : String(e), 'error');
      return null;
    }
  };

  const addToChart = () => {
    if (!val?.ok) return;
    const sid = save();
    if (!sid) return;
    const inst = { uid: newUid(), defId: CUSTOM_PREFIX + sid, inputs: inputDefaults(val.meta.inputs), visible: true };
    updatePanel(panel.id, { indicators: [...panel.indicators, inst] });
    toast('Added to the chart', `${name} — ${panel.symbolId.split(':')[1] ?? ''} ${panel.interval}`);
    dialog.value = null;
  };

  const load = (s: { id: string; name: string; code: string; prompt?: string } | null, ex?: (typeof EXAMPLES)[number]) => {
    setGenError(null);
    setNote('');
    if (ex) {
      setId(null);
      setName(ex.title);
      setCode(ex.code);
      setPrompt(ex.prompt);
    } else if (s) {
      setId(s.id);
      setName(s.name);
      setCode(s.code);
      setPrompt(s.prompt ?? '');
    } else {
      setId(null);
      setName('My indicator');
      setCode(BLANK);
      setPrompt('');
    }
  };

  const showLine = (line: number) => {
    const el = area.current;
    if (!el) return;
    const rows = code.split('\n');
    const start = rows.slice(0, line - 1).reduce((n, r) => n + r.length + 1, 0);
    el.focus();
    el.setSelectionRange(start, start + (rows[line - 1]?.length ?? 0));
    const lh = parseFloat(getComputedStyle(el).lineHeight) || 18;
    el.scrollTop = Math.max(0, (line - 4) * lh);
  };

  const onKey = (e: KeyboardEvent) => {
    if (e.key === 'Tab') {
      e.preventDefault();
      const el = e.currentTarget as HTMLTextAreaElement;
      const { selectionStart: a, selectionEnd: b } = el;
      setCode(code.slice(0, a) + '  ' + code.slice(b));
      requestAnimationFrame(() => el.setSelectionRange(a + 2, a + 2));
    }
  };

  return (
    <Dialog title="AI indicator studio" wide onClose={() => (dialog.value = null)}>
      <div class="ai-dialog">
        <aside class="ai-side">
          <button class="btn" onClick={() => load(null)}>
            <Plus size={14} /> New blank
          </button>
          <div class="menu-title">Saved ({scripts.length})</div>
          <div class="list">
            {scripts.length === 0 ? <div class="ai-hint">Nothing saved yet.</div> : null}
            {scripts.map((s) => (
              <div key={s.id} class={`row-item${s.id === id ? ' sel' : ''}`}>
                <button class="ai-grow" onClick={() => load(s)} title={s.prompt ?? s.name}>
                  <span class="t">{s.name}</span>
                </button>
                <button
                  class="ibtn"
                  aria-label={`Delete ${s.name}`}
                  onClick={() => {
                    if (confirm(`Delete “${s.name}”? Charts that use it will stop showing it.`)) {
                      scriptStore.remove(s.id);
                      if (id === s.id) load(null);
                    }
                  }}
                >
                  <Trash2 size={14} />
                </button>
              </div>
            ))}
          </div>
          <div class="menu-title">Examples</div>
          <div class="list">
            {EXAMPLES.map((ex) => (
              <button key={ex.id} class="row-item" onClick={() => load(null, ex)} title={ex.description}>
                <div style="min-width:0">
                  <div class="t">{ex.title}</div>
                  <div class="d">{ex.description}</div>
                </div>
              </button>
            ))}
          </div>
        </aside>

        <section class="ai-main">
          <SettingsBox />
          <div class="ai-prompt">
            <textarea
              class="textarea"
              rows={2}
              value={prompt}
              placeholder={fresh ? 'Describe an indicator, e.g. “RSI that turns green above 50 and marks divergences”' : 'Describe a change to the script below, e.g. “make the line thicker and add a 200 level”'}
              onInput={(e) => setPrompt((e.currentTarget as HTMLTextAreaElement).value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) void generate();
              }}
              aria-label="What should the indicator do?"
            />
            {busy ? (
              <button class="btn" onClick={() => abort.current?.abort()}>
                <X size={14} /> Stop
              </button>
            ) : (
              <button class="btn primary" onClick={() => void generate()} disabled={!prompt.trim()} title="Ctrl+Enter">
                <Sparkles size={14} /> {fresh ? 'Generate' : 'Update with AI'}
              </button>
            )}
          </div>
          {busy ? (
            <div class="ai-status" role="status">
              <Loader2 size={14} class="spin-i" /> {busy}
            </div>
          ) : null}
          {genError ? (
            <div class="ai-status bad" role="alert">
              <AlertTriangle size={14} /> {genError}
            </div>
          ) : null}
          {note ? <div class="ai-note-box">{note}</div> : null}

          <div class="ai-name">
            <input class="input" value={name} maxLength={60} onInput={(e) => setName((e.currentTarget as HTMLInputElement).value)} aria-label="Indicator name" />
          </div>
          <div class="ai-editor">
            <pre class="ai-gutter" ref={gutter} aria-hidden="true">
              {lines}
            </pre>
            <textarea
              ref={area}
              class="ai-code"
              spellcheck={false}
              autocapitalize="off"
              autocomplete="off"
              wrap="off"
              value={code}
              onInput={(e) => {
                setCode((e.currentTarget as HTMLTextAreaElement).value);
              }}
              onKeyDown={onKey}
              onScroll={(e) => {
                if (gutter.current) gutter.current.scrollTop = (e.currentTarget as HTMLTextAreaElement).scrollTop;
              }}
              aria-label="Indicator script (JavaScript)"
            />
          </div>

          <div class="ai-foot">
            <div class="ai-verdict" role="status">
              {checking && !val ? (
                <span class="muted">Checking…</span>
              ) : val?.ok ? (
                <span class="up">
                  <Check size={14} /> Works — {describeResult(val)}
                  {val.warnings.length ? <span class="muted"> · {val.warnings[0]}</span> : null}
                </span>
              ) : val ? (
                <span class="down">
                  <AlertTriangle size={14} /> {val.line ? `Line ${val.line}: ` : ''}
                  {val.error}{' '}
                  {val.line ? (
                    <button class="link" onClick={() => showLine(val.line!)}>
                      show
                    </button>
                  ) : null}
                </span>
              ) : null}
              {checking && val ? <span class="muted"> · re-checking…</span> : null}
            </div>
            <div class="ai-actions">
              <button class="btn" onClick={() => void validateScript(code, sandbox).then(setVal)} title="Run the script on test data">
                <Play size={14} /> Test
              </button>
              <button class="btn" onClick={() => save() && toast('Saved', name)} disabled={code.trim() === ''}>
                <Save size={14} /> Save
              </button>
              <button class="btn primary" onClick={addToChart} disabled={!val?.ok} title={val?.ok ? 'Save and show on the active chart' : 'Fix the script first'}>
                <Pencil size={14} /> Add to chart
              </button>
            </div>
          </div>
          <p class="muted ai-note">
            Scripts run in a locked sandbox: no internet, no access to this page or your files, and they are stopped after 2 seconds. Test data is simulated.
          </p>
        </section>
      </div>
    </Dialog>
  );
}
