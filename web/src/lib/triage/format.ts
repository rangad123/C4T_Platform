/** Small formatting helpers for triage numbers (pure; safe in tests and client code). */

/** Signed points with the true minus sign: 10 → "+10", −10 → "−10", 0 → "0". */
export function formatPoints(points: number): string {
  if (points > 0) return `+${points}`
  if (points < 0) return `−${Math.abs(points)}`
  return '0'
}

/** 62 → "62%". */
export function formatPercent(value: number): string {
  return `${Math.round(value)}%`
}

/** "1 report", "3 reports". */
export function plural(count: number, one: string, many = `${one}s`): string {
  return `${count} ${count === 1 ? one : many}`
}

/** The first `max` items, then "+n" for the rest; "—" when there are none. */
export function firstAndMore(items: readonly string[], max = 2): string {
  if (items.length === 0) return '—'
  const head = items.slice(0, max).join(', ')
  return items.length > max ? `${head} +${items.length - max}` : head
}
