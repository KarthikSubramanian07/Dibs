/** Number and time formatting shared by every view. */

const usd = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', minimumFractionDigits: 2, maximumFractionDigits: 2 });
const whole = new Intl.NumberFormat('en-US', { maximumFractionDigits: 0 });

/** Dollars from millionths of a dollar, the unit receipts use. */
export function formatUsd(microUsd: number): string {
  return usd.format(microUsd / 1_000_000);
}

/** Compact counts: 1,284 then 12.9K then 4.2M. */
/** Every digit, grouped by thousands: 1,025,356. */
export function formatExact(value: number): string {
  return whole.format(value);
}

export function formatCount(value: number): string {
  const abs = Math.abs(value);
  if (abs < 10_000) return whole.format(value);
  if (abs < 1_000_000) return `${trim(value / 1_000)}K`;
  if (abs < 1_000_000_000) return `${trim(value / 1_000_000)}M`;
  return `${trim(value / 1_000_000_000)}B`;
}

function trim(value: number): string {
  const digits = Math.abs(value) >= 100 ? 0 : 1;
  return value.toFixed(digits).replace(/\.0$/, '');
}

/** A clock position as m:ss. */
export function formatClock(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  return `${minutes}:${String(seconds).padStart(2, '0')}`;
}

/** A duration in the largest sensible unit: 840 ms, 18.4 s, 5 min 1 s. */
export function formatDuration(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)} ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1).replace(/\.0$/, '')} s`;
  const minutes = Math.floor(ms / 60_000);
  const seconds = Math.round((ms % 60_000) / 1000);
  return seconds === 0 ? `${minutes} min` : `${minutes} min ${seconds} s`;
}

/** The start of a hash or commit id, enough to recognize it. */
export function shortHash(value: string | null | undefined, length = 10): string {
  if (!value) return '';
  const prefix = value.startsWith('b3:') ? 'b3:' : '';
  const body = value.slice(prefix.length);
  return body.length <= length ? value : `${prefix}${body.slice(0, length)}`;
}

/** A fraction as a percentage with at most one decimal. */
export function formatPercent(fraction: number): string {
  const value = fraction * 100;
  const digits = value !== 0 && Math.abs(value) < 10 ? 1 : 0;
  return `${value.toFixed(digits).replace(/\.0$/, '')}%`;
}
