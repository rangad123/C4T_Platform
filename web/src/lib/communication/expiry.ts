/**
 * The announcement expiry is India time, like the blog schedule (owner
 * decision, round 9 question 42). `datetime-local` sends `2027-01-10T18:00`
 * with no zone, and `new Date()` read it in the web server's zone (UTC on the
 * box), so 18:00 expired at 23:30 in India.
 */
const NO_ZONE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?$/
const IST_OFFSET_MS = (5 * 60 + 30) * 60 * 1000

/** A form value as an ISO instant; a value with no zone is +05:30. Null when blank or invalid. */
export function expiryFromInput(value: string): string | null {
  if (!value) return null
  const parsed = new Date(NO_ZONE.test(value) ? `${value}+05:30` : value)
  return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString()
}

/** An ISO instant as `datetime-local` wants it, in India time; '' for none. */
export function expiryToInput(iso: string | null): string {
  if (!iso) return ''
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return ''
  return new Date(d.getTime() + IST_OFFSET_MS).toISOString().slice(0, 16)
}
