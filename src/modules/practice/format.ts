/** Journal-local formatting (dates arrive as local `YYYY-MM-DD`). */

/** `0 min`, `<1 min`, `34 min`, `1h 05m`. */
export const formatMinutes = (sec: number): string => {
  if (sec <= 0) return '0 min';
  if (sec < 60) return '<1 min';
  const min = Math.round(sec / 60);
  if (min < 60) return `${min} min`;
  const h = Math.floor(min / 60);
  const m = min % 60;
  return m === 0 ? `${h}h` : `${h}h ${String(m).padStart(2, '0')}m`;
};

/** Parse a local `YYYY-MM-DD` as a local-midnight Date (never UTC). */
export const parseDay = (iso: string): Date => {
  const [y, m, d] = iso.split('-').map(Number);
  return new Date(y, (m ?? 1) - 1, d ?? 1);
};

export const isoDay = (d: Date): string =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

export const addDays = (d: Date, n: number): Date => new Date(d.getFullYear(), d.getMonth(), d.getDate() + n);

const fmt = (opts: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat('en-US', opts);
const WEEKDAY = fmt({ weekday: 'short' });
const MONTH_DAY = fmt({ month: 'short', day: 'numeric' });
const FULL = fmt({ weekday: 'short', month: 'short', day: 'numeric' });
const TIME = fmt({ hour: '2-digit', minute: '2-digit', hour12: false });

/** `Mon` */
export const weekdayShort = (iso: string) => WEEKDAY.format(parseDay(iso));
/** `Dec 7` */
export const monthDay = (iso: string) => MONTH_DAY.format(parseDay(iso));
/** `Tue, Dec 9` */
export const fullDay = (iso: string) => FULL.format(parseDay(iso));

/** `Today 18:40`, `Yesterday 09:12`, `Tue, Dec 9 · 18:40`. */
export const sessionWhen = (unixSec: number, today: string): string => {
  const d = new Date(unixSec * 1000);
  const day = isoDay(d);
  const time = TIME.format(d);
  if (day === today) return `Today ${time}`;
  if (day === isoDay(addDays(parseDay(today), -1))) return `Yesterday ${time}`;
  return `${FULL.format(d)} · ${time}`;
};

/** `▲ +12`, `▼ −4`, `±0`. */
export const formatDelta = (delta: number): string =>
  delta > 0 ? `▲ +${delta}` : delta < 0 ? `▼ −${Math.abs(delta)}` : '±0';
