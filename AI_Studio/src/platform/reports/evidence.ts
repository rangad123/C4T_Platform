/**
 * Evidence for an agent's report (report-quality CONTRACT.md §3-4, lane RQ-B): every reference a report cites is built here, from what
 * the agent's own runs stored, and nothing else. A builder answers undefined for anything that is not this agent's runs' (another run,
 * another agent's run, another project, a pruned file), so a report cannot cite it; `assertTraceable` checks the finished report again.
 * Read only. Excerpts are masked here (redactText); nothing new is stored.
 */
import { redactText } from "../../shared/redact-text.js";
import type { Platform } from "../bootstrap.js";
import { CandidateFindingStore, type CandidateFindingRecord } from "../findings/candidate-finding-store.js";
import type { AgentId } from "../testing-agents/agents.js";
import type { AgentReport, Claim, EvidenceKind, EvidenceRef } from "./agent-report.js";

export interface ArtifactOfRun {
    id: string;
    kind: string;
    jobId: string;
    testId: string | null;
    executionId: string | null;
    path: string;
    createdAt: string;
}

export interface EvidenceIndex {
    readonly projectId: string;
    readonly agentId: AgentId;
    readonly runIds: readonly string[];
    /** Every ref built so far, each once, in the order built: the report's `evidence`. */
    refs(): EvidenceRef[];
    get(id: string): EvidenceRef | undefined;
    /** A stored, unpruned artifact of one of these runs; undefined for another run's, another project's or a pruned one. */
    artifact(artifactId: string, label?: string): EvidenceRef | undefined;
    /** A test's kept files in one of these runs, as refs (oldest first). */
    artifactsOf(testId: string, jobId: string, kinds?: readonly string[]): EvidenceRef[];
    request(x: { testId: string; jobId: string; n: number; line: string }): EvidenceRef | undefined;
    response(x: { testId: string; jobId: string; n: number; line: string }): EvidenceRef | undefined;
    step(x: { testId: string; jobId: string; step: number; text: string }): EvidenceRef | undefined;
    metric(x: { testId: string; jobId: string; name: string; value: string }): EvidenceRef | undefined;
    /** `label`: what the reader sees; the key when left out. */
    check(x: { testId: string; jobId: string; kind?: "check" | "axe-rule" | "console"; key: string; text: string; label?: string }): EvidenceRef | undefined;
    test(x: { testId: string; jobId: string; label: string }): EvidenceRef | undefined;
    /** A candidate finding one of these runs saw (its first or last run); undefined otherwise. */
    finding(f: Pick<CandidateFindingRecord, "id" | "testId" | "firstJobId" | "lastJobId">, label: string): EvidenceRef | undefined;
    /** The run itself (a run-level fact: its status, its counts); undefined when it is not one of runIds. */
    run(jobId: string, label: string): EvidenceRef | undefined;
    /** Project-level things: no run, no agent. */
    project(x: { kind: "requirement" | "page"; key: string; label: string }): EvidenceRef;
}

/** Artifacts kinds as the report names them (the `evidence` file is the network and console record, or a verification package). */
const ARTIFACT_KIND: Record<string, EvidenceKind> = {
    screenshot: "screenshot",
    trace: "trace",
    video: "video",
    "visual-diff": "visual-diff",
    "visual-actual": "screenshot",
    baseline: "baseline",
    evidence: "evidence-package",
};
export const ARTIFACT_WORDS: Record<string, string> = {
    screenshot: "Screenshot",
    trace: "Trace",
    video: "Video",
    "visual-diff": "Visual difference",
    "visual-actual": "New picture",
    baseline: "Approved picture",
    evidence: "Network and console record",
};
/** Files a report may cite: what a run kept of a test (not app models, plans or checkpoints). */
const CITABLE = new Set(Object.keys(ARTIFACT_KIND));

const short = (id: string) => id.slice(0, 8);
const mask = (s: string, max = 300) => redactText(s.replace(/\s+/g, " ").trim(), max);

type Row = Record<string, unknown>;
const toArtifact = (r: Row): ArtifactOfRun => ({
    id: String(r.id),
    kind: String(r.kind),
    jobId: String(r.job_id),
    testId: r.test_case_id === null || r.test_case_id === undefined ? null : String(r.test_case_id),
    executionId: r.execution_id === null || r.execution_id === undefined ? null : String(r.execution_id),
    path: String(r.path),
    createdAt: String(r.created_at),
});

/** Unpruned artifacts rows of one test in one run, in the test's own project (`kinds`: artifacts.kind), oldest first. */
export async function artifactsOfRun(p: Pick<Platform, "sql">, testId: string, jobId: string, kinds?: readonly string[]): Promise<ArtifactOfRun[]> {
    const rows = await p.sql.all<Row>(
        `SELECT id, kind, job_id, test_case_id, execution_id, path, created_at FROM artifacts WHERE test_case_id = ? AND job_id = ? AND project_id = (SELECT project_id FROM test_cases WHERE id = ?) AND pruned_at IS NULL${kinds?.length ? ` AND kind IN (${kinds.map(() => "?").join(",")})` : ""} ORDER BY created_at, ${p.sql.dialect.insertionOrder()}`,
        testId,
        jobId,
        testId,
        ...(kinds ?? []),
    );
    return rows.map(toArtifact);
}

/** The test's newest candidate finding this run saw (its first or last run), or undefined. */
export async function findingOfRun(p: Pick<Platform, "sql">, projectId: string, testId: string, jobId: string): Promise<CandidateFindingRecord | undefined> {
    return (await new CandidateFindingStore(p.sql).list(projectId)).find((r) => r.testId === testId && (r.lastJobId === jobId || r.firstJobId === jobId));
}

/** The references a report of `agentId` over `runIds` may cite. The caller passes only that agent's runs (agent-workspace.ts jobBelongsTo). */
export async function evidenceIndex(p: Pick<Platform, "sql">, projectId: string, agentId: AgentId, runIds: readonly string[]): Promise<EvidenceIndex> {
    const runs = new Set(runIds);
    const marks = runIds.map(() => "?").join(",");
    const arts = new Map<string, ArtifactOfRun>();
    // A test belongs to a run when the run made it or ran it.
    const ranIn = new Set<string>();
    if (runIds.length) {
        for (const r of await p.sql.all<Row>(`SELECT id, kind, job_id, test_case_id, execution_id, path, created_at FROM artifacts WHERE project_id = ? AND job_id IN (${marks}) AND pruned_at IS NULL ORDER BY created_at, ${p.sql.dialect.insertionOrder()}`, projectId, ...runIds)) {
            if (CITABLE.has(String(r.kind))) arts.set(String(r.id), toArtifact(r));
        }
        for (const r of await p.sql.all<Row>(`SELECT DISTINCT e.job_id, e.test_case_id FROM test_executions e JOIN test_cases t ON t.id = e.test_case_id WHERE t.project_id = ? AND e.job_id IN (${marks})`, projectId, ...runIds)) ranIn.add(`${r.job_id} ${r.test_case_id}`);
        for (const r of await p.sql.all<Row>(`SELECT id, job_id FROM test_cases WHERE project_id = ? AND job_id IN (${marks})`, projectId, ...runIds)) ranIn.add(`${r.job_id} ${r.id}`);
        for (const a of arts.values()) if (a.testId) ranIn.add(`${a.jobId} ${a.testId}`);
    }
    const out = new Map<string, EvidenceRef>();
    const put = (ref: EvidenceRef) => {
        if (!out.has(ref.id)) out.set(ref.id, ref);
        return out.get(ref.id)!;
    };
    const mine = (testId: string, jobId: string) => runs.has(jobId) && ranIn.has(`${jobId} ${testId}`);
    const run = (jobId: string) => `run ${short(jobId)}`;
    const artifactRef = (a: ArtifactOfRun, label?: string): EvidenceRef =>
        put({
            id: `art:${a.id}`,
            kind: ARTIFACT_KIND[a.kind] ?? "evidence-package",
            jobId: a.jobId,
            agentId,
            label: label ? mask(label, 200) : `${ARTIFACT_WORDS[a.kind] ?? a.kind}, ${run(a.jobId)}`,
            artifactId: a.id,
            ...(a.testId ? { testId: a.testId } : {}),
        });
    const fact = (kind: EvidenceKind, id: string, x: { testId: string; jobId: string }, label: string, excerpt: string) =>
        mine(x.testId, x.jobId) ? put({ id, kind, jobId: x.jobId, agentId, label: mask(label, 200), testId: x.testId, excerpt: mask(excerpt) }) : undefined;

    return {
        projectId,
        agentId,
        runIds: [...runIds],
        refs: () => [...out.values()],
        get: (id) => out.get(id),
        artifact: (artifactId, label) => {
            const a = arts.get(artifactId);
            return a ? artifactRef(a, label) : undefined;
        },
        artifactsOf: (testId, jobId, kinds) => [...arts.values()].filter((a) => a.testId === testId && a.jobId === jobId && (!kinds || kinds.includes(a.kind))).map((a) => artifactRef(a)),
        request: (x) => fact("request", `req:${x.testId}:${short(x.jobId)}:${x.n}`, x, `Request ${x.n}, ${run(x.jobId)}`, x.line),
        response: (x) => fact("response", `res:${x.testId}:${short(x.jobId)}:${x.n}`, x, `Answer ${x.n}, ${run(x.jobId)}`, x.line),
        step: (x) => fact("step", `step:${x.testId}:${short(x.jobId)}:${x.step}`, x, `Step ${x.step}, ${run(x.jobId)}`, x.text),
        metric: (x) => fact("metric", `metric:${x.testId}:${short(x.jobId)}:${x.name}`, x, `${x.name}, ${run(x.jobId)}`, `${x.name}: ${x.value}`),
        check: (x) => fact(x.kind ?? "check", `${x.kind ?? "check"}:${x.testId}:${short(x.jobId)}:${x.key}`, x, `${x.label ?? x.key}, ${run(x.jobId)}`, x.text),
        test: (x) => (mine(x.testId, x.jobId) ? put({ id: `test:${x.testId}:${short(x.jobId)}`, kind: "test", jobId: x.jobId, agentId, label: mask(x.label, 200), testId: x.testId, href: `#/tests/${x.testId}` }) : undefined),
        finding: (f, label) => {
            const jobId = [f.lastJobId, f.firstJobId].find((j): j is string => j !== null && runs.has(j));
            if (!jobId || (f.testId && !mine(f.testId, jobId))) return undefined;
            return put({ id: `finding:${f.id}`, kind: "finding", jobId, agentId, label: mask(label, 200), findingId: f.id, ...(f.testId ? { testId: f.testId } : {}) });
        },
        run: (jobId, label) => (runs.has(jobId) ? put({ id: `run:${jobId}`, kind: "run", jobId, agentId, label: mask(label, 200) }) : undefined),
        project: (x) => put({ id: `${x.kind}:${x.key}`, kind: x.kind, jobId: null, agentId: null, label: mask(x.label, 200) }),
    };
}

/** Every claim of a report with where it sits ("summary", "section:<id>", "finding:<id>", …). */
function claimsOf(r: AgentReport): Array<{ at: string; c: Claim }> {
    const out: Array<{ at: string; c: Claim }> = [];
    const add = (at: string, c: Claim | null | undefined) => c && out.push({ at, c });
    r.summary.claims.forEach((c) => add("summary", c));
    for (const s of r.sections) s.claims.forEach((c) => add(`section:${s.id}`, c));
    for (const f of r.findings) {
        f.claims.forEach((c) => add(`finding:${f.id}`, c));
        add(`finding:${f.id}:impact`, f.impact);
        add(`finding:${f.id}:recommendation`, f.recommendation);
    }
    r.recommendations.forEach((c) => add("recommendations", c));
    r.limitations.forEach((c) => add("limitations", c));
    return out;
}

/**
 * What makes a report untraceable, empty when it is clean. Each problem starts with the claim's or ref's id and ": ", so the composer
 * can drop that claim (and list it under missingEvidence). Checks: ref ids are unique; a ref is from one of the report's runs (or
 * project-level, null) and of the report's agent (or null); every cited id is in `evidence`; a fact or observation cites at least one ref.
 */
export function assertTraceable(r: AgentReport): string[] {
    const problems: string[] = [];
    const runs = new Set(r.scope.runs.map((x) => x.jobId));
    const ids = new Set<string>();
    for (const e of r.evidence) {
        if (ids.has(e.id)) problems.push(`${e.id}: the evidence id is listed twice`);
        ids.add(e.id);
        if (e.jobId !== null && !runs.has(e.jobId)) problems.push(`${e.id}: evidence from run ${short(e.jobId)}, which this report does not cover`);
        if (e.agentId !== null && e.agentId !== r.agentId) problems.push(`${e.id}: evidence of the ${e.agentId} agent in the ${r.agentId} agent's report`);
    }
    const bad = new Set(problems.map((x) => x.slice(0, x.indexOf(": "))));
    for (const { at, c } of claimsOf(r)) {
        if ((c.kind === "fact" || c.kind === "observation") && c.evidence.length === 0) problems.push(`${c.id}: a ${c.kind} (${at}) cites no evidence`);
        for (const e of c.evidence) {
            if (!ids.has(e)) problems.push(`${c.id}: cites ${e} (${at}), which is not in the report's evidence`);
            else if (bad.has(e)) problems.push(`${c.id}: cites ${e} (${at}), which is not this run's or this agent's`);
        }
    }
    for (const f of r.findings) for (const e of f.evidence) if (!ids.has(e)) problems.push(`${f.id}: the finding cites ${e}, which is not in the report's evidence`);
    for (const s of r.sections) for (const row of s.table?.rows ?? []) for (const e of row.evidence ?? []) if (!ids.has(e)) problems.push(`section:${s.id}: a table row cites ${e}, which is not in the report's evidence`);
    return problems;
}
