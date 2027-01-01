/**
 * The API Testing Agent's outcome (SPEC §3; owner 2026-11-25: "only test the APIs and show results, PASS and FAIL"): one table of its API
 * tests (method, path, the status and contract each expects, PASS or FAIL, and for a failure what was sent and what came back) and its
 * verified API findings. Computed on read from what its runs saved: the API tests the engine made (orchestrator.ts persistNew,
 * meta.endpoint), the statuses each run saw (drift-store.ts api_snapshots), and the findings of its tests (candidate_findings, verified
 * states only). A newer run's tests of an endpoint replace an older run's; a stopped run's part counts.
 */
import { CONTRACT_FAILURE_PREFIX } from "../../engine/contracts/check.js";
import { operationKey } from "../../engine/contracts/drift.js";
import { reproduction } from "../../engine/findings/classify.js";
import { dismissedTests } from "./dismissed.js";
import { STATE_LABEL, toReviewReason, type FindingState } from "../../engine/findings/lifecycle.js";
import type { TestSpec } from "../../engine/spec/schema.js";
import { jobBelongsTo } from "../testing-agents/workspace.js";
import { CandidateFindingStore } from "../findings/candidate-finding-store.js";
import { listSnapshots } from "../quality/drift-store.js";
import { fromCandidate, hideSecrets } from "../findings/adapters.js";
import type { JobRow, TestRow } from "../repo.js";
import { counted, type AgentOutcomeCtx, type WorkspaceOutcomeModule } from "./types.js";
import { apiTitle, judgeSignIn, problemsOf, type ApiProblem } from "./api-problems.js";
import { statedExpectation, VERIFIED_STATES as VERIFIED } from "./security.js";

export type ContractMatch = "matches" | "differs" | "not-checked";
export type ApiResult = "pass" | "fail" | "not-run";

/** What a failed API test sent and what came back: the request as the test states it, the statuses answered, and why it failed. */
export interface ApiEvidence {
    /** The call the failing check judged (the last call at or before the step that failed). */
    request: { method: string; path: string; query: Record<string, string> | null; body: string | null };
    /** Every call the test sends, in order, in words: a multi-call check (a sign-in limit, a workflow) is repeated only by all of them. */
    calls?: string[];
    response: { statuses: number[]; reason: string };
}

export interface ApiTestRow {
    testId: string;
    testKey: string;
    title: string;
    method: string;
    path: string;
    /** The status the test expects ("200", "2xx"), or null when it checks none. */
    expectedStatus: string | null;
    contract: ContractMatch;
    /** What differs from the document, when it differs. */
    contractNote: string | null;
    result: ApiResult;
    /** A failure the run judged the test's own (its data or set-up, "could not be validated"), not an answer the application got wrong. */
    couldNotValidate?: boolean;
    /** A failed test whose finding is not an application defect yet: why it is listed to review, not as a problem. */
    toReview?: string;
    /** A failed test whose every finding a person marked "not a bug": the sentence that says so. */
    dismissed?: string;
    /** The run this row comes from. */
    jobId: string;
    /** The statuses that run saw for its endpoint (the report's and the Workspace card's "actual"). */
    answered: number[];
    /** A failed test's evidence; null otherwise. */
    evidence: ApiEvidence | null;
    /** What kind of check the test is, from its tags (api/test-specs.ts, workflows.ts): happy-path, auth, validation, boundary, not-found, workflow… */
    checks?: string[];
    /** The status this test was judged on, when the run kept it. */
    got?: number;
    /** Whether its judged call was sent with the project's sign-in. */
    auth?: "none" | "sent";
    /** The named test account it signs in as; absent for the project's own. */
    account?: string;
    /** A 401 on a signed-in call (api-problems.ts judgeSignIn): this call's own refusal, or the sign-in that did not hold. */
    signIn?: "refused" | "ended" | "never";
    /** Why that sign-in did not hold, in plain words; absent when the run kept nothing that says so. */
    signInWhy?: string;
}

export interface ApiFinding {
    id: string;
    testId: string;
    endpoint: string | null;
    title: string;
    state: FindingState;
    stateLabel: string;
    severity: string | null;
    expected: string;
    observed: string;
    /** Attempts that failed the same way, of all attempts. */
    reproduced: { same: number; of: number };
    /** The runs that found it first and last (for the report's evidence scope). */
    firstJobId?: string | null;
    lastJobId?: string | null;
}

export interface ApiOutcome {
    runs: number;
    /** One run's report (`?run=`): which run, numbered as in the Runs list. */
    run?: { jobId: string; number: number; status: JobRow["status"]; createdAt: string };
    /** The result in one sentence, the first card's title. */
    title?: string;
    /** The Workspace card's line: that sentence and the counts. */
    headline: string;
    /** The counts the card's headline and the Outcome tab both say. */
    summary: { tests: number; passed: number; failed: number; notRun: number };
    tests: ApiTestRow[];
    findings: ApiFinding[];
    /** The failed tests and the findings as problems, one per cause. */
    problems?: ApiProblem[];
    /**
     * What the newest run left untested, and why, in words (its generation events): calls that change data, event streams, checks past the
     * per-call limit; `count` calls, workflows or checks each, `changesData` the ones a setting leaves out.
     */
    notTested?: Array<{ jobId: string; text: string; count?: number; changesData?: boolean }>;
}

/**
 * This agent's own tests in a run: API tests that are not another agent's checks (security, access, speed, load). A check a test's
 * writing made from what the API did (meta security "functional": a secret in an answer, a sign-in limit) is the Security agent's when
 * the run is also a Security run (an older run that names no agent), else this agent's: each confirmed finding has one owner.
 */
const isApiTest = (t: TestRow, securityRun: boolean) =>
    t.kind === "api" && !["access", "performance", "load"].some((k) => t.generationMeta?.[k]) && (!t.generationMeta?.security || (t.generationMeta.security === "functional" && !securityRun));
const endpointOf = (t: TestRow): string | null => (typeof t.generationMeta?.endpoint === "string" ? t.generationMeta.endpoint : null);
const hasContract = (t: TestRow) => t.spec.steps.some((s) => s.action === "assertResponse" && (s as { check?: string }).check === "matchesSchema");
/** The contract check's own sentence, without its prefix, its advice and its severity tags. */
const contractNote = (reason: string) => reason.slice(reason.indexOf(CONTRACT_FAILURE_PREFIX) + CONTRACT_FAILURE_PREFIX.length).split(/^how to fix:/im)[0]!.replace(/\s*\[(?:high|medium|low)\]/g, "").trim();
const apiTestsOf = (ctx: AgentOutcomeCtx, job: JobRow) => {
    const securityRun = jobBelongsTo(job, "security");
    return ctx.p.repo.listTests(ctx.projectId, { jobId: job.id }).filter((t) => isApiTest(t, securityRun));
};
/**
 * The statuses a run saw for an endpoint. The snapshot keys a call by its templated address (drift.ts operationKey), which keeps an id
 * that does not look like one (`/products/p1`), so each `{}` of the endpoint's template matches any one segment.
 */
function statusesOf(ops: Record<string, { statuses: number[] }> | undefined, method: string, path: string): number[] {
    if (!ops) return [];
    const key = operationKey(method, path);
    if (ops[key]) return ops[key].statuses;
    const want = key.split(/[ /]/);
    const all = Object.entries(ops).filter(([k]) => {
        const got = k.split(/[ /]/);
        return got.length === want.length && want.every((w, i) => w === got[i] || w === "{}");
    });
    return [...new Set(all.flatMap(([, o]) => o.statuses))].sort((a, b) => a - b);
}

/** An engine message in words: no "Error:" prefix, and the relation check's saved values named for a person (backend-ops.ts, concurrency.ts). */
export const inWords = (text: string): string =>
    text
        .replace(/^Error:\s*/, "")
        .replace(/\$recordBefore\.([\w[\]*]+(?:\.[\w[\]*]+)*)/g, "$1 before the write")
        .replace(/\$listBefore\b/g, "the list before the write")
        // A field check that wanted the field absent (jsonType "undefined", api/test-specs.ts sensitive fields).
        .replace(/^Expected "undefined", got "(\w+)"$/, "The answer holds a field that should not be there (a $1 value)");

/** "METHOD /path" a test's title names: "POST /a/{id}: …" or "… (POST /a…)"; undefined when it names none. */
export function endpointIn(title: string): string | undefined {
    const m = /^([A-Z]{3,7} \/\S*): /.exec(title) ?? /\(([A-Z]{3,7} \/[^\s),]*)/.exec(title);
    return m?.[1];
}

const RESULT: Record<string, ApiResult> = { VALIDATED: "pass", FAILED_VALIDATION: "fail", NEEDS_REVIEW: "fail" };
type Step = TestSpec["steps"][number];
const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, max)}…` : text);
/** A call in words: what it is for, then the method, path and body (secret-named values hidden, {{placeholders}} kept). */
const callWords = (s: Extract<Step, { action: "request" }>) =>
    `${s.description ? `${s.description.replace(/[.\s]+$/, "")}: ` : ""}send ${s.method} ${s.path}${s.query ? `?${new URLSearchParams(s.query)}` : ""}${s.body === undefined ? "" : ` with ${clip(JSON.stringify(hideSecrets(s.body)), 300)}`}.`;

/** The index of the step the test's newest run failed at, when that run recorded one. */
function failedStepOf(ctx: AgentOutcomeCtx, testId: string): number | undefined {
    const r = ctx.p.repo.db.get<{ idx: number }>(
        "SELECT idx FROM test_execution_steps WHERE status = 'failed' AND execution_id = (SELECT id FROM test_executions WHERE test_case_id = ? AND variant IS NULL AND environment IS NULL ORDER BY started_at DESC LIMIT 1) ORDER BY idx LIMIT 1",
        testId,
    );
    return r ? Number(r.idx) : undefined;
}

function rowOf(t: TestRow, job: JobRow, ops: Record<string, { statuses: number[] }> | undefined, failedAt?: number): ApiTestRow {
    // The call the failing check judged: the last one at or before the failed step, else the last one (a multi-call test's first call is
    // often only its set-up, a sign-up), and the status check that follows it.
    const steps = t.spec.steps;
    const isReq = (s: Step): s is Extract<Step, { action: "request" }> => s.action === "request";
    const req = steps.slice(0, failedAt === undefined ? steps.length : failedAt + 1).findLast(isReq) ?? steps.findLast(isReq);
    const status = steps.slice(req ? steps.indexOf(req) + 1 : 0).find((s): s is Extract<Step, { action: "assertResponse" }> => s.action === "assertResponse" && (s.check === "status" || s.check === "statusClass"));
    const [method = req?.method ?? "", ...rest] = (endpointOf(t) ?? endpointIn(t.title) ?? `${req?.method ?? ""} ${req?.path ?? ""}`).split(" ");
    const path = rest.join(" ");
    const reason = t.validationReason ?? "";
    const contract: ContractMatch = reason.includes(CONTRACT_FAILURE_PREFIX) ? "differs" : hasContract(t) && t.validationStatus === "VALIDATED" ? "matches" : "not-checked";
    const result = RESULT[t.validationStatus] ?? "not-run";
    const answered = statusesOf(ops, method, path);
    const body = req?.body === undefined ? null : clip(typeof req.body === "string" ? req.body : JSON.stringify(req.body, null, 2), 2000);
    return {
        testId: t.id,
        testKey: t.testKey,
        title: t.title,
        method,
        path,
        // A status-class check may store the hundreds digit: "2" is said "2xx" ("2xx" stays as it is).
        expectedStatus: status?.expected === undefined ? null : status.check === "statusClass" && /^\d$/.test(String(status.expected)) ? `${String(status.expected)}xx` : String(status.expected),
        contract,
        contractNote: contract === "differs" ? contractNote(reason) : null,
        result,
        ...(t.validationStatus === "FAILED_VALIDATION" ? { couldNotValidate: true } : {}),
        jobId: job.id,
        answered,
        // A passed test's goes once the sign-in is judged (build).
        evidence: { request: { method: req?.method ?? method, path: req?.path ?? path, query: req?.query ?? null, body }, calls: steps.filter(isReq).map(callWords), response: { statuses: answered, reason: clip(reason.trim(), 1500) } },
        checks: t.spec.tags.filter((x) => x !== "api"),
        auth: req?.auth === "none" ? "none" : "sent",
        ...(t.spec.testData.signInAs ? { account: t.spec.testData.signInAs } : {}),
    };
}

/** Its API tests, the newest run's tests of an endpoint (or of a workflow, by its title) replacing an older run's. */
function testsOf(ctx: AgentOutcomeCtx, runs: JobRow[]): ApiTestRow[] {
    const snapshots = new Map(listSnapshots(ctx.p.db, ctx.projectId).map((s) => [s.jobId, s.operations]));
    const claimed = new Set<string>();
    const out: ApiTestRow[] = [];
    for (const job of runs) {
        const mine = new Set<string>();
        for (const t of apiTestsOf(ctx, job)) {
            const key = endpointOf(t) ?? t.title;
            if (claimed.has(key)) continue;
            mine.add(key);
            out.push(rowOf(t, job, snapshots.get(job.id), RESULT[t.validationStatus] === "fail" ? failedStepOf(ctx, t.id) : undefined));
        }
        for (const k of mine) claimed.add(k);
    }
    return out.sort((a, b) => a.path.localeCompare(b.path) || a.method.localeCompare(b.method) || a.testKey.localeCompare(b.testKey));
}

async function findingsOf(ctx: AgentOutcomeCtx, runs: JobRow[]): Promise<ApiFinding[]> {
    const tests = new Map(runs.flatMap((j) => apiTestsOf(ctx, j)).map((t) => [t.id, t]));
    const verified = await new CandidateFindingStore(ctx.p.sql).inStates(ctx.projectId, VERIFIED);
    return verified.flatMap((r) => {
        const t = r.testId ? tests.get(r.testId) : undefined;
        if (!t) return [];
        // The view redacts and cuts the texts (findings/adapters.ts).
        const v = fromCandidate(r, { id: t.id, title: t.title, spec: t.spec, meta: t.generationMeta, reason: t.validationReason });
        return [{ id: r.id, testId: t.id, endpoint: endpointOf(t), title: v.title, state: r.state, stateLabel: STATE_LABEL[r.state], severity: r.severity, expected: statedExpectation(v.expected.text), observed: inWords(v.observed), reproduced: reproduction(v.attempts), firstJobId: r.firstJobId, lastJobId: r.lastJobId }];
    });
}

/**
 * A failed test's own answers (repo-sink.ts saves them for a failed attempt), in place of every status its endpoint gave in that run:
 * the evidence then says what this test got back.
 */
async function ownAnswers(ctx: AgentOutcomeCtx, t: ApiTestRow): Promise<void> {
    if (!t.evidence || t.result !== "fail") return;
    const kept = ctx.p.repo.db.get<{ path: string }>("SELECT path FROM artifacts WHERE test_case_id = ? AND job_id = ? AND kind = 'responses' ORDER BY created_at DESC LIMIT 1", t.testId, t.jobId);
    const list: unknown = kept ? await ctx.p.store.getBytes(kept.path).then((b) => JSON.parse(b.toString("utf8")) as unknown).catch(() => []) : [];
    const statuses = (Array.isArray(list) ? list : []).map((x: { status?: unknown }) => x?.status).filter((s): s is number => typeof s === "number");
    if (statuses.length) t.evidence.response.statuses = statuses;
    // Without its own answers: the one in its reason, else the only status its endpoint gave.
    const said = /(?:\breturned|\banswered|, got)(?: HTTP)? (\d{3})\b/.exec(t.evidence.response.reason)?.[1];
    const got = statuses.at(-1) ?? (said ? Number(said) : t.answered.length === 1 ? t.answered[0] : undefined);
    if (got !== undefined) t.got = got;
}

/**
 * What the newest run of a test kept about its sign-in: how the exploration's sign-in failed (repo-sink.ts saveModel) and the events of
 * its checks (validator.ts, oauth.ts). Only read for the cause (api-problems.ts), never shown.
 */
function signInSaid(ctx: AgentOutcomeCtx, t: ApiTestRow): string {
    const { db } = ctx.p.repo;
    const jobId = db.get<{ job_id: string | null }>("SELECT job_id FROM test_executions WHERE test_case_id = ? AND variant IS NULL AND environment IS NULL ORDER BY started_at DESC LIMIT 1", t.testId)?.job_id ?? t.jobId;
    const token = db.get<{ kind: string }>("SELECT kind FROM agent_events WHERE job_id = ? AND kind IN ('oauth2_token_failed', 'oauth2_token_obtained', 'api_token_refused') ORDER BY id DESC LIMIT 1", jobId)?.kind ?? "";
    if (t.account) return token;
    const script = db.get<{ message: string }>("SELECT message FROM agent_events WHERE job_id = ? AND kind = 'api_sign_in_failed' ORDER BY id DESC LIMIT 1", jobId)?.message ?? "";
    const explored = (ctx.p.repo.getJob(jobId)?.progress as { signInFailed?: string } | undefined)?.signInFailed ?? "";
    return [token, script, explored].join("\n");
}

const CHANGES_DATA_OFF = "“Include API tests that change data” is off in What the agents need";
/** The newest run's generation events that say what it did not test (orchestrator.ts 4b): one sentence each. */
function notTestedOf(ctx: AgentOutcomeCtx, job: JobRow | undefined): NonNullable<ApiOutcome["notTested"]> {
    if (!job) return [];
    let calls = 0;
    let flows = 0;
    const out: NonNullable<ApiOutcome["notTested"]> = [];
    for (const e of ctx.p.repo.listEvents(job.id, 0, 5000) as Array<{ kind: string; message: string }>) {
        if (e.kind === "api_mutating_skipped") calls = Number(/^Skipped (\d+) /.exec(e.message)?.[1] ?? 0);
        else if (e.kind === "api_workflows_generated") flows = Number(/; (\d+) state-changing workflows skipped/.exec(e.message)?.[1] ?? 0);
        else if (e.kind === "api_endpoint_skipped" || e.kind === "api_cases_capped") out.push({ jobId: job.id, text: `${e.message.replace(/\.$/, "")}.`, count: e.kind === "api_cases_capped" ? Number(/: (\d+) more checks /.exec(e.message)?.[1] ?? 1) : 1 });
    }
    const parts = [calls ? counted(calls, "API call") : null, flows ? counted(flows, "workflow") : null].filter(Boolean);
    if (parts.length) out.unshift({ jobId: job.id, text: `${parts.join(" and ")} that change data ${calls + flows === 1 ? "was" : "were"} not tested: ${CHANGES_DATA_OFF}.`, count: calls + flows, changesData: true });
    return out;
}

async function build(ctx: AgentOutcomeCtx, runs: JobRow[]): Promise<ApiOutcome> {
    const tests = testsOf(ctx, runs);
    await Promise.all(tests.map((t) => ownAnswers(ctx, t)));
    const findings = await findingsOf(ctx, runs);
    judgeSignIn(tests, new Set(findings.map((f) => f.testId)), (t) => signInSaid(ctx, t));
    for (const t of tests) if (t.result !== "fail") t.evidence = null;
    const failed = tests.filter((t) => t.result === "fail" && !t.couldNotValidate);
    const found = await new CandidateFindingStore(ctx.p.sql).ofTests(ctx.projectId, failed.map((t) => t.testId));
    const notABug = await dismissedTests(ctx);
    for (const t of failed) {
        const own = found.filter((f) => f.testId === t.testId);
        const why = toReviewReason(own);
        if (why) t.toReview = why;
        else if (own.length && own.every((f) => f.state === "not_a_bug")) t.dismissed = notABug.get(t.testId) ?? "A person marked this not a bug.";
    }
    const n = (r: ApiResult) => tests.filter((t) => t.result === r).length;
    const summary = { tests: tests.length, passed: n("pass"), failed: n("fail"), notRun: n("not-run") };
    const problems = problemsOf(tests, findings);
    const title = apiTitle(tests, problems);
    return { runs: runs.length, title, headline: apiHeadline({ title, summary }), summary, tests, findings, problems, notTested: notTestedOf(ctx, runs[0]) };
}

/** The one line the Workspace card and the report show: "2 API calls have a problem. 33 of 39 checks passed". */
const apiHeadline = (o: { title: string; summary: ApiOutcome["summary"] }): string => (o.summary.tests > o.summary.notRun ? `${o.title}. ${o.summary.passed} of ${counted(o.summary.tests - o.summary.notRun, "check")} passed` : o.title);

export const outcome: WorkspaceOutcomeModule<ApiOutcome> = {
    outcome: (ctx) => build(ctx, ctx.runs),
    runOutcome: async (ctx, jobId) => {
        const at = ctx.runs.findIndex((j) => j.id === jobId);
        const run = ctx.runs[at];
        return run && { ...(await build(ctx, [run])), run: { jobId: run.id, number: ctx.runs.length - at, status: run.status, createdAt: run.createdAt } };
    },
    headline: (o) => (o.runs ? o.headline : null),
    unresolved: (o) => {
        const kinds = new Set((o.problems ?? []).map((p) => p.kind));
        if (kinds.has("problem") || kinds.has("review")) return "problems";
        return kinds.has("sign-in") || kinds.has("unclear") || o.summary.notRun || !o.summary.tests ? "unclear" : null;
    },
};
