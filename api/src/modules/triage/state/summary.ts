/**
 * The counts behind "AI triage insights": how many triaged bugs need what. Read from the records triage already keeps; nothing is
 * stored. A bug here is a triaged issue (the reports of one problem, merged); duplicates count the testers' reports.
 */
import { TriageMatchKind } from '@prisma/client'
import { prisma } from '../../../lib/prisma.js'
import { NotFoundError } from '../../../lib/errors.js'
import { assessIssues } from '../priority/index.js'
import { projectAccess } from '../triage.service.js'
import type { TriageInsightsView } from '../triage.types.js'

/** Statuses where the bug still has work in front of it. */
const OPEN = ['NEW', 'NEEDS_INFO', 'CONFIRMED', 'IN_PROGRESS', 'REOPENED']
/** Statuses where a person has not yet given the final triage approval. */
const UNAPPROVED = ['NEW', 'NEEDS_INFO', 'REOPENED']

export async function getSummary(
  user: Express.AuthenticatedUser,
  projectId: string,
): Promise<TriageInsightsView> {
  if (!(await projectAccess(user, projectId))) throw new NotFoundError('Project')

  const issues = await prisma.triageIssue.findMany({
    where: {
      projectId,
      status: { not: 'MERGED' },
      reports: { some: { bug: { deletedAt: null } } },
    },
    select: {
      id: true,
      status: true,
      reports: {
        where: { bug: { deletedAt: null } },
        orderBy: { bug: { createdAt: 'asc' } },
        select: { bugId: true, bug: { select: { reproducibility: true } } },
      },
    },
  })
  const out: TriageInsightsView = {
    triaged: issues.length,
    fixNow: 0,
    duplicates: 0,
    invalid: 0,
    deferred: 0,
    awaiting: 0,
  }
  if (issues.length === 0) return out

  const [{ assessments }, proposals] = await Promise.all([
    assessIssues(
      projectId,
      issues.map((i) => i.id),
    ),
    // Pairs flagged as the same problem but left as separate issues for a person to decide.
    prisma.triageMatch.findMany({
      where: {
        projectId,
        state: 'PROPOSED',
        kind: { in: [TriageMatchKind.EXACT_DUPLICATE, TriageMatchKind.LIKELY_DUPLICATE] },
        bug: { deletedAt: null },
        candidateBug: { deletedAt: null },
      },
      select: { bugId: true, candidateBugId: true },
    }),
  ])

  // Every report after the first in an issue is a duplicate that was found and merged; a flagged pair adds both reports.
  const duplicateBugs = new Set<string>()
  for (const i of issues) for (const r of i.reports.slice(1)) duplicateBugs.add(r.bugId)
  for (const m of proposals) duplicateBugs.add(m.bugId).add(m.candidateBugId)
  out.duplicates = duplicateBugs.size

  for (const i of issues) {
    const open = OPEN.includes(i.status)
    if (UNAPPROVED.includes(i.status)) out.awaiting += 1
    // Each bug lands in one of the next three, most urgent first: not a bug, fix now, later.
    const unreproducible = i.reports.every((r) => r.bug.reproducibility === 'UNABLE_TO_REPRODUCE')
    if (i.status === 'NOT_A_BUG' || (open && unreproducible)) {
      out.invalid += 1
      continue
    }
    const a = assessments.get(i.id)?.effective
    if (!open || !a) continue
    if (a.priority === 'P0' || a.severity === 'CRITICAL') out.fixNow += 1
    else if (a.priority === 'P3') out.deferred += 1
  }
  return out
}
