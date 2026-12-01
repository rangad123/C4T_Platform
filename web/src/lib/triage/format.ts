/** Small formatting helpers for triage numbers (pure; safe in tests and client code). */

/** 62 → "62%". */
export function formatPercent(value: number): string {
  return `${Math.round(value)}%`
}

/** "1 report", "3 reports". */
export function plural(count: number, one: string, many = `${one}s`): string {
  return `${count} ${count === 1 ? one : many}`
}
