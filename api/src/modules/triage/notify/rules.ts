/**
 * Pure rules of triage notifications (PHASE_4_DESIGN §4.2–4.3). No I/O: the
 * notifier loads the facts and asks these functions who gets what.
 */
export type TriageEvent =
  | { kind: 'critical'; issueId: string; actorId?: string }
  | { kind: 'duplicates'; issueId: string; attached: number; proposed: number; actorId?: string }
  | { kind: 'awaitingReview'; issueId: string; actorId?: string }
  | { kind: 'assigned'; issueId: string; assigneeId: string; actorId: string }
  | {
      kind: 'retestFailed'
      issueId: string
      via: 'report' | 'execution'
      testCaseId?: string
      actorId?: string
    }
  | { kind: 'reopened'; issueId: string; via: 'decision' | 'newReport'; actorId?: string }

/** `access`: the person cannot read this project's triage (checked in index.ts, after these rules). */
export type SkipRule = 'R1' | 'R2' | 'R3' | 'R4' | 'role' | 'access'

/** R4: unread TRIAGE notifications per person and project before only critical and assigned go through. */
export const UNREAD_CAP = 10

/** The de-duplication key (stored in metadata.key). */
export function eventKey(
  e: TriageEvent,
  f: { projectId: string; recurrenceCount: number },
): string {
  switch (e.kind) {
    case 'critical':
      return `critical:${e.issueId}:${f.recurrenceCount}`
    case 'duplicates':
      return `dup:${e.issueId}`
    case 'awaitingReview':
      return `review:${f.projectId}`
    case 'assigned':
      return `assigned:${e.issueId}:${e.assigneeId}`
    case 'retestFailed':
      return `retest:${e.issueId}`
    case 'reopened':
      return `reopened:${e.issueId}`
  }
}

/** §4.2 recipient column (before the actor and role filters). */
export function recipientsOf(
  e: TriageEvent,
  f: { managers: string[]; owners: string[]; assigneeId: string | null },
): string[] {
  const assignee = f.assigneeId ? [f.assigneeId] : []
  switch (e.kind) {
    case 'critical':
      return [...f.managers, ...f.owners, ...assignee]
    case 'duplicates':
    case 'awaitingReview':
      return f.managers
    case 'assigned':
      return [e.assigneeId]
    case 'retestFailed':
      return e.via === 'execution' ? [...assignee, ...f.managers] : assignee
    case 'reopened':
      return e.via === 'newReport' ? [...assignee, ...f.managers] : assignee
  }
}

export function actorOf(e: TriageEvent): string | null {
  return 'actorId' in e && e.actorId ? e.actorId : null
}

export interface Candidate {
  id: string
  role: string
  deleted: boolean
}

/**
 * R1 (never the actor), role (testers and USERs never get TRIAGE; deleted
 * accounts neither), R3 (critical once ever per key), R2 (skip while an
 * unread one with the same key exists), R4 (cap, except critical and assigned).
 */
export function applyRules(input: {
  kind: TriageEvent['kind']
  actorId: string | null
  candidates: Candidate[]
  /** Users holding a TRIAGE row with this key: unread ones, and any (read or not). */
  unreadSameKey: Set<string>
  anySameKey: Set<string>
  /** Unread TRIAGE rows per user on this project. */
  unreadInProject: Map<string, number>
}): { sent: string[]; skipped: { userId: string; rule: SkipRule }[] } {
  const sent: string[] = []
  const skipped: { userId: string; rule: SkipRule }[] = []
  const seen = new Set<string>()
  for (const c of input.candidates) {
    if (seen.has(c.id)) continue
    seen.add(c.id)
    const rule: SkipRule | null =
      c.id === input.actorId
        ? 'R1'
        : c.deleted || c.role === 'TESTER' || c.role === 'USER'
          ? 'role'
          : input.kind === 'critical' && input.anySameKey.has(c.id)
            ? 'R3'
            : input.unreadSameKey.has(c.id)
              ? 'R2'
              : input.kind !== 'critical' &&
                  input.kind !== 'assigned' &&
                  (input.unreadInProject.get(c.id) ?? 0) >= UNREAD_CAP
                ? 'R4'
                : null
    if (rule) skipped.push({ userId: c.id, rule })
    else sent.push(c.id)
  }
  return { sent, skipped }
}

/** Title (what happened) and body (what to do) of each event. */
export function copyOf(
  e: TriageEvent,
  f: { reference: string; title: string; projectTitle: string; severity?: string | null },
): { title: string; body?: string } {
  const ref = f.reference
  switch (e.kind) {
    case 'critical':
      return {
        // The event also fires for a P0 that is not Critical.
        title: `${f.severity === 'CRITICAL' ? 'Critical' : 'Urgent'} issue ${ref}: ${f.title}`,
        body: `It needs attention first in ${f.projectTitle}.`,
      }
    case 'duplicates': {
      const parts = [
        e.attached > 0
          ? `${e.attached} more ${e.attached === 1 ? 'report' : 'reports'} joined ${ref}`
          : null,
        e.proposed > 0
          ? `${e.proposed} possible ${e.proposed === 1 ? 'duplicate' : 'duplicates'} to review`
          : null,
      ].filter(Boolean)
      return { title: `New duplicates on ${ref}`, body: `${parts.join('; ')}.` }
    }
    case 'awaitingReview':
      return {
        title: `Issues need a decision in ${f.projectTitle}`,
        body: 'Open bug triage to decide on each one.',
      }
    case 'assigned':
      return { title: `${ref} was assigned to you`, body: f.title }
    case 'retestFailed':
      return {
        title: `A retest failed on ${ref}`,
        body:
          e.via === 'execution'
            ? 'A related test case failed after the fix. Check the fix.'
            : 'A reporter reopened their report after the fix. Check the fix.',
      }
    case 'reopened':
      return {
        title: `${ref} was reopened`,
        body:
          e.via === 'newReport'
            ? 'The same bug was reported again after the fix. Check the fix.'
            : f.title,
      }
  }
}
