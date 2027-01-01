import { SEVERITY, type Tone } from "../../lib/labels.js";

/**
 * Bug Triage projects: the web copy of the server's shared words (src/platform/triage/types.ts; the web app never imports server
 * code, so change both together) and the response shapes of /api/projects/:id/triage.
 */
export const BUG_STATUSES = [
    "new",
    "ai_analysed",
    "in_review",
    "assigned",
    "in_progress",
    "fixed",
    "retesting",
    "verified",
    "closed",
    "reopened",
    "not_a_bug",
    "duplicate",
    "needs_info",
] as const;
export type BugStatus = (typeof BUG_STATUSES)[number];

export const SEVERITIES = ["critical", "high", "medium", "low"] as const;
export type Severity = (typeof SEVERITIES)[number];
export const PRIORITIES = ["P0", "P1", "P2", "P3"] as const;
export type Priority = (typeof PRIORITIES)[number];
export const CATEGORIES = ["crash", "app_freeze", "functional", "ui", "ux", "security", "performance", "other"] as const;
export type Category = (typeof CATEGORIES)[number];

export const BUG_SOURCES = ["import", "manual"] as const;
export type BugSource = (typeof BUG_SOURCES)[number];

export const TRIAGE_OPTIONS = [
    "description",
    "category",
    "duplicates",
    "severity",
    "priority",
    "assignment",
    "rootCause",
    "approval",
    "closure",
] as const;
export type TriageOption = (typeof TRIAGE_OPTIONS)[number];

export interface TriageSettings {
    sources: BugSource[];
    options: Record<TriageOption, boolean>;
}
export const DEFAULT_TRIAGE_SETTINGS: TriageSettings = {
    sources: ["import", "manual"],
    options: Object.fromEntries(TRIAGE_OPTIONS.map((o) => [o, true])) as Record<TriageOption, boolean>,
};

export const RECOMMENDATION_KINDS = [
    "summary",
    "classification",
    "severity",
    "priority",
    "root_cause",
    "impact",
    "missing_info",
    "investigation",
    "assignee",
] as const;
export type RecommendationKind = (typeof RECOMMENDATION_KINDS)[number];
export const REVIEW_STATES = ["proposed", "accepted", "rejected", "superseded"] as const;
export type ReviewState = (typeof REVIEW_STATES)[number];

export const MATCH_KINDS = ["exact", "likely", "related", "independent"] as const;
export type MatchKind = (typeof MATCH_KINDS)[number];

export const DECISION_ACTIONS = [
    "EDIT",
    "SET_CATEGORY",
    "SET_SEVERITY",
    "SET_PRIORITY",
    "ACCEPT_RECOMMENDATION",
    "REJECT_RECOMMENDATION",
    "ACCEPT_MATCH",
    "REJECT_MATCH",
    "APPROVE",
    "ASSIGN",
    "START",
    "MARK_FIXED",
    "SEND_RETEST",
    "VERIFY",
    "REOPEN",
    "CLOSE",
    "REQUEST_INFO",
    "RESUME",
    "NOT_A_BUG",
    "UNDO",
    "EXTERNAL_ISSUE",
] as const;
export type DecisionAction = (typeof DECISION_ACTIONS)[number];

export const RUN_STATUSES = ["running", "done", "failed", "blocked", "stopped"] as const;
export type RunStatus = (typeof RUN_STATUSES)[number];

/** People-facing words for the unions above. */
export const STATUS_WORDS: Record<BugStatus, string> = {
    new: "New",
    ai_analysed: "AI analysed",
    in_review: "In review",
    assigned: "Assigned",
    in_progress: "In progress",
    fixed: "Fixed",
    retesting: "Retesting",
    verified: "Verified",
    closed: "Closed",
    reopened: "Reopened",
    not_a_bug: "Not a bug",
    duplicate: "Duplicate",
    needs_info: "Needs info",
};
export const STATUS_TONE: Record<BugStatus, Tone | "brand"> = {
    new: "neutral",
    ai_analysed: "info",
    in_review: "warning",
    assigned: "brand",
    in_progress: "info",
    fixed: "success",
    retesting: "info",
    verified: "success",
    closed: "success",
    reopened: "warning",
    not_a_bug: "neutral",
    duplicate: "neutral",
    needs_info: "warning",
};
export const CATEGORY_WORDS: Record<Category, string> = {
    crash: "Crash",
    app_freeze: "App freeze",
    functional: "Functional",
    ui: "UI",
    ux: "UX",
    security: "Security",
    performance: "Performance",
    other: "Other",
};
/** The app's severity words (lib/labels.ts). */
export const SEVERITY_WORDS = Object.fromEntries(SEVERITIES.map((s) => [s, SEVERITY[s].label])) as Record<Severity, string>;
export const SOURCE_WORDS: Record<BugSource, { title: string; hint: string }> = {
    import: { title: "Import file", hint: "Upload bug data (CSV, XLSX)" },
    manual: { title: "Manual entry", hint: "Create and add bug reports manually" },
};
export const OPTION_WORDS: Record<TriageOption, string> = {
    description: "Bug description analysis",
    category: "Bug categorisation",
    duplicates: "Duplicate detection (with review)",
    severity: "Severity recommendation",
    priority: "Priority recommendation",
    assignment: "Developer assignment",
    rootCause: "Root cause analysis (assist only)",
    approval: "Final triage approval (human decision)",
    closure: "Bug closure (human verification)",
};

/** "all" is the Bugs list (values as filed), "triaged" the bugs the AI analysed (current values); the rest show current values. */
export type TriageTab = "all" | "triaged" | "needsReview" | "duplicates" | "critical" | "high" | "medium" | "defer";
export const IMPORT_FIELDS = [
    "externalRef",
    "title",
    "description",
    "steps",
    "expected",
    "actual",
    "environment",
    "area",
    "reporter",
    "severity",
    "priority",
    "category",
] as const;
export type ImportField = (typeof IMPORT_FIELDS)[number];

export interface Person {
    id: string;
    name: string;
}
export interface Run {
    id: string;
    status: RunStatus;
    total: number;
    done: number;
    failed: number;
    message: string | null;
    startedAt: string;
    finishedAt: string | null;
    startedBy: Person | null;
    model: string | null;
    /** Left out for people who may not see AI usage (auth/cost-hiding.ts). */
    inputTokens?: number;
    outputTokens?: number;
    /** While the run is going: the bugs being worked on, each with its step, and the last problem. Null otherwise. */
    live: { working: { ref: string; title: string; step: "comparing" | "analysing" }[]; problem: string | null } | null;
}
export interface TriageSummary {
    tiles: { total: number; critical: number; high: number; medium: number; low: number; duplicates: number; awaitingApproval: number };
    insights: { fixNow: number; duplicates: number; invalid: number; deferred: number; awaiting: number };
    tabs: Record<Exclude<TriageTab, "high" | "medium">, number>;
    newOrChanged: number;
    /** Bugs not verified, closed, not a bug or a duplicate: what "Re-analyse all bugs" analyses. */
    openBugs: number;
    lastAnalysisAt: string | null;
    run: Run | null;
    settings: TriageSettings;
    can: { write: boolean; approve: boolean; run: boolean; export: boolean };
}
export interface BugRow {
    id: string;
    ref: string;
    number: number;
    externalRef: string | null;
    source: BugSource;
    title: string;
    category: Category | null;
    severity: Severity | null;
    priority: Priority | null;
    status: BugStatus;
    assignee: Person | null;
    aiConfidence: number | null;
    duplicateOf: { id: string; ref: string } | null;
    changed: boolean;
    analysed: boolean;
    createdAt: string;
    updatedAt: string;
}
export interface Rec {
    id: string;
    kind: RecommendationKind;
    value: Record<string, unknown>;
    rationale: string | null;
    evidence: { type: string; id: string; field: string; quote: string }[];
    confidence: number | null;
    state: ReviewState;
    model: string | null;
    promptVersion: string | null;
    createdAt: string;
}
export interface Match {
    id: string;
    candidate: { id: string; ref: string; title: string; status: BugStatus };
    kind: MatchKind;
    method: "system" | "ai";
    confidence: number | null;
    explanation: string | null;
    signals: string[];
    state: ReviewState;
}
export interface Decision {
    id: string;
    action: DecisionAction;
    fromValue: string | null;
    toValue: string | null;
    note: string | null;
    actor: Person | null;
    createdAt: string;
}
export interface RetestRound {
    round: number;
    retester: Person | null;
    sentBy: Person | null;
    sentAt: string;
    result: "verified" | "reopened" | null;
    resultAt: string | null;
    note: string | null;
}
export type HistorySignalKind = "reopened" | "recurred" | "hot_area" | "repeated_environment" | "similar_root_cause";
export interface BugDetail extends BugRow {
    /** The values a triage run wrote that no person has set or accepted since. */
    runSet: { severity: boolean; priority: boolean; category: boolean; rootCause: boolean };
    description: string | null;
    steps: string | null;
    expected: string | null;
    actual: string | null;
    environment: string | null;
    area: string | null;
    reporter: string | null;
    rootCause: string | null;
    retester: Person | null;
    jira: { key: string; url: string | null; status: string | null; checkedAt: string | null; error: string | null } | null;
    recommendations: Rec[];
    matches: Match[];
    decisions: Decision[];
    retestRounds: RetestRound[];
    history: { signals: { kind: HistorySignalKind; text: string; refs: { id: string; ref: string }[] }[] };
    seenElsewhere: { projectId: string; projectName: string; bugId: string; ref: string; title: string; status: BugStatus }[];
    plan: { missingInfo: string[]; nextSteps: string[] };
    suggestedAssignee: (Person & { reason: string }) | null;
    allowedActions: DecisionAction[];
    /** The fields Approve still needs, from the server. */
    approveMissing: Array<"severity" | "priority" | "assignee">;
    settings: TriageSettings;
}

/** The text a person types for a bug (POST and PATCH /bugs). */
export interface BugInput {
    title: string;
    description?: string;
    steps?: string;
    expected?: string;
    actual?: string;
    environment?: string;
    area?: string;
    reporter?: string;
    severity?: Severity;
    priority?: Priority;
    category?: Category;
}
export interface DecisionInput {
    action: DecisionAction;
    note?: string;
    value?: string;
    recommendationId?: string;
    matchId?: string;
    assigneeId?: string;
    retesterId?: string;
}
export interface ImportPreview {
    headers: string[];
    mapping: Record<ImportField, number | null>;
    sample: Record<ImportField, string>[];
    total: number;
    problems: string[];
}
export interface ImportResult {
    added: number;
    updated: number;
    skipped: number;
    problems: string[];
}
