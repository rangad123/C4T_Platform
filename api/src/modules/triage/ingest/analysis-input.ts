import type { Prisma } from '@prisma/client'
import { prisma } from '../../../lib/prisma.js'
import { NotFoundError } from '../../../lib/errors.js'
import type { AnalysisInput } from '../triage.types.js'
import { evidenceKind, extractFacts } from './extract.js'
import { loadBugForTriage } from './normalise.js'
import { historyContextFor } from '../history/index.js'

type Db = Prisma.TransactionClient | typeof prisma

/** Caps that keep one analysis well under the AI route's 60k-character input. */
export const ANALYSIS_LIMITS = {
  reports: 20,
  text: 2000,
  comment: 1000,
  comments: 40,
  attachments: 60,
  testReports: 20,
  matches: 40,
  testCases: 20,
  totalChars: 50_000,
} as const

function cap(text: string, max: number): string {
  return text.length <= max ? text : text.slice(0, max - 1) + '…'
}
function capOrNull(text: string | null, max: number): string | null {
  return text == null ? null : cap(text, max)
}

/**
 * Everything the AI may read about one issue, from that issue's project only:
 * its live member reports with their normalised profiles, finished attachment
 * metadata (never file bytes), linked executions, non-internal comments and
 * the matches between members. Every item carries the id an EvidenceRef uses.
 * `compare`: for the duplicate comparison, which cites report rows only, so history and test cases are not read.
 */
export async function buildAnalysisInput(
  issueId: string,
  db: Db = prisma,
  o: { compare?: boolean } = {},
): Promise<AnalysisInput> {
  const issue = await db.triageIssue.findUnique({
    where: { id: issueId },
    select: { id: true, projectId: true },
  })
  if (!issue) throw new NotFoundError('Triage issue')
  const projectId = issue.projectId

  const members = await db.triageIssueReport.findMany({
    where: { issueId, projectId, bug: { projectId, deletedAt: null } },
    orderBy: [{ bug: { createdAt: 'asc' } }, { bugId: 'asc' }],
    select: { bugId: true },
  })
  // The first report plus the newest ones: the original and what came back since.
  let bugIds = members.map((m) => m.bugId)
  if (bugIds.length > ANALYSIS_LIMITS.reports) {
    bugIds = [bugIds[0]!, ...bugIds.slice(-(ANALYSIS_LIMITS.reports - 1))]
  }

  const loaded = await Promise.all(bugIds.map((id) => loadBugForTriage(id, db)))
  const reports = loaded.map((b) => ({
    bugId: b.id,
    reference: b.reference,
    createdAt: b.createdAt,
    severity: b.severity,
    status: b.status,
    title: cap(b.title, ANALYSIS_LIMITS.text),
    description: cap(b.description, ANALYSIS_LIMITS.text),
    preCondition: capOrNull(b.preCondition, ANALYSIS_LIMITS.text),
    stepsToReproduce: cap(b.stepsToReproduce, ANALYSIS_LIMITS.text),
    expectedResult: capOrNull(b.expectedResult, ANALYSIS_LIMITS.text),
    actualResult: capOrNull(b.actualResult, ANALYSIS_LIMITS.text),
    featureName: b.featureName,
    profile: extractFacts(b),
  }))

  const [attachments, comments, testReports, matches] = await Promise.all([
    db.bugAttachment.findMany({
      where: { bugId: { in: bugIds }, bug: { projectId }, file: { isComplete: true } },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      take: ANALYSIS_LIMITS.attachments,
      select: { id: true, bugId: true, file: { select: { mimeType: true, originalName: true } } },
    }),
    // Internal notes are hidden from customers and testers; they never reach the model either.
    db.bugComment.findMany({
      where: { bugId: { in: bugIds }, bug: { projectId }, isInternal: false },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: ANALYSIS_LIMITS.comments,
      select: { id: true, bugId: true, body: true },
    }),
    db.testReport.findMany({
      where: { linkedBugId: { in: bugIds }, linkedBug: { projectId } },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: ANALYSIS_LIMITS.testReports,
      select: { id: true, linkedBugId: true, testCaseId: true, result: true, notes: true },
    }),
    db.triageMatch.findMany({
      where: {
        projectId,
        state: { in: ['PROPOSED', 'ACCEPTED'] },
        OR: [{ bugId: { in: bugIds } }, { candidateBugId: { in: bugIds } }],
      },
      orderBy: [{ confidence: 'desc' }, { id: 'asc' }],
      take: ANALYSIS_LIMITS.matches,
      select: {
        id: true,
        bugId: true,
        candidateBugId: true,
        kind: true,
        confidence: true,
        explanation: true,
      },
    }),
  ])

  const input: AnalysisInput = {
    projectId,
    issueId,
    reports,
    attachments: attachments.map((a) => ({
      id: a.id,
      bugId: a.bugId,
      kind: evidenceKind(a.file.mimeType, a.file.originalName),
      mime: a.file.mimeType,
      name: a.file.originalName,
    })),
    comments: comments.map((c) => ({
      id: c.id,
      bugId: c.bugId,
      body: cap(c.body, ANALYSIS_LIMITS.comment),
    })),
    testReports: testReports.map((t) => ({
      id: t.id,
      bugId: t.linkedBugId!,
      testCaseId: t.testCaseId,
      result: t.result,
      notes: capOrNull(t.notes, ANALYSIS_LIMITS.text),
    })),
    matches: matches.map((m) => ({ ...m, explanation: cap(m.explanation, ANALYSIS_LIMITS.text) })),
    ...(o.compare
      ? {}
      : {
          history: await historyContextFor(issueId),
          // The cases these reports came from (linked execution or profile), live and in this project only.
          testCases: await db.testCase.findMany({
            where: {
              id: {
                in: [
                  ...new Set([
                    ...testReports.map((t) => t.testCaseId),
                    ...reports.flatMap((r) => r.profile?.testCaseId ?? []),
                  ]),
                ],
              },
              deletedAt: null,
              build: { projectId, deletedAt: null },
            },
            orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
            take: ANALYSIS_LIMITS.testCases,
            select: { id: true, title: true, feature: true },
          }),
        }),
  }
  return fitBudget(input)
}

/** Drop the newest reports (and what hangs off them) until the input fits; the first report always stays. */
function fitBudget(input: AnalysisInput): AnalysisInput {
  let out = input
  while (JSON.stringify(out).length > ANALYSIS_LIMITS.totalChars && out.reports.length > 1) {
    const dropped = out.reports[out.reports.length - 1]!.bugId
    const keep = <T extends { bugId: string }>(rows: T[]) => rows.filter((r) => r.bugId !== dropped)
    out = {
      ...out,
      reports: out.reports.slice(0, -1),
      attachments: keep(out.attachments),
      comments: keep(out.comments),
      testReports: keep(out.testReports),
      matches: out.matches.filter((m) => m.bugId !== dropped && m.candidateBugId !== dropped),
    }
  }
  return out
}
