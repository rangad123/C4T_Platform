/**
 * Which statuses an admin-side viewer may move a tester to, mirroring
 * `changeTesterStatus` in the API: a move into or out of SUSPENDED needs
 * tester.suspend, every other move needs tester.verify. A suspended account
 * counts as suspended too, as it does there: any move then needs tester.suspend. ARCHIVED is never
 * offered; it only follows from archiving the account.
 *
 * Returns the current status first (so the select shows it), and an empty list
 * when the viewer can make no move at all.
 */
export const EDITABLE_TESTER_STATUSES = ['PENDING', 'ACTIVE', 'SUSPENDED'] as const
export type EditableTesterStatus = (typeof EDITABLE_TESTER_STATUSES)[number]

export function testerStatusChoices(
  current: string,
  accountStatus: string,
  grants: { canVerify: boolean; canSuspend: boolean },
): EditableTesterStatus[] {
  if (current === 'ARCHIVED') return []
  const allowed = EDITABLE_TESTER_STATUSES.filter((next) => {
    if (next === current) return true
    const suspendMove =
      next === 'SUSPENDED' || current === 'SUSPENDED' || accountStatus === 'SUSPENDED'
    return suspendMove ? grants.canSuspend : grants.canVerify
  })
  // Only the current status left means there is nothing this viewer can change.
  return allowed.length > 1 ? allowed : []
}
