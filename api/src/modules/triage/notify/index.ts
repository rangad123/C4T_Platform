import {
  NotificationType,
  OrgMemberRole,
  TriageMatchKind,
  TriageRunKind,
  TriageRunStatus,
} from '@prisma/client'
import { prisma } from '../../../lib/prisma.js'
import { logger } from '../../../lib/logger.js'
import { createNotifications } from '../../notifications/notifications.service.js'
import { assessOne } from '../recommend/read-model.js'
// Called only inside deliverTriage, so the triage.service ↔ notify import cycle is harmless.
import { projectAccess } from '../triage.service.js'
import {
  actorOf,
  applyRules,
  copyOf,
  eventKey,
  recipientsOf,
  type SkipRule,
  type TriageEvent,
} from './rules.js'

/**
 * Triage notifications (P4N, PHASE_4_DESIGN §4). One type, TRIAGE, through the
 * existing createNotifications (in-app mute, email preference and throttle
 * stay in charge: R5). The rules (R1–R4, testers never) are in rules.ts.
 * Everything here runs after the business write has committed, detached: a
 * notification failure never rolls back a decision or a run (R6).
 *
 * shortcut: the R2 check-then-insert is not atomic; two simultaneous identical
 * events can both write one row. Rare and harmless; move it under the project
 * advisory lock if it is seen.
 */
export type { TriageEvent, SkipRule } from './rules.js'

/** What placeReport did for an INGEST run. */
export interface Placed {
  issueId: string
  created: boolean
  attached: boolean
  reopened: boolean
}

interface Delivery {
  sent: string[]
  skipped: { userId: string; rule: SkipRule }[]
}
const NONE: Delivery = { sent: [], skipped: [] }

/** Awaited form (tests); notifyTriage is the call sites' form. */
export async function deliverTriage(e: TriageEvent): Promise<Delivery> {
  const issue = await prisma.triageIssue.findUnique({
    where: { id: e.issueId },
    select: {
      id: true,
      reference: true,
      title: true,
      projectId: true,
      status: true,
      severity: true,
      priority: true,
      assigneeId: true,
      project: { select: { title: true, organisationId: true } },
      _count: { select: { recurrences: true } },
    },
  })
  if (!issue || issue.status === 'MERGED') return NONE

  let severity: string | null | undefined = issue.severity
  if (e.kind === 'critical') {
    // The effective value: the person's, else the engine's.
    const rec =
      !issue.severity || !issue.priority
        ? (await assessOne(issue.projectId, issue.id)).recommended
        : null
    severity = issue.severity ?? rec?.severity
    const priority = issue.priority ?? rec?.priority
    if (severity !== 'CRITICAL' && priority !== 'P0') return NONE
  }
  if (e.kind === 'duplicates' && e.attached + e.proposed <= 0) return NONE

  const [managers, owners] = await Promise.all([
    prisma.managerAssignment.findMany({
      where: { projectId: issue.projectId },
      select: { managerId: true },
    }),
    prisma.organisationMember.findMany({
      where: { organisationId: issue.project.organisationId, orgRole: OrgMemberRole.OWNER },
      select: { userId: true },
    }),
  ])
  const ids = [
    ...new Set(
      recipientsOf(e, {
        managers: managers.map((m) => m.managerId),
        owners: owners.map((o) => o.userId),
        assigneeId: issue.assigneeId,
      }),
    ),
  ]
  if (ids.length === 0) return NONE

  const key = eventKey(e, { projectId: issue.projectId, recurrenceCount: issue._count.recurrences })
  const mine = { userId: { in: ids }, type: NotificationType.TRIAGE }
  const [users, sameKey, unread] = await Promise.all([
    prisma.user.findMany({
      where: { id: { in: ids } },
      select: {
        id: true,
        role: true,
        deletedAt: true,
        permissions: { select: { permission: { select: { code: true } } } },
      },
    }),
    prisma.notification.findMany({
      where: { ...mine, metadata: { path: ['key'], equals: key } },
      select: { userId: true, readAt: true },
    }),
    prisma.notification.groupBy({
      by: ['userId'],
      where: { ...mine, readAt: null, metadata: { path: ['projectId'], equals: issue.projectId } },
      _count: { _all: true },
    }),
  ])
  const byId = new Map(users.map((u) => [u.id, u]))
  const result = applyRules({
    kind: e.kind,
    actorId: actorOf(e),
    // An id with no user row is treated like a deleted account.
    candidates: ids.map((id) => {
      const u = byId.get(id)
      return { id, role: u?.role ?? 'USER', deleted: u?.deletedAt !== null }
    }),
    unreadSameKey: new Set(sameKey.filter((n) => n.readAt === null).map((n) => n.userId)),
    anySameKey: new Set(sameKey.map((n) => n.userId)),
    unreadInProject: new Map(unread.map((r) => [r.userId, r._count._all])),
  })
  // The notice names the issue and project, so only people who can read this project's triage get it: an assignee or
  // manager outside the project's scope (e.g. a sub-admin without bug.read, or removed from the organisation) is skipped.
  const readable = await Promise.all(
    result.sent.map(async (id) => {
      const u = byId.get(id)!
      const permissions = u.role === 'SUB_ADMIN' ? u.permissions.map((p) => p.permission.code) : []
      return (await projectAccess({ id, role: u.role, permissions }, issue.projectId)) !== null
    }),
  )
  result.skipped.push(
    ...result.sent
      .filter((_, i) => !readable[i])
      .map((userId) => ({ userId, rule: 'access' as const })),
  )
  result.sent = result.sent.filter((_, i) => readable[i])
  if (result.sent.length === 0) return result

  const copy = copyOf(e, {
    reference: issue.reference,
    title: issue.title,
    projectTitle: issue.project.title,
    severity,
  })
  const review = e.kind === 'awaitingReview'
  await createNotifications(result.sent, {
    type: NotificationType.TRIAGE,
    title: copy.title,
    body: copy.body,
    // Portal-agnostic links, resolved per role at click time (web resolve-link).
    link: review ? `/app/triage?projectId=${issue.projectId}` : `/app/triage/${issue.id}`,
    ...(review ? { action: 'Open bug triage' } : {}),
    metadata: { triageIssueId: issue.id, projectId: issue.projectId, event: e.kind, key },
  })
  return result
}

/** Detached: returns at once, never throws. */
export function notifyTriage(e: TriageEvent): void {
  try {
    void deliverTriage(e).catch((err: unknown) =>
      logger.error({ err, issueId: e.issueId, kind: e.kind }, 'Triage notification failed'),
    )
  } catch (err) {
    logger.error({ err, issueId: e.issueId, kind: e.kind }, 'Triage notification failed')
  }
}

/** The events a finished run causes (1 critical, 2 duplicates, 3 awaiting review, 7 reopened by a new report). */
export async function runEvents(runId: string, placed?: Placed): Promise<TriageEvent[]> {
  const run = await prisma.triageRun.findUnique({
    where: { id: runId },
    select: {
      kind: true,
      status: true,
      issueId: true,
      requestedById: true,
      startedAt: true,
      createdAt: true,
    },
  })
  const issueId = placed?.issueId ?? run?.issueId
  if (!run || !issueId) return []
  if (run.status !== TriageRunStatus.DONE && run.status !== TriageRunStatus.BLOCKED) return []
  const ingest = run.kind === TriageRunKind.INGEST
  const since = run.startedAt ?? run.createdAt
  // R1: the person who started the run is not told about it.
  const actor = run.requestedById ? { actorId: run.requestedById } : {}

  const issue = await prisma.triageIssue.findUnique({
    where: { id: issueId },
    select: { status: true, createdById: true, mergedIntoId: true },
  })
  // An AI merge may have moved this run's report into another issue: the news is about that one.
  const newsId = issue?.status === 'MERGED' && issue.mergedIntoId ? issue.mergedIntoId : issueId
  const members = await prisma.triageIssueReport.findMany({
    where: { issueId: newsId, bug: { deletedAt: null } },
    select: { bugId: true },
  })
  const bugIds = members.map((m) => m.bugId)
  const [proposed, merged, finishedAnalyses] = await Promise.all([
    bugIds.length
      ? prisma.triageMatch.count({
          where: {
            state: 'PROPOSED',
            kind: TriageMatchKind.LIKELY_DUPLICATE,
            createdAt: { gte: since },
            OR: [{ bugId: { in: bugIds } }, { candidateBugId: { in: bugIds } }],
          },
        })
      : 0,
    // Reports the AI merged during this run (mergeConfidentDuplicates links them as SYSTEM, citing the match).
    ingest
      ? 0
      : prisma.triageDecision.count({
          where: {
            issueId: newsId,
            action: 'LINK_REPORT',
            source: 'SYSTEM',
            matchId: { not: null },
            createdAt: { gte: since },
          },
        }),
    prisma.triageRun.count({
      where: {
        kind: TriageRunKind.ANALYSE,
        issueId,
        status: { in: [TriageRunStatus.DONE, TriageRunStatus.BLOCKED] },
      },
    }),
  ])

  const events: TriageEvent[] = [{ kind: 'critical', issueId: newsId, ...actor }]
  const attached = (placed?.attached ? 1 : 0) + merged
  if (attached + proposed > 0)
    events.push({ kind: 'duplicates', issueId: newsId, attached, proposed, ...actor })
  // A pipeline-created issue finished its first analysis (DONE or BLOCKED). An INGEST counts only for the issue
  // it just created.
  if (
    issue?.status === 'NEW' &&
    issue.createdById === null &&
    finishedAnalyses === 1 &&
    (!ingest || placed?.created === true)
  ) {
    events.push({ kind: 'awaitingReview', issueId, ...actor })
  }
  if (placed?.reopened) events.push({ kind: 'reopened', issueId, via: 'newReport' })
  return events
}

/** After a run ends (runs.ts). Detached, never throws. */
export function notifyRunFinished(runId: string, placed?: Placed): void {
  try {
    void runEvents(runId, placed)
      .then((events) => events.forEach(notifyTriage))
      .catch((err: unknown) => logger.error({ err, runId }, 'Triage run notifications failed'))
  } catch (err) {
    logger.error({ err, runId }, 'Triage run notifications failed')
  }
}
