/**
 * Bug Triage projects (project_type 'triage'): the shared words of the server, the web app and the tests. The web app keeps a copy of
 * these unions in web/src/features/triage/types.ts (it does not import server code); change both together.
 *
 * The statuses are the owner's one fixed workflow (2026-12-05): New, AI analysed, In review, Assigned, In progress, Fixed, Retesting,
 * Verified, Closed, with the side exits Reopened, Not a bug, Duplicate and Needs info. machine.ts holds the allowed moves.
 */
export const PROJECT_TYPES = ["testing", "triage"] as const;
export type ProjectType = (typeof PROJECT_TYPES)[number];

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
/** No more work on these; they leave the tiles and the open lists. */
export const DONE_STATUSES: readonly BugStatus[] = ["verified", "closed", "not_a_bug", "duplicate"];

/** The reference people see for a bug: BUG-<number>, numbered per project from 1. */
export const bugRef = (n: number) => `BUG-${n}`;

export interface Person {
    id: string;
    name: string;
}

export const SEVERITIES = ["critical", "high", "medium", "low"] as const;
export type Severity = (typeof SEVERITIES)[number];
export const PRIORITIES = ["P0", "P1", "P2", "P3"] as const;
export type Priority = (typeof PRIORITIES)[number];
/** A critical bug (tiles, the Critical tab, the critical notice); store.ts CRITICAL_SQL says the same in SQL. */
export const isCritical = (b: { severity?: unknown; priority?: unknown }): boolean => b.severity === "critical" || b.priority === "P0";
/** C4T's bug types plus OTHER, lower-case. */
export const CATEGORIES = ["crash", "app_freeze", "functional", "ui", "ux", "security", "performance", "other"] as const;
export type Category = (typeof CATEGORIES)[number];

export const BUG_SOURCES = ["import", "manual"] as const;
export type BugSource = (typeof BUG_SOURCES)[number];

/** The nine Triage options of the setup panel, in its order. Final approval and closure stay human whatever their switch. */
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
/** A project whose triage_settings is NULL reads as this. */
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
