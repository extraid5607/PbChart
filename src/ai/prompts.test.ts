import { describe, expect, it } from 'vitest';
import { ta } from '../indicators/ta';
import { EXAMPLES } from './examples';
import { TA_REFERENCE, buildSystemPrompt, refinePrompt, repairPrompt } from './prompts';

/** names that start a function signature in TA_REFERENCE, e.g. "sma(src, len)  ema(src, len)" */
function referencedNames(): Set<string> {
  const names = new Set<string>();
  for (const m of TA_REFERENCE.matchAll(/(?:^|\s)([a-z][A-Za-z0-9]*)\(/g)) names.add(m[1]);
  return names;
}

describe('TA_REFERENCE', () => {
  const real = new Set(Object.keys(ta));
  it('only mentions functions that exist on the real ta export', () => {
    // identifiers that appear in prose / return-shape comments rather than as ta functions
    const prose = new Set(['a', 'b', 'x', 'i']);
    const missing = [...referencedNames()].filter((n) => !real.has(n) && !prose.has(n));
    expect(missing).toEqual([]);
  });
  it('documents EVERY function of ta (nothing a model could not know about)', () => {
    const doc = referencedNames();
    const undocumented = [...real].filter((n) => !doc.has(n));
    expect(undocumented).toEqual([]);
  });
});

describe('system prompt', () => {
  const p = buildSystemPrompt();
  it('contains the format, rules, shapes, the ta reference and the output instruction', () => {
    expect(p).toContain('indicator({');
    expect(p).toContain('No look-ahead');
    expect(p).toContain("kind: 'marker'");
    expect(p).toContain("kind: 'box'");
    expect(p).toContain(TA_REFERENCE);
    expect(p).toContain('Reply with ONE ```js code block');
    expect(p).toContain('at most 3 sentences');
  });
  it('embeds exactly three worked examples taken from examples.ts', () => {
    expect((p.match(/^Request: /gm) ?? []).length).toBe(3);
    for (const id of ['rsi-colour', 'ema-ribbon', 'prev-day']) expect(p).toContain(EXAMPLES.find((e) => e.id === id)!.code);
  });
  it('is compact enough to be cheap (< 14 000 characters)', () => {
    expect(p.length).toBeLessThan(14000);
  });
  it('is deterministic', () => {
    expect(buildSystemPrompt()).toBe(p);
  });
});

describe('repair / refine prompts', () => {
  it('repairPrompt carries the exact error and the line', () => {
    const r = repairPrompt('ta.rsii is not a function', 12);
    expect(r).toContain('ta.rsii is not a function');
    expect(r).toContain('line 12');
    expect(repairPrompt('x')).not.toContain('line');
  });
  it('refinePrompt includes the current code and the request', () => {
    const r = refinePrompt('make it blue', 'indicator({})');
    expect(r).toContain('indicator({})');
    expect(r).toContain('make it blue');
  });
});
