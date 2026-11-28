# ZeroTerminal — common rules for every module owner

Project: premium charting terminal (crypto + Indian markets) for a creator and his students.
Stack: Vite 8 + TypeScript 7 + Preact 11 + @preact/signals + TradingView Lightweight Charts 5.3 (Apache-2.0).
Server (Indian feed hub): Node 22, express 5, ws, helmet, run with tsx. Tests: vitest 5.
Project root: `/home/claude/zeroterminal`. Read `src/types.ts`, `src/indicators/types.ts`, `src/analytics/types.ts`, `shared/protocol.ts` first — they are the shared contracts and are OWNED BY THE LEAD. Do not edit them; if you believe a contract must change, say so in your final report (and work around it inside your own directory).

## Non-negotiables
- **Correctness over cleverness.** This product must never show a wrong price. Every numeric routine has unit tests with hand-computed or textbook expected values, not just "runs without throwing".
- **Honesty.** Anything you could not verify (an API shape you recalled from memory, a limit, a constant) must be flagged in a `// UNVERIFIED:` comment at the place of use AND in your final report. Do not invent certainty.
- **Originality.** Written from scratch from public concepts. Do not copy code, scripts, assets or branding from TradingView, LuxAlgo, GoCharting, or any paid/proprietary/NC-licensed indicator. Textbook formulas (RSI, MACD, ATR…) and public ICT/SMC *concepts* are fine; implement them yourself.
- **No secrets in code.** No API keys, tokens, client codes anywhere in the repo. Server credentials come from env vars only.
- **Performance.** Typed arrays in hot paths, no per-tick allocations where avoidable, no O(n²) over thousands of bars unless it is bounded.
- **TypeScript strict.** TS 7: `baseUrl` is removed; use relative imports inside your own directory. `import type` for types. No `any` unless commented. ESM only; relative imports of `.ts` files WITHOUT extension (e.g. `from './ta'`), Vite/tsx/vitest resolve them.

## Ownership and concurrency
Several agents work in this repo AT THE SAME TIME, each in its own directory. Only write inside the paths assigned to you (plus your own tests, inside your directory, named `*.test.ts`). Never run `npm install` / change `package.json` — if you need a new dependency, do without or tell the lead in your report. If you need to import from another agent's directory, it is listed under "Depends on" in your spec; if that file does not exist yet, code against the contract in the spec and wait/poll (e.g. `sleep 60`, up to ~10 min) before your final integration test — never create your own copy of another agent's file.

## Checking your work
- Tests: `npx vitest run <your-dir>` (vitest is configured; test files live next to the code as `*.test.ts`, node environment).
- Types: `npx tsc --noEmit 2>&1 | grep -E '^(<your-dir>)'` — other agents' directories may be mid-edit and show errors that are not yours; yours must be zero.
- Browser checks (only if your spec asks): Chrome is at `/usr/bin/google-chrome`; use `puppeteer-core` (installed) with `executablePath: '/usr/bin/google-chrome'`, `headless: true`, args `['--no-sandbox']`. Put throw-away scripts in the scratchpad dir `/tmp/claude-0/-home-claude/9a7373bd-7b87-54c8-9046-5f02ad7ac7b9/scratchpad/<your-name>/`, not in the repo (unless the spec asks for a script in `scripts/`).
- The sandbox has NO access to Binance, Angel One, or most of the internet (npm registry works). Do not try to reach real exchanges; tests must be offline/deterministic.

## Final report (your last message)
Max ~40 lines, plain text: what you built (files + exported API as actually implemented — names/signatures the lead will import), test counts and results (paste the vitest summary line), what you verified and HOW, what you could NOT verify, deviations from the spec, known limitations. The lead integrates from this report, so exported signatures must be exact.

## `ta` contract (used by indicators, the AI sandbox and the LLM prompt — identical names everywhere)
File: `src/indicators/ta.ts` (owner: indicators agent). All inputs/outputs are `Float64Array` (alias `S`) of equal length; `NaN` = no value. Booleans are `Uint8Array` (0/1). Every function is pure, causal (output[i] depends only on input[0..i]) and never mutates inputs. No imports outside `src/indicators` (it is bundled into a browser Worker).

```ts
type S = Float64Array; type B = Uint8Array;
// building blocks
sma(src:S, len:number):S            ema(src:S, len:number):S        // ema seeded with SMA of first `len` valid values
rma(src:S, len:number):S            // Wilder's smoothing (alpha = 1/len), seeded with SMA
wma(src:S, len:number):S            hma(src:S, len:number):S
vwma(src:S, vol:S, len:number):S    stdev(src:S, len:number):S      // population stdev
highest(src:S, len:number):S        lowest(src:S, len:number):S     sum(src:S, len:number):S
change(src:S, len?:number):S        // src[i]-src[i-len], default 1
cum(src:S):S                        // running sum
crossover(a:S, b:S|number):B        crossunder(a:S, b:S|number):B   // a crosses above/below b at bar i
barssince(cond:B):S                 // bars since cond was 1 (NaN before first)
valuewhen(cond:B, src:S, nth?:number):S
// elementwise math (NaN-propagating)
add(a:S, b:S|number):S  sub(...)  mul(...)  div(...)  abs(a:S):S  max(a:S,b:S|number):S  min(...)  neg(a:S):S
nz(a:S, repl?:number):S             // NaN -> repl (default 0)
fill(len:number, v:number):S
// price sources from a candle set
source(c:CandleArrays, name:'open'|'high'|'low'|'close'|'hl2'|'hlc3'|'ohlc4'|'volume'):S
// composite indicators
tr(h:S,l:S,c:S):S   atr(h:S,l:S,c:S,len:number):S      // atr = rma(tr)
rsi(src:S, len:number):S
macd(src:S, fast:number, slow:number, signal:number): {macd:S, signal:S, hist:S}
bb(src:S, len:number, mult:number): {basis:S, upper:S, lower:S}
stoch(h:S,l:S,c:S, kLen:number, kSmooth:number, dLen:number): {k:S, d:S}
adx(h:S,l:S,c:S, len:number): {plusDI:S, minusDI:S, adx:S}
cci(src:S, len:number):S            obv(c:S, v:S):S             mfi(h:S,l:S,c:S,v:S,len:number):S
supertrend(h:S,l:S,c:S, len:number, mult:number): {line:S, dir:S}   // dir: 1 = up-trend, -1 = down-trend
vwap(t:S, h:S,l:S,c:S, v:S, tz:string): S        // hlc3-weighted, resets at each local-day start in `tz`
pivothigh(h:S, left:number, right:number):S      // value of the pivot price placed on the bar where it is CONFIRMED (index p+right), NaN elsewhere
pivotlow(l:S, left:number, right:number):S
```
