// IST (UTC+05:30, no DST) helpers. All Angel One candle timestamps are IST wall-clock strings.

export const IST_OFFSET_SEC = 19800;
export const DAY_SEC = 86400;
/** NSE regular session, minutes after IST midnight */
export const NSE_OPEN_MIN = 9 * 60 + 15;
export const NSE_CLOSE_MIN = 15 * 60 + 30;

const pad = (n: number, w = 2): string => String(n).padStart(w, '0');

/** Days since 1970-01-01 of the IST calendar date containing `sec`. */
export function istDay(sec: number): number {
  return Math.floor((sec + IST_OFFSET_SEC) / DAY_SEC);
}

/** UNIX seconds (UTC) of 00:00 IST on the IST date containing `sec`. */
export function istMidnight(sec: number): number {
  return istDay(sec) * DAY_SEC - IST_OFFSET_SEC;
}

/** Day of week of the IST date: 0 = Monday … 6 = Sunday. (1970-01-01 was a Thursday.) */
export function istWeekdayMon0(sec: number): number {
  return (((istDay(sec) + 3) % 7) + 7) % 7;
}

/** Minutes after IST midnight. */
export function istMinuteOfDay(sec: number): number {
  return Math.floor((sec + IST_OFFSET_SEC - istDay(sec) * DAY_SEC) / 60);
}

/** NSE regular session open? Mon–Fri 09:15 <= t < 15:30 IST. Holidays are NOT modelled. */
export function isMarketOpen(nowMs: number): boolean {
  const sec = Math.floor(nowMs / 1000);
  if (istWeekdayMon0(sec) > 4) return false;
  const m = istMinuteOfDay(sec);
  return m >= NSE_OPEN_MIN && m < NSE_CLOSE_MIN;
}

/** civil date from days-since-epoch (proleptic Gregorian) */
function civil(days: number): { y: number; m: number; d: number } {
  const z = days + 719468;
  const era = Math.floor(z / 146097);
  const doe = z - era * 146097;
  const yoe = Math.floor((doe - Math.floor(doe / 1460) + Math.floor(doe / 36524) - Math.floor(doe / 146096)) / 365);
  const y = yoe + era * 400;
  const doy = doe - (365 * yoe + Math.floor(yoe / 4) - Math.floor(yoe / 100));
  const mp = Math.floor((5 * doy + 2) / 153);
  const d = doy - Math.floor((153 * mp + 2) / 5) + 1;
  const m = mp < 10 ? mp + 3 : mp - 9;
  return { y: m <= 2 ? y + 1 : y, m, d };
}

/** days-since-epoch from civil date */
function daysFromCivil(y: number, m: number, d: number): number {
  const yy = m <= 2 ? y - 1 : y;
  const era = Math.floor(yy / 400);
  const yoe = yy - era * 400;
  const doy = Math.floor((153 * (m + (m > 2 ? -3 : 9)) + 2) / 5) + d - 1;
  const doe = yoe * 365 + Math.floor(yoe / 4) - Math.floor(yoe / 100) + doy;
  return era * 146097 + doe - 719468;
}

/** "YYYY-MM-DD HH:mm" in IST — the format Angel's getCandleData expects for fromdate/todate. */
export function formatIstMinute(sec: number): string {
  const day = istDay(sec);
  const { y, m, d } = civil(day);
  const mod = istMinuteOfDay(sec);
  return `${pad(y, 4)}-${pad(m)}-${pad(d)} ${pad(Math.floor(mod / 60))}:${pad(mod % 60)}`;
}

/** "YYYY-MM-DDTHH:mm:ss+05:30" — the format Angel returns per candle (used by the mock). */
export function formatIstIso(sec: number): string {
  const day = istDay(sec);
  const { y, m, d } = civil(day);
  const s = sec + IST_OFFSET_SEC - day * DAY_SEC;
  return `${pad(y, 4)}-${pad(m)}-${pad(d)}T${pad(Math.floor(s / 3600))}:${pad(Math.floor((s % 3600) / 60))}:${pad(s % 60)}+05:30`;
}

const TS_RE = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?(?:\.\d+)?\s*(Z|[+-]\d{2}:?\d{2})?$/;

/**
 * Parse a timestamp string as returned by Angel ("2024-01-15T09:15:00+05:30") or typed as "YYYY-MM-DD HH:mm" (IST assumed
 * when no offset is present) into UNIX seconds UTC. Returns NaN if malformed.
 */
export function parseIstTimestamp(s: unknown): number {
  if (typeof s !== 'string') return NaN;
  const m = TS_RE.exec(s.trim());
  if (!m) return NaN;
  const [, ys, mos, ds, hs, mis, ss, tz] = m;
  const y = +ys;
  const mo = +mos;
  const d = +ds;
  const h = +hs;
  const mi = +mis;
  const sec = ss ? +ss : 0;
  if (mo < 1 || mo > 12 || d < 1 || d > 31 || h > 23 || mi > 59 || sec > 59) return NaN;
  let offset = IST_OFFSET_SEC;
  if (tz) {
    if (tz === 'Z') offset = 0;
    else {
      const sign = tz[0] === '-' ? -1 : 1;
      const digits = tz.slice(1).replace(':', '');
      offset = sign * (+digits.slice(0, 2) * 3600 + +digits.slice(2, 4) * 60);
    }
  }
  return daysFromCivil(y, mo, d) * DAY_SEC + h * 3600 + mi * 60 + sec - offset;
}

/** UNIX seconds of the next 00:30 IST strictly after `nowSec`. */
export function nextIst0030(nowSec: number): number {
  const t = istMidnight(nowSec) + 30 * 60;
  return t > nowSec ? t : t + DAY_SEC;
}
