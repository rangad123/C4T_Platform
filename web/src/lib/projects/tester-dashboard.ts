/** How many project cards the tester dashboard shows. */
export const DASHBOARD_CARDS = 6

/**
 * The tester dashboard's projects: live rows only, invitations first, and the
 * count of invitations still waiting on an answer.
 *
 * `REMOVED`/`DECLINED` rows are dropped: they are history, and history lives
 * on the Projects page. The count is taken before the cards are cut to six,
 * so it covers every row read, not just the ones shown.
 */
export function dashboardAssignments<T extends { status: string; project: unknown }>(
  rows: readonly T[],
): { cards: T[]; openInvitations: number } {
  const live = rows
    .filter((a) => a.project !== null && a.status !== 'REMOVED' && a.status !== 'DECLINED')
    .sort((a, b) => (a.status === 'INVITED' ? -1 : 0) - (b.status === 'INVITED' ? -1 : 0))
  return {
    cards: live.slice(0, DASHBOARD_CARDS),
    openInvitations: live.filter((a) => a.status === 'INVITED').length,
  }
}
