/**
 * What triage did in a project and why, newest first: reports placed or
 * grouped, issues reopened, AI analyses (or why one did not run), possible
 * duplicates. Read from the records triage already keeps; nothing is stored.
 */
import { TriageRunKind, TriageRunStatus, TriageSource } from '@prisma/client'
import { prisma } from '../../../lib/prisma.js'
import { NotFoundError } from '../../../lib/errors.js'
import { projectAccess } from '../triage.service.js'
import { DUPLICATE_CHECK_FAILED, UNCHANGED } from '../lifecycle/runs.js'
import type { TriageActivityItem } from '../triage.types.js'

/** Each kind of record is read this far back; the list shows the newest few of them all. */
const PER_KIND = 40
export const SHOWN = 30

const words = (v: string) => v.charAt(0) + v.slice(1).toLowerCase()

export async function getActivity(
  user: Express.AuthenticatedUser,
  projectId: string,
): Promise<{ items: TriageActivityItem[]; truncated: boolean }> {
  const access = await projectAccess(user, projectId)
  if (!access) throw new NotFoundError('Project')
  // A failure's message can name someone's AI key problem: the platform side only.
  const { platform } = access

  const [decisions, runs, matches] = await Promise.all([
    prisma.triageDecision.findMany({
      where: {
        projectId,
        source: TriageSource.SYSTEM,
        action: { in: ['CREATE_ISSUE', 'LINK_REPORT', 'REOPEN'] },
        bug: { deletedAt: null },
      },
      orderBy: { createdAt: 'desc' },
      take: PER_KIND,
      select: {
        action: true,
        note: true,
        createdAt: true,
        issueId: true,
        issue: { select: { reference: true } },
        bug: { select: { reference: true } },
      },
    }),
    prisma.triageRun.findMany({
      where: {
        projectId,
        kind: TriageRunKind.ANALYSE,
        status: { in: [TriageRunStatus.DONE, TriageRunStatus.FAILED, TriageRunStatus.BLOCKED] },
        issueId: { not: null },
      },
      orderBy: { finishedAt: 'desc' },
      take: PER_KIND,
      select: {
        id: true,
        status: true,
        message: true,
        model: true,
        createdAt: true,
        finishedAt: true,
        issueId: true,
        issue: { select: { reference: true } },
      },
    }),
    prisma.triageMatch.findMany({
      where: {
        projectId,
        state: 'PROPOSED',
        bug: { deletedAt: null },
        candidateBug: { deletedAt: null },
      },
      orderBy: { createdAt: 'desc' },
      take: PER_KIND,
      select: {
        kind: true,
        explanation: true,
        createdAt: true,
        bug: { select: { reference: true, triageMembership: { select: { issueId: true } } } },
        candidateBug: { select: { reference: true } },
      },
    }),
  ])
  const suggestions = await prisma.triageRecommendation.findMany({
    where: { runId: { in: runs.map((r) => r.id) }, kind: { in: ['SEVERITY', 'PRIORITY'] } },
    select: { runId: true, kind: true, value: true, rationale: true },
  })
  const suggested = (runId: string) => {
    const of = (kind: string) => suggestions.find((s) => s.runId === runId && s.kind === kind)
    const sev = of('SEVERITY')
    const pri = of('PRIORITY')
    return {
      severity: (sev?.value as { severity?: string } | undefined)?.severity,
      priority: (pri?.value as { priority?: string } | undefined)?.priority,
      why: sev?.rationale ?? null,
    }
  }

  const items: TriageActivityItem[] = []
  for (const d of decisions) {
    const bug = d.bug?.reference ?? 'A report'
    const issue = d.issue.reference
    if (d.action === 'CREATE_ISSUE') {
      items.push({
        at: d.createdAt,
        issueId: d.issueId,
        what: `${bug} became its own issue, ${issue}.`,
        why: d.note ?? 'No already-triaged report matched it exactly.',
      })
    } else if (d.action === 'LINK_REPORT') {
      items.push({
        at: d.createdAt,
        issueId: d.issueId,
        what: `${bug} was grouped into ${issue} as an exact duplicate.`,
        why: d.note,
      })
    } else {
      items.push({
        at: d.createdAt,
        issueId: d.issueId,
        what: `${issue} was reopened.`,
        why: d.note,
      })
    }
  }
  for (const r of runs) {
    const at = r.finishedAt ?? r.createdAt
    const issue = r.issue?.reference ?? 'An issue'
    if (r.status !== TriageRunStatus.DONE) {
      if (platform) {
        items.push({
          at,
          issueId: r.issueId!,
          what: `AI analysis of ${issue} ${r.status === TriageRunStatus.FAILED ? 'failed' : 'did not run'}.`,
          why: r.message,
        })
      }
    } else if (r.message === UNCHANGED) {
      items.push({
        at,
        issueId: r.issueId!,
        what: `${issue} was not analysed again.`,
        why: r.message,
      })
    } else {
      const s = suggested(r.id)
      const result = [
        s.severity ? `severity ${words(s.severity)}` : null,
        s.priority ? `priority ${s.priority}` : null,
      ].filter(Boolean)
      const note = platform && r.message === DUPLICATE_CHECK_FAILED ? r.message : null
      items.push({
        at,
        issueId: r.issueId!,
        what: `AI analysed ${issue}${result.length ? `: suggested ${result.join(', ')}` : ''}.`,
        why: [s.why, note].filter(Boolean).join(' ') || null,
      })
    }
  }
  for (const m of matches) {
    const issueId = m.bug.triageMembership?.issueId
    if (!issueId) continue
    items.push({
      at: m.createdAt,
      issueId,
      what: `${m.bug.reference} may ${m.kind === 'RELATED' ? 'be related to' : 'repeat'} ${m.candidateBug.reference}. A person decides.`,
      why: m.explanation,
    })
  }
  items.sort((a, b) => b.at.getTime() - a.at.getTime())
  return { items: items.slice(0, SHOWN), truncated: items.length > SHOWN }
}
