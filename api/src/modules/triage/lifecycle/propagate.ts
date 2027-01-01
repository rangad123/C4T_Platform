import { BugStatus, TriageIssueStatus, TriageRecurrenceKind } from '@prisma/client'
import { prisma } from '../../../lib/prisma.js'
import { logger } from '../../../lib/logger.js'
import { bugRelations } from '../../../lib/access/relations.js'
import { bugActors, canTransition, type BugActor } from '../../../lib/access/policy.js'
import { moveBugStatusInTx, notifyStatusMoved } from '../../bugs/bugs.service.js'
import { refreshTesterAggregates } from '../../testers/testers.service.js'
import { isFixedSide, type PropagationResult, type Tx } from '../triage.types.js'
import { onBugStatusChanged } from './hooks.js'

/**
 * What an issue decision means for its member reports (contract §5): the
 * reports a bug in one of `from` would move to `to`. Issue states not listed
 * move no bug.
 */
const TO_FIXED = {
  from: [
    BugStatus.NEW,
    BugStatus.TRIAGED,
    BugStatus.CONFIRMED,
    BugStatus.IN_PROGRESS,
    BugStatus.REOPENED,
  ],
  to: BugStatus.FIXED,
}
const BUG_MOVES: Partial<Record<TriageIssueStatus, { from: BugStatus[]; to: BugStatus }>> = {
  CONFIRMED: {
    from: [BugStatus.NEW, BugStatus.TRIAGED, BugStatus.REOPENED],
    to: BugStatus.CONFIRMED,
  },
  IN_PROGRESS: { from: [BugStatus.CONFIRMED, BugStatus.REOPENED], to: BugStatus.IN_PROGRESS },
  NOT_A_BUG: {
    from: [
      BugStatus.NEW,
      BugStatus.TRIAGED,
      BugStatus.CONFIRMED,
      BugStatus.IN_PROGRESS,
      BugStatus.REOPENED,
    ],
    to: BugStatus.REJECTED,
  },
  // Fixed moves the reports itself, so Verified completes them without a retest (owner decision).
  // Sending for retest still moves any report that joined or was left since.
  FIXED: TO_FIXED,
  RETESTING: TO_FIXED,
  VERIFIED: { from: [BugStatus.FIXED], to: BugStatus.VERIFIED },
  REOPENED: { from: [BugStatus.FIXED, BugStatus.VERIFIED], to: BugStatus.REOPENED },
}

/**
 * Called by `applyDecision` inside its transaction after the issue status
 * moved. Member bugs move only through the bug matrix, judged for the person
 * who decided (a customer's decision moves only what a customer may move);
 * a refused move is skipped and listed. A SYSTEM move (no person) moves no bug:
 * the bug history needs a person.
 *
 * Bug moves are written in `tx`, so they commit or roll back with the
 * decision. Notifications and the bug hooks run after the commit.
 */
export async function onIssueStatusChanged(
  tx: Tx,
  issueId: string,
  from: TriageIssueStatus,
  to: TriageIssueStatus,
  actor: Express.AuthenticatedUser | null,
  note?: string,
): Promise<PropagationResult> {
  const result: PropagationResult = { moved: [], skipped: [] }
  const plan = BUG_MOVES[to]

  const issue = await tx.triageIssue.findUniqueOrThrow({
    where: { id: issueId },
    select: {
      projectId: true,
      reference: true,
      reports: {
        where: { bug: { deletedAt: null } },
        select: {
          bug: {
            select: {
              id: true,
              reference: true,
              status: true,
              reportedById: true,
              createdAt: true,
              project: { select: { organisationId: true } },
            },
          },
        },
      },
    },
  })
  const bugs = issue.reports
    .map((r) => r.bug)
    .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
  const moveNote =
    note ?? `Triage issue ${issue.reference} is now ${to.toLowerCase().replace(/_/g, ' ')}.`

  const followUps: { bugId: string; historyId: string; run: () => Promise<void> }[] = []
  if (plan) {
    for (const bug of bugs) {
      if (bug.status === plan.to || !plan.from.includes(bug.status)) continue
      if (!actor) {
        result.skipped.push({
          bugId: bug.id,
          status: bug.status,
          reason: 'Automatic issue changes do not move reports.',
        })
        continue
      }
      const actors = await actorsFor(actor, bug.id)
      if (!actors || !canTransition(bug.status, plan.to, actors)) {
        result.skipped.push({
          bugId: bug.id,
          status: bug.status,
          reason: `You cannot move ${bug.reference} from ${bug.status} to ${plan.to}.`,
        })
        continue
      }
      const historyId = await moveBugStatusInTx(tx, {
        bugId: bug.id,
        from: bug.status,
        to: plan.to,
        changedById: actor.id,
        note: moveNote,
      })
      result.moved.push({ bugId: bug.id, from: bug.status, to: plan.to })
      followUps.push({
        bugId: bug.id,
        historyId,
        run: async () => {
          await refreshTesterAggregates(bug.reportedById)
          await notifyStatusMoved(
            { ...bug, projectId: issue.projectId, organisationId: bug.project.organisationId },
            bug.status,
            plan.to,
            actor.id,
            moveNote,
            { triageIssueId: issueId },
          )
          onBugStatusChanged(bug.id, bug.status, plan.to, actor.id)
        },
      })
    }
  }
  if (followUps.length > 0) afterCommit(followUps)

  // A fixed issue reopened by a person is a recurrence, like a reopened report.
  if (to === TriageIssueStatus.REOPENED && isFixedSide(from)) {
    const reopened = result.moved.map((m) => m.bugId)
    const bugIds = reopened.length > 0 ? reopened : bugs.slice(0, 1).map((b) => b.id)
    await tx.triageRecurrence.createMany({
      data: bugIds.map((bugId) => ({
        projectId: issue.projectId,
        issueId,
        bugId,
        kind: TriageRecurrenceKind.REOPENED,
        previousStatus: from,
      })),
      skipDuplicates: true,
    })
  }

  return result
}

async function actorsFor(
  user: Express.AuthenticatedUser,
  bugId: string,
): Promise<BugActor[] | null> {
  const resolved = await bugRelations(user, bugId)
  return resolved ? bugActors(resolved.relations) : null
}

/**
 * Runs `fn` once the caller's transaction commits, and not at all if it rolls
 * back. The transaction holds the bug's row lock (it updated the row), so
 * `FOR UPDATE` here waits for it to end; the history row it wrote exists only
 * if it committed.
 */
function afterCommit(jobs: { bugId: string; historyId: string; run: () => Promise<void> }[]): void {
  const bugIds = jobs.map((j) => j.bugId)
  void (async () => {
    // One connection for the wait, whatever the number of reports.
    const committed = await prisma.$transaction(
      async (t) => {
        await t.$queryRaw`SELECT 1 FROM bugs WHERE id = ANY(${bugIds}) FOR UPDATE`
        return (await t.bugStatusHistory.count({ where: { id: jobs[0]!.historyId } })) > 0
      },
      { maxWait: 60_000, timeout: 60_000 },
    )
    if (!committed) return
    for (const job of jobs) {
      await job
        .run()
        .catch((err: unknown) =>
          logger.error({ err, bugId: job.bugId }, 'Triage propagation follow-up failed'),
        )
    }
  })().catch((err: unknown) => logger.error({ err, bugIds }, 'Triage propagation follow-up failed'))
}
