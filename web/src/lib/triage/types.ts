/**
 * Bug triage types as the web app receives them (JSON: dates are strings).
 * Hand-copied from `api/src/modules/triage/triage.types.ts`; keep the two in step.
 * No runtime imports, so tests and client code can use this file.
 */

export const TRIAGE_ISSUE_STATUSES = [
  'NEW',
  'NEEDS_INFO',
  'CONFIRMED',
  'IN_PROGRESS',
  'FIXED',
  'RETESTING',
  'VERIFIED',
  'REOPENED',
  'NOT_A_BUG',
  'MERGED',
] as const
export type TriageIssueStatus = (typeof TRIAGE_ISSUE_STATUSES)[number]

export const TRIAGE_PRIORITIES = ['P0', 'P1', 'P2', 'P3'] as const
export type TriagePriority = (typeof TRIAGE_PRIORITIES)[number]

export const BUG_SEVERITIES = ['CRITICAL', 'HIGH', 'MEDIUM', 'LOW'] as const
export type BugSeverity = (typeof BUG_SEVERITIES)[number]
export const BUG_TYPES = [
  'CRASH',
  'APP_FREEZE',
  'FUNCTIONAL',
  'UI',
  'UX',
  'SECURITY',
  'PERFORMANCE',
] as const
export type BugType = (typeof BUG_TYPES)[number]

export type BugStatus = string
export type TriageSource = 'SYSTEM' | 'AI' | 'HUMAN'
export type TriageReviewState = 'PROPOSED' | 'ACCEPTED' | 'REJECTED' | 'SUPERSEDED'
export type TriageMatchKind = 'EXACT_DUPLICATE' | 'LIKELY_DUPLICATE' | 'RELATED' | 'INDEPENDENT'
export type TriageRecommendationKind =
  | 'SUMMARY'
  | 'CLASSIFICATION'
  | 'ROOT_CAUSE'
  | 'IMPACT'
  | 'SEVERITY'
  | 'PRIORITY'
  | 'MISSING_INFO'
  | 'INVESTIGATION'
export type TriageRunKind = 'INGEST' | 'ANALYSE'
export type TriageRunStatus = 'QUEUED' | 'RUNNING' | 'DONE' | 'FAILED' | 'BLOCKED'
export type TriageRecurrenceKind = 'REOPENED' | 'RECURRED_AFTER_FIX'
export type TriageDecisionAction =
  | 'CREATE_ISSUE'
  | 'EDIT'
  | 'SET_SEVERITY'
  | 'SET_PRIORITY'
  | 'ACCEPT_RECOMMENDATION'
  | 'REJECT_RECOMMENDATION'
  | 'ACCEPT_MATCH'
  | 'REJECT_MATCH'
  | 'LINK_REPORT'
  | 'SEPARATE_REPORT'
  | 'MERGE_ISSUE'
  | 'ASSIGN'
  | 'CONFIRM'
  | 'MARK_FIXED'
  | 'SEND_RETEST'
  | 'VERIFY'
  | 'REOPEN'
  | 'NOT_A_BUG'
  | 'REQUEST_INFO'
  | 'EXTERNAL_ISSUE'

/** Open issues (fix order and groups cover these only). */
export const OPEN_STATUSES = [
  'NEW',
  'NEEDS_INFO',
  'CONFIRMED',
  'IN_PROGRESS',
  'REOPENED',
] as const satisfies readonly TriageIssueStatus[]

/** Human transitions, mirrored from the API (the server re-checks every move). */
export const ISSUE_TRANSITIONS: Record<TriageIssueStatus, readonly TriageIssueStatus[]> = {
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

/** Decision actions the API accepts in POST /v1/triage/issues/:id/decisions. */
export const DECISION_ACTIONS = [
  'EDIT',
  'SET_SEVERITY',
  'SET_PRIORITY',
  'ACCEPT_RECOMMENDATION',
  'REJECT_RECOMMENDATION',
  'ACCEPT_MATCH',
  'REJECT_MATCH',
  'LINK_REPORT',
  'SEPARATE_REPORT',
  'MERGE_ISSUE',
  'ASSIGN',
  'CONFIRM',
  'MARK_FIXED',
  'SEND_RETEST',
  'VERIFY',
  'REOPEN',
  'NOT_A_BUG',
  'REQUEST_INFO',
] as const
export type DecisionActionName = (typeof DECISION_ACTIONS)[number]

/** The status decisions a customer may make (owner decision 2026-11-28). */
export const CUSTOMER_DECISIONS = [
  'CONFIRM',
  'NOT_A_BUG',
  'MARK_FIXED',
  'SEND_RETEST',
  'REOPEN',
] as const satisfies readonly DecisionActionName[]

export type DecisionInput =
  | { action: 'EDIT'; title?: string; summary?: string | null; rootCause?: string | null }
  | { action: 'SET_SEVERITY'; severity: BugSeverity; note?: string }
  | { action: 'SET_PRIORITY'; priority: TriagePriority; note?: string }
  | {
      action: 'ACCEPT_RECOMMENDATION' | 'REJECT_RECOMMENDATION'
      recommendationId: string
      note?: string
    }
  | { action: 'ACCEPT_MATCH' | 'REJECT_MATCH'; matchId: string; note?: string }
  | { action: 'LINK_REPORT'; bugId: string; markDuplicate?: boolean }
  | { action: 'SEPARATE_REPORT'; bugId: string; note: string }
  | { action: 'MERGE_ISSUE'; intoIssueId: string; note?: string }
  | { action: 'ASSIGN'; assigneeId: string | null }
  | { action: 'CONFIRM' | 'MARK_FIXED' | 'SEND_RETEST' | 'VERIFY' | 'REOPEN'; note?: string }
  | { action: 'NOT_A_BUG'; note: string }
  | { action: 'REQUEST_INFO'; note: string; bugIds?: string[] }

// ─── Shared pieces ───────────────────────────────────────────────────────────

export interface PersonRef {
  id: string
  name: string
}

/** GET /v1/triage/assignees?projectId= (A4). Same shape as P3X's `Assignee`. */
export interface TriageAssignee {
  id: string
  name: string
  kind: 'manager' | 'customer' | 'you'
}

export interface EvidenceRef {
  type:
    | 'bug'
    | 'attachment'
    | 'comment'
    | 'testReport'
    | 'profile'
    | 'match'
    | 'issue'
    | 'decision'
    | 'testCase'
  id: string
  field?: string
  quote?: string
}

export type MissingInfoCode =
  'steps' | 'expected' | 'actual' | 'environment' | 'evidence' | 'reproducibility'

export interface MatchSignal {
  signal:
    | 'errorSignature'
    | 'endpoint'
    | 'stack'
    | 'url'
    | 'steps'
    | 'component'
    | 'semantic'
    | 'relationship'
    | 'testCase'
  detail: string
}

// ─── Rows ────────────────────────────────────────────────────────────────────

export interface IssueRow {
  id: string
  reference: string
  projectId: string
  title: string
  status: TriageIssueStatus
  severity: BugSeverity | null
  priority: TriagePriority | null
  assignee: PersonRef | null
  reportCount: number
  firstReportedAt: string
  lastReportedAt: string
  createdAt: string
  updatedAt: string
}

/** GET /v1/triage/issues rows. */
export interface IssueListRow extends IssueRow {
  areas: string[]
  /** The testers' bug references, oldest first: the first started the issue. */
  bugRefs: string[]
  /** The type the testers gave their reports, or null. */
  category: BugType | null
  reporterCount: number
  duplicateCount: number
  recurrenceCount: number
  recommended: {
    severity: BugSeverity
    priority: TriagePriority
    score: number
    confidence: number
  }
  /** Set only when sort=fixOrder. */
  fixRank: number | null
}

export interface ReportProfile {
  bugId: string
  projectId: string
  version: number
  contentHash: string
  errorSignature: string | null
  urls: string[]
  endpoints: string[]
  stackFrames: string[]
  components: string[]
  environment: {
    browser: string | null
    browserVersion: string | null
    os: string | null
    osVersion: string | null
    device: string | null
    appVersion: string | null
    network: string | null
  }
  evidence: {
    fileId: string
    kind: 'image' | 'video' | 'log' | 'document' | 'other'
    mime: string
    sizeBytes: number
    name: string
  }[]
  missingInfo: MissingInfoCode[]
  /** Null for a reader without testcase.read. */
  testCaseId: string | null
  /** Null for a reader without testcase.read. */
  testReportId: string | null
}

export interface IssueReportView {
  bugId: string
  reference: string
  title: string
  status: BugStatus
  severity: BugSeverity
  createdAt: string
  reportedBy: PersonRef
  source: TriageSource
  matchId: string | null
  addedAt: string
  profile: ReportProfile | null
}

export interface RecommendationView {
  id: string
  kind: TriageRecommendationKind
  /** Shape depends on `kind` (SUMMARY: { text }, ROOT_CAUSE: { hypothesis, component? }, ...). */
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
  decidedAt: string | null
  createdAt: string
}

export interface MatchView {
  id: string
  bugId: string
  candidateBugId: string
  /** The testers' references of the two reports. */
  bugReference: string
  candidateReference: string
  kind: TriageMatchKind
  method: TriageSource
  confidence: number
  signals: MatchSignal[]
  explanation: string
  state: TriageReviewState
  decidedById: string | null
  decidedAt: string | null
  createdAt: string
}

export interface RunView {
  id: string
  projectId: string
  kind: TriageRunKind
  bugId: string | null
  issueId: string | null
  requestedById: string | null
  payerId: string | null
  status: TriageRunStatus
  message: string | null
  model: string | null
  promptVersion: string | null
  startedAt: string | null
  finishedAt: string | null
  createdAt: string
}

export interface DecisionView {
  id: string
  projectId: string
  issueId: string
  action: TriageDecisionAction
  source: TriageSource
  actorId: string | null
  actor: PersonRef | null
  /** Objects such as { severity: 'LOW' }, never bare strings. */
  fromValue: Record<string, unknown> | null
  toValue: Record<string, unknown> | null
  note: string | null
  bugId: string | null
  matchId: string | null
  recommendationId: string | null
  createdAt: string
}

export interface RecurrenceView {
  id: string
  projectId: string
  issueId: string
  bugId: string
  kind: TriageRecurrenceKind
  previousStatus: TriageIssueStatus
  createdAt: string
}

// ─── Phase 2 blocks ──────────────────────────────────────────────────────────

export interface Sourced<T> {
  value: T
  basis: string
  count: number
  sources: EvidenceRef[]
}

export interface ImpactView {
  functionality: Sourced<string>[]
  pages: Sourced<string>[]
  endpoints: Sourced<string>[]
  workflows: Sourced<string>[]
  environments: {
    reportedOn: Sourced<{ browser: string | null; os: string | null; device: string | null }>[]
    notYetReportedOn: string[]
  }
  roles: Sourced<string>[]
  /** Empty for a reader without testcase.read. */
  testCases: {
    id: string
    title: string
    feature: string | null
    relation: 'linked' | 'profile' | 'sameFeature' | 'sameScenario'
  }[]
  /** Empty for a reader without testcase.read. */
  executions: {
    id: string
    testCaseId: string
    result: string
    browsers: string | null
    devices: string | null
    reviewStatus: string
    createdAt: string
    linked: boolean
  }[]
  sharedCause: {
    fromIssueId: string
    toIssueId: string
    reason: 'match' | 'errorSignature' | 'stackTop' | 'acceptedComponent'
    detail: string
    matchId?: string
    likelySame: boolean
    other: { id: string; reference: string; title: string; status: TriageIssueStatus }
  }[]
}

export interface HistoryView {
  recurrences: { kind: TriageRecurrenceKind; count: number; lastAt: string | null }[]
  reopened: {
    at: string
    byId: string | null
    via: 'decision' | 'bugHistory' | 'recurrence'
    bugId: string | null
  }[]
  returnedAfterFix: {
    bugId: string
    fixedAt: string | null
    returnedAt: string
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
    at: string
  }[]
  areas: { area: string; issueCount: number; reopenedCount: number }[]
  environments: { dimension: 'browser' | 'os' | 'device'; value: string; otherIssueCount: number }[]
  priorDecisions: {
    decisionId: string
    issueId: string
    action: TriageDecisionAction
    note: string | null
    at: string
  }[]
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
  factors: PriorityFactor[]
  severityReasons: string[]
  /** The AI's classification, else the type most reporters gave. */
  category: BugType | null
  effective: { severity: BugSeverity; priority: TriagePriority; source: 'human' | 'engine' }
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

export type RequestInfoState = { askedAt: string; answered: boolean } | null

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

/** GET /v1/triage/issues/:id */
export interface IssueDetail {
  issue: IssueRow & {
    summary: string | null
    rootCause: string | null
    mergedIntoId: string | null
    createdById: string | null
  }
  reports: IssueReportView[]
  recommendations: { latest: RecommendationView[]; history: RecommendationView[] }
  matches: MatchView[]
  decisions: DecisionView[]
  recurrences: RecurrenceView[]
  runs: RunView[]
  externalIssues: ExternalIssueView[]
  can: { manage: boolean; platform: boolean }
  impact: ImpactView
  history: HistoryView
  assessment: PriorityAssessment
  plan: InvestigationPlan
  group: RootCauseGroup | null
  // Phase 4
  elsewhere: SeenElsewhere
  regression: RegressionView
  jira: TriageJiraBlock
}

// ─── Phase 4 (hand-copied from the API's triage.types.ts) ───────────────────

export interface ExternalIssueView {
  bugId: string
  provider: string
  key: string | null
  url: string | null
  status: string
  remoteStatus: string | null
  remoteCategory: 'new' | 'indeterminate' | 'done' | null
  remoteResolvedAt: string | null
  checkedAt: string | null
  checkError: string | null
}

export type CrossProjectSignal = 'errorSignature' | 'endpoint' | 'stackTop' | 'component'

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

export type TestCaseResult = 'NOT_TESTED' | 'PASS' | 'FAIL' | 'BLOCKED'
export type ExecutionReviewStatus = 'PENDING' | 'APPROVED' | 'REJECTED'

export interface RegressionView {
  rounds: {
    round: number
    sentAt: string
    sentById: string | null
    testCaseIds: string[]
    reports: { bugId: string; outcome: 'VERIFIED' | 'REOPENED' | 'PENDING'; at: string | null }[]
    executions: {
      testReportId: string
      testCaseId: string
      result: TestCaseResult
      at: string
      reviewStatus: ExecutionReviewStatus
    }[]
    outcome: 'VERIFIED' | 'REOPENED' | 'PENDING' | 'SUPERSEDED'
    failedExecutions: number
    unassignedCaseIds: string[]
  }[]
  suspectedRegressions: {
    testReportId: string
    testCaseId: string
    at: string
    reason: 'retestCase' | 'linkedCase'
  }[]
  repeatCatchers: { testCaseId: string; title: string; catches: number; lastAt: string }[]
}

export interface TriageJiraBlock {
  connected: boolean
  canExport: boolean
  keys: string[]
  hint: 'jiraDone' | 'jiraOpen' | null
}

export interface TriageJiraView {
  externalIssues: ExternalIssueView[]
  jira: TriageJiraBlock
}

/** GET /v1/triage/report?projectId=&from=&to= */
export interface TriageReport {
  window: { from: string; to: string }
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
  weekly: { weekStart: string; reports: number; issues: number; fixed: number }[]
}

export interface ProjectHistory {
  areas: { area: string; issueCount: number; reportCount: number; reopenedCount: number }[]
  environments: {
    dimension: 'browser' | 'os' | 'device'
    value: string
    issueCount: number
    reportCount: number
  }[]
  recurring: { issueId: string; reference: string; count: number; lastAt: string }[]
  windowDays: number
}

/** GET /v1/triage/issues sort fields the UI offers (A3 adds firstReportedAt). */
export const ISSUE_SORTS = ['fixOrder', 'lastReportedAt', 'firstReportedAt'] as const
export type IssueSort = (typeof ISSUE_SORTS)[number]

// ─── Triage on request (GET /v1/triage/state) ────────────────────────────────

export interface BugTriageState {
  bugId: string
  issueId: string | null
  /** none: never triaged. changed: triaged, and the report was updated since. */
  state: 'none' | 'running' | 'failed' | 'changed' | 'done'
  /** While running: 1 to 3, and its words. */
  step: 1 | 2 | 3 | null
  stepLabel: string | null
  message: string | null
}

/** GET /v1/triage/ai-keys: the keys the reader may run triage on (never a key itself), and the one in use. */
export interface TriageAiKey {
  id: string
  label: string
  kind: 'personal' | 'organisational'
  model: string
  status: 'untested' | 'working' | 'failed'
}
export type TriageAiKeys =
  { ok: true; chosenId: string | null; keys: TriageAiKey[] } | { ok: false; message: string }

/** The AI triage insights of a project: counts of triaged bugs. */
export interface TriageSummaryView {
  triaged: number
  fixNow: number
  duplicates: number
  invalid: number
  deferred: number
  awaiting: number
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
    lastAnalysedAt: string | null
  }
  /** While triage runs: the reports of this Triage all and how many have finished. */
  progress: { done: number; total: number } | null
}
