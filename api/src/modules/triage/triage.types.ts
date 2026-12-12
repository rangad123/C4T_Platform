import { z } from 'zod'
import {
  BugSeverity,
  BugStatus,
  BugType,
  type ExecutionReviewStatus,
  type TestCaseResult,
  TriageDecisionAction,
  TriageIssueStatus,
  TriageMatchKind,
  TriagePriority,
  type TriageRecommendationKind,
  type TriageRecurrenceKind,
  TriageSource,
} from '@prisma/client'
import type {
  Prisma,
  TriageDecision,
  TriageRecurrence,
  TriageRun,
  TriageReviewState,
} from '@prisma/client'

/**
 * Shared triage types: one file, one owner (BT1). Every lane imports from
 * here; nobody redefines these. Prisma enums are re-exported, not copied.
 * See docs/bug-triage/COORDINATION.md §4.
 */

export {
  TriageIssueStatus,
  TriagePriority,
  TriageSource,
  TriageMatchKind,
  TriageReviewState,
  TriageRecommendationKind,
  TriageRunKind,
  TriageRunStatus,
  TriageDecisionAction,
  TriageRecurrenceKind,
} from '@prisma/client'

export type Tx = Prisma.TransactionClient

// ─── Evidence ────────────────────────────────────────────────────────────────

export const evidenceRefSchema = z.object({
  /** Phase 2 adds issue | decision | testCase (they must point at ids in input.history / input.testCases). */
  type: z.enum([
    'bug',
    'attachment',
    'comment',
    'testReport',
    'profile',
    'match',
    'issue',
    'decision',
    'testCase',
  ]),
  id: z.string().min(1),
  /** e.g. 'stepsToReproduce', 'actualResult' for a bug ref. */
  field: z.string().max(60).optional(),
  /** Verbatim text from that row; BT3 drops a ref whose quote is not in the input. */
  quote: z.string().max(300).optional(),
})
export type EvidenceRef = z.infer<typeof evidenceRefSchema>

/** A ref that must carry a verbatim quote (IMPACT v2 roles and flags). */
export const quotedRefSchema = evidenceRefSchema.extend({ quote: z.string().min(1).max(300) })

export const IMPACT_FLAGS = ['DATA_LOSS', 'SECURITY', 'BLOCKS_WORKFLOW', 'WORKAROUND'] as const
export type ImpactFlag = (typeof IMPACT_FLAGS)[number]

// ─── Ingestion (BT2) ─────────────────────────────────────────────────────────

/** The raw rows a report is normalised from. Only real Bug / test report data. */
export const bugForTriageSchema = z.object({
  id: z.string(),
  projectId: z.string(),
  reference: z.string(),
  title: z.string(),
  description: z.string(),
  preCondition: z.string().nullable(),
  stepsToReproduce: z.string(),
  expectedResult: z.string().nullable(),
  actualResult: z.string().nullable(),
  severity: z.nativeEnum(BugSeverity),
  status: z.nativeEnum(BugStatus),
  reproducibility: z.string(),
  occurrence: z.number().int().nullable(),
  outOf: z.number().int().nullable(),
  type: z.nativeEnum(BugType).nullable(),
  featureName: z.string().nullable(),
  videoUrl: z.string().nullable(),
  deviceModel: z.string().nullable(),
  osName: z.string().nullable(),
  osVersion: z.string().nullable(),
  browser: z.string().nullable(),
  appVersion: z.string().nullable(),
  networkType: z.string().nullable(),
  duplicateOfId: z.string().nullable(),
  createdAt: z.coerce.date(),
  attachments: z.array(
    z.object({
      fileId: z.string(),
      mime: z.string(),
      sizeBytes: z.number().int(),
      name: z.string(),
      caption: z.string().nullable(),
    }),
  ),
  testReports: z.array(
    z.object({
      id: z.string(),
      testCaseId: z.string(),
      result: z.string(),
      notes: z.string().nullable(),
      devices: z.string().nullable(),
      browsers: z.string().nullable(),
    }),
  ),
})
export type BugForTriage = z.infer<typeof bugForTriageSchema>

export const MISSING_INFO_CODES = [
  'steps',
  'expected',
  'actual',
  'environment',
  'evidence',
  'reproducibility',
] as const
export type MissingInfoCode = (typeof MISSING_INFO_CODES)[number]

export const evidenceItemSchema = z.object({
  fileId: z.string(),
  kind: z.enum(['image', 'video', 'log', 'document', 'other']),
  mime: z.string(),
  sizeBytes: z.number().int(),
  name: z.string(),
})

export const environmentSchema = z.object({
  browser: z.string().nullable(),
  browserVersion: z.string().nullable(),
  os: z.string().nullable(),
  osVersion: z.string().nullable(),
  device: z.string().nullable(),
  appVersion: z.string().nullable(),
  network: z.string().nullable(),
})

/** The normalised view of one report (what TriageReportProfile stores, plus keys BT4 compares). */
export const reportFactsSchema = z.object({
  bugId: z.string(),
  projectId: z.string(),
  createdAt: z.coerce.date(),
  version: z.number().int(),
  contentHash: z.string(),
  errorSignature: z.string().nullable(),
  urls: z.array(z.string()),
  endpoints: z.array(z.string()),
  stackFrames: z.array(z.string()),
  components: z.array(z.string()),
  /** Normalised steps text (for url+steps equality); null when the report has no usable steps. */
  stepsKey: z.string().nullable(),
  environment: environmentSchema,
  evidence: z.array(evidenceItemSchema),
  videoUrl: z.string().nullable(),
  missingInfo: z.array(z.enum(MISSING_INFO_CODES)),
  testCaseId: z.string().nullable(),
  testReportId: z.string().nullable(),
  /** Bug.duplicateOfId as the reporter / triager already set it. */
  duplicateOfId: z.string().nullable(),
})
export type ReportFacts = z.infer<typeof reportFactsSchema>

// ─── Analysis input (BT2 builds, BT3 consumes) ───────────────────────────────

/** Every item carries the id an EvidenceRef points at. Text is capped by the builder. */
export const analysisInputSchema = z.object({
  projectId: z.string(),
  issueId: z.string().nullable(),
  reports: z.array(
    z.object({
      bugId: z.string(),
      reference: z.string(),
      createdAt: z.coerce.date(),
      severity: z.nativeEnum(BugSeverity),
      status: z.nativeEnum(BugStatus),
      title: z.string(),
      description: z.string(),
      preCondition: z.string().nullable(),
      stepsToReproduce: z.string(),
      expectedResult: z.string().nullable(),
      actualResult: z.string().nullable(),
      featureName: z.string().nullable(),
      profile: reportFactsSchema.nullable(),
    }),
  ),
  attachments: z.array(
    z.object({
      id: z.string(),
      bugId: z.string(),
      kind: z.string(),
      mime: z.string(),
      name: z.string(),
    }),
  ),
  comments: z.array(z.object({ id: z.string(), bugId: z.string(), body: z.string() })),
  testReports: z.array(
    z.object({
      id: z.string(),
      bugId: z.string(),
      testCaseId: z.string(),
      result: z.string(),
      notes: z.string().nullable(),
    }),
  ),
  matches: z.array(
    z.object({
      id: z.string(),
      bugId: z.string(),
      candidateBugId: z.string(),
      kind: z.nativeEnum(TriageMatchKind),
      confidence: z.number().int(),
      explanation: z.string(),
    }),
  ),
  /** Phase 2 (P2B historyContextFor): this project's human decisions as context. Optional so v1 inputs parse. */
  history: z
    .object({
      issues: z
        .array(
          z.object({
            id: z.string(),
            reference: z.string(),
            title: z.string(),
            status: z.nativeEnum(TriageIssueStatus),
            rootCause: z.string().nullable(),
            component: z.string().nullable(),
            severity: z.nativeEnum(BugSeverity).nullable(),
            priority: z.nativeEnum(TriagePriority).nullable(),
          }),
        )
        .max(10),
      decisions: z
        .array(
          z.object({
            id: z.string(),
            issueId: z.string(),
            action: z.nativeEnum(TriageDecisionAction),
            note: z.string().nullable(),
            toValue: z.unknown().nullable(),
            createdAt: z.coerce.date(),
          }),
        )
        .max(10),
    })
    .optional(),
  /** Phase 2 (P2A): directly related test cases. */
  testCases: z
    .array(z.object({ id: z.string(), title: z.string(), feature: z.string().nullable() }))
    .max(20)
    .optional(),
})
export type AnalysisInput = z.infer<typeof analysisInputSchema>

// ─── Recommendations (BT3 writes, BT1 decides) ───────────────────────────────

export const recommendationValueSchemas = {
  SUMMARY: z.object({ text: z.string().min(1).max(4000) }),
  CLASSIFICATION: z.object({
    category: z.union([z.nativeEnum(BugType), z.literal('OTHER')]),
    area: z.string().max(200).optional(),
  }),
  ROOT_CAUSE: z.object({
    hypothesis: z.string().min(1).max(4000),
    component: z.string().max(200).optional(),
  }),
  /** v2 adds optional roles and flags, each tied to a verbatim quote; v1 rows still parse. */
  IMPACT: z.object({
    text: z.string().min(1).max(4000),
    areas: z.array(z.string().max(200)),
    roles: z
      .array(z.object({ role: z.string().min(1).max(100), evidence: quotedRefSchema }))
      .max(10)
      .optional(),
    flags: z
      .array(z.object({ flag: z.enum(IMPACT_FLAGS), evidence: quotedRefSchema }))
      .max(4)
      .optional(),
  }),
  SEVERITY: z.object({ severity: z.nativeEnum(BugSeverity) }),
  PRIORITY: z.object({
    priority: z.nativeEnum(TriagePriority),
    factors: z.array(z.string().max(300)),
  }),
  MISSING_INFO: z.object({ items: z.array(z.string().max(300)) }),
  INVESTIGATION: z.object({ steps: z.array(z.string().max(500)) }),
} satisfies Record<TriageRecommendationKind, z.ZodTypeAny>

export type RecommendationValue<K extends TriageRecommendationKind = TriageRecommendationKind> =
  z.infer<(typeof recommendationValueSchemas)[K]>

function recommendationItem<T extends z.ZodTypeAny>(value: T) {
  return z.object({
    value,
    rationale: z.string().min(1).max(4000),
    evidence: z.array(evidenceRefSchema).min(1),
    confidence: z.number().int().min(0).max(100),
  })
}

/** At most one entry per kind; a kind the model has nothing for is left out. */
export const analysisOutputSchema = z.object({
  SUMMARY: recommendationItem(recommendationValueSchemas.SUMMARY).optional(),
  CLASSIFICATION: recommendationItem(recommendationValueSchemas.CLASSIFICATION).optional(),
  ROOT_CAUSE: recommendationItem(recommendationValueSchemas.ROOT_CAUSE).optional(),
  IMPACT: recommendationItem(recommendationValueSchemas.IMPACT).optional(),
  SEVERITY: recommendationItem(recommendationValueSchemas.SEVERITY).optional(),
  PRIORITY: recommendationItem(recommendationValueSchemas.PRIORITY).optional(),
  MISSING_INFO: recommendationItem(recommendationValueSchemas.MISSING_INFO).optional(),
  INVESTIGATION: recommendationItem(recommendationValueSchemas.INVESTIGATION).optional(),
})
export type AnalysisOutput = z.infer<typeof analysisOutputSchema>

export const compareOutputSchema = z.object({
  verdicts: z.array(
    z.object({
      candidateBugId: z.string(),
      kind: z.nativeEnum(TriageMatchKind),
      confidence: z.number().int().min(0).max(100),
      explanation: z.string().min(1).max(2000),
      evidence: z.array(evidenceRefSchema).min(1),
    }),
  ),
})
export type CompareOutput = z.infer<typeof compareOutputSchema>

// ─── Matches (BT4) ───────────────────────────────────────────────────────────

export const MATCH_SIGNALS = [
  'errorSignature',
  'endpoint',
  'stack',
  'url',
  'steps',
  'component',
  'semantic',
  /** An existing Bug.duplicateOfId link between the two reports. */
  'relationship',
  /** Both reports came from the same test case. */
  'testCase',
] as const
export const matchSignalSchema = z.object({
  signal: z.enum(MATCH_SIGNALS),
  detail: z.string().max(500),
})
export type MatchSignal = z.infer<typeof matchSignalSchema>

/**
 * Stored oriented: TriageMatch.bugId = the newer report (createdAt, then id),
 * candidateBugId = the older one. One row per pair.
 */
export const matchVerdictSchema = z.object({
  candidateBugId: z.string(),
  kind: z.nativeEnum(TriageMatchKind),
  method: z.nativeEnum(TriageSource),
  confidence: z.number().int().min(0).max(100),
  signals: z.array(matchSignalSchema),
  explanation: z.string(),
})
export type MatchVerdict = z.infer<typeof matchVerdictSchema>

// ─── Decisions (HTTP body of POST /v1/triage/issues/:id/decisions) ───────────

const note = z.string().trim().max(2000).optional()
const requiredNote = z.string().trim().min(1, 'Say why, in a sentence.').max(2000)
const id = z.string().cuid()

export const decisionInputSchema = z.discriminatedUnion('action', [
  z.object({
    action: z.literal('EDIT'),
    title: z.string().trim().min(1).max(300).optional(),
    summary: z.string().trim().max(8000).nullable().optional(),
    rootCause: z.string().trim().max(8000).nullable().optional(),
  }),
  z.object({ action: z.literal('SET_SEVERITY'), severity: z.nativeEnum(BugSeverity), note }),
  z.object({ action: z.literal('SET_PRIORITY'), priority: z.nativeEnum(TriagePriority), note }),
  z.object({ action: z.literal('ACCEPT_RECOMMENDATION'), recommendationId: id, note }),
  z.object({ action: z.literal('REJECT_RECOMMENDATION'), recommendationId: id, note }),
  z.object({ action: z.literal('ACCEPT_MATCH'), matchId: id, note }),
  z.object({ action: z.literal('REJECT_MATCH'), matchId: id, note }),
  z.object({ action: z.literal('LINK_REPORT'), bugId: id, markDuplicate: z.boolean().optional() }),
  z.object({ action: z.literal('SEPARATE_REPORT'), bugId: id, note: requiredNote }),
  z.object({ action: z.literal('MERGE_ISSUE'), intoIssueId: id, note }),
  z.object({ action: z.literal('ASSIGN'), assigneeId: id.nullable() }),
  z.object({ action: z.literal('CONFIRM'), note }),
  z.object({ action: z.literal('MARK_FIXED'), note }),
  // Strict (Phase 4): the retest set is picked server side; a client-sent testCaseIds is a 422.
  z.object({ action: z.literal('SEND_RETEST'), note }).strict(),
  z.object({ action: z.literal('VERIFY'), note }),
  z.object({ action: z.literal('REOPEN'), note }),
  z.object({ action: z.literal('NOT_A_BUG'), note: requiredNote }),
  z.object({
    action: z.literal('REQUEST_INFO'),
    note: requiredNote,
    bugIds: z.array(id).min(1).max(100).optional(),
  }),
])
export type DecisionInput = z.infer<typeof decisionInputSchema>

/** What `recordSystemDecision` takes; `source`/`actorId` are filled in by the helper. */
export type TriageDecisionCreate = Omit<
  Prisma.TriageDecisionUncheckedCreateInput,
  'id' | 'createdAt'
>

// ─── Lifecycle ───────────────────────────────────────────────────────────────

/** Human transitions. SYSTEM moves (reopen on recurrence, verify aggregation) are BT5's. */
export const ISSUE_TRANSITIONS: Record<TriageIssueStatus, TriageIssueStatus[]> = {
  NEW: ['NEEDS_INFO', 'CONFIRMED', 'NOT_A_BUG', 'MERGED'],
  NEEDS_INFO: ['NEW', 'CONFIRMED', 'NOT_A_BUG', 'MERGED'],
  CONFIRMED: ['IN_PROGRESS', 'FIXED', 'NOT_A_BUG', 'MERGED'],
  IN_PROGRESS: ['FIXED', 'CONFIRMED'],
  FIXED: ['RETESTING', 'VERIFIED', 'REOPENED'],
  RETESTING: ['VERIFIED', 'REOPENED'],
  VERIFIED: ['REOPENED'],
  REOPENED: ['CONFIRMED', 'IN_PROGRESS', 'FIXED'],
  NOT_A_BUG: ['NEW', 'CONFIRMED'],
  MERGED: [],
}

export interface PropagationResult {
  moved: { bugId: string; from: BugStatus; to: BugStatus }[]
  /** Moves the bug matrix refused, or bugs already past the target. */
  skipped: { bugId: string; status: BugStatus; reason: string }[]
}

// ─── Read models (HTTP responses) ────────────────────────────────────────────

export interface PersonRef {
  id: string
  name: string
}

export interface IssueRow {
  id: string
  reference: string
  projectId: string
  title: string
  status: TriageIssueStatus
  severity: BugSeverity | null
  priority: TriagePriority | null
  assignee: PersonRef | null
  /** Live (not deleted) member reports. */
  reportCount: number
  firstReportedAt: Date
  lastReportedAt: Date
  createdAt: Date
  updatedAt: Date
}

/** GET /v1/triage/summary: the AI triage insights counts of a project. */
export interface TriageInsightsView {
  /** Triaged bugs (issues, with duplicates merged). */
  triaged: number
  /** Open, and Critical or P0. */
  fixNow: number
  /** Reports found to repeat another one: merged, or flagged and left for a person. */
  duplicates: number
  /** Marked not a bug, or open and nobody could reproduce it. */
  invalid: number
  /** Open, P3, and not urgent otherwise. */
  deferred: number
  /** Not yet given the final triage approval. */
  awaiting: number
}

/** GET /v1/triage/issues rows: IssueRow plus the Phase 2 list fields. */
export interface IssueListRow extends IssueRow {
  /** Feature names + profile components of the live members, distinct. */
  areas: string[]
  reporterCount: number
  /** The testers' bug references of the live members, oldest first: the first is the report that started the issue. */
  bugRefs: string[]
  /** The type the testers gave their reports (the most common one), or null when none did. */
  category: BugType | null
  /** reportCount - 1 */
  duplicateCount: number
  recurrenceCount: number
  recommended: PriorityAssessment['recommended'] & { confidence: number }
  /** Set only when sort=fixOrder. */
  fixRank: number | null
}

export interface IssueReportView {
  bugId: string
  reference: string
  title: string
  status: BugStatus
  severity: BugSeverity
  createdAt: Date
  reportedBy: PersonRef
  source: TriageSource
  matchId: string | null
  addedAt: Date
  profile: Omit<ReportFacts, 'stepsKey' | 'createdAt' | 'duplicateOfId' | 'videoUrl'> | null
}

export interface RecommendationView {
  id: string
  kind: TriageRecommendationKind
  value: unknown
  rationale: string
  evidence: EvidenceRef[]
  confidence: number
  source: TriageSource
  model: string | null
  promptVersion: string | null
  state: TriageReviewState
  runId: string
  bugId: string | null
  decidedById: string | null
  decidedAt: Date | null
  createdAt: Date
}

export interface MatchView {
  id: string
  bugId: string
  candidateBugId: string
  /** The testers' references of the two reports, so a page never has to say "another report". */
  bugReference: string
  candidateReference: string
  kind: TriageMatchKind
  method: TriageSource
  confidence: number
  signals: MatchSignal[]
  explanation: string
  state: TriageReviewState
  decidedById: string | null
  decidedAt: Date | null
  createdAt: Date
}

/** A run as the API shows it: no usage or cost fields, ever. */
export type RunView = Pick<
  TriageRun,
  | 'id'
  | 'projectId'
  | 'kind'
  | 'bugId'
  | 'issueId'
  | 'requestedById'
  | 'payerId'
  | 'status'
  | 'message'
  | 'model'
  | 'promptVersion'
  | 'startedAt'
  | 'finishedAt'
  | 'createdAt'
>

export interface IssueDetail {
  issue: IssueRow & {
    summary: string | null
    rootCause: string | null
    mergedIntoId: string | null
    createdById: string | null
  }
  reports: IssueReportView[]
  recommendations: {
    /** Newest PROPOSED or ACCEPTED row per kind. */
    latest: RecommendationView[]
    /** Every row, newest first. */
    history: RecommendationView[]
  }
  matches: MatchView[]
  decisions: (TriageDecision & { actor: PersonRef | null })[]
  recurrences: TriageRecurrence[]
  runs: RunView[]
  externalIssues: ExternalIssueView[]
  /** What this caller may do here (drives the UI; the server re-checks). */
  can: { manage: boolean; platform: boolean }
  // Phase 2 read model (computed when read, never stored).
  impact: ImpactView
  history: HistoryView
  assessment: PriorityAssessment
  plan: InvestigationPlan
  group: RootCauseGroup | null
  // Phase 4 read model (computed when read).
  /** P4X: the same defect in other projects (tier A named, same organisation; tier B anonymised, platform only). */
  elsewhere: SeenElsewhere
  /** P4R: fix-verification rounds, suspected regressions, repeat catchers. */
  regression: RegressionView
  /** P4J: the Jira state of this issue for this caller. */
  jira: TriageJiraBlock
}

/** The Phase 1 detail, before the Phase 2 and 4 blocks are added (input to buildPlan). */
export type IssueDetailCore = Omit<
  IssueDetail,
  'impact' | 'history' | 'assessment' | 'plan' | 'group' | 'elsewhere' | 'regression' | 'jira'
>

// ─── Phase 4 ─────────────────────────────────────────────────────────────────

/** One member report's external issue row (Jira). The remote fields come from the pull-only check. */
export interface ExternalIssueView {
  bugId: string
  provider: string
  key: string | null
  url: string | null
  status: string
  remoteStatus: string | null
  remoteCategory: 'new' | 'indeterminate' | 'done' | null
  remoteResolvedAt: Date | null
  checkedAt: Date | null
  checkError: string | null
}

export type CrossProjectSignal = 'errorSignature' | 'endpoint' | 'stackTop' | 'component'

/** P4X, §1. Tier A: same organisation, readers of both projects. Tier B: counts only, platform callers only, k-gated. */
export interface SeenElsewhere {
  sameOrganisation: {
    issueId: string
    reference: string
    title: string
    status: TriageIssueStatus
    projectId: string
    projectTitle: string
    signals: CrossProjectSignal[]
  }[]
  platformWide: null | {
    organisations: '3-9' | '10+'
    outcomes: null | {
      decided: '5-9' | '10+'
      notABugPercent: number
      medianDaysToFix: number | null
      commonPriority: TriagePriority | null
    }
  }
}

/** P4R, §3.2. Emptied of test-case data for a caller without testcase.read. */
export interface RegressionView {
  rounds: {
    round: number
    sentAt: Date
    sentById: string | null
    testCaseIds: string[]
    reports: { bugId: string; outcome: 'VERIFIED' | 'REOPENED' | 'PENDING'; at: Date | null }[]
    executions: {
      testReportId: string
      testCaseId: string
      result: TestCaseResult
      at: Date
      reviewStatus: ExecutionReviewStatus
    }[]
    outcome: 'VERIFIED' | 'REOPENED' | 'PENDING' | 'SUPERSEDED'
    failedExecutions: number
    unassignedCaseIds: string[]
  }[]
  suspectedRegressions: {
    testReportId: string
    testCaseId: string
    at: Date
    reason: 'retestCase' | 'linkedCase'
  }[]
  repeatCatchers: { testCaseId: string; title: string; catches: number; lastAt: Date }[]
}

/** P4J, §2.5. */
export interface TriageJiraBlock {
  connected: boolean
  canExport: boolean
  keys: string[]
  hint: 'jiraDone' | 'jiraOpen' | null
}

/** Answer of the P4J triage Jira routes (create, link, check). */
export interface TriageJiraView {
  externalIssues: ExternalIssueView[]
  jira: TriageJiraBlock
}

/** What SEND_RETEST stores in its decision's toValue (P4R picks the cases; the client never sends ids). */
export interface RetestToValue {
  status: 'RETESTING'
  retest: { testCaseIds: string[] }
}

/** GET /v1/triage/report?projectId=&from=&to= (P4X, §5). Read-only, nothing stored. */
export interface TriageReport {
  window: { from: Date; to: Date }
  intake: {
    reports: number
    issues: number
    autoAttached: number
    duplicateReports: number
    duplicateRate: number
  }
  byStatus: Record<TriageIssueStatus, number>
  byPriority: Record<TriagePriority, number>
  bySeverity: Record<BugSeverity, number>
  flow: {
    medianHoursToConfirm: number | null
    medianDaysToFix: number | null
    medianDaysToVerify: number | null
    reopenRate: number
    recurredAfterFix: number
  }
  decisions: {
    severityOverrides: number
    priorityOverrides: number
    notABug: number
    ai: { kind: TriageRecommendationKind; accepted: number; rejected: number; open: number }[]
  }
  retest: {
    rounds: number
    verified: number
    reopened: number
    pending: number
    failedExecutions: number
  }
  repeatCatchers: { testCaseId: string; title: string; catches: number }[]
  areas: ProjectHistory['areas']
  jira: { issuesInJira: number; doneInJira: number; doneInJiraOpenHere: number }
  weekly: { weekStart: Date; reports: number; issues: number; fixed: number }[]
}

export interface BugTriageView {
  bugId: string
  issue: IssueRow | null
  profile: IssueReportView['profile']
  matches: MatchView[]
}

// ─── Phase 2: impact, history, prioritisation, recommendations ───────────────

export interface Sourced<T> {
  value: T
  basis: string
  count: number
  sources: EvidenceRef[]
}

export interface SharedCauseEdge {
  fromIssueId: string
  toIssueId: string
  reason: 'match' | 'errorSignature' | 'stackTop' | 'acceptedComponent'
  detail: string
  matchId?: string
  /** A LIKELY_DUPLICATE match edge: "may be the same issue (consider merging)". Never forms a group. */
  likelySame: boolean
}

export interface ImpactView {
  functionality: Sourced<string>[]
  pages: Sourced<string>[]
  endpoints: Sourced<string>[]
  workflows: Sourced<string>[]
  environments: {
    reportedOn: Sourced<{ browser: string | null; os: string | null; device: string | null }>[]
    /** Build targets no report mentions (for retest), never "unaffected". */
    notYetReportedOn: string[]
  }
  roles: Sourced<string>[]
  testCases: {
    id: string
    title: string
    feature: string | null
    relation: 'linked' | 'profile' | 'sameFeature' | 'sameScenario'
  }[]
  executions: {
    id: string
    testCaseId: string
    result: TestCaseResult
    browsers: string | null
    devices: string | null
    reviewStatus: ExecutionReviewStatus
    createdAt: Date
    linked: boolean
  }[]
  sharedCause: (SharedCauseEdge & {
    other: { id: string; reference: string; title: string; status: TriageIssueStatus }
  })[]
}

export interface HistoryView {
  recurrences: { kind: TriageRecurrenceKind; count: number; lastAt: Date | null }[]
  reopened: {
    at: Date
    byId: string | null
    via: 'decision' | 'bugHistory' | 'recurrence'
    bugId: string | null
  }[]
  returnedAfterFix: {
    bugId: string
    fixedAt: Date | null
    returnedAt: Date
    daysToReturn: number | null
  }[]
  previouslyReported: {
    issueId: string
    reference: string
    status: TriageIssueStatus
    via: 'duplicateOf' | 'match'
    note: string | null
  }[]
  similarRootCauses: {
    issueId: string
    reference: string
    rootCause: string
    component: string | null
    acceptedById: string | null
    at: Date
  }[]
  areas: { area: string; issueCount: number; reopenedCount: number }[]
  environments: { dimension: 'browser' | 'os' | 'device'; value: string; otherIssueCount: number }[]
  priorDecisions: {
    decisionId: string
    issueId: string
    action: TriageDecisionAction
    note: string | null
    at: Date
  }[]
}

export interface ProjectHistory {
  areas: { area: string; issueCount: number; reportCount: number; reopenedCount: number }[]
  environments: {
    dimension: 'browser' | 'os' | 'device'
    value: string
    issueCount: number
    reportCount: number
  }[]
  recurring: { issueId: string; reference: string; count: number; lastAt: Date }[]
  windowDays: number
}

export type AnalysisHistory = NonNullable<AnalysisInput['history']>

/** Everything assessPriority may use (PHASE_2_DESIGN §3), all from rows. */
export interface PriorityFacts {
  issueId: string
  members: {
    bugId: string
    severity: BugSeverity
    type: BugType | null
    reproducibility: string
    occurrence: number | null
    outOf: number | null
    reportedById: string
    environment: { browser: string | null; os: string | null; device: string | null }
    missingInfo: MissingInfoCode[]
    hasAttachment: boolean
    hasVideo: boolean
  }[]
  executions: { fail: number; blocked: number; refs: EvidenceRef[] }
  recurrenceCount: number
  /** Latest non-REJECTED IMPACT row's flags. */
  aiFlags: {
    flag: ImpactFlag
    state: 'PROPOSED' | 'ACCEPTED'
    recommendationId: string
    evidence: EvidenceRef[]
  }[]
  /** Latest non-REJECTED AI SEVERITY row. */
  aiSeverity: {
    severity: BugSeverity
    confidence: number
    state: 'PROPOSED' | 'ACCEPTED'
    recommendationId: string
  } | null
  /** Latest non-REJECTED AI PRIORITY row. */
  aiPriority: {
    priority: TriagePriority
    confidence: number
    state: 'PROPOSED' | 'ACCEPTED'
  } | null
  /** Latest non-REJECTED AI CLASSIFICATION row. */
  aiCategory: {
    category: BugType | 'OTHER'
    confidence: number
    state: 'PROPOSED' | 'ACCEPTED'
  } | null
  /** Confidences of the non-rejected AI recommendations (for the confidence average). */
  aiConfidences: number[]
  human: {
    severity: BugSeverity | null
    priority: TriagePriority | null
    status: TriageIssueStatus
    confirmed: boolean
  }
}

export interface PriorityFactor {
  code: string
  sentence: string
  points: number
  source: 'report' | 'execution' | 'ai' | 'history'
  aiState?: 'PROPOSED' | 'ACCEPTED'
  evidence: EvidenceRef[]
}

export interface PriorityAssessment {
  recommended: { severity: BugSeverity; priority: TriagePriority; score: number }
  confidence: { value: number; reasons: string[]; confirmed: boolean }
  /** Points add up exactly to recommended.score. */
  factors: PriorityFactor[]
  severityReasons: string[]
  /** The AI's classification, else the type most reporters gave; null when neither exists. */
  category: BugType | null
  effective: { severity: BugSeverity; priority: TriagePriority; source: 'human' | 'engine' }
}

/** Input row of fixOrder. */
export interface FixOrderInput {
  issueId: string
  status: TriageIssueStatus
  firstReportedAt: Date
  assessment: PriorityAssessment
  groupKey: string | null
  groupSize: number
}

export interface FixOrderEntry {
  issueId: string
  rank: number
  priority: TriagePriority
  score: number
  groupKey: string | null
}

export interface RootCauseGroup {
  groupKey: string
  issueIds: string[]
  reasons: string[]
  bestPriority: TriagePriority
}

/** Input issue of groupByRootCause. */
export interface GroupInputIssue {
  id: string
  status: TriageIssueStatus
  priority: TriagePriority
}

export interface IssueAssessments {
  assessments: Map<string, PriorityAssessment>
  fixOrder: FixOrderEntry[]
  groups: RootCauseGroup[]
}

export interface InvestigationPlan {
  investigate: { text: string; source: 'ai' | 'data'; evidence: EvidenceRef[] }[]
  evidence: { ref: EvidenceRef; label: string }[]
  missing: { text: string; source: 'profile' | 'ai'; bugIds: string[] }[]
  requestInfo: RequestInfoState
  components: { name: string; source: 'human' | 'ai' | 'feature' | 'profile'; bugIds: string[] }[]
  retest: {
    testCaseIds: string[]
    steps: EvidenceRef[]
    environments: string[]
    issueIds: string[]
  }
  together: { issueId: string; reference: string; reason: string }[]
}

/** The last REQUEST_INFO decision; answered = a reporter added a non-internal comment since. */
export type RequestInfoState = { askedAt: Date; answered: boolean } | null

/** Per-member facts buildPlan needs that IssueDetailCore does not carry (metadata only, no bytes). */
export interface PlanBugFacts {
  bugId: string
  reference: string
  featureName: string | null
  videoUrl: string | null
  attachments: { id: string; name: string; mime: string; sizeBytes: number }[]
}

export interface PlanParts {
  detail: IssueDetailCore
  impact: ImpactView
  history: HistoryView
  assessment: PriorityAssessment
  group: RootCauseGroup | null
  requestInfo: RequestInfoState
  bugs: PlanBugFacts[]
  /** References of the other issues in `group` (same project). */
  groupRefs: { id: string; reference: string }[]
}

/** GET /v1/triage/insights?projectId= */
export interface TriageInsights {
  fixOrder: FixOrderEntry[]
  groups: RootCauseGroup[]
  history: ProjectHistory
  counts: {
    open: number
    reopened: number
    recurredAfterFix: number
    needsReview: number
    /** Phase 3 (A1). Live issues, status other than MERGED. */
    total: number
    /** Live member reports whose Bug.status is NEW (nobody has looked at them yet). */
    newReports: number
    /** Open issues whose effective priority is P0 or P1 (the full fix order, not the first 50). */
    urgent: number
    /** Live member reports minus live issues (status other than MERGED): the sum of duplicateCount. */
    duplicateReports: number
    /** Live issues in FIXED, RETESTING or VERIFIED. */
    fixed: number
  }
}

/** GET /v1/triage/assignees?projectId= (Phase 3, A4): the people ASSIGN accepts that the caller may see. No emails. */
export interface TriageAssignee {
  id: string
  name: string
  kind: 'manager' | 'customer' | 'you'
}

/** Open issues for fix order and groups. FIXED and RETESTING wait for verification. */
export const OPEN_STATUSES = [
  'NEW',
  'NEEDS_INFO',
  'CONFIRMED',
  'IN_PROGRESS',
  'REOPENED',
] as const satisfies readonly TriageIssueStatus[]
/** Issue states after a fix: a report coming back from here is a recurrence. */
export const FIXED_SIDE = [
  'FIXED',
  'RETESTING',
  'VERIFIED',
] as const satisfies readonly TriageIssueStatus[]
export const isFixedSide = (s: TriageIssueStatus): boolean =>
  (FIXED_SIDE as readonly TriageIssueStatus[]).includes(s)

// ─── Triage on request ───────────────────────────────────────────────────────

export interface BugTriageState {
  bugId: string
  issueId: string | null
  /** none: new. failed: in an issue, but its AI analysis failed. changed: triaged, then updated. */
  state: 'none' | 'running' | 'failed' | 'changed' | 'done'
  /** While running: 1 to 3, and its words. */
  step: 1 | 2 | 3 | null
  stepLabel: string | null
  /** Why its triage failed. */
  message: string | null
}

export interface TriageStateView {
  /** May this reader start triage here. */
  canRun: boolean
  bugs: BugTriageState[]
  summary: {
    reports: number
    issues: number
    possibleDuplicates: number
    analysed: number
    running: number
    failed: number
    changed: number
    notTriaged: number
    failureReason: string | null
    lastAnalysedAt: Date | null
  }
  /** While triage runs: the reports of this Triage all and how many have finished. Platform side only. */
  progress: { done: number; total: number } | null
}
