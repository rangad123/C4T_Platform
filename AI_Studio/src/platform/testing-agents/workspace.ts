/**
 * The Agent Workspace (.scratch/agent-workspace/SPEC.md): a project tested by the AI agent alone, with its agents
 * chosen, shows one card per agent. Each run is one agent's (`JobOptions.agentId`, testing-agents.ts agentRunOptions); this file says
 * which runs are an agent's and what its status is. Code and mixed projects, and agent projects with no choice saved, have no Workspace.
 */
import { isPreflightBlocked } from "../../engine/preflight/types.js";
import { L10N_REPORT_KIND } from "../agent-outcomes/localization.js";
import { isCaseRun, runStatusOf } from "../cases/outcome.js";
import { projectSetupOf } from "../projects/setup.js";
import type { Db, Row } from "../db/db.js";
import { TERMINAL_STATES, type JobRow } from "../repo.js";
import type { Sql } from "../db/sql.js";
import { agentsMatching, type AgentId, type TestingAgentStore } from "./agents.js";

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

/** An agent's newest run as the Projects page says it: how it ended, and how many of its checks did not pass (`run_summaries`). */
export interface ListedRun {
    /** Null: a run that names no agent (a project without the Workspace). */
    agentId: string | null;
    status: string;
    error: string | null;
    /** Checks with a result, and those that found a problem or gave no clear result; null for a run that counts none (Localization, test cases). */
    checks: { total: number; found: number; unclear: number } | null;
    /** It saved something a person can read: a failed run may have. */
    saved: boolean;
}

/** The newest run of each agent of the listed projects, by project, newest first: one query for the whole page. */
export function listedRuns(db: Db, projectIds: readonly string[]): Map<string, ListedRun[]> {
    const out = new Map<string, ListedRun[]>();
    if (!projectIds.length) return out;
    const rows = db.all<Row>(
        `SELECT g.project_id, g.agent_id, g.status, g.error, s.total, s.needs_review, s.failed,
                CASE WHEN g.status = 'FAILED' AND EXISTS (SELECT 1 FROM artifacts a WHERE a.job_id = g.id AND a.kind = ? AND a.pruned_at IS NULL) THEN 1 ELSE 0 END AS report
           FROM (SELECT id, project_id, status, error, created_at, ${db.dialect.jsonText("options_json", "agentId")} AS agent_id,
                        ROW_NUMBER() OVER (PARTITION BY project_id, ${db.dialect.jsonText("options_json", "agentId")} ORDER BY created_at DESC, ${db.dialect.insertionOrder()} DESC) AS rn
                   FROM generation_jobs WHERE project_id IN (${projectIds.map(() => "?").join(",")})) AS g
           LEFT JOIN run_summaries s ON s.job_id = g.id
          WHERE g.rn = 1
          ORDER BY g.created_at DESC`,
        L10N_REPORT_KIND,
        ...projectIds,
    );
    for (const r of rows) {
        const checks = Number(r.total ?? 0) ? { total: Number(r.total), found: Number(r.needs_review), unclear: Number(r.failed) } : null;
        const run = { agentId: (r.agent_id as string | null) ?? null, status: String(r.status), error: (r.error as string | null) ?? null, checks, saved: Boolean(checks || Number(r.report)) };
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

/** Each card's headline, by project and agent, with what it was worked out from (small, in-process; oldest dropped first). */
const headlines = new Map<string, { key: string; at: number; headline: string | null }>();
const HEADLINES_MAX = 500;
// shortcut: two changes in the same millisecond with the same counts can hide from the stamp; this bounds that to a minute.
const HEADLINE_MAX_AGE_MS = 60_000;

/**
 * A card's headline, worked out again only when it can have changed (M6): while one of the agent's runs is going (its results change
 * by the second), or when its runs or the project's other saved results changed since (`stamp`, resultsStamp).
 */
export async function headlineOf(projectId: string, agentId: AgentId, runs: readonly JobRow[], stamp: string, compute: () => Promise<string | null>): Promise<string | null> {
    const id = `${projectId}:${agentId}`;
    if (runs.some((j) => !TERMINAL_STATES.includes(j.status))) {
        headlines.delete(id);
        return compute();
    }
    const key = `${stamp}#${runs.map((j) => `${j.id}:${j.status}:${j.updatedAt}`).join(",")}`;
    const hit = headlines.get(id);
    headlines.delete(id);
    if (hit && hit.key === key && Date.now() - hit.at < HEADLINE_MAX_AGE_MS) {
        headlines.set(id, hit);
        return hit.headline;
    }
    const headline = await compute();
    if (headlines.size >= HEADLINES_MAX) headlines.delete(headlines.keys().next().value!);
    headlines.set(id, { key, at: Date.now(), headline });
    return headline;
}
