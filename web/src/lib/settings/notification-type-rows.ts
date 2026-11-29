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
