import type { Prisma } from '@prisma/client'
import { prisma } from '../../../lib/prisma.js'
import { NotFoundError } from '../../../lib/errors.js'
import type { BugForTriage, ReportFacts } from '../triage.types.js'
import { extractFacts } from './extract.js'

type Db = Prisma.TransactionClient | typeof prisma

/** Exactly the bug columns and children extraction reads. The bug itself is never written. */
const BUG_FOR_TRIAGE = {
  id: true,
  projectId: true,
  reference: true,
  title: true,
  description: true,
  preCondition: true,
  stepsToReproduce: true,
  expectedResult: true,
  actualResult: true,
  severity: true,
  status: true,
  reproducibility: true,
  type: true,
  duplicateOfId: true,
  createdAt: true,
  occurrence: true,
  outOf: true,
  videoUrl: true,
  deviceModel: true,
  osName: true,
  osVersion: true,
  browser: true,
  appVersion: true,
  networkType: true,
  deletedAt: true,
  feature: { select: { name: true } },
  // An upload the client never confirmed is not evidence (FileObject.isComplete).
  attachments: {
    where: { file: { isComplete: true } },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    select: {
      fileId: true,
      caption: true,
      file: { select: { originalName: true, mimeType: true, sizeBytes: true } },
    },
  },
  // Newest first: extraction links the latest execution.
  testReports: {
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    select: {
      id: true,
      testCaseId: true,
      result: true,
      notes: true,
      devices: true,
      browsers: true,
    },
  },
} satisfies Prisma.BugSelect

export async function loadBugForTriage(bugId: string, db: Db = prisma): Promise<BugForTriage> {
  const bug = await db.bug.findUnique({ where: { id: bugId }, select: BUG_FOR_TRIAGE })
  if (!bug || bug.deletedAt) throw new NotFoundError('Bug')
  return forTriage(bug)
}

/** The same shape for many live reports in one read. */
export async function loadBugsForTriage(
  bugIds: string[],
  db: Db = prisma,
): Promise<BugForTriage[]> {
  const bugs = await db.bug.findMany({
    where: { id: { in: bugIds }, deletedAt: null },
    select: BUG_FOR_TRIAGE,
  })
  return bugs.map(forTriage)
}

function forTriage(bug: Prisma.BugGetPayload<{ select: typeof BUG_FOR_TRIAGE }>): BugForTriage {
  const { deletedAt: _deleted, feature, attachments, ...rest } = bug
  return {
    ...rest,
    featureName: feature?.name ?? null,
    attachments: attachments.map((a) => ({
      fileId: a.fileId,
      caption: a.caption,
      mime: a.file.mimeType,
      sizeBytes: a.file.sizeBytes,
      name: a.file.originalName,
    })),
  }
}

/**
 * Refresh one report's TriageReportProfile. Writes only when the normaliser
 * version or the content hash moved, so calling it again is cheap and safe.
 */
export async function normaliseReport(bugId: string, db: Db = prisma): Promise<ReportFacts> {
  const facts = extractFacts(await loadBugForTriage(bugId, db))
  const existing = await db.triageReportProfile.findUnique({
    where: { bugId },
    select: { version: true, contentHash: true },
  })
  if (existing?.version === facts.version && existing.contentHash === facts.contentHash) {
    return facts
  }
  const row = {
    projectId: facts.projectId,
    version: facts.version,
    contentHash: facts.contentHash,
    errorSignature: facts.errorSignature,
    urls: facts.urls,
    endpoints: facts.endpoints,
    stackFrames: facts.stackFrames,
    components: facts.components,
    environment: facts.environment as unknown as Prisma.InputJsonValue,
    evidence: facts.evidence as unknown as Prisma.InputJsonValue,
    missingInfo: facts.missingInfo,
    testCaseId: facts.testCaseId,
    testReportId: facts.testReportId,
  }
  await db.triageReportProfile.upsert({
    where: { bugId },
    create: { bugId, ...row },
    update: row,
  })
  return facts
}
