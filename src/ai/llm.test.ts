import { describe, expect, it } from 'vitest';
import { DEFAULT_MODELS, LlmError, buildRequest, extractCode, extractExplanation, generateText, mapHttpError, parseReply, redact, type LlmSettings } from './llm';

const KEY = 'sk-test-SECRETKEY1234567890';
const S = (provider: LlmSettings['provider'], model = DEFAULT_MODELS[provider]): LlmSettings => ({ provider, apiKey: KEY, model });
const turns = [{ role: 'user' as const, content: 'hello' }, { role: 'assistant' as const, content: 'hi' }, { role: 'user' as const, content: 'more' }];

function reply(status: number, body: unknown): typeof fetch {
  return (async () => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status })) as unknown as typeof fetch;
}

describe('request construction', () => {
  it('anthropic: URL, key + browser-access headers, body shape', () => {
    const r = buildRequest(S('anthropic'), 'SYS', turns);
    expect(r.url).toBe('https://api.anthropic.com/v1/messages');
    expect(r.init.headers['x-api-key']).toBe(KEY);
    expect(r.init.headers['anthropic-version']).toBe('2023-06-01');
    expect(r.init.headers['anthropic-dangerous-direct-browser-access']).toBe('true');
    const b = JSON.parse(r.init.body);
    expect(b).toMatchObject({ model: 'claude-sonnet-5-5', max_tokens: 4096, system: 'SYS' });
    expect(b.messages).toEqual(turns);
  });

  it('gemini: key only in the x-goog-api-key header (never the URL), roles mapped to user/model', () => {
    const r = buildRequest(S('gemini', 'gemini-x'), 'SYS', turns);
    expect(r.url).toBe('https://generativelanguage.googleapis.com/v1beta/models/gemini-x:generateContent');
    expect(r.url).not.toContain(KEY);
    expect(r.init.headers['x-goog-api-key']).toBe(KEY);
    const b = JSON.parse(r.init.body);
    expect(b.systemInstruction.parts[0].text).toBe('SYS');
    expect(b.contents.map((c: { role: string }) => c.role)).toEqual(['user', 'model', 'user']);
    expect(b.contents[0].parts[0].text).toBe('hello');
  });

  it('gemini: a model name cannot break out of the URL path', () => {
    expect(buildRequest(S('gemini', 'a/../b?x=1'), 's', turns).url).toBe('https://generativelanguage.googleapis.com/v1beta/models/a%2F..%2Fb%3Fx%3D1:generateContent');
  });

  it('openai: bearer header and the system message first', () => {
    const r = buildRequest(S('openai', 'gpt-x'), 'SYS', turns);
    expect(r.url).toBe('https://api.openai.com/v1/chat/completions');
    expect(r.init.headers.authorization).toBe(`Bearer ${KEY}`);
    const b = JSON.parse(r.init.body);
    expect(b.model).toBe('gpt-x');
    expect(b.messages[0]).toEqual({ role: 'system', content: 'SYS' });
    expect(b.messages).toHaveLength(4);
  });

  it('trims whitespace around the key and model', () => {
    const r = buildRequest({ provider: 'openai', apiKey: `  ${KEY}\n`, model: ' m ' }, 's', turns);
    expect(r.init.headers.authorization).toBe(`Bearer ${KEY}`);
    expect(JSON.parse(r.init.body).model).toBe('m');
  });
});

describe('parseReply', () => {
  it('reads each provider shape and tolerates garbage', () => {
    expect(parseReply('anthropic', { content: [{ type: 'text', text: 'a' }, { type: 'text', text: 'b' }] })).toBe('ab');
    expect(parseReply('gemini', { candidates: [{ content: { parts: [{ text: 'x' }, { text: 'y' }] } }] })).toBe('xy');
    expect(parseReply('openai', { choices: [{ message: { content: 'z' } }] })).toBe('z');
    for (const p of ['anthropic', 'gemini', 'openai'] as const) {
      expect(parseReply(p, null)).toBe('');
      expect(parseReply(p, {})).toBe('');
      expect(parseReply(p, { content: 5, candidates: 'x', choices: [null] })).toBe('');
    }
  });
});

describe('generateText', () => {
  it('returns the model text and sends the built request', async () => {
    let seen: { url: string; init: RequestInit } | null = null;
    const f = (async (url: string, init: RequestInit) => {
      seen = { url, init };
      return new Response(JSON.stringify({ choices: [{ message: { content: 'OK' } }] }), { status: 200 });
    }) as unknown as typeof fetch;
    const out = await generateText(S('openai'), 'sys', turns, undefined, { fetch: f });
    expect(out).toBe('OK');
    expect(seen!.url).toBe('https://api.openai.com/v1/chat/completions');
    expect(seen!.init.credentials).toBe('omit');
  });

  it('maps HTTP errors to friendly messages and NEVER leaks the key', async () => {
    const echo = { error: { message: `Incorrect API key provided: ${KEY}. You can find your key at ...` } };
    for (const [status, kind, re] of [
      [401, 'auth', /rejected the API key/],
      [403, 'auth', /rejected the API key/],
      [429, 'rate', /rate limited/],
      [404, 'bad-request', /model name/],
      [400, 'bad-request', /refused/],
      [500, 'server', /trouble/],
      [529, 'server', /trouble/],
    ] as const) {
      for (const p of ['anthropic', 'gemini', 'openai'] as const) {
        const err = await generateText(S(p), 's', turns, undefined, { fetch: reply(status, echo), retryDelayMs: 0, fallbackModels: false }).catch((e) => e);
        expect(err, `${p} ${status}`).toBeInstanceOf(LlmError);
        expect(err.kind).toBe(kind);
        expect(err.message).toMatch(re);
        expect(err.message).not.toContain(KEY);
        expect(err.message).not.toContain('SECRETKEY');
        expect(String(err.stack)).not.toContain(KEY);
      }
    }
  });

  it('a network failure gives a hint, and an error message containing the key is scrubbed', async () => {
    const f = (async () => {
      throw new TypeError(`Failed to fetch https://x/?key=${KEY}`);
    }) as unknown as typeof fetch;
    const err = await generateText(S('anthropic'), 's', turns, undefined, { fetch: f }).catch((e) => e);
    expect(err.kind).toBe('network');
    expect(err.message).toMatch(/Could not reach Anthropic/);
    expect(err.message).not.toContain(KEY);
  });

  it('times out when the provider never answers', async () => {
    const f = ((_u: string, init: RequestInit) => new Promise((_r, rej) => init.signal!.addEventListener('abort', () => rej(new DOMException('x', 'AbortError'))))) as unknown as typeof fetch;
    const err = await generateText(S('gemini'), 's', turns, undefined, { fetch: f, timeoutMs: 30 }).catch((e) => e);
    expect(err.kind).toBe('timeout');
    expect(err.message).toMatch(/did not answer/);
  });

  it('honours the caller\'s AbortSignal', async () => {
    const ctl = new AbortController();
    const f = ((_u: string, init: RequestInit) => new Promise((_r, rej) => init.signal!.addEventListener('abort', () => rej(new DOMException('x', 'AbortError'))))) as unknown as typeof fetch;
    const p = generateText(S('openai'), 's', turns, ctl.signal, { fetch: f });
    setTimeout(() => ctl.abort(), 10);
    expect((await p.catch((e) => e)).kind).toBe('aborted');
    const pre = new AbortController();
    pre.abort();
    expect((await generateText(S('openai'), 's', turns, pre.signal, { fetch: f }).catch((e) => e)).kind).toBe('aborted');
  });

  it('empty answers and missing settings are reported clearly', async () => {
    expect((await generateText(S('openai'), 's', turns, undefined, { fetch: reply(200, { choices: [{ message: { content: '  ' } }] }) }).catch((e) => e)).kind).toBe('empty');
    expect((await generateText({ ...S('openai'), apiKey: ' ' }, 's', turns).catch((e) => e)).kind).toBe('config');
    expect((await generateText({ ...S('openai'), model: '' }, 's', turns).catch((e) => e)).kind).toBe('config');
    expect((await generateText(S('openai'), 's', []).catch((e) => e)).kind).toBe('config');
  });

  it('non-JSON error bodies still map by status', async () => {
    const err = await generateText(S('openai'), 's', turns, undefined, { fetch: reply(502, '<html>bad gateway</html>'), retryDelayMs: 0 }).catch((e) => e);
    expect(err.kind).toBe('server');
  });

  it('retries transient HTTP 503 responses before succeeding', async () => {
    let calls = 0;
    const f = (async () => {
      calls++;
      if (calls < 3) return new Response(JSON.stringify({ error: { message: 'overloaded' } }), { status: 503 });
      return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: 'DONE' }] } }] }), { status: 200 });
    }) as unknown as typeof fetch;
    const out = await generateText(S('gemini'), 's', turns, undefined, { fetch: f, retryDelayMs: 0 });
    expect(out).toBe('DONE');
    expect(calls).toBe(3);
  });

  it('falls back to a stable Gemini Flash model on 404 or persistent 503 and ignores thinking parts', async () => {
    const urls: string[] = [];
    const f = (async (url: string) => {
      urls.push(url);
      if (url.includes('gemini-3.8-flash')) {
        return new Response(JSON.stringify({ error: { message: 'Model overloaded' } }), { status: 503 });
      }
      return new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [
                  { thought: true, text: 'internal reasoning' },
                  { text: 'indicator({ name: "OK" });' },
                ],
              },
            },
          ],
        }),
        { status: 200 },
      );
    }) as unknown as typeof fetch;
    const out = await generateText(S('gemini', 'gemini-3.8-flash'), 's', turns, undefined, { fetch: f, retryDelayMs: 0 });
    expect(out).toBe('indicator({ name: "OK" });');
    expect(urls.some((u) => u.includes('gemini-3.5-flash-lite'))).toBe(true);
  });
});

describe('redact / mapHttpError', () => {
  it('removes the exact key and anything that looks like a key', () => {
    expect(redact(`bad ${KEY} here`, KEY)).toBe('bad «key» here');
    expect(redact('token sk-ant-abcdefgh12345678 and AIzaSyA1234567890123456789012', 'x')).toBe('token «key» and «key»');
  });
  it('shortens very long provider messages', () => {
    const e = mapHttpError('openai', 400, { error: { message: 'x'.repeat(2000) } }, KEY);
    expect(e.message.length).toBeLessThan(400);
  });
});

describe('extractCode', () => {
  const code = "indicator({ name: 'x', compute() { return { plots: [] }; } });";
  it('takes a ```js block', () => {
    expect(extractCode('Here you go:\n```js\n' + code + '\n```\nIt does nothing.')).toBe(code);
  });
  it('accepts javascript / ts / untagged fences and CRLF', () => {
    for (const lang of ['javascript', 'ts', 'typescript', '']) expect(extractCode('```' + lang + '\r\n' + code + '\r\n```')).toBe(code);
  });
  it('prefers the largest block that calls indicator( over a small example block', () => {
    const big = code + '\n// more\n// more';
    expect(extractCode('```js\nconst a = 1;\n```\n```js\n' + big + '\n```\n```js\nindicator({})\n```')).toBe(big);
  });
  it('skips non-JS blocks like json or bash', () => {
    expect(extractCode('```json\n{"a":1}\n```\n```js\n' + code + '\n```')).toBe(code);
  });
  it('handles a truncated answer (fence never closed)', () => {
    expect(extractCode('```js\n' + code)).toBe(code);
  });
  it('strips a stray language line inside the fence', () => {
    expect(extractCode('```\njavascript\n' + code + '\n```')).toBe(code);
  });
  it('returns bare code as-is, and cuts a one-line intro before bare code', () => {
    expect(extractCode(code)).toBe(code);
    expect(extractCode('Sure! Here is the script\n' + code)).toBe(code);
  });
  it('does not cut real code that merely precedes indicator(', () => {
    const src = 'const LEN = 14;\n' + code;
    expect(extractCode(src)).toBe(src);
  });
  it('falls back to the largest block when no block looks like JS', () => {
    expect(extractCode('```python\nprint(1)\n```')).toBe('print(1)');
  });
  it('empty text gives an empty string', () => {
    expect(extractCode('')).toBe('');
  });
});

describe('extractExplanation', () => {
  it('removes code blocks and collapses blank lines', () => {
    expect(extractExplanation('Intro.\n\n```js\ncode\n```\n\n\n\nOutro.')).toBe('Intro.\n\nOutro.');
  });
});
