// Command-palette style symbol search (Ctrl/⌘ K). Searches all providers in parallel; empty query shows the watchlist.

import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { Search, Star } from 'lucide-preact';
import { providerIdOf } from '../data/registry';
import type { ProviderId, SymbolInfo } from '../types';
import { toggleWatch, workspace } from '../state/workspace';
import { cacheSymbol, data, dialog, getCachedSymbol, openChart, searchMode, searchSeed, setPanelSymbol, sideTab, toast } from './store';
import { Dialog } from './ui';

type Tab = 'all' | ProviderId;
const TABS: { id: Tab; label: string }[] = [
  { id: 'all', label: 'All' },
  { id: 'binance', label: 'Crypto' },
  { id: 'world', label: 'US & World' },
  { id: 'india', label: 'India' },
  { id: 'forex', label: 'Forex' },
];

interface Row {
  id: string;
  ticker: string;
  name: string;
  exchange: string;
  kind?: string;
}

const fromId = (id: string): Row => {
  const c = getCachedSymbol(id);
  if (c) return { id, ticker: c.ticker, name: c.name, exchange: c.exchange, kind: c.kind };
  const [ex, t] = id.split(':');
  return { id, ticker: t ?? id, name: '', exchange: ex ?? '' };
};

export function SymbolSearch() {
  const [q, setQ] = useState(() => searchSeed.value);
  const [tab, setTab] = useState<Tab>('all');
  const [results, setResults] = useState<SymbolInfo[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [cursor, setCursor] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const mode = searchMode.value;
  const ws = workspace.value;

  useEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    el.focus();
    el.setSelectionRange(el.value.length, el.value.length);
  }, []);

  useEffect(() => {
    const query = q.trim();
    if (!query && tab !== 'world') {
      setResults(null);
      setBusy(false);
      return;
    }
    setBusy(true);
    let live = true;
    const id = setTimeout(() => {
      // one request per provider, merged as each answers — a slow or offline feed never blocks the others
      const ids: ProviderId[] = tab === 'all' ? ['binance', 'world', 'india', 'forex'] : [tab];
      const parts = new Map<ProviderId, SymbolInfo[]>();
      let pending = ids.length;
      const publish = () => {
        const merged = ids.flatMap((p) => parts.get(p) ?? []);
        setResults(merged);
        setCursor(0);
      };
      for (const pid of ids) {
        const timeout = new Promise<SymbolInfo[]>((r) => setTimeout(() => r([]), 6000));
        void Promise.race([data.registry.search(query, { providers: [pid], limit: 40 }), timeout]).then((r) => {
          if (!live) return;
          r.forEach(cacheSymbol);
          parts.set(pid, r);
          publish();
          if (--pending === 0) setBusy(false);
        });
      }
    }, query ? 160 : 0);
    return () => {
      live = false;
      clearTimeout(id);
    };
  }, [q, tab]);

  const rows: Row[] = useMemo(() => {
    if (results) return results.map((s) => ({ id: s.id, ticker: s.ticker, name: s.name, exchange: s.exchange, kind: s.kind }));
    const ids = ws.watchlist.filter((id) => tab === 'all' || providerIdOf(id) === tab);
    return ids.map(fromId);
  }, [results, ws.watchlist, tab]);

  const pick = (r: Row) => {
    if (mode.kind === 'panel') {
      setPanelSymbol(mode.panelId, r.id);
      if (typeof window !== 'undefined' && window.innerWidth <= 820 && sideTab.peek() === 'watch') {
        openChart();
        return;
      }
    } else {
      if (!ws.watchlist.includes(r.id)) toggleWatch(r.id);
      toast('Added to watchlist', r.ticker);
    }
    dialog.value = null;
  };

  const onKey = (e: KeyboardEvent) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setCursor((c) => Math.min(rows.length - 1, c + 1));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setCursor((c) => Math.max(0, c - 1));
    } else if (e.key === 'Enter' && rows[cursor]) pick(rows[cursor]);
  };

  return (
    <Dialog title={mode.kind === 'panel' ? 'Change symbol' : 'Add to watchlist'} onClose={() => (dialog.value = null)}>
      <div class="search">
        <Search size={17} />
        <input ref={inputRef} autoFocus value={q} placeholder="Search — BTC, AAPL, NQ, DOW, GOLD, SILVER, NIFTY…" onInput={(e) => setQ((e.currentTarget as HTMLInputElement).value)} onKeyDown={onKey} aria-label="Search symbols" spellcheck={false} autocomplete="off" />
        {busy ? <span class="spinner" style="width:16px;height:16px" /> : null}
      </div>
      <div class="tabs" role="tablist">
        {TABS.map((t) => (
          <button key={t.id} class={tab === t.id ? 'on' : ''} role="tab" aria-selected={tab === t.id} onClick={() => setTab(t.id)}>
            {t.label}
          </button>
        ))}
      </div>
      <div class="list" role="listbox" style="min-height:220px">
        {!results && rows.length > 0 ? <div class="menu-title">Watchlist</div> : null}
        {rows.map((r, i) => (
          <div key={r.id} class={`row-item${i === cursor ? ' sel' : ''}`} role="option" aria-selected={i === cursor} onMouseEnter={() => setCursor(i)} onClick={() => pick(r)}>
            <div style="min-width:0;flex:1">
              <div class="t">{r.ticker}</div>
              <div class="d">{r.name || r.id}</div>
            </div>
            {r.kind ? <span class="tag">{r.kind}</span> : null}
            <span class="tag">{r.exchange}</span>
            <button
              class={`ibtn${ws.watchlist.includes(r.id) ? ' on' : ''}`}
              style="width:28px;height:28px"
              aria-label={ws.watchlist.includes(r.id) ? 'Remove from watchlist' : 'Add to watchlist'}
              onClick={(e) => {
                e.stopPropagation();
                toggleWatch(r.id);
              }}
            >
              <Star size={15} fill={ws.watchlist.includes(r.id) ? 'currentColor' : 'none'} />
            </button>
          </div>
        ))}
        {results && results.length === 0 && !busy ? (
          <div class="empty">
            No matches for “{q}”.
            {tab === 'india' || tab === 'all' ? <div style="margin-top:6px">Indian symbols need the feed hub (Settings → Indian feed).</div> : null}
          </div>
        ) : null}
      </div>
    </Dialog>
  );
}
