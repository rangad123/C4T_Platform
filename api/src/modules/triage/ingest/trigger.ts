import type { Prisma } from '@prisma/client'
import { prisma } from '../../../lib/prisma.js'
import { normaliseReport } from './normalise.js'

type Db = Prisma.TransactionClient | typeof prisma

export const NO_MANAGER_REASON =
  'This project has no project manager, so AI analysis was not started.'

export type AnalysisRequester = { userId: string } | { userId: null; reason: string }

/**
 * Whose AI key pays for the automatic analysis of a new report (owner decision
 * 2026-11-28): the project's manager, the earliest active assignment first.
 * Whether that person has a usable key is AI Studio's answer, not ours.
 */
export async function analysisRequesterFor(
  projectId: string,
  db: Db = prisma,
): Promise<AnalysisRequester> {
  const row = await db.managerAssignment.findFirst({
    where: {
      projectId,
      manager: { status: 'ACTIVE', deletedAt: null, role: { in: ['ADMIN', 'SUB_ADMIN'] } },
    },
    orderBy: [{ assignedAt: 'asc' }, { id: 'asc' }],
    select: { managerId: true },
  })
  return row ? { userId: row.managerId } : { userId: null, reason: NO_MANAGER_REASON }
}

/**
 * The ingestion step of a new or changed report: refresh its profile and say
 * who an AI analysis would run as. Deterministic only; BT5's INGEST run calls
 * this before placing the report and scheduling ANALYSE.
 */
export async function ingestReport(bugId: string) {
  const facts = await normaliseReport(bugId)
  const requester = await analysisRequesterFor(facts.projectId)
  return { facts, requester }
}
