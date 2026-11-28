import { describe, it, expect } from 'vitest';
import { INTERVAL_SECONDS, INTERVALS } from '../src/types';

describe('toolchain smoke', () => {
  it('interval table is consistent', () => {
    for (const i of INTERVALS) expect(INTERVAL_SECONDS[i]).toBeGreaterThan(0);
  });
});
