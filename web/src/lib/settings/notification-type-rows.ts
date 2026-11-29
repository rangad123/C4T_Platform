/**
 * Notification types a portal never receives, so its preferences panel leaves
 * them out. Testers get no TRIAGE notices (the notifier drops TESTER and USER
 * recipients), so a TRIAGE switch would do nothing for them. Types the form
 * does not post are left unchanged by the save.
 */
const HIDDEN_BY_PORTAL: Record<string, readonly string[]> = {
  tester: ['TRIAGE'],
}

export function typesShownIn<T extends { type: string }>(types: T[], portal?: string): T[] {
  const hidden = portal ? (HIDDEN_BY_PORTAL[portal] ?? []) : []
  return types.filter((pref) => !hidden.includes(pref.type))
}

/** The one-line hint under a row, where the label alone does not say what it covers. */
export function typeHint(type: string, portal?: string): string | undefined {
  if (type === 'TRIAGE')
    return 'Critical issues, new duplicates, issues that need a decision, assignments, failed retests and reopened issues.'
  // Retest requests go out as PROJECT_ASSIGNED, only to testers, and skip the in-app switch (owner 2026-11-29).
  if (type === 'PROJECT_ASSIGNED' && portal === 'tester')
    return 'Also retest requests, which always show in the app.'
  return undefined
}
