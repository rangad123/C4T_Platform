/**
 * Whether an employee may cancel their own leave request. Approved leave only before it starts:
 * after that HR cancels it, since cancelling gives the days back and turns unpaid days into paid
 * ones. The API holds the same rule; this only decides whether the button shows.
 */
export function employeeMayCancel(
  row: { status: 'PENDING' | 'APPROVED' | 'REJECTED' | 'CANCELLED'; startDate: string },
  now: Date = new Date(),
): boolean {
  if (row.status === 'PENDING') return true
  if (row.status !== 'APPROVED') return false
  const today = now.toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' })
  return row.startDate.slice(0, 10) > today
}
