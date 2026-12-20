/**
 * One run, test by test: what the run meant to do, what each test did in it, and what changed since the tests last ran.
 *
 * Everything here is read from rows the run already wrote (the job, its test executions, its events); nothing is stored for it.
 * That keeps the answer true for a run that is still going (tests without a result are "waiting" or "running"), for one that was
 * stopped (tests that did not get to run say so, and keep the result they had before) and for one from long ago.
 *
 * What it can and cannot say, plainly:
 *   - A test is "running" or "waiting" only as far as the platform knows: scripts that run on this server or on a runner are
 *     executed together and their results are recorded when they finish, so while they run no test has a result yet.
 *   - The reason of a failing test is the test's current reason when this run is the latest run of that test, otherwise the first
 *     line of the error this run recorded.
 */
import { TERMINAL_STATES, type JobRow, type Repo, type TestRow } from "../repo.js";
import type { Db, Row } from "../db/db.js";
import { ReviewStore } from "../reviews/store.js";
import { DEPENDENCY_CHANGED } from "../reviews/approval-deps.js";

export type RunTestState = "waiting" | "running" | "passed" | "failed" | "finding" | "not_run";

export interface RunTestRow {
    id: string;
    testId: string;
    title: string;
    suite: string;
    state: RunTestState;
    /** Why a test failed, found something, or did not run. One short plain line. */
    reason?: string;
    durationMs?: number;
    /** Passed, but only on a re-run after failing in this run. */
    flaky?: true;
    /** What the run kept to show what the test did: its screenshots and recording (web tests), for GET /api/artifacts/:id. */
    proof?: RunProof[];
}

/** One file of a test's proof. `moment`: when the screenshot was taken. `removedAt`: the retention policy removed the file then. */
export interface RunProof {
    id: string;
    kind: "screenshot" | "video";
    moment?: "end" | "failure";
    removedAt?: string;
    /** Why it was removed (the row's `pruned_reason`, e.g. "recording-age" for the 7 days recordings are kept). */
    removedReason?: string;
}

/** A test the run left out because it has no approved version, or because a shared part it uses changed after its approval. */
export interface HeldBackTest {
    id: string;
    testId: string;
    title: string;
    /** The version waiting for review, for the link to it. */
    version: number | null;
    /** Only when a shared part it uses changed after approval: what to do (otherwise it waits for a first approval). */
    reason?: string;
}

export interface RunCounts {
    /** Tests the run meant to run (or, for an exploration, the tests it created). */
    planned: number;
    /** Tests that produced a result in this run. */
    ran: number;
    passed: number;
    failed: number;
    findings: number;
    running: number;
    waiting: number;
    /** Tests that did not get to run (the run was stopped, or the test could not run here). */
    notRun: number;
}

export interface RunChange {
    id: string;
    testId: string;
    title: string;
    reason?: string;
}

export interface RunDetail {
    jobId: string;
    projectId: string;
    mode: string;
    active: boolean;
    counts: RunCounts;
    tests: RunTestRow[];
    /** Tests left out because they are waiting for approval: drafts never run. */
    heldBack: HeldBackTest[];
    /** Who started it: a person, a schedule, a deploy pipeline, or a run sequence. */
    startedBy: { kind: "person" | "schedule" | "deploy" | "sequence"; label?: string };
    /** Compared with the previous result of each test that ran. Null when nothing ran before or the run is not a plain re-run. */
    changes: { comparedWith: { jobId: string; at: string }; newlyFailing: RunChange[]; newlyPassing: RunChange[] } | null;
    /** A verification job only (a fix check, or a run's findings verified): what it did and, once it ended, how it went (its last verdict event). */
    verification?: { what: string; result: string | null };
}

const MAX_REASON = 240;
const MAX_TESTS = 2000;

/** One plain line: no colour codes, no line breaks, not endless. */
const oneLine = (s: string | null | undefined): string | undefined => {
    const t = (s ?? "")
        .replace(/\u001b\[[0-9;]*m/g, "")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, MAX_REASON);
    return t || undefined;
};

/** The tests a run is about, in test-id order. */
function plannedTests(repo: Repo, job: JobRow): TestRow[] {
    const mode = job.options.mode ?? "generate";
    if (mode === "validate" || mode === "variants" || mode === "environment") {
        const seen = new Set<string>();
        const out: TestRow[] = [];
        for (const id of job.options.testIds ?? []) {
            if (seen.has(id)) continue;
            seen.add(id);
            const t = repo.getTest(id);
            if (t && t.projectId === job.projectId) out.push(t);
            if (out.length >= MAX_TESTS) break;
        }
        return out.sort((a, b) => a.testKey.localeCompare(b.testKey, undefined, { numeric: true }));
    }
    const made = repo.listTests(job.projectId, { jobId: job.id });
    // A creation that continued stopped ones also runs the tests they made and had not run yet (explore-resume.ts): those are this run's too.
    for (const earlier of job.options.carryFrom ?? []) {
        for (const t of repo.listTests(job.projectId, { jobId: earlier })) {
            const ranHere = repo.db.get("SELECT 1 AS x FROM test_executions WHERE job_id = ? AND test_case_id = ? LIMIT 1", job.id, t.id);
            if (ranHere || t.validationStatus === "PENDING" || t.validationStatus === "VALIDATING") made.push(t);
        }
    }
    const rewritten = job.options.rewriteTestId ? repo.getTest(job.options.rewriteTestId) : undefined;
    return (rewritten && rewritten.projectId === job.projectId && !made.some((t) => t.id === rewritten.id) ? [...made, rewritten] : made).slice(0, MAX_TESTS);
}

interface Verdict {
    state: "passed" | "failed" | "finding" | "not_run";
    /** The execution the verdict is read from (one per run, except a browser check, which has one per browser). */
    executionId?: string;
    reason?: string;
    durationMs?: number;
    flaky?: boolean;
}

/** The newest result of every test in this run, from the executions the run wrote. */
function verdicts(db: Db, job: JobRow, tests: TestRow[]): Map<string, Verdict> {
    const mode = job.options.mode ?? "generate";
    const rows = db.all<Row>(
        "SELECT id, test_case_id, script_id, attempt, status, duration_ms, error, started_at, variant, environment FROM test_executions WHERE job_id = ? ORDER BY test_case_id, COALESCE(finished_at, started_at), attempt",
        job.id,
    );
    const byTest = new Map<string, Row[]>();
    for (const r of rows) {
        const wanted = mode === "environment" ? r.environment != null : mode === "variants" ? r.variant != null : r.variant == null && r.environment == null;
        if (!wanted) continue;
        (byTest.get(r.test_case_id) ?? byTest.set(r.test_case_id, []).get(r.test_case_id)!).push(r);
    }
    const out = new Map<string, Verdict>();
    // What this run recorded: its saved per-test results (kept for the newest runs), else a candidate finding it first or last saw.
    let saved: Map<string, string> | undefined;
    const foundThen = (testId: string): boolean => {
        saved ??= new Map((JSON.parse(db.get<Row>("SELECT results_json FROM run_summaries WHERE job_id = ?", job.id)?.results_json ?? "[]") as Array<{ id: string; s: string }>).map((r) => [r.id, r.s]));
        const s = saved.get(testId);
        if (s) return s === "r";
        return Boolean(db.get("SELECT 1 AS ok FROM candidate_findings WHERE test_id = ? AND (first_job_id = ? OR last_job_id = ?) LIMIT 1", testId, job.id, job.id));
    };
    for (const t of tests) {
        const mine = byTest.get(t.id);
        if (!mine?.length) continue;
        if (mode === "environment") {
            const last = mine.at(-1)!;
            if (last.status === "passed") out.set(t.id, { state: "passed", executionId: String(last.id), durationMs: last.duration_ms ?? undefined });
            else if (last.status === "skipped") out.set(t.id, { state: "not_run", reason: oneLine(last.error) });
            else out.set(t.id, { state: last.status === "finding" ? "finding" : "failed", executionId: String(last.id), reason: oneLine(last.error), durationMs: last.duration_ms ?? undefined });
            continue;
        }
        if (mode === "variants") {
            const failed = mine.filter((r) => r.status === "failed");
            const passed = mine.filter((r) => r.status === "passed");
            if (failed.length) out.set(t.id, { state: "failed", reason: oneLine(`Fails on ${failed.map((r) => r.variant).join(", ")}`) });
            else if (passed.length) out.set(t.id, { state: "passed" });
            else out.set(t.id, { state: "not_run", reason: oneLine(mine.at(-1)!.error) });
            continue;
        }
        const ran = mine.filter((r) => r.status !== "skipped");
        const last = ran.at(-1);
        if (!last) continue;
        if (last.status === "passed") {
            // Unreliable as the trends count it (quality/trends.ts): a failure of the same script; a pass after a repair is not.
            out.set(t.id, { state: "passed", executionId: String(last.id), durationMs: last.duration_ms ?? undefined, ...(ran.some((r) => r.status !== "passed" && r.script_id === last.script_id) ? { flaky: true } : {}) });
            continue;
        }
        // A failure is a finding when the test says so now and this run is the newest run of the test; an older run keeps what it recorded.
        const newest = db.get<Row>("SELECT job_id FROM test_executions WHERE test_case_id = ? AND variant IS NULL AND environment IS NULL ORDER BY COALESCE(finished_at, started_at) DESC, attempt DESC LIMIT 1", t.id);
        const latest = newest?.job_id === job.id;
        out.set(t.id, {
            state: (latest ? t.validationStatus === "NEEDS_REVIEW" : foundThen(t.id)) ? "finding" : "failed",
            executionId: String(last.id),
            reason: oneLine(latest ? (t.validationReason ?? last.error) : last.error),
            durationMs: last.duration_ms ?? undefined,
        });
    }
    return out;
}

/** Why a test was left out, when the run said so ("API-007 was not run. ..."): the first such event that starts with the test's id. */
function notRunReasons(db: Db, job: JobRow, tests: TestRow[]): Map<string, string> {
    const out = new Map<string, string>();
    const events = db.all<Row>(
        "SELECT message FROM agent_events WHERE job_id = ? AND kind IN ('validation_not_executed','test_unrunnable','load_skipped','custom_skipped','plugin_skipped','test_missing','sign_in_missing') ORDER BY id LIMIT 500",
        job.id,
    );
    for (const t of tests) {
        const hit = events.find((e) => {
            const m = String(e.message);
            return m.startsWith(`${t.testKey} `) || m.startsWith(`${t.testKey}:`);
        });
        if (hit) out.set(t.id, oneLine(String(hit.message).slice(t.testKey.length).replace(/^[:\s]+/, ""))!);
    }
    return out;
}

const startedBy = (db: Db, job: JobRow): RunDetail["startedBy"] => {
    const o = job.options;
    if (o.runbookRunId) return { kind: "sequence" };
    if (o.trigger === "schedule") {
        const name = o.scheduleId ? db.get<Row>("SELECT name FROM schedules WHERE id = ?", o.scheduleId)?.name : undefined;
        return { kind: "schedule", ...(name ? { label: String(name) } : {}) };
    }
    if (o.trigger === "deploy") {
        const label = o.deploy?.label ?? o.deploy?.commit;
        return { kind: "deploy", ...(label ? { label: String(label).slice(0, 80) } : {}) };
    }
    return { kind: "person" };
};

/** What changed: each test that ran, against the result it had in an earlier run (any earlier plain run of that test). */
function changesSince(db: Db, job: JobRow, tests: TestRow[], now: Map<string, Verdict>): RunDetail["changes"] {
    const mode = job.options.mode ?? "generate";
    if (mode !== "validate") return null;
    const newlyFailing: RunChange[] = [];
    const newlyPassing: RunChange[] = [];
    let compared: { jobId: string; at: string } | null = null;
    for (const t of tests) {
        const v = now.get(t.id);
        if (!v || v.state === "not_run") continue;
        const first = db.get<Row>("SELECT MIN(COALESCE(finished_at, started_at)) AS at FROM test_executions WHERE job_id = ? AND test_case_id = ? AND variant IS NULL AND environment IS NULL", job.id, t.id)?.at;
        if (!first) continue;
        const before = db.get<Row>(
            `SELECT job_id, status, COALESCE(finished_at, started_at) AS at FROM test_executions
              WHERE test_case_id = ? AND variant IS NULL AND environment IS NULL AND status != 'skipped' AND (job_id IS NULL OR job_id != ?) AND COALESCE(finished_at, started_at) < ?
              ORDER BY COALESCE(finished_at, started_at) DESC, attempt DESC LIMIT 1`,
            t.id,
            job.id,
            first,
        );
        if (!before) continue;
        if (!compared || String(before.at) > compared.at) compared = { jobId: String(before.job_id ?? ""), at: String(before.at) };
        const wasPassing = before.status === "passed";
        const isPassing = v.state === "passed";
        const row: RunChange = { id: t.id, testId: t.testKey, title: t.title, ...(v.reason ? { reason: v.reason } : {}) };
        if (wasPassing && !isPassing) newlyFailing.push(row);
        else if (!wasPassing && isPassing) newlyPassing.push({ id: t.id, testId: t.testKey, title: t.title });
    }
    return compared ? { comparedWith: compared, newlyFailing, newlyPassing } : null;
}

/** The screenshots and recording of the execution a test's result comes from, in the order they were stored. */
function proofOf(db: Db, v: Verdict): RunProof[] {
    if (!v.executionId) return [];
    const rows = db.all<Row>(`SELECT id, kind, pruned_at, pruned_reason FROM artifacts WHERE execution_id = ? AND kind IN ('screenshot', 'video') ORDER BY created_at, ${db.dialect.insertionOrder()} LIMIT 12`, v.executionId);
    return rows.map((r) => ({
        id: String(r.id),
        kind: r.kind === "video" ? "video" : "screenshot",
        ...(r.kind === "screenshot" ? { moment: v.state === "passed" ? ("end" as const) : ("failure" as const) } : {}),
        ...(r.pruned_at ? { removedAt: String(r.pruned_at), ...(r.pruned_reason ? { removedReason: String(r.pruned_reason) } : {}) } : {}),
    }));
}

const HELD_BACK_REASON = "Waiting for approval: only approved versions run.";

/** The tests this run recorded as held back (review-store.ts `pinRun`), even after they were moved or their draft was decided. */
function heldBackTests(repo: Repo, job: JobRow): HeldBackTest[] {
    const reviews = new ReviewStore(repo.db);
    const out: HeldBackTest[] = [];
    for (const r of reviews.runVersions(job.id)) {
        if (r.outcome !== "waiting" && r.outcome !== "changed") continue;
        const t = repo.getTest(r.testId);
        if (t && t.projectId === job.projectId) out.push({ id: t.id, testId: t.testKey, title: t.title, version: reviews.latest(t.id)?.version ?? null, ...(r.outcome === "changed" ? { reason: DEPENDENCY_CHANGED } : {}) });
    }
    return out.sort((a, b) => a.testId.localeCompare(b.testId, undefined, { numeric: true }));
}

/**
 * The tests a run was given and did not run (held back for approval, or not run for another reason), each with why. `held`: held because
 * a shared part it uses changed after approval, which fails a pipeline's gate; a first draft waiting does not.
 */
export function leftOutTests(repo: Repo, job: JobRow): Array<{ id: string; testId: string; title: string; why: string; held: boolean }> {
    const ran = new Set(repo.db.all<Row>("SELECT DISTINCT test_case_id FROM test_executions WHERE job_id = ? AND status != 'skipped'", job.id).map((r) => String(r.test_case_id)));
    const tests = [...new Set(job.options.testIds ?? [])]
        .filter((id) => !ran.has(id))
        .map((id) => repo.getTest(id))
        .filter((t): t is TestRow => t !== undefined && t.projectId === job.projectId);
    const heldBack = new Map(heldBackTests(repo, job).map((t) => [t.id, t]));
    const why = notRunReasons(repo.db, job, tests);
    return tests.map((t) => {
        const h = heldBack.get(t.id);
        return { id: t.id, testId: t.testKey, title: t.title, why: h ? (h.reason ?? HELD_BACK_REASON) : (why.get(t.id) ?? "It did not run."), held: Boolean(h?.reason) };
    });
}

export function buildRunDetail(repo: Repo, job: JobRow): RunDetail {
    const db = repo.db;
    const tests = plannedTests(repo, job);
    const heldBack = heldBackTests(repo, job);
    const held = new Map(heldBack.map((t) => [t.id, t.reason ?? HELD_BACK_REASON]));
    // Waiting in the queue counts as going: the run has not ended.
    const active = !TERMINAL_STATES.includes(job.status);
    const got = verdicts(db, job, tests);
    const why = active ? new Map<string, string>() : notRunReasons(db, job, tests);
    const mode = job.options.mode ?? "generate";
    const started = job.status !== "QUEUED";

    const rows: RunTestRow[] = tests.map((t) => {
        const v = got.get(t.id);
        const base = { id: t.id, testId: t.testKey, title: t.title, suite: t.suite };
        if (v) {
            const proof = proofOf(db, v);
            return { ...base, state: v.state, ...(v.reason ? { reason: v.reason } : {}), ...(v.durationMs !== undefined ? { durationMs: v.durationMs } : {}), ...(v.flaky ? { flaky: true as const } : {}), ...(proof.length ? { proof } : {}) };
        }
        if (held.has(t.id)) return { ...base, state: "not_run", reason: held.get(t.id)! };
        if (active) {
            // Scripts run together and are recorded when they finish: before that a test is waiting for the run to begin, or part of the run in progress.
            const running = started && (mode === "environment" || mode === "variants" ? true : t.validationStatus === "VALIDATING");
            return { ...base, state: running ? "running" : "waiting" };
        }
        const reason = why.get(t.id);
        return { ...base, state: "not_run", ...(reason ? { reason } : {}) };
    });

    const n = (s: RunTestState) => rows.filter((r) => r.state === s).length;
    const counts: RunCounts = { planned: rows.length, ran: n("passed") + n("failed") + n("finding"), passed: n("passed"), failed: n("failed"), findings: n("finding"), running: n("running"), waiting: n("waiting"), notRun: n("not_run") };

    // Failures first, then findings, then what is still going, then the passes: what needs a person is at the top.
    const order: Record<RunTestState, number> = { failed: 0, finding: 1, running: 2, waiting: 3, not_run: 4, passed: 5 };
    rows.sort((a, b) => order[a.state] - order[b.state] || a.testId.localeCompare(b.testId, undefined, { numeric: true }));

    return { jobId: job.id, projectId: job.projectId, mode, active, counts, tests: rows, heldBack, startedBy: startedBy(db, job), changes: changesSince(db, job, tests, got), ...(mode === "verify" ? { verification: verificationOf(repo, job) } : {}) };
}

/** What a verification job did, in the words job-runner.ts runVerifyJob reports it with, and its result line (null until it ends). */
function verificationOf(repo: Repo, job: JobRow): NonNullable<RunDetail["verification"]> {
    const fix = job.options.fixCheck;
    const n = fix ? fix.findingIds.length : 0;
    const what = fix
        ? `Ran the test of ${n === 1 ? "a finding" : `${n} findings`} again to check the fix ${fix.source} claimed${fix.headSha ? ` (build ${fix.headSha.slice(0, 7)})` : ""}. A finding is Fixed only when every attempt passes.`
        : `Ran the tests of the findings of run ${(job.options.verifyJobId ?? "").slice(0, 8)} again, to see whether each reproduces.`;
    const result = repo.db.get<{ message: string }>("SELECT message FROM agent_events WHERE job_id = ? AND kind = 'finding_verification' ORDER BY id DESC LIMIT 1", job.id)?.message ?? null;
    return { what, result };
}
