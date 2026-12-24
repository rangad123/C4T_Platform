/**
 * Candidate findings (testing-engine Phase 3, migration slot 67): one row per project and fingerprint, shaped like security_findings so
 * Phase 5 can merge the two into one finding model (H2). The finding itself (engine/explore/finding.ts) is parsed again here and kept
 * whole in finding_json; the columns are what lists and later lifecycle work filter on. `status` is only ever `candidate`; the lifecycle is `state` (slot 71).
 *
 * Every query names the project (the tenant boundary); a run or test of another project is refused before anything is written.
 * Slot 71 adds the Phase 5 lifecycle: the state, the verification facts, the history (`transition`, `history`) and duplicate groups.
 */
import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { CandidateFindingSchema, checkOf, explorationFingerprint, findingFingerprint, type CandidateFinding } from "../../engine/explore/finding.js";
import { checkTransition, FINDING_STATES, type Actor, type FindingState } from "../../engine/findings/lifecycle.js";
import type { RootCause } from "../../engine/findings/root-cause.js";
import type { ConfidenceScore } from "../../engine/findings/score.js";
import { redactText } from "../../shared/redact-text.js";
import type { Sql } from "../db/sql.js";

/** Migration slot 67. first/last run as security_findings has first/last assessment; a deleted run or test leaves the finding. */
export const CANDIDATE_FINDINGS_MIGRATION = `
CREATE TABLE candidate_findings (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    first_job_id TEXT REFERENCES generation_jobs(id) ON DELETE SET NULL,
    last_job_id TEXT REFERENCES generation_jobs(id) ON DELETE SET NULL,
    test_id TEXT REFERENCES test_cases(id) ON DELETE SET NULL,
    fingerprint TEXT NOT NULL,            -- engine/explore/finding.ts findingFingerprint
    status TEXT NOT NULL,                 -- candidate (Phase 3); the lifecycle is Phase 5
    confidence TEXT NOT NULL,             -- high medium low (Decision 9)
    capture TEXT NOT NULL,                -- captured observed_only
    finding_json TEXT NOT NULL,
    seen_count INTEGER NOT NULL DEFAULT 1,
    first_seen_at TEXT NOT NULL,
    last_seen_at TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
CREATE UNIQUE INDEX idx_cand_find_fp ON candidate_findings (project_id, fingerprint);
CREATE INDEX idx_cand_find_last ON candidate_findings (project_id, last_seen_at);
CREATE INDEX idx_cand_find_first_job ON candidate_findings (first_job_id);
CREATE INDEX idx_cand_find_last_job ON candidate_findings (last_job_id);
`;

/**
 * Migration slot 71 (Phase 5): the lifecycle (engine/findings/lifecycle.ts). `status` stays `candidate` (slot 67's column); `state` is the
 * lifecycle state; its default makes every existing finding a candidate. The verification facts start empty. finding_events is the
 * history (as security_finding_history), seq numbering each finding's events; finding_groups holds duplicate groups (findings/dedupe.ts).
 */
export const FINDING_LIFECYCLE_MIGRATION = `
CREATE TABLE finding_events (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    finding_id TEXT NOT NULL REFERENCES candidate_findings(id) ON DELETE CASCADE,
    seq INTEGER NOT NULL,                 -- 1, 2, … per finding
    at TEXT NOT NULL,
    actor TEXT NOT NULL,                  -- "Name (user id)" or "Engine"
    actor_id TEXT,
    by_kind TEXT NOT NULL,                -- engine person
    from_state TEXT,
    to_state TEXT NOT NULL,
    reason TEXT
);
CREATE UNIQUE INDEX idx_finding_events_seq ON finding_events (finding_id, seq);
CREATE INDEX idx_finding_events_project ON finding_events (project_id);
CREATE TABLE finding_groups (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    signature_json TEXT NOT NULL,         -- what the members share (findings/dedupe.ts)
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
CREATE INDEX idx_finding_groups_project ON finding_groups (project_id);
ALTER TABLE candidate_findings ADD COLUMN state TEXT NOT NULL DEFAULT 'candidate';
ALTER TABLE candidate_findings ADD COLUMN class TEXT;              -- findings/classify.ts, or null before classification
ALTER TABLE candidate_findings ADD COLUMN severity TEXT;           -- findings/score.ts
ALTER TABLE candidate_findings ADD COLUMN confidence_json TEXT;    -- findings/score.ts: the level with each factor and its reason
ALTER TABLE candidate_findings ADD COLUMN group_id TEXT REFERENCES finding_groups(id) ON DELETE SET NULL;
ALTER TABLE candidate_findings ADD COLUMN attempts_json TEXT NOT NULL DEFAULT '[]';   -- reproduction attempts (findings/reproduce.ts)
ALTER TABLE candidate_findings ADD COLUMN app_version TEXT;        -- the app version the attempts ran on, null when unknown
CREATE INDEX idx_cand_find_state ON candidate_findings (project_id, state);
CREATE INDEX idx_cand_find_group ON candidate_findings (group_id);
`;

/**
 * Migration slot 74 (eng-fix3-verify): the likely cause verification found for the finding's group (findings/root-cause.ts, with the
 * project's code source and the job's model), so the findings card, an issue and the report read it instead of working one out. Existing
 * findings have none until they are verified again.
 */
export const FINDING_ROOT_CAUSE_MIGRATION = `ALTER TABLE candidate_findings ADD COLUMN root_cause_json TEXT;`;

/**
 * The states a merge keeps first (slot 83): the closed ones, then a confirmed finding and the states that follow it, then a person's
 * Not a bug (a confirmed bug is never lost to it), then any engine verdict before a finding nothing has judged yet (candidate,
 * detected), so an older unjudged row never replaces a reproduced one.
 */
const VERDICT_ORDER: readonly string[] = ["accepted_risk", "fixed", "reported", "classified", "confirmed", "not_a_bug", "reproduced", "needs_manual_review", "flaky", "environment_issue", "automation_issue", "duplicate", "unconfirmed", "verification_pending"];

/**
 * Slot 83 (P1-#1): each stored finding gets explorationFingerprint where its stored facts allow (a finding without them keeps its old
 * fingerprint). Findings of a project that now share one become one: the one with the strongest verdict (VERDICT_ORDER, then the first
 * found) stays with the others' seen counts added, the earliest first seen and the latest last seen, and their history appended.
 * Layout dismissals (expected source "responsive-layout") are left as they are.
 */
export function refingerprintFindings(raw: DatabaseSync): void {
    type R = { id: string; project_id: string; state: string; finding_json: string; seen_count: number; first_job_id: string | null; first_seen_at: string; last_seen_at: string };
    const groups = new Map<string, Array<R & { fp: string; f: Record<string, unknown> }>>();
    for (const r of raw.prepare("SELECT id, project_id, state, finding_json, seen_count, first_job_id, first_seen_at, last_seen_at FROM candidate_findings ORDER BY first_seen_at, id").all() as R[]) {
        let f: Record<string, unknown>;
        try {
            f = JSON.parse(r.finding_json);
        } catch {
            continue;
        }
        // A layout dismissal (responsive review) has its own fingerprint, not an exploration finding's.
        if ((f.expected as { source?: unknown } | undefined)?.source === "responsive-layout") continue;
        const fp = (() => {
            try {
                return explorationFingerprint(f as unknown as CandidateFinding);
            } catch {
                return undefined;
            }
        })();
        if (!fp) continue;
        const key = `${r.project_id}\n${fp}`;
        groups.set(key, [...(groups.get(key) ?? []), { ...r, fp, f }]);
    }
    const rank = (s: string) => (VERDICT_ORDER.includes(s) ? VERDICT_ORDER.indexOf(s) : VERDICT_ORDER.length);
    for (const rows of groups.values()) {
        const keep = rows.reduce((a, b) => (rank(b.state) < rank(a.state) ? b : a));
        for (const r of rows) {
            if (r === keep) continue;
            const n = (raw.prepare("SELECT COALESCE(MAX(seq), 0) AS n FROM finding_events WHERE finding_id = ?").get(keep.id) as { n: number }).n;
            raw.prepare("UPDATE finding_events SET finding_id = ?, seq = seq + ? WHERE finding_id = ?").run(keep.id, n, r.id);
            raw.prepare("DELETE FROM candidate_findings WHERE id = ?").run(r.id);
        }
        raw.prepare("UPDATE candidate_findings SET fingerprint = ?, finding_json = ?, seen_count = ?, first_job_id = ?, first_seen_at = ?, last_seen_at = ? WHERE id = ?").run(
            keep.fp,
            JSON.stringify({ ...keep.f, fingerprint: keep.fp }),
            rows.reduce((n, r) => n + Number(r.seen_count), 0),
            rows[0]!.first_job_id ?? keep.first_job_id,
            rows[0]!.first_seen_at,
            rows.map((r) => r.last_seen_at).sort().at(-1)!,
            keep.id,
        );
    }
}

/**
 * Slot 85: stored findings keep matching their next sighting after explorationFingerprint added the check's expected value (and the
 * check to a rule source), and stopped naming an observed-only finding by its page alone. Only a finding whose test still exists is
 * recomputed: a captured one takes the check from its test's failing step (checkOf), an observed-only one without failed requests or
 * console errors the test's title, as a new sighting would (findingFingerprint). Rows are never merged or deleted: a finding whose new
 * fingerprint another finding of the project already has keeps its own, as does any finding whose test is gone.
 */
export function refingerprintChecks(raw: DatabaseSync): void {
    type R = { id: string; project_id: string; test_id: string; fingerprint: string; finding_json: string };
    const page = raw.prepare("SELECT id, project_id, test_id, fingerprint, finding_json FROM candidate_findings WHERE id > ? AND test_id IS NOT NULL ORDER BY id LIMIT 500");
    const testOf = raw.prepare("SELECT title, spec_json FROM test_cases WHERE id = ? AND project_id = ?");
    const taken = raw.prepare("SELECT 1 AS x FROM candidate_findings WHERE project_id = ? AND fingerprint = ? AND id <> ?");
    const update = raw.prepare("UPDATE candidate_findings SET fingerprint = ?, finding_json = ? WHERE id = ?");
    for (let rows = page.all("") as R[]; rows.length; rows = page.all(rows.at(-1)!.id) as R[]) {
        for (const r of rows) {
            try {
                const f = JSON.parse(r.finding_json) as CandidateFinding;
                if (f.expected?.source === "responsive-layout") continue;
                const test = testOf.get(r.test_id, r.project_id) as { title: string; spec_json: string } | undefined;
                if (!test) continue;
                let fp: string | undefined;
                if (f.capture === "captured" && f.expected.source) {
                    const steps = (JSON.parse(test.spec_json) as { steps?: Array<Parameters<typeof checkOf>[0] & { action?: unknown; source?: unknown }> }).steps ?? [];
                    const check = checkOf(steps.findLast((s) => s.action === "assert" && s.source === f.expected.source) ?? {});
                    if (!check) continue;
                    f.check = check;
                    fp = explorationFingerprint(f);
                } else if (f.capture === "observed_only" && (f.objective || f.page) && !explorationFingerprint(f)) {
                    fp = findingFingerprint({ source: f.expected.source, expected: f.expected.text, scenario: test.title });
                }
                if (!fp || fp === r.fingerprint || taken.get(r.project_id, fp, r.id)) continue;
                update.run(fp, JSON.stringify({ ...f, fingerprint: fp }), r.id);
            } catch {
                // A row this cannot read keeps its fingerprint.
            }
        }
    }
}

export const CANDIDATE_STATUS = "candidate";

export interface CandidateFindingRecord {
    id: string;
    projectId: string;
    status: typeof CANDIDATE_STATUS;
    firstJobId: string | null;
    lastJobId: string | null;
    testId: string | null;
    fingerprint: string;
    confidence: CandidateFinding["confidence"];
    capture: CandidateFinding["capture"];
    seenCount: number;
    firstSeenAt: string;
    lastSeenAt: string;
    finding: CandidateFinding;
    /** Slot 71: the lifecycle state and the verification facts (null or empty until the engine records them). */
    state: FindingState;
    findingClass: string | null;
    severity: string | null;
    confidenceDetail: ConfidenceScore | null;
    groupId: string | null;
    attempts: unknown[];
    appVersion: string | null;
    /** Slot 74: the likely cause verification kept, or null. */
    rootCause: RootCause | null;
}

/** What a transition may record with the move (each left out keeps its value). */
export interface FindingFacts {
    findingClass?: string | null;
    severity?: string | null;
    confidence?: ConfidenceScore;
    attempts?: unknown[];
    appVersion?: string | null;
}

export interface FindingEvent {
    seq: number;
    at: string;
    actor: string;
    actorId: string | null;
    by: Actor;
    from: FindingState | null;
    to: FindingState;
    reason: string | null;
}

export interface FindingGroup {
    id: string;
    projectId: string;
    signature: unknown;
    findingIds: string[];
    createdAt: string;
    updatedAt: string;
}

const REASON_MAX = 2000;

interface FindingRow {
    id: string;
    project_id: string;
    first_job_id: string | null;
    last_job_id: string | null;
    test_id: string | null;
    fingerprint: string;
    confidence: string;
    capture: string;
    finding_json: string;
    seen_count: number | string;
    first_seen_at: string;
    last_seen_at: string;
    state: string;
    class: string | null;
    severity: string | null;
    confidence_json: string | null;
    group_id: string | null;
    attempts_json: string;
    app_version: string | null;
    root_cause_json: string | null;
}

const toRecord = (r: FindingRow): CandidateFindingRecord => {
    const finding = JSON.parse(r.finding_json) as CandidateFinding;
    return {
        id: r.id,
        projectId: r.project_id,
        status: CANDIDATE_STATUS,
        firstJobId: r.first_job_id,
        lastJobId: r.last_job_id,
        testId: r.test_id,
        fingerprint: r.fingerprint,
        confidence: finding.confidence,
        capture: finding.capture,
        seenCount: Number(r.seen_count),
        firstSeenAt: r.first_seen_at,
        lastSeenAt: r.last_seen_at,
        finding,
        state: r.state as FindingState,
        findingClass: r.class,
        severity: r.severity,
        confidenceDetail: r.confidence_json === null ? null : JSON.parse(r.confidence_json),
        groupId: r.group_id,
        attempts: JSON.parse(r.attempts_json) as unknown[],
        appVersion: r.app_version,
        rootCause: r.root_cause_json ? (JSON.parse(r.root_cause_json) as RootCause) : null,
    };
};

/** The most findings one list answers (newest seen first). */
export const CANDIDATE_FINDINGS_LIST_MAX = 500;

export class CandidateFindingStore {
    constructor(
        private readonly sql: Sql,
        private readonly now: () => string = () => new Date().toISOString(),
    ) {}

    /**
     * Adds the finding, or, when the project already has its fingerprint, counts it seen again: last seen, last run and the finding's
     * content become the latest; the first run, first seen and the test stay (an issue filed from the finding is linked to its test), and
     * a finding whose test was deleted takes the new one. `status` other than `candidate` is refused.
     */
    async upsert(input: { projectId: string; jobId?: string | null; testId?: string | null; status?: string; finding: unknown }): Promise<{ finding: CandidateFindingRecord; created: boolean }> {
        if (input.status !== undefined && input.status !== CANDIDATE_STATUS) throw new Error(`A finding is stored as a ${CANDIDATE_STATUS} only; it is confirmed in a later phase.`);
        const finding = CandidateFindingSchema.parse(input.finding);
        const json = JSON.stringify(finding);
        const at = this.now();
        const jobId = input.jobId ?? null;
        const testId = input.testId ?? null;
        return this.sql.tx(async (t) => {
            if (jobId && !(await t.get("SELECT 1 AS ok FROM generation_jobs WHERE id = ? AND project_id = ?", jobId, input.projectId))) throw new Error("That run is not in this project.");
            if (testId && !(await t.get("SELECT 1 AS ok FROM test_cases WHERE id = ? AND project_id = ?", testId, input.projectId))) throw new Error("That test is not in this project.");
            const existing = await t.get<{ id: string }>("SELECT id FROM candidate_findings WHERE project_id = ? AND fingerprint = ?", input.projectId, finding.fingerprint);
            let id: string;
            if (existing) {
                id = existing.id;
                await t.run(
                    "UPDATE candidate_findings SET last_job_id = COALESCE(?, last_job_id), test_id = COALESCE(test_id, ?), confidence = ?, capture = ?, finding_json = ?, seen_count = seen_count + 1, last_seen_at = ?, updated_at = ? WHERE id = ? AND project_id = ?",
                    jobId, testId, finding.confidence, finding.capture, json, at, at, id, input.projectId,
                );
            } else {
                id = randomUUID();
                await t.run(
                    "INSERT INTO candidate_findings (id, project_id, first_job_id, last_job_id, test_id, fingerprint, status, confidence, capture, finding_json, seen_count, first_seen_at, last_seen_at, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,1,?,?,?,?)",
                    id, input.projectId, jobId, jobId, testId, finding.fingerprint, CANDIDATE_STATUS, finding.confidence, finding.capture, json, at, at, at, at,
                );
            }
            const row = await t.get<FindingRow>("SELECT * FROM candidate_findings WHERE id = ? AND project_id = ?", id, input.projectId);
            return { finding: toRecord(row!), created: !existing };
        });
    }

    /** A project's findings that wait for verification (Candidate or Verification pending, with a test), oldest found first, at most `limit`. */
    async waiting(projectId: string, limit: number): Promise<CandidateFindingRecord[]> {
        const rows = await this.sql.all<FindingRow>(
            "SELECT * FROM candidate_findings WHERE project_id = ? AND state IN ('candidate', 'verification_pending') AND test_id IS NOT NULL ORDER BY first_seen_at, id LIMIT ?",
            projectId, Math.max(0, Math.floor(limit)),
        );
        return rows.map(toRecord);
    }

    /**
     * A project's findings, newest seen first; with `jobId`, those that run found first or last; with `jobIds` (an agent's runs), those
     * one of these runs found first or last. At most `limit` of them, and never more than CANDIDATE_FINDINGS_LIST_MAX (a limit that is
     * not a positive whole number is the cap).
     */
    async list(projectId: string, opts: { jobId?: string; jobIds?: readonly string[]; limit?: number } = {}): Promise<CandidateFindingRecord[]> {
        const limit = Number.isInteger(opts.limit) && opts.limit! > 0 ? Math.min(opts.limit!, CANDIDATE_FINDINGS_LIST_MAX) : CANDIDATE_FINDINGS_LIST_MAX;
        const run = opts.jobId ? " AND (first_job_id = ? OR last_job_id = ?)" : "";
        const runArgs = opts.jobId ? [opts.jobId, opts.jobId] : [];
        if (!opts.jobIds) return (await this.sql.all<FindingRow>(`SELECT * FROM candidate_findings WHERE project_id = ?${run} ORDER BY last_seen_at DESC, id LIMIT ?`, projectId, ...runArgs, limit)).map(toRecord);
        // A project's runs grow with every scheduled run: the ids go in chunks that stay under the drivers' bound-parameter limits, each
        // chunk's newest `limit`, then the newest `limit` of them all (a finding can come back from two chunks: first and last run).
        const byId = new Map<string, FindingRow>();
        for (let i = 0; i < opts.jobIds.length; i += 400) {
            const ids = opts.jobIds.slice(i, i + 400);
            const marks = ids.map(() => "?").join(",");
            const rows = await this.sql.all<FindingRow>(
                `SELECT * FROM candidate_findings WHERE project_id = ?${run} AND (first_job_id IN (${marks}) OR last_job_id IN (${marks})) ORDER BY last_seen_at DESC, id LIMIT ?`,
                projectId, ...runArgs, ...ids, ...ids, limit,
            );
            for (const r of rows) byId.set(r.id, r);
        }
        const newestFirst = (a: FindingRow, b: FindingRow) => (a.last_seen_at === b.last_seen_at ? (a.id < b.id ? -1 : a.id > b.id ? 1 : 0) : a.last_seen_at < b.last_seen_at ? 1 : -1);
        return [...byId.values()].sort(newestFirst).slice(0, limit).map(toRecord);
    }

    /** Every finding of these tests, newest seen first, with no cap; with `jobId`, those that run found first or last. */
    async ofTests(projectId: string, testIds: readonly string[], jobId?: string): Promise<CandidateFindingRecord[]> {
        if (!testIds.length) return [];
        const run = jobId ? " AND (first_job_id = ? OR last_job_id = ?)" : "";
        const rows = await this.sql.all<FindingRow>(
            `SELECT * FROM candidate_findings WHERE project_id = ? AND test_id IN (${testIds.map(() => "?").join(",")})${run} ORDER BY last_seen_at DESC, id`,
            projectId, ...testIds, ...(jobId ? [jobId, jobId] : []),
        );
        return rows.map(toRecord);
    }

    /** Every finding of the project in one of these states, with no cap (list() keeps the newest 500 only). */
    async inStates(projectId: string, states: readonly string[]): Promise<CandidateFindingRecord[]> {
        if (!states.length) return [];
        const rows = await this.sql.all<FindingRow>(`SELECT * FROM candidate_findings WHERE project_id = ? AND state IN (${states.map(() => "?").join(",")}) ORDER BY last_seen_at DESC, id`, projectId, ...states);
        return rows.map(toRecord);
    }

    async get(projectId: string, id: string): Promise<CandidateFindingRecord | undefined> {
        const row = await this.sql.get<FindingRow>("SELECT * FROM candidate_findings WHERE id = ? AND project_id = ?", id, projectId);
        return row ? toRecord(row) : undefined;
    }

    /**
     * Moves the finding to `to` when the lifecycle table lets `by` do it (with the reason the state needs), recording the facts in `set`
     * and one history event, in one transaction. Undefined when the project has no such finding; a refused move throws its sentence and
     * changes nothing. The reason is redacted before it is stored. `stepFault` is validation/test-fault.ts's sentence when the failure is the
     * test's own step (the lifecycle then refuses the defect path).
     */
    async transition(
        projectId: string,
        id: string,
        input: { to: FindingState; by: Actor; actor?: { id?: string | null; label: string }; reason?: string | null; stepFault?: string | null; fact?: boolean; set?: FindingFacts },
    ): Promise<CandidateFindingRecord | undefined> {
        const reason = input.reason?.trim() ? redactText(input.reason, REASON_MAX) : null;
        const at = this.now();
        return this.sql.tx(async (t) => {
            const cur = await t.get<FindingRow>("SELECT * FROM candidate_findings WHERE id = ? AND project_id = ?", id, projectId);
            if (!cur) return undefined;
            if (!(FINDING_STATES as readonly string[]).includes(input.to)) throw new Error(`"${input.to}" is not a finding state.`);
            // The engine confirms only at high confidence: the level is the one this move sets, else the one already stored.
            const confidence = (input.set?.confidence ?? (cur.confidence_json === null ? null : (JSON.parse(cur.confidence_json) as ConfidenceScore)))?.confidence;
            const refusal = checkTransition({ from: cur.state as FindingState, to: input.to, by: input.by, reason, stepFault: input.stepFault, confidence, fact: input.fact });
            if (refusal) throw new Error(refusal);
            const f = input.set ?? {};
            await t.run(
                "UPDATE candidate_findings SET state = ?, class = ?, severity = ?, confidence_json = ?, attempts_json = ?, app_version = ?, updated_at = ? WHERE id = ? AND project_id = ?",
                input.to,
                f.findingClass !== undefined ? f.findingClass : cur.class,
                f.severity !== undefined ? f.severity : cur.severity,
                f.confidence !== undefined ? JSON.stringify(f.confidence) : cur.confidence_json,
                f.attempts !== undefined ? JSON.stringify(f.attempts) : cur.attempts_json,
                f.appVersion !== undefined ? f.appVersion : cur.app_version,
                at, id, projectId,
            );
            const last = await t.get<{ n: number | string | null }>("SELECT MAX(seq) AS n FROM finding_events WHERE finding_id = ?", id);
            await t.run(
                "INSERT INTO finding_events (id, project_id, finding_id, seq, at, actor, actor_id, by_kind, from_state, to_state, reason) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
                randomUUID(), projectId, id, Number(last?.n ?? 0) + 1, at, input.actor?.label ?? "Engine", input.actor?.id ?? null, input.by, cur.state, input.to, reason,
            );
            return toRecord((await t.get<FindingRow>("SELECT * FROM candidate_findings WHERE id = ? AND project_id = ?", id, projectId))!);
        });
    }

    /**
     * One history event that moves nothing (a fix claimed, a fix that still reproduces): from and to are the finding's state. False when the
     * project has no such finding. The reason is redacted before it is stored.
     */
    async note(projectId: string, id: string, input: { by: Actor; actor?: { id?: string | null; label: string }; reason: string }): Promise<boolean> {
        const reason = redactText(input.reason, REASON_MAX);
        return this.sql.tx(async (t) => {
            const cur = await t.get<{ state: string }>("SELECT state FROM candidate_findings WHERE id = ? AND project_id = ?", id, projectId);
            if (!cur) return false;
            const last = await t.get<{ n: number | string | null }>("SELECT MAX(seq) AS n FROM finding_events WHERE finding_id = ?", id);
            await t.run(
                "INSERT INTO finding_events (id, project_id, finding_id, seq, at, actor, actor_id, by_kind, from_state, to_state, reason) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
                randomUUID(), projectId, id, Number(last?.n ?? 0) + 1, this.now(), input.actor?.label ?? "Engine", input.actor?.id ?? null, input.by, cur.state, cur.state, reason,
            );
            return true;
        });
    }

    /** The finding's lifecycle events, oldest first; none when the project has no such finding. */
    async history(projectId: string, id: string): Promise<FindingEvent[]> {
        const rows = await this.sql.all<{ seq: number | string; at: string; actor: string; actor_id: string | null; by_kind: string; from_state: string | null; to_state: string; reason: string | null }>(
            "SELECT seq, at, actor, actor_id, by_kind, from_state, to_state, reason FROM finding_events WHERE project_id = ? AND finding_id = ? ORDER BY seq",
            projectId, id,
        );
        return rows.map((r) => ({ seq: Number(r.seq), at: r.at, actor: r.actor, actorId: r.actor_id, by: r.by_kind as Actor, from: r.from_state as FindingState | null, to: r.to_state as FindingState, reason: r.reason }));
    }

    /** Keeps the likely cause on these findings of the project (a group's members share it); moves nothing, adds no history. */
    async setRootCause(projectId: string, findingIds: readonly string[], rc: RootCause): Promise<void> {
        const json = JSON.stringify(rc);
        await this.sql.tx(async (t) => {
            for (const id of new Set(findingIds)) await t.run("UPDATE candidate_findings SET root_cause_json = ? WHERE id = ? AND project_id = ?", json, id, projectId);
        });
    }

    /** A new duplicate group of these findings (each leaves the group it was in); every id must be a finding of the project. */
    async group(projectId: string, findingIds: string[], signature: unknown): Promise<FindingGroup> {
        const ids = [...new Set(findingIds)];
        if (ids.length === 0) throw new Error("A group needs at least one finding.");
        const at = this.now();
        const id = randomUUID();
        await this.sql.tx(async (t) => {
            for (const f of ids) if (!(await t.get("SELECT 1 AS ok FROM candidate_findings WHERE id = ? AND project_id = ?", f, projectId))) throw new Error("That finding is not in this project.");
            await t.run("INSERT INTO finding_groups (id, project_id, signature_json, created_at, updated_at) VALUES (?,?,?,?,?)", id, projectId, JSON.stringify(signature ?? null), at, at);
            for (const f of ids) await t.run("UPDATE candidate_findings SET group_id = ?, updated_at = ? WHERE id = ? AND project_id = ?", id, at, f, projectId);
        });
        return { id, projectId, signature: signature ?? null, findingIds: ids, createdAt: at, updatedAt: at };
    }

    /** These findings join an existing duplicate group of the project (each leaves the group it was in). */
    async addToGroup(projectId: string, groupId: string, findingIds: string[]): Promise<void> {
        const ids = [...new Set(findingIds)];
        const at = this.now();
        await this.sql.tx(async (t) => {
            if (!(await t.get("SELECT 1 AS ok FROM finding_groups WHERE id = ? AND project_id = ?", groupId, projectId))) throw new Error("That group is not in this project.");
            for (const f of ids) if (!(await t.get("SELECT 1 AS ok FROM candidate_findings WHERE id = ? AND project_id = ?", f, projectId))) throw new Error("That finding is not in this project.");
            for (const f of ids) await t.run("UPDATE candidate_findings SET group_id = ?, updated_at = ? WHERE id = ? AND project_id = ?", groupId, at, f, projectId);
            await t.run("UPDATE finding_groups SET updated_at = ? WHERE id = ?", at, groupId);
        });
    }

    /** The project's duplicate groups, newest first, each with its members (a group whose members all moved on has none). */
    async groups(projectId: string): Promise<FindingGroup[]> {
        const groups = await this.sql.all<{ id: string; signature_json: string; created_at: string; updated_at: string }>(
            "SELECT id, signature_json, created_at, updated_at FROM finding_groups WHERE project_id = ? ORDER BY created_at DESC, id LIMIT ?",
            projectId, CANDIDATE_FINDINGS_LIST_MAX,
        );
        const members = await this.sql.all<{ id: string; group_id: string }>("SELECT id, group_id FROM candidate_findings WHERE project_id = ? AND group_id IS NOT NULL ORDER BY first_seen_at, id", projectId);
        return groups.map((g) => ({ id: g.id, projectId, signature: JSON.parse(g.signature_json), findingIds: members.filter((m) => m.group_id === g.id).map((m) => m.id), createdAt: g.created_at, updatedAt: g.updated_at }));
    }
}
