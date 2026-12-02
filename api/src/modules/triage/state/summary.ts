/**
 * What triage did in a project, in a few plain paragraphs: how the reports became issues, which were merged and why, what the AI
 * wrote for each, which issues it rated highest and why, and what is left. Read from the records triage already keeps; nothing is
 * stored, and no dates or references go in: it is a summary to read, not a log.
 */
import { TriageRunKind, TriageRunStatus, TriageSource } from '@prisma/client'
import { prisma } from '../../../lib/prisma.js'
import { NotFoundError } from '../../../lib/errors.js'
import { assessIssues } from '../priority/index.js'
import { projectAccess } from '../triage.service.js'
import { bugStates } from './index.js'

/** How many examples a paragraph names before "and N more". */
const EXAMPLES = 3

const words = (v: string) => v.charAt(0) + v.slice(1).toLowerCase()
const quoted = (title: string) => `“${title}”`
const sentence = (text: string) => (/[.!?]$/.test(text.trim()) ? text.trim() : `${text.trim()}.`)
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`

/** "A, B and C" with the rest counted, for a list of sentences or names. */
function named(items: string[], more: string): string {
  const shown = items.slice(0, EXAMPLES)
  const left = items.length - shown.length
  return left > 0 ? `${shown.join(' ')} ${more.replace('{n}', String(left))}` : shown.join(' ')
}

const URGENT_PRIORITY = new Set(['P0', 'P1'])
const URGENT_SEVERITY = new Set(['CRITICAL', 'HIGH'])
const PRIORITY_RANK: Record<string, number> = { P0: 0, P1: 1, P2: 2, P3: 3 }
const SEVERITY_RANK: Record<string, number> = { CRITICAL: 0, HIGH: 1, MEDIUM: 2, LOW: 3 }

export async function getSummary(
  user: Express.AuthenticatedUser,
  projectId: string,
): Promise<{ paragraphs: string[] }> {
  const access = await projectAccess(user, projectId)
  if (!access) throw new NotFoundError('Project')
  // What is pending or went wrong can name someone's AI key problem: the platform side only.
  const { platform } = access

  const issues = await prisma.triageIssue.findMany({
    where: {
      projectId,
      status: { not: 'MERGED' },
      reports: { some: { bug: { deletedAt: null } } },
    },
    select: { id: true, title: true, _count: { select: { reports: true } } },
  })
  if (issues.length === 0) return { paragraphs: ['Nothing has been triaged in this project yet.'] }
  const issueIds = issues.map((i) => i.id)

  const [reports, analysed, merges, proposals, assessed] = await Promise.all([
    prisma.triageIssueReport.count({
      where: { issueId: { in: issueIds }, bug: { deletedAt: null } },
    }),
    prisma.triageRun.findMany({
      where: {
        issueId: { in: issueIds },
        kind: TriageRunKind.ANALYSE,
        status: TriageRunStatus.DONE,
      },
      distinct: ['issueId'],
      select: { issueId: true },
    }),
    // Reports the system put into another report's issue, and still there.
    prisma.triageDecision.findMany({
      where: {
        projectId,
        source: TriageSource.SYSTEM,
        action: 'LINK_REPORT',
        issueId: { in: issueIds },
        bug: { deletedAt: null },
      },
      orderBy: { createdAt: 'asc' },
      select: {
        issueId: true,
        note: true,
        issue: { select: { title: true } },
        bug: { select: { title: true, triageMembership: { select: { issueId: true } } } },
      },
    }),
    prisma.triageMatch.findMany({
      where: {
        projectId,
        state: 'PROPOSED',
        bug: { deletedAt: null },
        candidateBug: { deletedAt: null },
      },
      orderBy: { confidence: 'desc' },
      select: {
        kind: true,
        bug: { select: { title: true, triageMembership: { select: { issueId: true } } } },
        candidateBug: { select: { title: true, triageMembership: { select: { issueId: true } } } },
      },
    }),
    assessIssues(projectId, issueIds),
  ])
  const analysedIds = new Set(analysed.map((a) => a.issueId))
  const done = issues.filter((i) => analysedIds.has(i.id))

  const paragraphs: string[] = []

  paragraphs.push(
    `I read ${plural(reports, 'report')} and organised them into ${plural(issues.length, 'issue')}.` +
      (done.length > 0
        ? ` For ${done.length === issues.length ? 'each issue' : `${done.length} of them`} I wrote a description with the likely cause, the impact and what to do next.`
        : ''),
  )

  const merged = merges
    .filter((m) => m.bug?.triageMembership?.issueId === m.issueId)
    .map(
      (m) =>
        `${quoted(m.bug!.title)} described the same problem as ${quoted(m.issue.title)}, so I merged them into one issue.` +
        (m.note ? ` ${sentence(m.note)}` : ''),
    )
  if (merged.length > 0) paragraphs.push(named(merged, 'I merged {n} more the same way.'))

  const urgent = done
    .flatMap((i) => {
      const a = assessed.assessments.get(i.id)
      return a &&
        (URGENT_PRIORITY.has(a.effective.priority) || URGENT_SEVERITY.has(a.effective.severity))
        ? [{ issue: i, ...a.effective }]
        : []
    })
    .sort(
      (x, y) =>
        (PRIORITY_RANK[x.priority] ?? 9) - (PRIORITY_RANK[y.priority] ?? 9) ||
        (SEVERITY_RANK[x.severity] ?? 9) - (SEVERITY_RANK[y.severity] ?? 9),
    )
  if (urgent.length > 0) {
    const why = new Map(
      (
        await Promise.all(
          urgent.slice(0, EXAMPLES).map((u) =>
            prisma.triageRecommendation.findFirst({
              where: { issueId: u.issue.id, kind: 'SEVERITY' },
              orderBy: { createdAt: 'desc' },
              select: { rationale: true },
            }),
          ),
        )
      ).map((r, i) => [urgent[i]!.issue.id, r?.rationale ?? null] as const),
    )
    const lines = urgent.map(
      (u) =>
        `${quoted(u.issue.title)} is ${words(u.severity)} severity with priority ${u.priority}` +
        (why.get(u.issue.id) ? `: ${sentence(why.get(u.issue.id)!)}` : '.'),
    )
    paragraphs.push(
      `I rated ${plural(urgent.length, 'issue')} higher than the rest, so they come first. ` +
        named(lines, 'There are {n} more.'),
    )
  }

  const last: string[] = []
  const issueOf = (b: { triageMembership: { issueId: string } | null }) =>
    b.triageMembership?.issueId
  const related = proposals
    .filter(
      (m) =>
        issueOf(m.bug) && issueOf(m.candidateBug) && issueOf(m.bug) !== issueOf(m.candidateBug),
    )
    .map(
      (m) =>
        `${quoted(m.bug.title)} ${m.kind === 'RELATED' ? 'may be related to' : 'looks like'} ${quoted(m.candidateBug.title)}, but I kept them as separate issues.`,
    )
  if (related.length > 0) last.push(named(related, '{n} other pairs were treated the same way.'))
  if (platform) {
    const states = await bugStates(projectId)
    const count = (s: string) => states.filter((b) => b.state === s).length
    const notes = [
      count('none') > 0 ? `${plural(count('none'), 'report')} not triaged yet` : null,
      count('changed') > 0
        ? `${plural(count('changed'), 'report')} changed since they were triaged`
        : null,
      count('failed') > 0 ? `${plural(count('failed'), 'analysis', 'analyses')} failed` : null,
      count('running') > 0 ? `${plural(count('running'), 'report')} being triaged now` : null,
    ].filter(Boolean)
    if (notes.length > 0) last.push(`Still to do: ${notes.join(', ')}.`)
  }
  if (last.length > 0) paragraphs.push(last.join(' '))

  return { paragraphs }
}
