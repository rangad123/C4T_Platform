import {
  BugStatus,
  TriageDecisionAction,
  TriageIssueStatus,
  TriageRecurrenceKind,
} from '@prisma/client'
import { prisma } from '../../../lib/prisma.js'
import { logger } from '../../../lib/logger.js'
import { withProjectLock, recordSystemDecision, reopenAfterFix } from '../triage.service.js'
import { isFixedSide } from '../triage.types.js'
import { notifyTriage, type TriageEvent } from '../notify/index.js'

/**
 * The hook the bug workflow calls after a status change. It returns at once and
 * never throws: status changes must work exactly as before when triage fails.
 */

/** Issue states that wait for the member reports' re-test. */
const AWAITING_VERIFY: TriageIssueStatus[] = [TriageIssueStatus.FIXED, TriageIssueStatus.RETESTING]

/**
 * Member reports closed without a fix: nothing of theirs is re-tested. A report linked "as a
 * duplicate" stays in its issue as DUPLICATE, and counting it as not yet verified meant that
 * issue could never be verified by its reporters.
 */
const CLOSED_WITHOUT_FIX: BugStatus[] = [
  BugStatus.DUPLICATE,
  BugStatus.REJECTED,
  BugStatus.WONT_FIX,
  BugStatus.FEATURE_REQUEST,
]

function detach(what: string, ids: Record<string, string>, fn: () => Promise<unknown>): void {
  try {
    void fn().catch((err: unknown) => logger.error({ err, ...ids }, `Triage ${what} failed`))
  } catch (err) {
    logger.error({ err, ...ids }, `Triage ${what} failed`)
  }
}

/** A bug moved through its own workflow (bug page, bulk, or triage propagation). */
export function onBugStatusChanged(
  bugId: string,
  from: BugStatus,
  to: BugStatus,
  actorId: string,
): void {
  detach('status hook', { bugId }, () => handleBugStatusChanged(bugId, from, to, actorId))
}

/** Exported for tests, which await what the hook does in the background. */
export async function handleBugStatusChanged(
  bugId: string,
  from: BugStatus,
  to: BugStatus,
  actorId: string,
): Promise<void> {
  const bug = await prisma.bug.findFirst({
    where: { id: bugId, deletedAt: null },
    select: { projectId: true },
  })
  if (!bug) return
  const membership = await prisma.triageIssueReport.findUnique({
    where: { bugId },
    select: { issueId: true },
  })

  // A report nobody triaged has no issue to keep in step.
  if (!membership) return

  if (to !== BugStatus.REOPENED && to !== BugStatus.VERIFIED) return

  let event = null as TriageEvent | null
  await withProjectLock(bug.projectId, async (tx) => {
    const issue = await tx.triageIssue.findUnique({
      where: { id: membership.issueId },
      select: { id: true, status: true, projectId: true },
    })
    if (!issue) return

    if (to === BugStatus.REOPENED && isFixedSide(issue.status)) {
      await reopenAfterFix(tx, issue, {
        bugId,
        kind: TriageRecurrenceKind.REOPENED,
        note: `A report was reopened (${from} to ${to}).`,
      })
      // Event 6a (a failed retest) while it waited for verification; otherwise event 7. Sent after the commit.
      event = AWAITING_VERIFY.includes(issue.status)
        ? { kind: 'retestFailed', issueId: issue.id, via: 'report', actorId }
        : { kind: 'reopened', issueId: issue.id, via: 'decision', actorId }
      return
    }

    if (to === BugStatus.VERIFIED && AWAITING_VERIFY.includes(issue.status)) {
      // Every live report that needed a re-test is verified: the issue is verified.
      const notVerified = await tx.triageIssueReport.count({
        where: {
          issueId: issue.id,
          bug: {
            deletedAt: null,
            status: { notIn: [BugStatus.VERIFIED, ...CLOSED_WITHOUT_FIX] },
          },
        },
      })
      if (notVerified > 0) return
      await tx.triageIssue.update({
        where: { id: issue.id },
        data: { status: TriageIssueStatus.VERIFIED },
      })
      await recordSystemDecision(tx, {
        projectId: issue.projectId,
        issueId: issue.id,
        action: TriageDecisionAction.VERIFY,
        bugId,
        fromValue: { status: issue.status },
        toValue: { status: TriageIssueStatus.VERIFIED },
        note: 'Every report on this issue has been verified.',
      })
    }
  })
  if (event) notifyTriage(event)
}
