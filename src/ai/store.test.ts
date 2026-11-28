import { describe, expect, it } from 'vitest';
import { MAX_SCRIPTS, MemoryStorage, SCRIPTS_KEY, SETTINGS_KEY, ScriptStore, SettingsStore, StoreError, type StorageLike } from './store';

let clock = 1000;
const mkStore = (st: StorageLike = new MemoryStorage()) => new ScriptStore(st, () => ++clock);

describe('ScriptStore', () => {
  it('saves, lists newest first, gets and removes', () => {
    const s = mkStore();
    const a = s.save({ name: 'A', code: 'x', prompt: 'make a' });
    const b = s.save({ name: 'B', code: 'y' });
    expect(s.list().map((x) => x.name)).toEqual(['B', 'A']);
    expect(s.get(a.id)).toMatchObject({ name: 'A', code: 'x', prompt: 'make a' });
    expect(s.remove(a.id)).toBe(true);
    expect(s.remove(a.id)).toBe(false);
    expect(s.list().map((x) => x.id)).toEqual([b.id]);
  });

  it('updating keeps id and createdAt, bumps updatedAt and moves it to the top', () => {
    const s = mkStore();
    const a = s.save({ name: 'A', code: '1' });
    s.save({ name: 'B', code: '2' });
    const a2 = s.save({ id: a.id, name: 'A2', code: '3' });
    expect(a2.id).toBe(a.id);
    expect(a2.createdAt).toBe(a.createdAt);
    expect(a2.updatedAt).toBeGreaterThan(a.updatedAt);
    expect(s.list().map((x) => x.name)).toEqual(['A2', 'B']);
    expect(s.list()).toHaveLength(2);
  });

  it('names: trimmed, capped, never empty', () => {
    const s = mkStore();
    expect(s.save({ name: '   ', code: 'x' }).name).toBe('Untitled indicator');
    expect(s.save({ name: 'n'.repeat(200), code: 'x' }).name).toHaveLength(60);
  });

  it('tolerates corrupt JSON and wrong shapes without throwing, and recovers', () => {
    const st = new MemoryStorage();
    const s = mkStore(st);
    st.setItem(SCRIPTS_KEY, '{not json');
    expect(s.list()).toEqual([]);
    expect(st.getItem(SCRIPTS_KEY)).toBeNull();
    st.setItem(SCRIPTS_KEY, JSON.stringify({ a: 1 }));
    expect(s.list()).toEqual([]);
    st.setItem(SCRIPTS_KEY, JSON.stringify([{ id: 'ok', name: 'n', code: 'c', createdAt: 1, updatedAt: 2 }, { id: 5 }, null, 'x']));
    expect(s.list().map((x) => x.id)).toEqual(['ok']);
    expect(s.save({ name: 'new', code: 'c' }).name).toBe('new');
  });

  it('enforces the 40 KB per-script and 100 scripts caps with clear messages', () => {
    const s = mkStore();
    expect(() => s.save({ name: 'big', code: 'x'.repeat(41 * 1024) })).toThrow(/too long/);
    for (let i = 0; i < MAX_SCRIPTS; i++) s.save({ name: 'n' + i, code: 'c' });
    expect(() => s.save({ name: 'one more', code: 'c' })).toThrow(StoreError);
    expect(() => s.save({ name: 'one more', code: 'c' })).toThrow(/delete one first/);
    // updating an existing one still works at the cap
    const first = s.list()[0];
    expect(() => s.save({ id: first.id, name: 'renamed', code: 'c' })).not.toThrow();
  });

  it('falls back gracefully when storage throws', () => {
    const bad: StorageLike = {
      getItem() { throw new Error('blocked'); },
      setItem() { throw new Error('blocked'); },
      removeItem() { throw new Error('blocked'); },
    };
    const s = mkStore(bad);
    expect(s.list()).toEqual([]);
    expect(() => s.save({ name: 'x', code: 'c' })).toThrow(/Could not save/);
  });

  it('onChange fires on save/remove, can be unsubscribed, and a throwing listener does not break the store', () => {
    const s = mkStore();
    let n = 0;
    const off = s.onChange(() => n++);
    s.onChange(() => { throw new Error('boom'); });
    const a = s.save({ name: 'a', code: 'c' });
    s.remove(a.id);
    expect(n).toBe(2);
    off();
    s.save({ name: 'b', code: 'c' });
    expect(n).toBe(2);
  });

  it('ignores a caller-supplied id that is not a safe token', () => {
    const s = mkStore();
    const r = s.save({ id: '../evil id', name: 'x', code: 'c' });
    expect(r.id).not.toBe('../evil id');
    expect(r.id).toMatch(/^[A-Za-z0-9_-]+$/);
  });
});

describe('SettingsStore', () => {
  it('defaults to Anthropic with its default model and no key', () => {
    const s = new SettingsStore(new MemoryStorage());
    expect(s.get()).toEqual({ provider: 'anthropic', model: 'claude-sonnet-5-5', remember: true, apiKey: '' });
    expect(s.hasKey()).toBe(false);
  });

  it('stores the key when "remember" is on, and clearKey removes it everywhere', () => {
    const st = new MemoryStorage();
    const s = new SettingsStore(st);
    s.set({ apiKey: '  k-123  ' });
    expect(s.get().apiKey).toBe('k-123');
    expect(st.getItem(SETTINGS_KEY)).toContain('k-123');
    s.clearKey();
    expect(s.hasKey()).toBe(false);
    expect(st.getItem(SETTINGS_KEY)).not.toContain('k-123');
  });

  it('with "remember" off the key never reaches storage but stays usable in memory', () => {
    const st = new MemoryStorage();
    const s = new SettingsStore(st);
    s.set({ remember: false, apiKey: 'secret-key-1' });
    expect(st.getItem(SETTINGS_KEY)).not.toContain('secret-key-1');
    expect(s.get().apiKey).toBe('secret-key-1');
    expect(new SettingsStore(st).get().apiKey).toBe(''); // a fresh page load: gone
  });

  it('switching provider picks that provider\'s default model unless one is given', () => {
    const s = new SettingsStore(new MemoryStorage());
    s.set({ provider: 'gemini' });
    expect(s.get().model).toMatch(/^gemini/);
    s.set({ provider: 'openai', model: 'my-model' });
    expect(s.get()).toMatchObject({ provider: 'openai', model: 'my-model' });
    s.set({ model: '   ' });
    expect(s.get().model).toMatch(/^gpt/);
  });

  it('survives corrupt JSON and unknown providers', () => {
    const st = new MemoryStorage();
    st.setItem(SETTINGS_KEY, '{{{');
    expect(new SettingsStore(st).get().provider).toBe('anthropic');
    st.setItem(SETTINGS_KEY, JSON.stringify({ provider: 'evilcorp', model: 5, apiKey: 7 }));
    expect(new SettingsStore(st).get()).toEqual({ provider: 'anthropic', model: 'claude-sonnet-5-5', remember: true, apiKey: '' });
  });

  it('notifies listeners', () => {
    const s = new SettingsStore(new MemoryStorage());
    let n = 0;
    s.onChange(() => n++);
    s.set({ model: 'x' });
    expect(n).toBe(1);
  });
});
