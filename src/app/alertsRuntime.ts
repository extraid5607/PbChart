// Wires the pure AlertEngine to live data: persistence, quote watchers, indicator-on-bar-close checks, and
// notifications (toast + beep + browser notification). IMPORTANT: alerts only run while this tab is open.

import { effect, signal } from '@preact/signals';
import { AlertEngine, type Alert, type AlertFired, type AlertSoundId } from '../engine/alerts';
import { computeIndicator, getBuiltin, toCandleArrays } from '../indicators/registry';
import { INTERVAL_SECONDS, type Interval } from '../types';
import { data, ensureSymbol, toast } from './store';
import type { ManagedSeries } from '../data/hub';

const KEY = 'zt.alerts.v1';

function load(): Alert[] {
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return [];
    const arr = JSON.parse(raw) as unknown;
    if (!Array.isArray(arr)) return [];
    return arr.filter((a): a is Alert => typeof a === 'object' && a !== null && typeof (a as Alert).id === 'string' && typeof (a as Alert).symbolId === 'string' && typeof (a as Alert).cond === 'object').slice(0, 200);
  } catch {
    return [];
  }
}

function save(list: Alert[]): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(list));
  } catch {
    /* storage unavailable */
  }
}

export const engine = new AlertEngine(load());
export const alertList = signal<Alert[]>(engine.list());
export const firedLog = signal<AlertFired[]>([]);

engine.onChange(() => {
  alertList.value = engine.list().slice();
  save(engine.list());
});

const CUSTOM_SOUND_KEY = 'zt.alert.customSound.v1';

export const ALERT_SOUNDS: { id: Exclude<AlertSoundId, 'custom'>; label: string }[] = [
  { id: 'chime', label: 'Power Chime' },
  { id: 'siren', label: 'Urgent Siren' },
  { id: 'bell', label: 'Trading Bell' },
  { id: 'sonar', label: 'Sonar Ping' },
  { id: 'arcade', label: 'Breakout Triad' },
  { id: 'alarm', label: 'Rapid Alarm' },
];

export interface CustomAlertSound {
  name: string;
  dataUrl: string;
}

export function getCustomSound(): CustomAlertSound | null {
  try {
    const raw = localStorage.getItem(CUSTOM_SOUND_KEY);
    if (!raw) return null;
    const p = JSON.parse(raw) as unknown;
    if (typeof p === 'object' && p !== null && typeof (p as CustomAlertSound).name === 'string' && typeof (p as CustomAlertSound).dataUrl === 'string') {
      return p as CustomAlertSound;
    }
    return null;
  } catch {
    return null;
  }
}

export function saveCustomSound(name: string, dataUrl: string): boolean {
  try {
    localStorage.setItem(CUSTOM_SOUND_KEY, JSON.stringify({ name: name.slice(0, 80), dataUrl }));
    return true;
  } catch {
    return false;
  }
}

export function clearCustomSound(): void {
  try {
    localStorage.removeItem(CUSTOM_SOUND_KEY);
  } catch {
    /* ignore */
  }
}

let actx: AudioContext | null = null;

function tone(ctx: AudioContext, freq: number, startOffset: number, dur: number, type: OscillatorType = 'sine', peak = 0.22, endFreq?: number): void {
  const t0 = ctx.currentTime + startOffset;
  const o = ctx.createOscillator();
  const g = ctx.createGain();
  o.type = type;
  o.frequency.setValueAtTime(freq, t0);
  if (endFreq !== undefined) o.frequency.exponentialRampToValueAtTime(endFreq, t0 + dur);
  g.gain.setValueAtTime(0.0001, t0);
  g.gain.exponentialRampToValueAtTime(peak, t0 + 0.015);
  g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
  o.connect(g);
  g.connect(ctx.destination);
  o.start(t0);
  o.stop(t0 + dur + 0.03);
}

export function playAlertSound(soundId: AlertSoundId = 'chime'): void {
  if (soundId === 'custom') {
    const custom = getCustomSound();
    if (custom?.dataUrl) {
      try {
        const audio = new Audio(custom.dataUrl);
        audio.volume = 0.9;
        void audio.play().catch(() => playAlertSound('chime'));
        return;
      } catch {
        /* fallback below */
      }
    }
  }
  try {
    actx ??= new AudioContext();
    if (actx.state === 'suspended') void actx.resume();
    switch (soundId) {
      case 'siren':
        tone(actx, 680, 0, 0.24, 'sawtooth', 0.16, 1240);
        tone(actx, 1240, 0.24, 0.24, 'sawtooth', 0.16, 680);
        tone(actx, 680, 0.5, 0.24, 'sawtooth', 0.16, 1240);
        break;
      case 'bell':
        tone(actx, 1046.5, 0, 0.65, 'triangle', 0.28);
        tone(actx, 1567.98, 0, 0.55, 'sine', 0.16);
        tone(actx, 2093, 0, 0.45, 'sine', 0.12);
        tone(actx, 1046.5, 0.28, 0.7, 'triangle', 0.25);
        break;
      case 'sonar':
        tone(actx, 520, 0, 0.55, 'sine', 0.28);
        tone(actx, 1040, 0, 0.4, 'sine', 0.12);
        tone(actx, 520, 0.6, 0.65, 'sine', 0.24);
        break;
      case 'arcade':
        tone(actx, 587.33, 0, 0.14, 'square', 0.14);
        tone(actx, 783.99, 0.12, 0.14, 'square', 0.14);
        tone(actx, 1174.66, 0.24, 0.32, 'square', 0.16);
        break;
      case 'alarm':
        tone(actx, 980, 0, 0.12, 'square', 0.18);
        tone(actx, 980, 0.16, 0.12, 'square', 0.18);
        tone(actx, 980, 0.32, 0.12, 'square', 0.18);
        tone(actx, 1320, 0.48, 0.26, 'square', 0.2);
        break;
      case 'chime':
      default:
        tone(actx, 880, 0, 0.22, 'triangle', 0.26);
        tone(actx, 1318.5, 0.15, 0.42, 'triangle', 0.28);
        break;
    }
  } catch {
    /* audio blocked until user gesture */
  }
}

export function beep(): void {
  playAlertSound('chime');
}

export async function askNotificationPermission(): Promise<void> {
  try {
    if (typeof Notification !== 'undefined' && Notification.permission === 'default') await Notification.requestPermission();
  } catch {
    /* ignore */
  }
}

engine.onFire((ev) => {
  firedLog.value = [ev, ...firedLog.value].slice(0, 50);
  toast(`Alert · ${ev.alert.symbolId.split(':')[1] ?? ev.alert.symbolId}`, `${ev.detail}${ev.alert.note ? ` — ${ev.alert.note}` : ''}`, 'warn', 12000);
  if (ev.alert.sound) playAlertSound(ev.alert.soundId ?? 'chime');
  try {
    if (typeof Notification !== 'undefined' && Notification.permission === 'granted') new Notification(`PbChart alert · ${ev.alert.symbolId}`, { body: ev.detail });
  } catch {
    /* ignore */
  }
});

interface Watcher {
  dispose(): void;
}

export function startAlertRuntime(): () => void {
  const quoteW = new Map<string, Watcher>();
  const indW = new Map<string, Watcher>();
  let stopped = false;

  const sync = () => {
    if (stopped) return;
    const active = engine.list().filter((a) => a.status === 'active');

    // --- price / line alerts → one quote watcher per symbol
    const wantQuote = new Set(active.filter((a) => a.cond.type !== 'indicator').map((a) => a.symbolId));
    for (const [id, w] of quoteW) {
      if (!wantQuote.has(id)) {
        w.dispose();
        quoteW.delete(id);
      }
    }
    for (const id of wantQuote) {
      if (quoteW.has(id)) continue;
      quoteW.set(id, { dispose() {} }); // reserve (async resolve below)
      void ensureSymbol(id).then((sym) => {
        if (!sym || stopped || !quoteW.has(id)) return;
        const h = data.hub.watchQuote(sym);
        const stop = effect(() => {
          const q = h.quote.value;
          if (q) engine.onPrice(sym.id, q.last, q.rx);
        });
        quoteW.set(id, {
          dispose() {
            stop();
            h.release();
            engine.resetBaseline(sym.id);
          },
        });
      });
    }

    // --- indicator alerts → evaluate on each new bar
    const wantInd = new Map(active.filter((a) => a.cond.type === 'indicator').map((a) => [a.id, a]));
    for (const [id, w] of indW) {
      if (!wantInd.has(id)) {
        w.dispose();
        indW.delete(id);
      }
    }
    for (const [id, alert] of wantInd) {
      if (indW.has(id)) continue;
      indW.set(id, { dispose() {} });
      void ensureSymbol(alert.symbolId).then((sym) => {
        if (!sym || stopped || !indW.has(id)) return;
        const interval = (alert.interval ?? '15m') as Interval;
        const m: ManagedSeries = data.hub.acquire(sym, interval);
        const off = m.on((e) => {
          if (e.type !== 'bar' || !e.isNew) return;
          const cond = alert.cond;
          if (cond.type !== 'indicator') return;
          const def = getBuiltin(cond.defId);
          if (!def) return;
          const closed = m.candles.slice(0, -1); // the bar that just opened is not closed yet
          if (closed.length < 3) return;
          const res = computeIndicator(def, toCandleArrays(closed, INTERVAL_SECONDS[interval], 'UTC'), cond.inputs);
          const plot = res.plots.find((p) => p.id === cond.plotId) ?? res.plots[0];
          if (!plot) return;
          const n = closed.length;
          engine.onIndicator(alert.id, plot.data[n - 2], plot.data[n - 1], closed[n - 1].c, Date.now());
        });
        indW.set(id, {
          dispose() {
            off();
            data.hub.release(m);
          },
        });
      });
    }
  };

  const off = engine.onChange(sync);
  sync();
  return () => {
    stopped = true;
    off();
    for (const w of quoteW.values()) w.dispose();
    for (const w of indW.values()) w.dispose();
  };
}
