import type { Config } from "../../config.js";
import { BROWSER_CHECKS, BROWSER_PROVISIONERS } from "../../engine/preflight/browser.js";
import { preflightEvent, readinessOf, runPreflight } from "../../engine/preflight/run.js";
import { type PreflightInput, type PreflightItem, type PreflightResult, type Requirement } from "../../engine/preflight/types.js";
import { findEnvironment } from "../environments/store.js";
import type { AgentId } from "../testing-agents/agents.js";
import type { JobRow, Repo } from "../repo.js";
import type { ArtifactStore } from "../storage/storage.js";
import { serverChecks, type ServerCheckContext } from "./adapters.js";
import { AGENT_REQUIREMENTS, BASELINE_REQUIREMENTS } from "./requirements.js";

/** A job's preflight on the server (CONTRACT.md §4): which requirements, which site, and where the result is kept. */

export type PreflightSite = "server" | "executor" | "all";

/** The plain-data view of a job that the checks see; the same shape goes to the runner. */
export function preflightInputOf(repo: Repo, config: Pick<Config, "HEADLESS">, job: JobRow, browserChoice?: PreflightInput["browserChoice"]): PreflightInput {
    const o = job.options;
    const project = repo.getProject(job.projectId);
    let platforms: string[] = [];
    try {
        platforms = project?.platforms ? (JSON.parse(String(project.platforms)) as string[]) : [];
    } catch {
        // An unreadable list reads as none: the checks fall back to the targets.
    }
    // A run on a named environment goes to that environment's addresses, so those are the ones to check.
    const env = o.environment ? findEnvironment(repo.db, job.projectId, o.environment) : undefined;
    const url = env ? env.baseUrl : repo.getApplication(job.applicationId)?.url;
    const apiBaseUrl = env ? (env.apiBaseUrl ?? undefined) : o.apiBaseUrl;
    return {
        agentId: o.agentId ?? null,
        mode: o.mode ?? "generate",
        targets: [...(o.targets ?? [])],
        platforms,
        options: o as unknown as Record<string, unknown>,
        ...(url ? { url } : {}),
        ...(apiBaseUrl ? { apiBaseUrl } : {}),
        ...(o.openApiUrl ? { openApiUrl: o.openApiUrl } : {}),
        ...(browserChoice ? { browserChoice } : {}),
        headless: config.HEADLESS,
    };
}

/** The job's requirement list: its agent's, else the baseline (validate, variants, plain, agent, verify… CONTRACT.md §1.1). */
export function requirementsOf(job: Pick<JobRow, "options">): Requirement[] {
    const id = job.options.agentId as AgentId | undefined;
    return (id && AGENT_REQUIREMENTS[id]) || BASELINE_REQUIREMENTS;
}

/** Both sites' results as one: the later result's items win by id, and readiness is worked out again from the items. */
export function mergePreflight(a: PreflightResult, b: PreflightResult): PreflightResult {
    const items = new Map<string, PreflightItem>(a.items.map((i) => [i.id, i]));
    for (const i of b.items) items.set(i.id, i);
    const all = [...items.values()];
    const { blockedBy: _old, ...rest } = a;
    return {
        ...rest,
        where: b.where,
        ...(b.runnerName ? { runnerName: b.runnerName } : {}),
        durationMs: a.durationMs + b.durationMs,
        items: all,
        ...readinessOf(all),
        reducedCoverage: [...new Set([...a.reducedCoverage, ...b.reducedCoverage])],
    };
}

/** Keeps `result` in the job's progress_json.preflight (merged with what is there), without a migration; returns the merged result. */
export function storePreflight(repo: Repo, jobId: string, result: PreflightResult): PreflightResult {
    const job = repo.getJob(jobId);
    if (!job) return result;
    const progress = job.progress as unknown as Record<string, unknown>;
    const before = progress.preflight as PreflightResult | undefined;
    const merged = before?.version === 1 ? mergePreflight(before, result) : result;
    repo.db.run("UPDATE generation_jobs SET progress_json = ?, updated_at = ? WHERE id = ?", JSON.stringify({ ...progress, preflight: merged }), new Date().toISOString(), jobId);
    return merged;
}

/**
 * Runs the job's preflight for one site (or both, "all", when the engine runs in this process), writes the agent_events row of kind
 * "preflight" and progress_json.preflight, and returns this run's result (not the merge). Never throws: a broken preflight blocks the run as a
 * platform problem, it never lets one through unchecked.
 */
export async function preflightForJob(
    p: { repo: Repo; config: Config; store: ArtifactStore; llm?: ServerCheckContext["llm"] },
    job: JobRow,
    ai: ServerCheckContext["ai"],
    site: PreflightSite,
    signal: AbortSignal = new AbortController().signal,
): Promise<PreflightResult> {
    const reqs = requirementsOf(job).filter((r) => site === "all" || r.site === site);
    let result: PreflightResult;
    try {
        const adapters = { ...serverChecks({ repo: p.repo, config: p.config, store: p.store, job, ai, ...(p.llm ? { llm: p.llm } : {}) }), ...BROWSER_CHECKS };
        result = await runPreflight(reqs, preflightInputOf(p.repo, p.config, job), adapters, BROWSER_PROVISIONERS, signal, { where: "server" });
    } catch (e) {
        const item: PreflightItem = { id: "preflight", label: "Checks before the run", kind: "tool", level: "required", result: "missing", reason: "The checks before the run could not be made.", owner: "platform", recovery: { attempted: false }, site: "server", diagnostics: e instanceof Error ? e.message : String(e) };
        result = { version: 1, agentId: job.options.agentId ?? null, mode: job.options.mode ?? "generate", checkedAt: new Date().toISOString(), durationMs: 0, where: "server", items: [item], readiness: "blocked", blockedBy: "platform", reducedCoverage: [] };
    }
    storePreflight(p.repo, job.id, result);
    p.repo.addEvent(job.id, preflightEvent(result, "Checks before the run"));
    return result;
}
