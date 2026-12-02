import { z } from 'zod'
import { BugSeverity, BugType, TriageIssueStatus, TriagePriority } from '@prisma/client'
import { paginationQuery } from '../../lib/pagination.js'

export { decisionInputSchema } from './triage.types.js'

/** fixOrder: open issues only, in recommended fix order (Phase 2). firstReportedAt: Phase 3 (A3). */
export const ISSUE_SORT_FIELDS = [
  'lastReportedAt',
  'priority',
  'severity',
  'createdAt',
  'fixOrder',
  'firstReportedAt',
] as const

const csvEnum = <T extends Record<string, string>>(e: T) =>
  z
    .string()
    .optional()
    .transform((v) =>
      v
        ? v
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean)
        : undefined,
    )
    .pipe(z.array(z.nativeEnum(e)).optional())

export const listIssuesQuery = paginationQuery.extend({
  projectId: z.string().cuid(),
  status: csvEnum(TriageIssueStatus),
  /** Effective value: the person's, else the engine's recommendation (Phase 3, A2). */
  severity: z.nativeEnum(BugSeverity).optional(),
  /** Effective value, as severity; a comma list (the "Critical or high" tile sends P0,P1). */
  priority: csvEnum(TriagePriority),
  /** The type the testers gave their reports. */
  category: z.nativeEnum(BugType).optional(),
  q: z.string().trim().max(200).optional(),
  sort: z.enum(ISSUE_SORT_FIELDS).optional(),
})
export type ListIssuesQuery = z.infer<typeof listIssuesQuery>

export const insightsQuery = z.object({ projectId: z.string().cuid() })
export type InsightsQuery = z.infer<typeof insightsQuery>

export const assigneesQuery = z.object({ projectId: z.string().cuid() })
export type AssigneesQuery = z.infer<typeof assigneesQuery>

/** GET /triage/report (Phase 4). The window rules (default 90 days, at most 366) are the service's. */
export const reportQuery = z.object({
  projectId: z.string().cuid(),
  from: z.coerce.date().optional(),
  to: z.coerce.date().optional(),
})
export type ReportQuery = z.infer<typeof reportQuery>

export const stateQuery = z.object({ projectId: z.string().cuid() })
export type StateQuery = z.infer<typeof stateQuery>
export const startBody = z
  .object({
    projectId: z.string().cuid(),
    keyId: z.string().min(1).max(64).optional(),
    fresh: z.boolean().optional(),
  })
  .strict()

export const aiKeyBody = z
  .object({ projectId: z.string().cuid(), keyId: z.string().min(1).max(64) })
  .strict()

export const idParam = z.object({ id: z.string().cuid() })
export const bugIdParam = z.object({ bugId: z.string().cuid() })
export const analyseBody = z.object({}).strict().default({})
