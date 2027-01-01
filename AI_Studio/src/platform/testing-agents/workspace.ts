/**
 * The Agent Workspace (.scratch/agent-workspace/SPEC.md): a project tested by the AI agent alone, with its agents
 * chosen, shows one card per agent. Each run is one agent's (`JobOptions.agentId`, testing-agents.ts agentRunOptions); this file says
 * which runs are an agent's and what its status is. Code and mixed projects, and agent projects with no choice saved, have no Workspace.
 */
import { isPreflightBlocked } from "../../engine/preflight/types.js";
import { DETAILS_EXPIRED } from "../../engine/retention/rules.js";
import type { Unresolved } from "../agent-outcomes/types.js";
import { isCaseRun, runStatusOf } from "../cases/outcome.js";
import { projectSetupOf } from "../projects/setup.js";
import type { Db, Row } from "../db/db.js";
import { TERMINAL_STATES, type JobRow } from "../repo.js";
import type { Sql } from "../db/sql.js";
import { agentsMatching, type AgentId, type TestingAgentStore } from "./agents.js";
import { isResultsNote } from "./rule-based.js";

export type AgentStatus = "not-run" | "running" | "done" | "stopped" | "failed" | "needs-input" | "not-started";

/** The project's chosen agents when it has the Workspace (agent mode alone, a saved choice); undefined otherwise. */
export async function workspaceAgents(store: TestingAgentStore, row: Row): Promise<AgentId[] | undefined> {
    const modes = projectSetupOf(row).testingModes;
    return modes.includes("agent") && !modes.includes("code") ? store.chosen(String(row.id)) : undefined;
}

/**
 * Whether a job is a run of this agent: the agent it names. An older job names none: a test case run (plan-only) is Test Case
 * Generation's; an exploration that made its checks is each agent's whose switches it had on (testing-agents.ts agentsMatching).
 */
export function jobBelongsTo(job: Pick<JobRow, "options">, agentId: AgentId): boolean {
    const o = job.options;
    if (o.agentId) return o.agentId === agentId;
    if (agentId === "test-generation") return isCaseRun(job);
    return (o.mode ?? "generate") === "generate" && !o.planOnly && agentsMatching(o, ["web", "android"]).includes(agentId);
}

/**
 * An agent's status (SPEC §1): Running while its newest run is going; Needs input when it misses something it cannot run without;
 * else Not run yet, or what its newest run did: Done, Stopped (what it found is kept), Did not start (preflight) or Failed.
 */
export function agentStatusOf(newest: Pick<JobRow, "status" | "error" | "cancelRequested"> | undefined, needs: readonly string[]): AgentStatus {
    if (newest && !TERMINAL_STATES.includes(newest.status)) return "running";
    if (needs.length) return "needs-input";
    if (!newest) return "not-run";
    // The checks before the run found something missing (preflight): it did not start, which is not a failed test of anything.
    if (isPreflightBlocked(newest.error)) return "not-started";
    const s = runStatusOf(newest);
    return s === "completed" ? "done" : s === "stopped" ? "stopped" : "failed";
}

/**
 * Whether an agent needs attention, for the Workspace and the Projects list alike: its newest run failed, did not start or misses an
 * input, its outcome leaves something (`left`), or its newest run ended partly for a reason the outcome does not hold. A stopped run is
 * marked for the problems it kept only: a person chose to leave the rest unchecked.
 */
export function needsAttention(status: AgentStatus, newest: Pick<JobRow, "status" | "error"> | undefined, left: Unresolved): boolean {
    if (!newest || status === "running") return false;
    if (status === "stopped") return left === "problems";
    return status !== "done" || left !== null || endedPartly(newest);
}
/** The newest run ended partly, and not because of its tests' results: no outcome holds that. */
const endedPartly = (newest: Pick<JobRow, "status" | "error">): boolean => newest.status === "PARTIALLY_COMPLETED" && newest.error !== DETAILS_EXPIRED && !isResultsNote(newest.error);

/** The card's line: the outcome's, and what marks the agent when that line alone says nothing is left. */
export function cardLine(status: AgentStatus, newest: Pick<JobRow, "status" | "error"> | undefined, { headline, left }: CardResult): string | null {
    if (status !== "done" || left || !newest || !endedPartly(newest)) return headline;
    return headline ? `${headline}, part of the last run could not be done` : "Part of the last run could not be done";
}

/** An agent's newest run, for the Projects page; what it found is the Workspace's answer. */
export interface ListedRun {
    /** Null: a run that names no agent (a project without the Workspace). */
    agentId: string | null;
    jobId: string;
    status: string;
    error: string | null;
}

/** The newest run of each agent of the listed projects, by project, newest first: one query for the whole page. */
export function listedRuns(db: Db, projectIds: readonly string[]): Map<string, ListedRun[]> {
    const out = new Map<string, ListedRun[]>();
    if (!projectIds.length) return out;
    const rows = db.all<Row>(
        `SELECT g.project_id, g.id, g.agent_id, g.status, g.error
           FROM (SELECT id, project_id, status, error, created_at, ${db.dialect.jsonText("options_json", "agentId")} AS agent_id,
                        ROW_NUMBER() OVER (PARTITION BY project_id, ${db.dialect.jsonText("options_json", "agentId")} ORDER BY created_at DESC, ${db.dialect.insertionOrder()} DESC) AS rn
                   FROM generation_jobs WHERE project_id IN (${projectIds.map(() => "?").join(",")})) AS g
          WHERE g.rn = 1
          ORDER BY g.created_at DESC`,
        ...projectIds,
    );
    for (const r of rows) {
        const run = { agentId: (r.agent_id as string | null) ?? null, jobId: String(r.id), status: String(r.status), error: (r.error as string | null) ?? null };
        out.set(String(r.project_id), [...(out.get(String(r.project_id)) ?? []), run]);
    }
    return out;
}

/**
 * What the project's saved results are now, outside its runs that are going: it changes when a test, a result, a finding or a picture
 * is added, changed or removed, whoever wrote it (the worker may be another process).
 */
export async function resultsStamp(sql: Sql, projectId: string, going: readonly string[]): Promise<string> {
    const notGoing = (col: string) => (going.length ? `(${col} IS NULL OR ${col} NOT IN (${going.map(() => "?").join(",")}))` : "1 = 1");
    const r = await sql.get<Row>(
        `SELECT (SELECT COUNT(*) FROM test_cases WHERE project_id = ? AND ${notGoing("job_id")}) AS tests,
                (SELECT MAX(updated_at) FROM test_cases WHERE project_id = ? AND ${notGoing("job_id")}) AS tests_at,
                (SELECT COUNT(*) FROM test_executions e JOIN test_cases t ON t.id = e.test_case_id WHERE t.project_id = ? AND ${notGoing("e.job_id")}) AS results,
                (SELECT MAX(e.finished_at) FROM test_executions e JOIN test_cases t ON t.id = e.test_case_id WHERE t.project_id = ? AND ${notGoing("e.job_id")}) AS results_at,
                (SELECT COUNT(*) FROM candidate_findings WHERE project_id = ? AND ${notGoing("last_job_id")}) AS findings,
                (SELECT MAX(updated_at) FROM candidate_findings WHERE project_id = ? AND ${notGoing("last_job_id")}) AS findings_at,
                (SELECT COUNT(*) FROM artifacts WHERE project_id = ? AND ${notGoing("job_id")}) AS files,
                (SELECT COUNT(pruned_at) FROM artifacts WHERE project_id = ? AND ${notGoing("job_id")}) AS pruned,
                (SELECT MAX(created_at) FROM artifacts WHERE project_id = ? AND ${notGoing("job_id")}) AS files_at`,
        ...Array.from({ length: 9 }, () => [projectId, ...going]).flat(),
    );
    return Object.values(r ?? {}).join("|");
}

/** What a card says of its agent's outcome. */
export interface CardResult {
    headline: string | null;
    left: Unresolved;
}

/** Each card's result, by project and agent, with what it was worked out from (small, in-process; oldest dropped first). */
const results = new Map<string, { key: string; at: number; result: CardResult }>();
const RESULTS_MAX = 5000;
// shortcut: two changes in the same millisecond with the same counts can hide from the stamp; this bounds that. Long enough that the
// Projects list, which asks for every project's results, does not work them all out again on each visit.
const RESULT_MAX_AGE_MS = 10 * 60_000;

/**
 * A card's result, worked out again only when it can have changed (M6): while one of the agent's runs is going (its results change
 * by the second), or when its runs or the project's other saved results changed since (`stamp`, resultsStamp).
 */
export async function cardResultOf(projectId: string, agentId: AgentId, runs: readonly JobRow[], stamp: string, compute: () => Promise<CardResult>): Promise<CardResult> {
    const id = `${projectId}:${agentId}`;
    if (runs.some((j) => !TERMINAL_STATES.includes(j.status))) {
        results.delete(id);
        return compute();
    }
    const key = `${stamp}#${runs.map((j) => `${j.id}:${j.status}:${j.updatedAt}`).join(",")}`;
    const hit = results.get(id);
    results.delete(id);
    if (hit && hit.key === key && Date.now() - hit.at < RESULT_MAX_AGE_MS) {
        results.set(id, hit);
        return hit.result;
    }
    const result = await compute();
    if (results.size >= RESULTS_MAX) results.delete(results.keys().next().value!);
    results.set(id, { key, at: Date.now(), result });
    return result;
}
