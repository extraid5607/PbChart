// Bring-your-own-key LLM client. Calls go straight from the user's browser to the provider they chose — there is no ZeroTerminal
// server in between, so the key never leaves the user's machine except in the request to that provider.
// The key must NEVER appear in an error message, a log line or a URL (see `redact` and the Gemini header below).

export type LlmProvider = 'anthropic' | 'gemini' | 'openai';

export interface LlmSettings {
  provider: LlmProvider;
  apiKey: string;
  model: string;
}

export interface ChatTurn {
  role: 'user' | 'assistant';
  content: string;
}

/**
 * Model names are only defaults — the settings dialog lets the user type any model string, because provider model names change.
 * UNVERIFIED: the Gemini and OpenAI names below are from memory and may be retired or renamed by the time you read this.
 */
export const DEFAULT_MODELS: Record<LlmProvider, string> = {
  anthropic: 'claude-sonnet-5-5',
  gemini: 'gemini-3.8-flash',
  openai: 'gpt-4.1',
};

export const MODEL_PRESETS: Record<LlmProvider, string[]> = {
  gemini: ['gemini-3.8-flash', 'gemini-3.5-flash-lite', 'gemini-2.5-flash', 'gemini-2.5-flash-lite'],
  anthropic: ['claude-sonnet-4-5', 'claude-haiku-4-5'],
  openai: ['gpt-4.1', 'gpt-4o', 'gpt-4o-mini'],
};

export const PROVIDER_LABELS: Record<LlmProvider, string> = { anthropic: 'Anthropic (Claude)', gemini: 'Google (Gemini)', openai: 'OpenAI' };

export const LLM_TIMEOUT_MS = 60_000;

export class LlmError extends Error {
  constructor(
    message: string,
    readonly kind: 'auth' | 'rate' | 'network' | 'timeout' | 'aborted' | 'bad-request' | 'server' | 'empty' | 'config',
    readonly status?: number,
  ) {
    super(message);
    this.name = 'LlmError';
  }
}

export interface LlmDeps {
  fetch?: typeof fetch;
  timeoutMs?: number;
  retryDelayMs?: number;
  fallbackModels?: boolean;
}

/** replace every occurrence of the key (and long fragments of it) so it can never leak through an error string */
export function redact(text: string, apiKey: string): string {
  let out = text;
  const key = apiKey.trim();
  if (key.length >= 8) out = out.split(key).join('«key»');
  // a provider that echoes "Incorrect API key provided: sk-abc****xyz" is fine, but also scrub anything that still looks like a key
  return out.replace(/\b(sk-[A-Za-z0-9_-]{8,}|AIza[0-9A-Za-z_-]{20,}|sk-ant-[A-Za-z0-9_-]{8,})/g, '«key»');
}

export interface BuiltRequest {
  url: string;
  init: { method: 'POST'; headers: Record<string, string>; body: string };
}

/** Exported for tests: the exact request each provider receives. */
export function buildRequest(s: LlmSettings, system: string, turns: ChatTurn[]): BuiltRequest {
  const model = s.model.trim();
  const key = s.apiKey.trim();
  switch (s.provider) {
    case 'anthropic':
      return {
        url: 'https://api.anthropic.com/v1/messages',
        init: {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-api-key': key,
            'anthropic-version': '2023-06-01',
            // Anthropic requires this explicit opt-in for calls made from a browser with the user's own key
            'anthropic-dangerous-direct-browser-access': 'true',
          },
          body: JSON.stringify({ model, max_tokens: 4096, system, messages: turns.map((t) => ({ role: t.role, content: t.content })) }),
        },
      };
    case 'gemini':
      return {
        // the key goes in a header, never in the URL (URLs end up in logs and browser history)
        url: `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`,
        init: {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-goog-api-key': key },
          body: JSON.stringify({
            systemInstruction: { parts: [{ text: system }] },
            contents: turns.map((t) => ({ role: t.role === 'assistant' ? 'model' : 'user', parts: [{ text: t.content }] })),
          }),
        },
      };
    case 'openai':
      return {
        url: 'https://api.openai.com/v1/chat/completions',
        init: {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
          body: JSON.stringify({ model, messages: [{ role: 'system', content: system }, ...turns.map((t) => ({ role: t.role, content: t.content }))] }),
        },
      };
  }
}

type Json = Record<string, unknown>;
const isObj = (v: unknown): v is Json => typeof v === 'object' && v !== null;

/** Exported for tests: pull the text out of a provider's JSON reply. */
export function parseReply(provider: LlmProvider, json: unknown): string {
  if (!isObj(json)) return '';
  if (provider === 'anthropic') {
    const parts = Array.isArray(json.content) ? json.content : [];
    return parts.map((p) => (isObj(p) && p.type !== 'tool_use' && typeof p.text === 'string' ? p.text : '')).join('');
  }
  if (provider === 'gemini') {
    const cand = Array.isArray(json.candidates) ? json.candidates[0] : undefined;
    const content = isObj(cand) && isObj(cand.content) ? cand.content : undefined;
    const parts = content && Array.isArray(content.parts) ? content.parts : [];
    return parts.map((p) => (isObj(p) && p.thought !== true && typeof p.text === 'string' ? p.text : '')).join('');
  }
  const choice = Array.isArray(json.choices) ? json.choices[0] : undefined;
  const msg = isObj(choice) && isObj(choice.message) ? choice.message : undefined;
  return msg && typeof msg.content === 'string' ? msg.content : '';
}

/** the provider's own error text, if it sent one in the usual shape */
function providerMessage(json: unknown): string {
  if (!isObj(json)) return '';
  const e = json.error;
  if (typeof e === 'string') return e;
  if (isObj(e) && typeof e.message === 'string') return e.message;
  return '';
}

export function mapHttpError(provider: LlmProvider, status: number, body: unknown, apiKey: string): LlmError {
  const name = PROVIDER_LABELS[provider].replace(/ \(.*\)$/, '');
  const detail = redact(providerMessage(body), apiKey).replace(/\s+/g, ' ').trim().slice(0, 200);
  const more = detail ? ` (${detail})` : '';
  if (status === 401 || status === 403) return new LlmError(`${name} rejected the API key — check that it is correct and allowed to use this model.${more}`, 'auth', status);
  if (status === 429) return new LlmError(`${name} says you are rate limited or out of quota — wait a bit, or check your plan.${more}`, 'rate', status);
  if (status === 404) return new LlmError(`${name} does not know this model name — check the model in AI settings.${more}`, 'bad-request', status);
  if (status === 400 || status === 422) return new LlmError(`${name} refused the request.${more || ' Check the model name in AI settings.'}`, 'bad-request', status);
  if (status === 529 || status >= 500) return new LlmError(`${name} is having trouble right now (HTTP ${status}) — try again in a moment.${more}`, 'server', status);
  return new LlmError(`${name} returned HTTP ${status}.${more}`, 'server', status);
}

function waitAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new LlmError('Cancelled.', 'aborted'));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new LlmError('Cancelled.', 'aborted'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

async function callOnce(s: LlmSettings, system: string, turns: ChatTurn[], signal: AbortSignal | undefined, deps: LlmDeps): Promise<string> {
  const f = deps.fetch ?? globalThis.fetch.bind(globalThis);
  const timeoutMs = deps.timeoutMs ?? LLM_TIMEOUT_MS;
  const req = buildRequest(s, system, turns);
  const name = PROVIDER_LABELS[s.provider].replace(/ \(.*\)$/, '');

  const ctl = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    ctl.abort();
  }, timeoutMs);
  const onAbort = (): void => ctl.abort();
  if (signal) {
    if (signal.aborted) ctl.abort();
    else signal.addEventListener('abort', onAbort, { once: true });
  }
  try {
    let res: Response;
    try {
      res = await f(req.url, { ...req.init, signal: ctl.signal, credentials: 'omit', referrerPolicy: 'no-referrer' });
    } catch (e) {
      if (timedOut) throw new LlmError(`${name} did not answer within ${Math.round(timeoutMs / 1000)} s.`, 'timeout');
      if (signal?.aborted || (e instanceof Error && e.name === 'AbortError')) throw new LlmError('Cancelled.', 'aborted');
      // fetch() only says "Failed to fetch" for CORS, offline, blocked-by-extension and DNS alike
      throw new LlmError(`Could not reach ${name} — check your connection (a VPN, firewall or browser extension can block direct calls from the browser).`, 'network');
    }
    let body: unknown = null;
    let raw = '';
    try {
      raw = await res.text();
      body = raw ? JSON.parse(raw) : null;
    } catch {
      body = null;
    }
    if (!res.ok) throw mapHttpError(s.provider, res.status, body, s.apiKey);
    const text = parseReply(s.provider, body);
    if (!text.trim()) throw new LlmError(`${name} sent an empty answer — try again, or try a different model.`, 'empty', res.status);
    return text;
  } catch (e) {
    if (e instanceof LlmError) throw e;
    if (timedOut) throw new LlmError(`${name} did not answer within ${Math.round(timeoutMs / 1000)} s.`, 'timeout');
    if (signal?.aborted) throw new LlmError('Cancelled.', 'aborted');
    throw new LlmError(redact(e instanceof Error ? e.message : String(e), s.apiKey).slice(0, 200) || 'Unexpected error.', 'network');
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
}

export async function generateText(s: LlmSettings, system: string, turns: ChatTurn[], signal?: AbortSignal, deps: LlmDeps = {}): Promise<string> {
  if (!s.apiKey.trim()) throw new LlmError('Add your API key in AI settings first.', 'config');
  if (!s.model.trim()) throw new LlmError('Pick a model in AI settings first.', 'config');
  if (turns.length === 0) throw new LlmError('Nothing to send.', 'config');
  if (signal?.aborted) throw new LlmError('Cancelled.', 'aborted');

  const retryDelay = deps.retryDelayMs ?? 600;
  const primaryModel = s.model.trim();
  const modelsToTry =
    s.provider === 'gemini' && deps.fallbackModels !== false
      ? [primaryModel, ...MODEL_PRESETS.gemini.filter((m) => m !== primaryModel)]
      : [primaryModel];

  let lastErr: unknown;
  for (let mIdx = 0; mIdx < modelsToTry.length; mIdx++) {
    const model = modelsToTry[mIdx]!;
    const maxAttempts = mIdx === 0 ? 3 : 2;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      try {
        return await callOnce({ ...s, model }, system, turns, signal, deps);
      } catch (e) {
        lastErr = e;
        if (!(e instanceof LlmError)) throw e;
        if (e.kind === 'auth' || e.kind === 'aborted' || e.kind === 'config' || e.kind === 'rate' || e.kind === 'network') throw e;
        const transientServer = e.kind === 'server' && (e.status === 500 || e.status === 502 || e.status === 503 || e.status === 504 || e.status === 529);
        if (transientServer && attempt + 1 < maxAttempts) {
          await waitAbortable(retryDelay * (attempt + 1), signal);
          continue;
        }
        // On Gemini, fall back to a known stable Flash model when the selected model is unknown (404) or persistently overloaded (5xx)
        const canFallbackModel = s.provider === 'gemini' && mIdx + 1 < modelsToTry.length && (e.status === 404 || transientServer);
        if (canFallbackModel) break;
        throw e;
      }
    }
  }
  throw lastErr;
}

// ---------------------------------------------------------------------------------------------------------------- extractCode

const FENCE = /```([A-Za-z0-9_+-]*)[^\S\r\n]*\r?\n([\s\S]*?)(?:```|$)/g;
const JS_LANGS = new Set(['', 'js', 'javascript', 'jsx', 'ts', 'typescript', 'mjs', 'node']);

/**
 * Pull the indicator script out of a chat answer: prefers the largest fenced block that contains `indicator(`, otherwise the first
 * JavaScript-looking block, otherwise the largest block, otherwise the whole text. Handles an unterminated fence (a truncated
 * answer) and a stray language line.
 */
export function extractCode(text: string): string {
  const blocks: { lang: string; code: string }[] = [];
  for (const m of text.matchAll(FENCE)) blocks.push({ lang: m[1].toLowerCase(), code: m[2] });
  const clean = (code: string): string => {
    const lines = code.replace(/\r\n/g, '\n').split('\n');
    if (lines.length > 1 && /^(js|javascript|typescript|ts)$/i.test(lines[0].trim())) lines.shift();
    return lines.join('\n').trim();
  };
  if (blocks.length === 0) {
    // no fences: the answer might still be bare code, possibly with a sentence before it
    const i = text.indexOf('indicator(');
    if (i > 0) {
      const lineStart = text.lastIndexOf('\n', i) + 1;
      const before = text.slice(0, lineStart);
      // only cut the intro when it is clearly prose (ends with a sentence-like line), never inside code
      if (!/[;{}]\s*$/.test(before.trimEnd()) && before.trim().length > 0 && !/^\s*(const|let|var|function|\/\/|\/\*)/.test(before.trimStart())) return clean(text.slice(lineStart));
    }
    return clean(text);
  }
  const js = blocks.filter((b) => JS_LANGS.has(b.lang));
  const withCall = js.filter((b) => b.code.includes('indicator('));
  if (withCall.length) return clean(withCall.reduce((a, b) => (b.code.length > a.code.length ? b : a)).code);
  if (js.length) return clean(js[0].code);
  return clean(blocks.reduce((a, b) => (b.code.length > a.code.length ? b : a)).code);
}

/** the text of an answer with its code block(s) removed — shown to the user as the explanation */
export function extractExplanation(text: string): string {
  return text.replace(/```[\s\S]*?(?:```|$)/g, '').replace(/\n{3,}/g, '\n\n').trim();
}
