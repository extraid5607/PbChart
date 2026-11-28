// Local storage of the user's indicator scripts and AI settings. Everything stays in THIS browser (localStorage) — nothing is sent to
// a ZeroTerminal server. Every storage access is wrapped in try/catch and falls back to memory (private windows, blocked storage).
//
// The API key: it is stored only in this browser, and only if the user leaves "Remember on this device" ticked. Anything running in
// this page's origin can read localStorage, which is why the app ships a strict Content-Security-Policy (no third-party scripts).
// On a shared computer, untick the box: the key is then kept in memory only and disappears when the tab is closed.

import { DEFAULT_MODELS, type LlmProvider, type LlmSettings } from './llm';

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export class MemoryStorage implements StorageLike {
  private m = new Map<string, string>();
  getItem(k: string): string | null {
    return this.m.get(k) ?? null;
  }
  setItem(k: string, v: string): void {
    this.m.set(k, v);
  }
  removeItem(k: string): void {
    this.m.delete(k);
  }
}

/** localStorage if it works, otherwise memory */
export function defaultStorage(): StorageLike {
  try {
    const s = globalThis.localStorage;
    const probe = '__zt_probe__';
    s.setItem(probe, '1');
    s.removeItem(probe);
    return s;
  } catch {
    return new MemoryStorage();
  }
}

export const SCRIPTS_KEY = 'zt.scripts.v1';
export const SETTINGS_KEY = 'zt.llm.v1';
export const MAX_SCRIPTS = 100;
export const MAX_SCRIPT_BYTES = 40 * 1024;

export interface StoredScript {
  id: string;
  name: string;
  code: string;
  prompt?: string;
  createdAt: number;
  updatedAt: number;
}

export class StoreError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'StoreError';
  }
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

function validScript(v: unknown): v is StoredScript {
  return isObj(v) && typeof v.id === 'string' && v.id.length > 0 && v.id.length <= 60 && typeof v.name === 'string' && typeof v.code === 'string' && typeof v.createdAt === 'number' && typeof v.updatedAt === 'number';
}

export class ScriptStore {
  private listeners = new Set<() => void>();

  constructor(
    private readonly storage: StorageLike = defaultStorage(),
    private readonly now: () => number = Date.now,
    private readonly makeId: () => string = () => 's_' + Math.random().toString(36).slice(2, 8) + Date.now().toString(36).slice(-4),
  ) {}

  private read(): StoredScript[] {
    let raw: string | null = null;
    try {
      raw = this.storage.getItem(SCRIPTS_KEY);
    } catch {
      return [];
    }
    if (!raw) return [];
    try {
      const j: unknown = JSON.parse(raw);
      if (!Array.isArray(j)) throw new Error('not a list');
      return j.filter(validScript).slice(0, MAX_SCRIPTS);
    } catch {
      // corrupt data: start over instead of breaking the whole Studio
      try {
        this.storage.removeItem(SCRIPTS_KEY);
      } catch {
        /* ignore */
      }
      return [];
    }
  }

  private write(list: StoredScript[]): void {
    try {
      this.storage.setItem(SCRIPTS_KEY, JSON.stringify(list));
    } catch {
      throw new StoreError('Could not save — the browser refused to store more data (storage full or blocked).');
    }
  }

  /** newest first */
  list(): StoredScript[] {
    return this.read().sort((a, b) => b.updatedAt - a.updatedAt);
  }

  get(id: string): StoredScript | undefined {
    return this.read().find((s) => s.id === id);
  }

  save(input: { id?: string; name: string; code: string; prompt?: string }): StoredScript {
    if (new TextEncoder().encode(input.code).length > MAX_SCRIPT_BYTES) throw new StoreError(`The script is too long (limit ${MAX_SCRIPT_BYTES / 1024} KB).`);
    const list = this.read();
    const t = this.now();
    const name = input.name.trim().slice(0, 60) || 'Untitled indicator';
    const prompt = input.prompt ? input.prompt.slice(0, 2000) : undefined;
    const existing = input.id ? list.find((s) => s.id === input.id) : undefined;
    let saved: StoredScript;
    if (existing) {
      saved = { ...existing, name, code: input.code, prompt: prompt ?? existing.prompt, updatedAt: t };
      list[list.indexOf(existing)] = saved;
    } else {
      if (list.length >= MAX_SCRIPTS) throw new StoreError(`You already have ${MAX_SCRIPTS} saved scripts — delete one first.`);
      saved = { id: input.id && /^[A-Za-z0-9_-]{1,60}$/.test(input.id) ? input.id : this.makeId(), name, code: input.code, prompt, createdAt: t, updatedAt: t };
      list.push(saved);
    }
    this.write(list);
    this.notify();
    return saved;
  }

  remove(id: string): boolean {
    const list = this.read();
    const next = list.filter((s) => s.id !== id);
    if (next.length === list.length) return false;
    this.write(next);
    this.notify();
    return true;
  }

  onChange(cb: () => void): () => void {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  }

  /** tell listeners that the data may have changed (also call this from a window 'storage' event: another tab saved something) */
  notify(): void {
    for (const cb of [...this.listeners]) {
      try {
        cb();
      } catch {
        /* a listener must not break the store */
      }
    }
  }
}

// ---------------------------------------------------------------------------------------------------------------------- settings

export interface StoredLlmSettings extends LlmSettings {
  /** keep the API key in this browser's storage (default). When false the key lives in memory only. */
  remember: boolean;
}

const PROVIDERS: readonly LlmProvider[] = ['anthropic', 'gemini', 'openai'];

export class SettingsStore {
  private listeners = new Set<() => void>();
  private memoryKey = '';

  constructor(private readonly storage: StorageLike = defaultStorage()) {}

  get(): StoredLlmSettings {
    let j: unknown = null;
    try {
      const raw = this.storage.getItem(SETTINGS_KEY);
      j = raw ? JSON.parse(raw) : null;
    } catch {
      j = null; // corrupt → defaults
    }
    const o = isObj(j) ? j : {};
    const provider: LlmProvider = PROVIDERS.includes(o.provider as LlmProvider) ? (o.provider as LlmProvider) : 'anthropic';
    const model = typeof o.model === 'string' && o.model.trim() ? o.model.trim().slice(0, 100) : DEFAULT_MODELS[provider];
    const remember = o.remember !== false;
    const apiKey = remember ? (typeof o.apiKey === 'string' ? o.apiKey : '') : this.memoryKey;
    return { provider, model, remember, apiKey };
  }

  set(patch: Partial<StoredLlmSettings>): StoredLlmSettings {
    const cur = this.get();
    const next: StoredLlmSettings = { ...cur, ...patch };
    // switching provider without choosing a model → that provider's default model
    if (patch.provider && patch.provider !== cur.provider && patch.model === undefined) next.model = DEFAULT_MODELS[next.provider];
    next.apiKey = next.apiKey.trim();
    next.model = next.model.trim().slice(0, 100) || DEFAULT_MODELS[next.provider];
    const stored: Record<string, unknown> = { provider: next.provider, model: next.model, remember: next.remember };
    if (next.remember) stored.apiKey = next.apiKey;
    this.memoryKey = next.remember ? '' : next.apiKey;
    try {
      this.storage.setItem(SETTINGS_KEY, JSON.stringify(stored));
    } catch {
      /* storage blocked: the key stays in memory for this session */
      this.memoryKey = next.apiKey;
    }
    this.notify();
    return this.get();
  }

  hasKey(): boolean {
    return this.get().apiKey.length > 0;
  }

  clearKey(): void {
    this.memoryKey = '';
    this.set({ apiKey: '' });
  }

  onChange(cb: () => void): () => void {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  }

  private notify(): void {
    for (const cb of [...this.listeners]) {
      try {
        cb();
      } catch {
        /* ignore */
      }
    }
  }
}
