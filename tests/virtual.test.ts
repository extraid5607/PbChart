import { it, expect } from 'vitest';
import src from 'virtual:sandbox-worker-source';

it('virtual sandbox worker source is a non-empty self-contained string', () => {
  expect(typeof src).toBe('string');
  expect(src.length).toBeGreaterThan(10);
  expect(src).not.toMatch(/\bimport\s*\(|^import /m);
});
