// Alert engine — pure logic. IMPORTANT (and shown in the UI): alerts are evaluated by THIS BROWSER TAB while it
// is open. There is no server-side evaluation, so a closed tab means no alerts. Price conditions use crossing
// detection against the previous observed price, so a gap through a level still fires.

export type CrossDir = 'up' | 'down' | 'any';

export type AlertCondition =
  | { type: 'price'; level: number; dir: CrossDir }
  /** a trendline/ray drawing: fires when price crosses the line's value at the current time */
  | { type: 'line'; drawingId: string; t1: number; p1: number; t2: number; p2: number; dir: CrossDir }
  /** an indicator plot, evaluated when a bar closes */
  | { type: 'indicator'; defId: string; inputs: Record<string, number | boolean | string>; plotId: string; op: 'cross_above' | 'cross_below' | 'above' | 'below'; level: number };

export type AlertTrigger = 'once' | 'every_time' | 'every_crossing';
export type AlertStatus = 'active' | 'triggered' | 'paused';
export type AlertSoundId = 'chime' | 'siren' | 'sonar' | 'bell' | 'arcade' | 'alarm' | 'custom';

export interface Alert {
  id: string;
  symbolId: string;
  /** only meaningful for indicator conditions */
  interval?: string;
  cond: AlertCondition;
  trigger: AlertTrigger;
  status: AlertStatus;
  note?: string;
  sound: boolean;
  soundId?: AlertSoundId;
  createdAt: number;
  lastTriggeredAt?: number;
  triggerCount: number;
}

export interface AlertFired {
  alert: Alert;
  price: number;
  at: number;
  detail: string;
}

/** 'up' if a crossed above b between the previous and current sample, 'down' if below, else null */
export function crossed(prevA: number, currA: number, prevB: number, currB: number): 'up' | 'down' | null {
  if (![prevA, currA, prevB, currB].every(Number.isFinite)) return null;
  if (prevA < prevB && currA >= currB) return 'up';
  if (prevA > prevB && currA <= currB) return 'down';
  return null;
}

/** value of the line through two (time, price) points at `t` (UNIX s), extrapolated */
export function lineValueAt(t1: number, p1: number, t2: number, p2: number, t: number): number {
  if (t2 === t1) return p1;
  return p1 + ((p2 - p1) * (t - t1)) / (t2 - t1);
}

const EVERY_TIME_COOLDOWN_MS = 30_000;

let seq = 0;
export const newAlertId = (): string => `al_${Date.now().toString(36)}_${(seq++).toString(36)}`;

export class AlertEngine {
  private alerts: Alert[] = [];
  private lastPrice = new Map<string, number>();
  private listeners = new Set<(a: AlertFired) => void>();
  private changeListeners = new Set<() => void>();

  constructor(initial: Alert[] = []) {
    this.alerts = initial.map((a) => ({ ...a }));
  }

  list(): Alert[] {
    return this.alerts;
  }

  symbolsWithActiveAlerts(): string[] {
    return [...new Set(this.alerts.filter((a) => a.status === 'active').map((a) => a.symbolId))];
  }

  add(a: Omit<Alert, 'id' | 'status' | 'createdAt' | 'triggerCount'> & Partial<Pick<Alert, 'id' | 'status'>>): Alert {
    const alert: Alert = { id: a.id ?? newAlertId(), status: a.status ?? 'active', createdAt: Date.now(), triggerCount: 0, ...a } as Alert;
    this.alerts = [...this.alerts, alert];
    this.changed();
    return alert;
  }

  remove(id: string): void {
    this.alerts = this.alerts.filter((a) => a.id !== id);
    this.changed();
  }

  update(id: string, patch: Partial<Alert>): void {
    this.alerts = this.alerts.map((a) => (a.id === id ? { ...a, ...patch } : a));
    this.changed();
  }

  setStatus(id: string, status: AlertStatus): void {
    this.update(id, { status });
  }

  /** drop line alerts whose drawing was deleted */
  removeForDrawing(drawingId: string): void {
    this.alerts = this.alerts.filter((a) => !(a.cond.type === 'line' && a.cond.drawingId === drawingId));
    this.changed();
  }

  onFire(cb: (a: AlertFired) => void): () => void {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  }

  onChange(cb: () => void): () => void {
    this.changeListeners.add(cb);
    return () => this.changeListeners.delete(cb);
  }

  private changed(): void {
    for (const l of [...this.changeListeners]) l();
  }

  private fire(alert: Alert, price: number, at: number, detail: string): AlertFired | null {
    if (alert.status !== 'active') return null;
    if (alert.trigger === 'every_time' && alert.lastTriggeredAt !== undefined && at - alert.lastTriggeredAt < EVERY_TIME_COOLDOWN_MS) return null;
    const updated: Alert = {
      ...alert,
      lastTriggeredAt: at,
      triggerCount: alert.triggerCount + 1,
      status: alert.trigger === 'once' ? 'triggered' : 'active',
    };
    this.alerts = this.alerts.map((a) => (a.id === alert.id ? updated : a));
    const ev: AlertFired = { alert: updated, price, at, detail };
    for (const l of [...this.listeners]) l(ev);
    this.changed();
    return ev;
  }

  /** Feed every price update for a symbol (quotes or bar closes). Returns the alerts that fired. */
  onPrice(symbolId: string, price: number, atMs: number): AlertFired[] {
    if (!Number.isFinite(price) || price <= 0) return [];
    const prev = this.lastPrice.get(symbolId);
    this.lastPrice.set(symbolId, price);
    if (prev === undefined) return [];
    const fired: AlertFired[] = [];
    for (const a of this.alerts) {
      if (a.symbolId !== symbolId || a.status !== 'active') continue;
      const c = a.cond;
      if (c.type === 'price') {
        const x = crossed(prev, price, c.level, c.level);
        if (x && (c.dir === 'any' || c.dir === x)) {
          const f = this.fire(a, price, atMs, `Price crossed ${x === 'up' ? 'above' : 'below'} ${c.level}`);
          if (f) fired.push(f);
        }
      } else if (c.type === 'line') {
        const tSec = atMs / 1000;
        const lineNow = lineValueAt(c.t1, c.p1, c.t2, c.p2, tSec);
        // use the line's value "at the previous sample time" ≈ now (lines move slowly relative to ticks)
        const x = crossed(prev, price, lineNow, lineNow);
        if (x && (c.dir === 'any' || c.dir === x)) {
          const f = this.fire(a, price, atMs, `Price crossed ${x === 'up' ? 'above' : 'below'} the trendline (${lineNow.toFixed(2)})`);
          if (f) fired.push(f);
        }
      }
    }
    return fired;
  }

  /**
   * Indicator alert evaluation, called by the runner once per closed bar with the last two plot values.
   * `prevValue`/`currValue` are the indicator plot at the previous and latest CLOSED bar.
   */
  onIndicator(alertId: string, prevValue: number, currValue: number, price: number, atMs: number): AlertFired | null {
    const a = this.alerts.find((x) => x.id === alertId);
    if (!a || a.status !== 'active' || a.cond.type !== 'indicator') return null;
    const c = a.cond;
    if (!Number.isFinite(currValue)) return null;
    let hit = false;
    let detail = '';
    if (c.op === 'cross_above') {
      hit = crossed(prevValue, currValue, c.level, c.level) === 'up';
      detail = `${c.plotId} crossed above ${c.level}`;
    } else if (c.op === 'cross_below') {
      hit = crossed(prevValue, currValue, c.level, c.level) === 'down';
      detail = `${c.plotId} crossed below ${c.level}`;
    } else if (c.op === 'above') {
      hit = currValue > c.level;
      detail = `${c.plotId} is above ${c.level}`;
    } else {
      hit = currValue < c.level;
      detail = `${c.plotId} is below ${c.level}`;
    }
    return hit ? this.fire(a, price, atMs, detail) : null;
  }

  /** forget the last-seen price (e.g. after a long disconnect) so a stale baseline can't cause a false cross */
  resetBaseline(symbolId?: string): void {
    if (symbolId) this.lastPrice.delete(symbolId);
    else this.lastPrice.clear();
  }
}
