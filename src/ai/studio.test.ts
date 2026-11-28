import { describe, expect, it } from 'vitest';
import type { ChatTurn, LlmSettings } from './llm';
import { handle } from './sandbox/runner';
import type { SandboxDescribeResult, SandboxRunResult } from './sandbox/types';
import { StudioError, buildIndicator, syntheticCandles, validateScript, type SandboxLike } from './studio';

const settings: LlmSettings = { provider: 'anthropic', apiKey: 'k', model: 'm' };

/** a sandbox that runs the real script runner in-process (no isolation — only correctness is under test here) */
const direct: SandboxLike = {
  describe: async (s) => handle({ type: 'describe', id: 1, source: s }) as unknown as SandboxDescribeResult,
  run: async (s, c, i) => handle({ type: 'run', id: 1, source: s, candles: c, inputs: i }) as unknown as SandboxRunResult,
};

const GOOD = "indicator({ name: 'SMA', overlay: true, inputs: [{ key: 'len', label: 'Length', type: 'int', default: 10 }], compute({ candles, inputs, ta }) { return { plots: [{ id: 's', title: 'SMA', data: ta.sma(candles.c, inputs.len), color: '#22c55e' }] }; } });";
const TYPO = GOOD.replace('ta.sma', 'ta.smaa');
const fence = (c: string, note = 'Done.') => '```js\n' + c + '\n```\n' + note;

/** a scripted fake LLM: returns the given answers in order and records what it was asked */
function fakeLlm(answers: string[]) {
  const calls: { system: string; turns: ChatTurn[] }[] = [];
  const generate = async (_s: LlmSettings, system: string, turns: ChatTurn[]): Promise<string> => {
    calls.push({ system, turns: turns.map((t) => ({ ...t })) });
    const a = answers[calls.length - 1];
    if (a === undefined) throw new Error('fake LLM ran out of answers');
    return a;
  };
  return { generate, calls };
}

describe('syntheticCandles', () => {
  it('is deterministic and well-formed', () => {
    const a = syntheticCandles(400);
    const b = syntheticCandles(400);
    expect(Array.from(a.c)).toEqual(Array.from(b.c));
    expect(a.length).toBe(400);
    for (let i = 0; i < 400; i++) {
      expect(a.h[i]).toBeGreaterThanOrEqual(Math.max(a.o[i], a.c[i]));
      expect(a.l[i]).toBeLessThanOrEqual(Math.min(a.o[i], a.c[i]));
      expect(a.v[i]).toBeGreaterThan(0);
      if (i) expect(a.t[i] - a.t[i - 1]).toBe(300);
    }
    expect(Array.from(syntheticCandles(400, 1).c)).not.toEqual(Array.from(a.c));
    expect(Array.from(syntheticCandles(50).c)).toEqual(Array.from(a.c.slice(0, 50))); // a prefix is stable
  });
});

describe('validateScript', () => {
  it('accepts a good script and reports its metadata', async () => {
    const v = await validateScript(GOOD, direct);
    expect(v.ok).toBe(true);
    if (v.ok) {
      expect(v.meta).toMatchObject({ name: 'SMA', overlay: true });
      expect(v.preview.plots[0].data).toHaveLength(400);
      expect(v.warnings).toEqual([]);
    }
  });
  it('reports describe errors, run errors (with line) and all-NaN output', async () => {
    const syn = await validateScript('indicator({', direct);
    expect(!syn.ok && syn.error).toMatch(/Syntax error/);
    const typo = await validateScript(TYPO, direct);
    expect(!typo.ok && typo.error).toMatch(/smaa is not a function/);
    const nan = await validateScript("indicator({ name: 'n', compute({ candles, ta }) { return { plots: [{ id: 'a', title: 'a', data: ta.sma(candles.c, 9999) }] }; } });", direct);
    expect(!nan.ok && nan.error).toMatch(/all NaN/);
  });
  it('a script that draws nothing is accepted with a warning, not rejected', async () => {
    const v = await validateScript("indicator({ name: 'e', compute() { return { plots: [] }; } });", direct);
    expect(v.ok).toBe(true);
    if (v.ok) expect(v.warnings[0]).toMatch(/drew nothing/);
  });
});

describe('buildIndicator', () => {
  it('works on the first try: no repairs, explanation separated from code', async () => {
    const llm = fakeLlm([fence(GOOD, 'A 10-bar SMA.')]);
    const r = await buildIndicator({ settings, prompt: 'sma 10', sandbox: direct }, { generate: llm.generate });
    expect(r.repairs).toBe(0);
    expect(r.code).toBe(GOOD);
    expect(r.explanation).toBe('A 10-bar SMA.');
    expect(r.meta.name).toBe('SMA');
    expect(llm.calls).toHaveLength(1);
    expect(llm.calls[0].system).toContain('indicator({');
    expect(llm.calls[0].turns).toEqual([{ role: 'user', content: 'sma 10' }]);
    expect(r.turns.at(-1)).toMatchObject({ role: 'assistant' });
  });

  it('sends the EXACT error (and line) back to the model and accepts the repaired script', async () => {
    const llm = fakeLlm([fence(TYPO), fence(GOOD, 'Fixed the typo.')]);
    const progress: string[] = [];
    const r = await buildIndicator({ settings, prompt: 'sma', sandbox: direct, onProgress: (m) => progress.push(m) }, { generate: llm.generate });
    expect(r.repairs).toBe(1);
    expect(r.code).toBe(GOOD);
    const second = llm.calls[1].turns;
    expect(second).toHaveLength(3);
    expect(second[1]).toMatchObject({ role: 'assistant' });
    expect(second[2].role).toBe('user');
    expect(second[2].content).toContain('ta.smaa is not a function');
    expect(second[2].content).toMatch(/Your script failed/);
    expect(progress.some((p) => /Fixing it/.test(p))).toBe(true);
  });

  it('gives up after maxRepairs and throws a StudioError carrying the last code', async () => {
    const llm = fakeLlm([fence(TYPO), fence(TYPO + ' // 2'), fence(TYPO + ' // 3')]);
    const err = await buildIndicator({ settings, prompt: 'x', sandbox: direct, maxRepairs: 2 }, { generate: llm.generate }).catch((e) => e);
    expect(err).toBeInstanceOf(StudioError);
    expect(err.lastCode).toBe(TYPO + ' // 3');
    expect(err.attempts).toBe(3);
    expect(err.message).toMatch(/smaa is not a function/);
    expect(llm.calls).toHaveLength(3);
  });

  it('maxRepairs 0 means one attempt only; values are clamped to 0..5', async () => {
    const llm = fakeLlm([fence(TYPO), fence(GOOD)]);
    const err = await buildIndicator({ settings, prompt: 'x', sandbox: direct, maxRepairs: 0 }, { generate: llm.generate }).catch((e) => e);
    expect(err).toBeInstanceOf(StudioError);
    expect(llm.calls).toHaveLength(1);
    const many = fakeLlm(Array.from({ length: 10 }, () => fence(TYPO)));
    await buildIndicator({ settings, prompt: 'x', sandbox: direct, maxRepairs: 99 }, { generate: many.generate }).catch(() => undefined);
    expect(many.calls).toHaveLength(6);
  });

  it('keeps conversation history for refinements', async () => {
    const history: ChatTurn[] = [{ role: 'user', content: 'first' }, { role: 'assistant', content: fence(GOOD) }];
    const llm = fakeLlm([fence(GOOD)]);
    await buildIndicator({ settings, prompt: 'make it longer', history, sandbox: direct }, { generate: llm.generate });
    expect(llm.calls[0].turns.map((t) => t.content)).toEqual(['first', fence(GOOD), 'make it longer']);
  });

  it('an LLM error (bad key, network) propagates unchanged', async () => {
    const generate = async (): Promise<string> => {
      throw new Error('API key rejected');
    };
    await expect(buildIndicator({ settings, prompt: 'x', sandbox: direct }, { generate })).rejects.toThrow('API key rejected');
  });

  it('stops when the caller aborts between attempts', async () => {
    const ctl = new AbortController();
    const llm = fakeLlm([fence(TYPO), fence(GOOD)]);
    const generate: typeof llm.generate = async (...a) => {
      const out = await llm.generate(...a);
      ctl.abort();
      return out;
    };
    const err = await buildIndicator({ settings, prompt: 'x', sandbox: direct, signal: ctl.signal }, { generate }).catch((e) => e);
    expect(err).toBeInstanceOf(StudioError);
    expect(err.message).toBe('Cancelled.');
    expect(llm.calls).toHaveLength(1);
  });
});
