# Spec D — AI indicator studio + script sandbox (`src/ai/*`)

Read `00-common.md` first (it contains the `ta` contract your sandbox exposes). You own `src/ai/**` (+ tests, + `scripts/test-sandbox.mjs`). You may NOT edit `vite.config.ts` (lead-owned; it already provides the virtual module below) or the contract files.
Depends on: `src/indicators/ta.ts` (agent A, concurrent — code against the `ta` contract; the sandbox worker bundles it), `src/indicators/types.ts` (contract).

## Goal
A student types "RSI that turns green above 50 and mark divergences" → an LLM writes a JavaScript indicator → it is validated and run SAFELY in a sandbox → the result is drawn by the chart. Users can also paste/edit code by hand. Scripts are stored locally. The sandbox must be genuinely safe: AI/user code must NOT be able to touch the network, storage, cookies, the page DOM, or the app's JS context, and must not be able to freeze the UI.

## 1. Script format (what LLMs and users write) — plain JavaScript, one call:
```js
indicator({
  name: 'My RSI',
  overlay: false,                       // true = on the price pane
  inputs: [ { key:'len', label:'Length', type:'int', default:14, min:2, max:200 }, ... ],   // InputDef[] (src/indicators/types.ts)
  compute({ candles, inputs, ta }) {    // candles = CandleArrays (t,o,h,l,c,v Float64Array + length, intervalSec, tz); ta = contract in 00-common.md
    const r = ta.rsi(candles.c, inputs.len);
    return {
      plots:  [ { id:'rsi', title:'RSI', data:r, color:'#a855f7', style:'line', width:2 } ],
      hlines: [ { value:70, color:'#888', style:'dashed' }, ... ],
      fills:  [ ... ],                                      // optional
      shapes: [ { kind:'label', t:candles.t[i], p:candles.h[i], text:'x' }, ... ],   // optional: box/line/label/marker (src/indicators/types.ts)
      barColors: [...]                                      // optional, overlay only
    };
  }
});
```
Rules enforced by the validator: `indicator()` called exactly once; `compute` returns an object whose `plots[].data` are `Float64Array` (or plain number arrays — coerce) with length === candles.length; ≤ 20 plots, ≤ 2000 shapes, ≤ 20 hlines; colours must match `^#[0-9a-fA-F]{3,8}$|^rgba?\(`; all numbers finite or NaN (Infinity → NaN); strings ≤ 100 chars. The returned structure is sanitised (rebuilt field by field from an allow-list) before it crosses back to the page.

## 2. Sandbox (`src/ai/sandbox/`)
Architecture (the lead already wired the build; do not change it): `vite.config.ts` provides `import src from 'virtual:sandbox-worker-source'` — a minified self-contained IIFE string of `src/ai/sandbox/workerEntry.ts` (esbuild bundle, so `../../indicators/ta` is included). Typed in `src/virtual.d.ts`.
- `workerEntry.ts` (runs inside a Web Worker): receives `{type:'describe'|'run', id, source, candles?, inputs?}`; evaluates the user source with `new Function('indicator','ta', source)` inside a function scope where dangerous globals are shadowed; collects the single `indicator()` registration; `describe` returns `{name, overlay, inputs}` (without running compute); `run` calls compute on the supplied arrays (candle typed arrays arrive via structured clone) and posts back the sanitised result with `Float64Array` buffers TRANSFERRED. Defence in depth: at worker start, delete/neutralise `fetch, XMLHttpRequest, WebSocket, EventSource, importScripts, indexedDB, caches, navigator.sendBeacon, BroadcastChannel, SharedWorker, Worker, localStorage` etc. as far as the worker global allows (the CSP below is the real wall).
- `host.ts`: `class IndicatorSandbox { constructor(); describe(source: string, timeoutMs?: number): Promise<SandboxDescribeResult>; run(source: string, candles: CandleArrays, inputs: InputValues, timeoutMs?: number): Promise<SandboxRunResult>; dispose(): void }`. Implementation: a hidden `<iframe sandbox="allow-scripts" srcdoc=…>` (no `allow-same-origin` → opaque origin) whose document has the CSP meta `default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval'; worker-src blob:; connect-src 'none'; img-src 'none'; style-src 'none'` and a tiny inline bootstrap that receives messages from the parent, creates a Worker from a Blob of the worker source (embedded safely — escape `</script`), and relays messages/results. A Blob worker inherits the iframe's CSP, so `connect-src 'none'` also blocks `fetch` from user code. Watchdog: if no result within `timeoutMs` (default 2000 ms for run, 1500 for describe), the host DESTROYS the iframe (kills the worker, even for `while(true){}`) and creates a fresh one on the next call; the call rejects/returns `{ok:false, error:'timeout'}`. Serialise calls (queue) so a timeout can't be confused with the next call's result; match results by `id`; verify `event.source === iframe.contentWindow`. Reuse one live iframe across calls (don't spawn per call) for speed; lazily create. Large candle arrays: send copies (slice) so the app's own arrays are never detached.
- `types.ts`: message and result types: `SandboxDescribeResult = {ok:true, name, overlay, inputs: InputDef[]} | {ok:false, error}`; `SandboxRunResult = {ok:true, result: IndicatorResult} | {ok:false, error, line?}` — error strings are short and user-readable ("Line 12: ta.rsii is not a function", "Script exceeded 2 s", "plots[0].data must have 500 values, got 499").
- Source size limit 40 KB. Unhandled `error`/`unhandledrejection` inside the worker are converted to `{ok:false}`.

## 3. LLM client (`src/ai/llm.ts`) — bring-your-own key, direct from the browser
```ts
export type LlmProvider = 'anthropic' | 'gemini' | 'openai';
export interface LlmSettings { provider: LlmProvider; apiKey: string; model: string; }
export interface ChatTurn { role: 'user' | 'assistant'; content: string }
export async function generateText(s: LlmSettings, system: string, turns: ChatTurn[], signal?: AbortSignal): Promise<string>;
export const DEFAULT_MODELS: Record<LlmProvider, string>;   // anthropic: 'claude-sonnet-5-5'; gemini and openai: pick the current commonly-available model names you know and mark UNVERIFIED — the UI lets the user edit the model string
```
- Anthropic: `POST https://api.anthropic.com/v1/messages`, headers `x-api-key`, `anthropic-version: 2023-06-01`, `anthropic-dangerous-direct-browser-access: true`, `content-type: application/json`; body `{model, max_tokens: 4096, system, messages}`; read `content[].text`.
- Gemini: `POST https://generativelanguage.googleapis.com/v1beta/models/<model>:generateContent` with header `x-goog-api-key` (NOT in the URL), body `{systemInstruction:{parts:[{text}]}, contents:[{role:'user'|'model', parts:[{text}]}]}`; read `candidates[0].content.parts[].text`.
- OpenAI: `POST https://api.openai.com/v1/chat/completions`, `Authorization: Bearer`, `{model, messages:[{role:'system',…},…]}`; read `choices[0].message.content`.
- Errors → thrown `LlmError` with a friendly message (401 "API key rejected", 429 "Rate limited", network "Could not reach <provider> — check connection/CORS", etc.). NEVER include the API key in any error/log string. Support `AbortSignal`, 60 s timeout.
- `extractCode(text): string` — pulls the first fenced ```js/javascript/ts block (or the whole text if none, or the largest `indicator(` containing block); strips a stray language line. Tested with several messy LLM-style responses.

## 4. Prompts + studio (`src/ai/prompts.ts`, `src/ai/studio.ts`)
- `buildSystemPrompt()`: a complete, compact reference an LLM can follow with no other context: the script format above, the FULL `ta` function list with signatures (generate this list from the same source of truth as the contract text in `00-common.md` — put the contract as a `TA_REFERENCE` constant string and unit-test that every name in it exists on the real `ta` export once A's file exists), the shape kinds, colour guidance for dark+light themes, hard rules (no network/DOM/imports, no `require`, no `Math.random`-based signals, no look-ahead: only use data at or before bar i, loops over `candles.length`, return NaN for warm-up bars, use `ta` instead of hand-rolled loops when possible), and 3 compact worked examples (RSI with colour logic; EMA ribbon + crossover markers; a support/resistance box/line shapes example). Output instruction: "Reply with ONE ```js code block and then at most 3 sentences explaining it."
- `buildIndicator(opts: {settings: LlmSettings; prompt: string; history?: ChatTurn[]; sandbox: IndicatorSandbox; maxRepairs?: number /*default 2*/; onProgress?(msg:string):void; signal?}): Promise<{code: string; explanation: string; meta: {name; overlay; inputs}; repairs: number; preview: IndicatorResult}>`: generate → `extractCode` → `sandbox.describe` → dry-run `sandbox.run` on a deterministic synthetic 400-bar candle set (`syntheticCandles(n)` exported) → if either fails, send the exact error back to the model as a new user turn ("Your script failed: <error>. Return the corrected full script.") up to `maxRepairs` times; if still failing throw `StudioError` with the last error and the last code (so the user can edit manually). Also reject results whose plots are ALL NaN on the dry-run (likely a bug).
- `explainError` helper not needed; keep error text short.

## 5. Store (`src/ai/store.ts`)
`ScriptStore` over a `StorageLike` (`getItem/setItem/removeItem`, default `localStorage`, every access in try/catch; fall back to in-memory): `list()`, `get(id)`, `save({id?, name, code, prompt?}) → StoredScript`, `remove(id)`, `onChange(cb)`. `StoredScript = {id, name, code, prompt?, createdAt, updatedAt}`; key `zt.scripts.v1`; tolerate corrupt JSON (reset, don't throw); cap 100 scripts / 40 KB each. `SettingsStore` for `LlmSettings` under `zt.llm.v1` (key stored only in this browser — document that in a comment; provide `clearKey()`).
Also ship `src/ai/examples.ts`: 6 hand-written, tested example scripts (RSI colour, EMA ribbon, Bollinger squeeze markers, supertrend flip arrows, volume spike labels, previous-day high/low lines) used by the manual editor and as few-shot docs; each must pass `describe` + `run` in the e2e test.

## 6. Tests
- vitest (node): `extractCode`, `LlmError` mapping and request construction for all 3 providers using a mocked `fetch` (assert URL, headers incl. the key header present but absent from errors; body shape), `studio` repair loop with a fake `LlmSettings`/fake `generateText` injected (make `buildIndicator` accept an optional `deps: {generate?: typeof generateText}`) and a fake sandbox object implementing the same interface, `ScriptStore`/`SettingsStore` with an in-memory storage incl. corrupt JSON, result sanitiser (rejects bad lengths/colours, Infinity→NaN), `syntheticCandles` determinism.
- **Real-browser sandbox test** — `scripts/test-sandbox.mjs` (Node script, not vitest): bundle a tiny test page with esbuild (esbuild is installed; use its JS API; import `virtual:sandbox-worker-source` via a small esbuild plugin that bundles `workerEntry.ts` to an IIFE string exactly like `vite.config.ts` does), serve it from a throw-away local `http.createServer`, drive headless Chrome via puppeteer-core (see 00-common) and assert: (1) a normal RSI script returns correct plot lengths and values equal to `ta.rsi` computed in Node; (2) `fetch('https://example.com')` inside the script is BLOCKED (rejects or `typeof fetch === 'undefined'`) and an `XMLHttpRequest`/`WebSocket`/`importScripts` attempt also fails; (3) script cannot read the page's `document.cookie`/`localStorage`/`window.parent` content (assert it throws or is undefined); (4) `while(true){}` is terminated at the timeout (host returns timeout, and the NEXT call on the same host works); (5) a script returning mismatched lengths gives a clear error; (6) 10 sequential runs of an EMA indicator on 5000 bars average < 150 ms each (print it). The script prints PASS/FAIL per check and exits non-zero on any failure. Run it and paste the output in your report. If the CSP-in-Blob-worker approach turns out not to block `fetch` in Chrome, say so loudly and implement the fallback of defining `connect-src 'none'` via the srcdoc CSP header plus worker `fetch` deletion, then re-test and report which wall actually held.
