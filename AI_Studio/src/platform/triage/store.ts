/**
 * Bug Triage projects: the bugs, the AI's recommendations and duplicate matches, every decision people make, the AI runs and the
 * in-app notifications (migration slot 80). Portable SQL on the async `Sql` (POSTGRES_S3_MIGRATION.md §3.2).
 */
import { createHash, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { redactText } from "../../shared/redact-text.js";
import type { Row } from "../db/db.js";
import type { TriageBugInput } from "./analyse.js";
import { liveRun, type LiveStep } from "./live.js";
import { HttpError } from "../http/http-error.js";
import type { Sql, SqlParam } from "../db/sql.js";
import {
    bugRef,
    DONE_STATUSES,
    isCritical,
    PRIORITIES,
    SEVERITIES,
    type BugSource,
    type BugStatus,
    type Category,
    type DecisionAction,
    type MatchKind,
    type Person,
    type Priority,
    type RecommendationKind,
    type ReviewState,
    type RunStatus,
    type Severity,
    type TriageSettings,
} from "./types.js";

export const TRIAGE_MIGRATION = `
ALTER TABLE projects ADD COLUMN project_type TEXT NOT NULL DEFAULT 'testing';
ALTER TABLE projects ADD COLUMN triage_settings TEXT;
CREATE TABLE triage_bugs (
    id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    number INTEGER NOT NULL, external_ref TEXT, source TEXT NOT NULL,
    title TEXT NOT NULL, description TEXT, steps TEXT, expected TEXT, actual TEXT, environment TEXT, area TEXT, reporter TEXT,
    content_hash TEXT NOT NULL, analysed_hash TEXT, profile_json TEXT,
    category TEXT, severity TEXT, priority TEXT, status TEXT NOT NULL DEFAULT 'new',
    assignee_id TEXT, retester_id TEXT, duplicate_of TEXT, root_cause TEXT, ai_confidence INTEGER,
    jira_key TEXT, jira_url TEXT, jira_status TEXT, jira_checked_at TEXT, jira_error TEXT,
    created_by TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE(project_id, number));
CREATE INDEX idx_triage_bugs_status ON triage_bugs(project_id, status);
CREATE INDEX idx_triage_bugs_ref ON triage_bugs(project_id, external_ref);
CREATE TABLE triage_recommendations (id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    bug_id TEXT NOT NULL REFERENCES triage_bugs(id) ON DELETE CASCADE, run_id TEXT, kind TEXT NOT NULL, value_json TEXT NOT NULL,
    rationale TEXT, evidence_json TEXT, confidence INTEGER, state TEXT NOT NULL DEFAULT 'proposed', model TEXT, prompt_version TEXT,
    created_at TEXT NOT NULL);
CREATE INDEX idx_triage_recs_bug ON triage_recommendations(bug_id, state);
CREATE TABLE triage_matches (id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    bug_id TEXT NOT NULL REFERENCES triage_bugs(id) ON DELETE CASCADE, candidate_id TEXT NOT NULL REFERENCES triage_bugs(id) ON DELETE CASCADE,
    kind TEXT NOT NULL, method TEXT NOT NULL, confidence INTEGER, signals_json TEXT, explanation TEXT,
    state TEXT NOT NULL DEFAULT 'proposed', decided_by TEXT, decided_at TEXT, created_at TEXT NOT NULL, UNIQUE(bug_id, candidate_id));
CREATE INDEX idx_triage_matches_candidate ON triage_matches(candidate_id);
CREATE TABLE triage_decisions (id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    bug_id TEXT NOT NULL REFERENCES triage_bugs(id) ON DELETE CASCADE, action TEXT NOT NULL, from_value TEXT, to_value TEXT, note TEXT,
    actor_id TEXT, created_at TEXT NOT NULL);
CREATE INDEX idx_triage_decisions_bug ON triage_decisions(bug_id, created_at);
CREATE TABLE triage_runs (id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    status TEXT NOT NULL, total INTEGER NOT NULL DEFAULT 0, done INTEGER NOT NULL DEFAULT 0, failed INTEGER NOT NULL DEFAULT 0,
    message TEXT, model TEXT, started_by TEXT, heartbeat_at TEXT, created_at TEXT NOT NULL, finished_at TEXT);
CREATE INDEX idx_triage_runs_project ON triage_runs(project_id, created_at);
CREATE TABLE notifications (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, project_id TEXT REFERENCES projects(id) ON DELETE CASCADE,
    kind TEXT NOT NULL, title TEXT NOT NULL, body TEXT, href TEXT, read_at TEXT, created_at TEXT NOT NULL);
CREATE INDEX idx_notifications_user ON notifications(user_id, read_at, created_at);
`;

/** Slot 81: the category, severity and priority as filed (the import or the manual form), which triage never changes; then backfillFiledValues. */
export const TRIAGE_FILED_MIGRATION = `ALTER TABLE triage_bugs ADD COLUMN filed_category TEXT;
ALTER TABLE triage_bugs ADD COLUMN filed_severity TEXT;
ALTER TABLE triage_bugs ADD COLUMN filed_priority TEXT;
UPDATE triage_bugs SET filed_category = category, filed_severity = severity, filed_priority = priority;`;

/**
 * Slot 81's existing bugs, best effort: a field the AI filled (profile_json aiSet; the run fills only an empty one) was filed empty, unless an
 * import changed it since; a field a person set (SET_*) was filed as that first decision's from_value. Runs inside slot 81's transaction.
 */
export function backfillFiledValues(raw: DatabaseSync): void {
    const decided = raw.prepare("SELECT action, from_value FROM triage_decisions WHERE bug_id = ? AND action IN ('SET_SEVERITY', 'SET_PRIORITY', 'SET_CATEGORY', 'ACCEPT_RECOMMENDATION') ORDER BY created_at, id");
    const put = raw.prepare("UPDATE triage_bugs SET filed_category = ?, filed_severity = ?, filed_priority = ? WHERE id = ?");
    const fields = [
        { col: "category", set: "SET_CATEGORY", rec: "classification" },
        { col: "severity", set: "SET_SEVERITY", rec: "severity" },
        { col: "priority", set: "SET_PRIORITY", rec: "priority" },
    ] as const;
    for (const b of raw.prepare("SELECT id, category, severity, priority, profile_json FROM triage_bugs WHERE profile_json IS NOT NULL OR id IN (SELECT bug_id FROM triage_decisions)").all() as Row[]) {
        const aiSet = parseJson<{ aiSet?: Record<string, unknown> } | null>(b.profile_json, null)?.aiSet ?? {};
        const ds = decided.all(b.id as string) as Array<{ action: string; from_value: string | null }>;
        const filed = fields.map(({ col, set, rec }) => {
            const first = ds.find((d) => d.action === set || (d.action === "ACCEPT_RECOMMENDATION" && d.from_value === rec));
            if (aiSet[col] != null) return first || aiSet[col] === b[col] ? null : (b[col] as string | null);
            // shortcut: an accepted suggestion recorded no earlier value, so such a field keeps its current one; exact only for bugs filed after slot 81.
            return first?.action === set ? first.from_value : (b[col] as string | null);
        });
        put.run(...filed, b.id as string);
    }
}

/** The columns a triage run writes, the decisions by which a person sets each, and the recommendation kind a person may accept for it. */
export const RUN_FIELDS = [
    { col: "severity", key: "severity", set: "SET_SEVERITY", rec: "severity" },
    { col: "priority", key: "priority", set: "SET_PRIORITY", rec: "priority" },
    { col: "category", key: "category", set: "SET_CATEGORY", rec: "classification" },
    { col: "root_cause", key: "rootCause", set: null, rec: "root_cause" },
] as const;
export type RunField = (typeof RUN_FIELDS)[number]["key"];

/** Which of the bug's values a run wrote (profile_json aiSet) and no person has set or accepted since: the rest are a person's or the report's. */
export function writtenByRun(row: Row, decided: Array<{ action: string; from_value: string | null }>): Record<RunField, boolean> {
    const aiSet = parseJson<{ aiSet?: Record<string, unknown> } | null>(row.profile_json, null)?.aiSet ?? {};
    const byPerson = (f: (typeof RUN_FIELDS)[number]) => decided.some((d) => d.action === f.set || (d.action === "ACCEPT_RECOMMENDATION" && d.from_value === f.rec));
    return Object.fromEntries(RUN_FIELDS.map((f) => [f.key, row[f.col] != null && aiSet[f.key] === row[f.col] && !byPerson(f)])) as Record<RunField, boolean>;
}

export const TEXT_FIELDS = ["title", "description", "steps", "expected", "actual", "environment", "area", "reporter"] as const;
export type TextField = (typeof TEXT_FIELDS)[number];
export type BugText = { title: string } & Partial<Record<Exclude<TextField, "title">, string | null>>;
export const MAX_TITLE = 300;
/** The longest each text field is kept, as the bug API takes it (routes.ts): an imported bug is kept within it, so its edit form can be saved. */
export const FIELD_MAX: Record<TextField, number> = { title: MAX_TITLE, description: 8000, steps: 8000, expected: 8000, actual: 8000, environment: 1000, area: 200, reporter: 200 };

/** A run with no progress for this long has stopped (a restart ends the loop, which lives in memory); the next run takes it over. */
export const STALE_MS = 10 * 60_000;
export const STALE_MESSAGE = "Stopped: no progress for 10 minutes.";

/** The usage rows of a run's AI calls are kept under this job id (ai_usage). */
export const runJobId = (runId: string) => `triage-${runId}`;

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
    /** The model the run asked for. */
    model: string | null;
    /** Tokens its AI calls used so far, complete once the run ends (ai_usage under runJobId); named as in COST_FIELDS, so only people with usage.view get them. */
    inputTokens: number;
    outputTokens: number;
    /** While it is going: the bugs being worked on and the last problem (live.ts); null otherwise, or after a restart. */
    live: { working: { ref: string; title: string; step: LiveStep }[]; problem: string | null } | null;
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
    evidence: Array<{ type: string; id: string; field: string; quote: string }>;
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
export type HistorySignal = { kind: "reopened" | "recurred" | "hot_area" | "repeated_environment" | "similar_root_cause"; text: string; refs: Array<{ id: string; ref: string }> };
export interface BugDetail extends BugRow {
    /** The values a triage run wrote that no person has set or accepted since. */
    runSet: Record<RunField, boolean>;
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
    history: { signals: HistorySignal[] };
    seenElsewhere: Array<{ projectId: string; projectName: string; bugId: string; ref: string; title: string; status: BugStatus }>;
    plan: { missingInfo: string[]; nextSteps: string[] };
    suggestedAssignee: (Person & { reason: string }) | null;
    allowedActions: DecisionAction[];
    /** The fields Approve still needs (machine.ts approveMissing); the web shows them and never works them out. */
    approveMissing: Array<"severity" | "priority" | "assignee">;
    settings: TriageSettings;
}

export const TABS = ["all", "needsReview", "duplicates", "critical", "high", "medium", "defer"] as const;
export type Tab = (typeof TABS)[number];
export const SORTS = ["newest", "oldest", "updated", "priority", "severity"] as const;
export type Sort = (typeof SORTS)[number];
export const VIEWS = ["filed", "triaged"] as const;
export type View = (typeof VIEWS)[number];
export interface ListQuery {
    tab?: Tab;
    /** filed: every bug with its category, severity and priority as filed; triaged: only bugs the AI analysed, with their current values. */
    view?: View;
    q?: string;
    /** Any of these (one value or several). */
    severity?: Severity[];
    priority?: Priority[];
    category?: Category;
    status?: BugStatus[];
    /** "me" (needs `me`), "none", or a person's id. */
    assignee?: string;
    me?: string | null;
    sort?: Sort;
    limit?: number;
    offset?: number;
}

export const norm = (s: string | null | undefined) => (s ?? "").replace(/\s+/g, " ").trim().toLowerCase();
/** sha256 of the normalised text: equal for the same words whatever the spacing or case. A changed hash makes the bug "changed". */
export const contentHash = (b: Partial<Record<TextField, string | null>>): string => createHash("sha256").update(JSON.stringify(TEXT_FIELDS.map((f) => norm(b[f])))).digest("hex");
/** Free text from people or files: control characters out, secrets hidden, length bounded. */
const clean = (v: string | null | undefined, max?: number): string | null => {
    const t = v == null ? "" : redactText(v, max).trim();
    return t ? t : null;
};
/** An external reference as stored and looked up: an identifier, so control characters out and length bounded, but not redacted (a UUID would become "[hidden]"). */
const refOf = (v: string | null | undefined): string | null => (v ?? "").replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, "").trim().slice(0, 120) || null;
export const nowIso = () => new Date().toISOString();
type UserRow = { id: string; name: string | null; email: string };
/** A person as the bug pages name them: users.name, else their email. */
const personOf = (r: UserRow): Person => ({ id: r.id, name: r.name?.trim() || r.email });
/** An open bug (not in DONE_STATUSES), for a query of triage_bugs aliased `b`. */
export const OPEN_SQL = `b.status NOT IN (${DONE_STATUSES.map((s) => `'${s}'`).join(", ")})`;
/** A pair the bug pages warn about as a duplicate, for a query of triage_matches; either bug of the pair is warned about. */
export const WARNED_PAIR_SQL = "state = 'proposed' AND kind IN ('exact', 'likely')";
const DUP_MATCH = `EXISTS (SELECT 1 FROM triage_matches m WHERE ${WARNED_PAIR_SQL} AND (m.bug_id = b.id OR m.candidate_id = b.id))`;
/** types.ts isCritical, in SQL. */
const CRITICAL_SQL = `(${OPEN_SQL} AND (b.severity = 'critical' OR b.priority = 'P0'))`;
/** An open bug of this priority that is not critical: a critical bug is fixed now whatever its priority, so it is in one list only. */
const LATER_SQL = (p: Priority) => `(${OPEN_SQL} AND COALESCE(b.severity, '') <> 'critical' AND b.priority = '${p}')`;
const TAB_SQL: Record<Tab, string> = {
    all: "1 = 1",
    needsReview: "b.status IN ('ai_analysed', 'in_review')",
    duplicates: `(${OPEN_SQL} AND ${DUP_MATCH})`,
    critical: CRITICAL_SQL,
    high: LATER_SQL("P1"),
    medium: LATER_SQL("P2"),
    defer: LATER_SQL("P3"),
};
const rank = (col: string, values: readonly string[]) => `CASE ${col} ${values.map((v, i) => `WHEN '${v}' THEN ${i}`).join(" ")} ELSE ${values.length} END`;
/** `col`: the column a value field reads in the view (filed_severity in the filed view). */
const orderBy = (sort: Sort, col: (f: "severity" | "priority") => string): string =>
    ({
        newest: "b.number DESC",
        oldest: "b.number ASC",
        updated: "b.updated_at DESC, b.number DESC",
        priority: `${rank(col("priority"), PRIORITIES)}, b.number DESC`,
        severity: `${rank(col("severity"), SEVERITIES)}, b.number DESC`,
    })[sort];
/** A stored JSON column; unreadable or missing reads as `fallback`. */
export const parseJson = <T>(raw: unknown, fallback: T): T => {
    try {
        return raw == null ? fallback : (JSON.parse(String(raw)) as T);
    } catch {
        return fallback;
    }
};

/** A triage_bugs row as analysis reads it. */
export function bugInputOf(r: Row): TriageBugInput {
    const s = (k: string) => (r[k] as string | null) ?? null;
    return {
        id: r.id as string,
        number: Number(r.number),
        title: r.title as string,
        description: s("description"),
        steps: s("steps"),
        expected: s("expected"),
        actual: s("actual"),
        environment: s("environment"),
        area: s("area"),
        category: s("category") as Category | null,
        severity: s("severity") as Severity | null,
        priority: s("priority") as Priority | null,
        status: r.status as BugStatus,
        rootCause: s("root_cause"),
        duplicateOf: s("duplicate_of"),
        createdAt: r.created_at as string,
    };
}

export class TriageStore {
    constructor(private readonly sql: Sql) {}

    /** Names of people by id; unknown ids are left out. */
    async people(ids: Array<string | null | undefined>): Promise<Map<string, Person>> {
        const want = [...new Set(ids.filter((x): x is string => Boolean(x)))];
        if (!want.length) return new Map();
        const rows = await this.sql.all<UserRow>(`SELECT id, name, email FROM users WHERE id IN (${want.map(() => "?").join(",")})`, ...want);
        return new Map(rows.map((r) => [r.id, personOf(r)]));
    }

    /** The project's members, whom a bug can be assigned to (none on an install without accounts). */
    async assignees(projectId: string): Promise<Person[]> {
        const rows = await this.sql.all<UserRow>(
            "SELECT u.id, u.name, u.email FROM user_projects up JOIN users u ON u.id = up.user_id WHERE up.project_id = ? AND u.status = 'active' ORDER BY LOWER(COALESCE(u.name, u.email)), u.id",
            projectId,
        );
        return rows.map(personOf);
    }

    /** The bug's row, inside `t` when given. */
    async bug(projectId: string, bugId: string, t: Sql = this.sql): Promise<Row | undefined> {
        return t.get<Row>("SELECT * FROM triage_bugs WHERE id = ? AND project_id = ?", bugId, projectId);
    }

    /** A new bug with the next number of its project (BUG-1, BUG-2...). Severity, priority and category given here are a person's. */
    async create(projectId: string, input: BugText & { externalRef?: string | null; severity?: Severity | null; priority?: Priority | null; category?: Category | null }, source: BugSource, actorId: string | null, inTx?: Sql): Promise<string> {
        const id = randomUUID();
        const filed = [input.category ?? null, input.severity ?? null, input.priority ?? null];
        const text = this.cleanText(input);
        const title = text.title;
        if (!title) throw new HttpError(400, "A bug needs a title.");
        const t = nowIso();
        // Inside the caller's transaction when given (an import is one), else its own: the number and the insert stay together.
        const write = async (tx: Sql) => {
            const n = Number((await tx.get<{ n: number | null }>("SELECT MAX(number) AS n FROM triage_bugs WHERE project_id = ?", projectId))?.n ?? 0) + 1;
            await tx.run(
                `INSERT INTO triage_bugs (id, project_id, number, external_ref, source, title, description, steps, expected, actual, environment, area, reporter,
                    content_hash, category, severity, priority, filed_category, filed_severity, filed_priority, status, created_by, created_at, updated_at)
                    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'new',?,?,?)`,
                id, projectId, n, refOf(input.externalRef), source, title, ...TEXT_FIELDS.slice(1).map((f) => text[f] ?? null),
                contentHash(text), ...filed, ...filed, actorId, t, t,
            );
        };
        await (inTx ? write(inTx) : this.sql.tx(write));
        return id;
    }

    /** The given text fields replaced (empty clears one); the hash follows, so a changed bug is analysed again. Answers the fields that changed. */
    async updateText(projectId: string, bugId: string, patch: Partial<BugText>, t: Sql = this.sql): Promise<TextField[]> {
        const row = await this.bug(projectId, bugId, t);
        if (!row) return [];
        const merged = { ...Object.fromEntries(TEXT_FIELDS.map((f) => [f, row[f] as string | null])), ...this.cleanText(patch) } as Record<TextField, string | null>;
        const changed = TEXT_FIELDS.filter((f) => (merged[f] ?? null) !== ((row[f] as string | null) ?? null));
        if (!changed.length) return [];
        await t.run(
            "UPDATE triage_bugs SET title = ?, description = ?, steps = ?, expected = ?, actual = ?, environment = ?, area = ?, reporter = ?, content_hash = ?, updated_at = ? WHERE id = ?",
            merged.title ?? (row.title as string), merged.description, merged.steps, merged.expected, merged.actual, merged.environment, merged.area, merged.reporter, contentHash(merged), nowIso(), bugId,
        );
        return changed;
    }

    cleanText(input: Partial<BugText>): Partial<Record<TextField, string | null>> {
        const out: Partial<Record<TextField, string | null>> = {};
        for (const f of TEXT_FIELDS) if (input[f] !== undefined) out[f] = clean(input[f], FIELD_MAX[f]);
        return out;
    }

    async byExternalRef(projectId: string, ref: string): Promise<Row | undefined> {
        return this.sql.get("SELECT * FROM triage_bugs WHERE project_id = ? AND external_ref = ? ORDER BY number LIMIT 1", projectId, refOf(ref));
    }

    async list(projectId: string, q: ListQuery): Promise<{ items: BugRow[]; total: number }> {
        const col = (f: "category" | "severity" | "priority") => (q.view === "filed" ? `b.filed_${f}` : `b.${f}`);
        const where: string[] = ["b.project_id = ?", TAB_SQL[q.tab ?? "all"]];
        if (q.view === "triaged") where.push("b.analysed_hash IS NOT NULL");
        const params: SqlParam[] = [projectId];
        const needle = q.q?.trim().toLowerCase();
        if (needle) {
            const n = /^bug-(\d+)$/.exec(needle);
            // The search text is literal: its % and _ are not wildcards.
            const like = `%${needle.replace(/[\\%_]/g, (c) => "\\" + c)}%`;
            where.push("(LOWER(b.title) LIKE ? ESCAPE '\\' OR LOWER(COALESCE(b.external_ref, '')) LIKE ? ESCAPE '\\' OR b.number = ?)");
            params.push(like, like, n ? Number(n[1]) : -1);
        }
        for (const f of ["severity", "priority", "status"] as const) {
            const any = q[f];
            if (any?.length) (where.push(`${f === "status" ? "b.status" : col(f)} IN (${any.map(() => "?").join(",")})`), params.push(...any));
        }
        if (q.category) (where.push(`${col("category")} = ?`), params.push(q.category));
        if (q.assignee === "none") where.push("b.assignee_id IS NULL");
        else if (q.assignee) (where.push("b.assignee_id = ?"), params.push(q.assignee === "me" ? (q.me ?? "") : q.assignee));
        const sqlWhere = where.join(" AND ");
        const total = Number((await this.sql.get<{ n: number }>(`SELECT COUNT(*) AS n FROM triage_bugs b WHERE ${sqlWhere}`, ...params))?.n ?? 0);
        const rows = await this.sql.all<Row>(
            `SELECT b.*, d.number AS dup_number FROM triage_bugs b LEFT JOIN triage_bugs d ON d.id = b.duplicate_of WHERE ${sqlWhere} ORDER BY ${orderBy(q.sort ?? "newest", col)} LIMIT ? OFFSET ?`,
            ...params,
            q.limit ?? 25,
            q.offset ?? 0,
        );
        const people = await this.people(rows.map((r) => r.assignee_id as string | null));
        const shown = q.view === "filed" ? rows.map((r) => ({ ...r, category: r.filed_category, severity: r.filed_severity, priority: r.filed_priority })) : rows;
        return { items: shown.map((r) => this.rowOf(r, people)), total };
    }

    rowOf(r: Row, people: Map<string, Person>): BugRow {
        const n = Number(r.number);
        return {
            id: r.id as string,
            ref: bugRef(n),
            number: n,
            externalRef: (r.external_ref as string | null) ?? null,
            source: r.source as BugSource,
            title: r.title as string,
            category: (r.category as Category | null) ?? null,
            severity: (r.severity as Severity | null) ?? null,
            priority: (r.priority as Priority | null) ?? null,
            status: r.status as BugStatus,
            assignee: r.assignee_id ? (people.get(r.assignee_id as string) ?? null) : null,
            aiConfidence: r.ai_confidence == null ? null : Number(r.ai_confidence),
            duplicateOf: r.duplicate_of && r.dup_number != null ? { id: r.duplicate_of as string, ref: bugRef(Number(r.dup_number)) } : null,
            changed: r.analysed_hash != null && r.analysed_hash !== r.content_hash,
            analysed: r.analysed_hash != null,
            createdAt: r.created_at as string,
            updatedAt: r.updated_at as string,
        };
    }

    /** Tiles, insights and tab counts as CONTRACT.md defines them. */
    async summary(projectId: string) {
        const bugs = await this.sql.all<{ id: string; status: BugStatus; severity: string | null; priority: string | null; analysed_hash: string | null; content_hash: string }>(
            "SELECT id, status, severity, priority, analysed_hash, content_hash FROM triage_bugs WHERE project_id = ?",
            projectId,
        );
        const flagged = new Set(
            (await this.sql.all<{ bug_id: string; candidate_id: string }>(`SELECT bug_id, candidate_id FROM triage_matches WHERE project_id = ? AND ${WARNED_PAIR_SQL}`, projectId)).flatMap((m) => [m.bug_id, m.candidate_id]),
        );
        const tiles = { total: 0, critical: 0, high: 0, medium: 0, low: 0, duplicates: 0, awaitingApproval: 0 };
        const tabs = { all: bugs.length, triaged: 0, needsReview: 0, duplicates: 0, critical: 0, defer: 0 };
        let invalid = 0;
        let newOrChanged = 0;
        let openBugs = 0;
        for (const b of bugs) {
            const open = !DONE_STATUSES.includes(b.status);
            if (open) openBugs++;
            // A closed bug's pair is no longer decided on its page: only open bugs count as possible duplicates.
            if (open && flagged.has(b.id)) tiles.duplicates++;
            if (b.status !== "duplicate") tiles.total++;
            const critical = open && isCritical(b);
            if (critical) tiles.critical++;
            else if (open && b.priority === "P1") tiles.high++;
            else if (open && b.priority === "P2") tiles.medium++;
            else if (open && b.priority === "P3") tiles.low++;
            if (b.status === "ai_analysed" || b.status === "in_review") tiles.awaitingApproval++;
            if (b.status === "not_a_bug" || b.status === "needs_info") invalid++;
            if (b.analysed_hash != null) tabs.triaged++;
            if (open && (b.analysed_hash == null || b.analysed_hash !== b.content_hash)) newOrChanged++;
        }
        tabs.needsReview = tiles.awaitingApproval;
        tabs.critical = tiles.critical;
        tabs.duplicates = tiles.duplicates;
        tabs.defer = tiles.low;
        const insights = { fixNow: tiles.critical, duplicates: tiles.duplicates, invalid, deferred: tabs.defer, awaiting: tiles.awaitingApproval };
        const last = await this.sql.get<{ at: string | null }>("SELECT MAX(finished_at) AS at FROM triage_runs WHERE project_id = ? AND status = 'done'", projectId);
        return { tiles, insights, tabs, newOrChanged, openBugs, lastAnalysisAt: last?.at ?? null, run: await this.latestRun(projectId) };
    }

    async latestRun(projectId: string): Promise<Run | null> {
        const r = await this.sql.get<Row>(`SELECT * FROM triage_runs WHERE project_id = ? ORDER BY created_at DESC, id DESC LIMIT 1`, projectId);
        if (!r) return null;
        const by = r.started_by ? (await this.people([r.started_by as string])).get(r.started_by as string) : undefined;
        const used = await this.sql.get<{ i: number | null; o: number | null }>("SELECT SUM(input_tokens) AS i, SUM(output_tokens) AS o FROM ai_usage WHERE job_id = ?", runJobId(r.id as string));
        const live = liveRun(r.id as string);
        const stale = r.status === "running" && Date.now() - Date.parse((r.heartbeat_at ?? r.created_at) as string) >= STALE_MS;
        return {
            id: r.id as string,
            status: stale ? "failed" : (r.status as RunStatus),
            total: Number(r.total),
            done: Number(r.done),
            failed: Number(r.failed),
            message: stale ? STALE_MESSAGE : ((r.message as string | null) ?? null),
            startedAt: r.created_at as string,
            finishedAt: (r.finished_at as string | null) ?? null,
            startedBy: by ?? null,
            model: (r.model as string | null) ?? null,
            inputTokens: Number(used?.i ?? 0),
            outputTokens: Number(used?.o ?? 0),
            live: live ? { working: live.working.map(({ ref, title, step }) => ({ ref, title, step })), problem: live.problem } : null,
        };
    }

    async addDecision(d: { projectId: string; bugId: string; action: DecisionAction; fromValue?: string | null; toValue?: string | null; note?: string | null; actorId: string | null }, t: Sql = this.sql): Promise<void> {
        await t.run(
            "INSERT INTO triage_decisions (id, project_id, bug_id, action, from_value, to_value, note, actor_id, created_at) VALUES (?,?,?,?,?,?,?,?,?)",
            randomUUID(), d.projectId, d.bugId, d.action, d.fromValue ?? null, d.toValue ?? null, d.note ?? null, d.actorId, nowIso(),
        );
    }

    async recommendation(bugId: string, recId: string, t: Sql = this.sql): Promise<Row | undefined> {
        return t.get("SELECT * FROM triage_recommendations WHERE id = ? AND bug_id = ?", recId, bugId);
    }

    async match(bugId: string, matchId: string, t: Sql = this.sql): Promise<Row | undefined> {
        return t.get("SELECT * FROM triage_matches WHERE id = ? AND (bug_id = ? OR candidate_id = ?)", matchId, bugId, bugId);
    }

    /** Everything of the bug page except what is worked out per person (allowedActions) and by later lanes (history, plan...). */
    async detailParts(projectId: string, bugId: string) {
        const r = await this.sql.get<Row>("SELECT b.*, d.number AS dup_number FROM triage_bugs b LEFT JOIN triage_bugs d ON d.id = b.duplicate_of WHERE b.id = ? AND b.project_id = ?", bugId, projectId);
        if (!r) return undefined;
        const recs = await this.sql.all<Row>("SELECT * FROM triage_recommendations WHERE bug_id = ? AND state <> 'superseded' ORDER BY created_at DESC, id DESC", bugId);
        const matches = await this.sql.all<Row>(
            `SELECT m.*, o.id AS other_id, o.number AS other_number, o.title AS other_title, o.status AS other_status
               FROM triage_matches m JOIN triage_bugs o ON o.id = CASE WHEN m.bug_id = ? THEN m.candidate_id ELSE m.bug_id END
              WHERE (m.bug_id = ? OR m.candidate_id = ?) AND m.state <> 'superseded' ORDER BY m.confidence DESC, m.created_at DESC`,
            bugId, bugId, bugId,
        );
        const decisions = await this.sql.all<Row>("SELECT * FROM triage_decisions WHERE bug_id = ? ORDER BY created_at DESC, id DESC", bugId);
        // Decisions name people by id where a person is the value (ASSIGN, SEND_RETEST): shown by name.
        const personValued = (d: Row) => d.action === "ASSIGN" || d.action === "SEND_RETEST";
        const people = await this.people([r.assignee_id, r.retester_id, ...decisions.flatMap((d) => [d.actor_id, ...(personValued(d) ? [d.from_value, d.to_value] : [])])] as Array<string | null>);
        const nameOf = (id: unknown) => (id ? (people.get(id as string)?.name ?? null) : null);
        const rounds: RetestRound[] = [];
        for (const d of [...decisions].reverse()) {
            if (d.action === "SEND_RETEST") {
                rounds.push({ round: rounds.length + 1, retester: people.get(d.to_value as string) ?? null, sentBy: people.get(d.actor_id as string) ?? null, sentAt: d.created_at as string, result: null, resultAt: null, note: (d.note as string | null) ?? null });
            } else if ((d.action === "VERIFY" || d.action === "REOPEN") && d.from_value === "retesting" && rounds.at(-1)?.result === null) {
                Object.assign(rounds.at(-1)!, { result: d.action === "VERIFY" ? "verified" : "reopened", resultAt: d.created_at, note: (d.note as string | null) ?? rounds.at(-1)!.note });
            }
        }
        return {
            row: r,
            base: {
                ...this.rowOf(r, people),
                description: (r.description as string | null) ?? null,
                steps: (r.steps as string | null) ?? null,
                expected: (r.expected as string | null) ?? null,
                actual: (r.actual as string | null) ?? null,
                environment: (r.environment as string | null) ?? null,
                area: (r.area as string | null) ?? null,
                reporter: (r.reporter as string | null) ?? null,
                rootCause: (r.root_cause as string | null) ?? null,
                runSet: writtenByRun(r, decisions as Array<{ action: string; from_value: string | null }>),
                retester: r.retester_id ? (people.get(r.retester_id as string) ?? null) : null,
                jira: r.jira_key ? { key: r.jira_key as string, url: (r.jira_url as string | null) ?? null, status: (r.jira_status as string | null) ?? null, checkedAt: (r.jira_checked_at as string | null) ?? null, error: (r.jira_error as string | null) ?? null } : null,
                recommendations: recs.map(
                    (x): Rec => ({
                        id: x.id as string,
                        kind: x.kind as RecommendationKind,
                        value: parseJson(x.value_json, {}),
                        rationale: (x.rationale as string | null) ?? null,
                        evidence: parseJson(x.evidence_json, []),
                        confidence: x.confidence == null ? null : Number(x.confidence),
                        state: x.state as ReviewState,
                        model: (x.model as string | null) ?? null,
                        promptVersion: (x.prompt_version as string | null) ?? null,
                        createdAt: x.created_at as string,
                    }),
                ),
                matches: matches.map(
                    (m): Match => ({
                        id: m.id as string,
                        candidate: { id: m.other_id as string, ref: bugRef(Number(m.other_number)), title: m.other_title as string, status: m.other_status as BugStatus },
                        kind: m.kind as MatchKind,
                        method: m.method as "system" | "ai",
                        confidence: m.confidence == null ? null : Number(m.confidence),
                        explanation: (m.explanation as string | null) ?? null,
                        signals: parseJson(m.signals_json, []),
                        state: m.state as ReviewState,
                    }),
                ),
                decisions: decisions.map(
                    (d): Decision => ({
                        id: d.id as string,
                        action: d.action as DecisionAction,
                        fromValue: personValued(d) ? nameOf(d.from_value) : ((d.from_value as string | null) ?? null),
                        toValue: personValued(d) ? nameOf(d.to_value) : ((d.to_value as string | null) ?? null),
                        note: (d.note as string | null) ?? null,
                        actor: d.actor_id ? (people.get(d.actor_id as string) ?? null) : null,
                        createdAt: d.created_at as string,
                    }),
                ),
                retestRounds: rounds,
            },
        };
    }
}
