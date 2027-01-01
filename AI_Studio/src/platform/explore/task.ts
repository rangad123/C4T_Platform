/**
 * An exploration job runs on the runner of the person who started it (docs/features/runners/explore-on-runner.md).
 *
 * The dispatch worker still looks after the job (runJobAs in job-runner.ts: lease, cancel, time limit, final status). In runners mode it hands the
 * engine's `runGeneration` to that person's runner as one `explore` task and waits for it, like a run waits for its scripts (agent-services.ts
 * RemoteExecutor). While the task runs, the runner's child process calls the job's AI through POST .../explore/llm (explore-llm.ts) and saves
 * through POST .../explore/sink (explore-sink.ts); runners/agents-routes.ts checks the runner token, the task's owner and its attempt first.
 *
 * The wait itself is explore-dispatch.ts (this file has no runtime imports of the platform, so every part may import it).
 *
 * Unlike a run, an explore task is never offered again: its browser, its sign-in and the AI's place in the work are on that computer. A runner
 * that stops answering may come back to the same attempt for EXPLORE_AWAY_MS after its lease; then the job fails with a plain sentence.
 */
import { EXPLORE_AWAY_MS, TaskOffer, type ExploreTask } from "../../agent-protocol/schema.js";
import type { GenerationRequest } from "../../engine/orchestrator.js";
import { legacyRequirementsText } from "../../engine/requirements/parse.js";
import type { JobRow } from "../repo.js";

/** The task the explore routes hand to the llm and sink handlers. The route has already checked the token, the owner and the attempt. */
export type ExploreTaskRef = {
    taskId: string;
    attempt: number;
    jobId: string;
    projectId: string;
    agentId: string;
};

/** agent_tasks.adapter_id of an exploration (not a framework adapter: offerTo and the sweep treat it apart). */
export const EXPLORE_ADAPTER_ID = "explore";
export const isExploreAdapter = (adapterId: string): boolean => adapterId === EXPLORE_ADAPTER_ID;

export const exploreNeedsUpdate = (runner: string): string => `Your runner “${runner}” is too old to explore an application. Update your runner in Settings, Your runner, then try again.`;
export const EXPLORE_RUNNER_GONE = `Your runner stopped answering while it explored and did not come back within ${EXPLORE_AWAY_MS / 60_000} minutes, so the exploration ended. Its browser is on that computer, so the work is not moved to another one. Start the exploration again.`;
export const EXPLORE_NO_SUMMARY = "Your runner finished the exploration but did not say what it found. Update your runner in Settings, Your runner, then try again.";
/**
 * The job kinds that run on a runner as an explore task. "generate" is an exploration; the others need `exploreModes`: "plain" and
 * "agent", "mobile" (an exploration of a phone app, on the phone attached to the runner) and "assessment" (a security assessment,
 * src/security/assessment/on-runner.ts: its task has no job).
 */
export type ExploreMode = "generate" | "plain" | "agent" | "mobile" | "assessment";
export const isExploreMode = (mode: string | undefined): mode is ExploreMode => mode === undefined || mode === "generate" || mode === "plain" || mode === "agent" || mode === "mobile" || mode === "assessment";
const MODE_WORDS: Record<Exclude<ExploreMode, "generate">, string> = {
    plain: "build a test from your description",
    agent: "do an agent run",
    mobile: "explore a phone app",
    assessment: "run a security assessment",
};
export const modeNeedsUpdate = (runner: string, mode: Exclude<ExploreMode, "generate">): string => `Your runner “${runner}” is too old to ${MODE_WORDS[mode]}. Update your runner in Settings, Your runner, then try again.`;

/**
 * Row 208: continuing a stopped exploration or creation needs a runner that carries on (`exploreResume`): an older one ignores the request's
 * `carry` and `resume` and starts from the beginning, which can make the same checks twice.
 */
export const continueNeedsUpdate = (runner: string): string => `Your runner “${runner}” is too old to continue an exploration; download the runner again, or choose Start over.`;

/** Why this computer cannot do this kind of job (its runner program is too old for it), or undefined. */
export function exploreProblem(agent: { name: string; capabilities: { explore?: boolean; exploreModes?: string[] } }, mode: ExploreMode = "generate"): string | undefined {
    if (agent.capabilities.explore !== true) return mode === "generate" ? exploreNeedsUpdate(agent.name) : modeNeedsUpdate(agent.name, mode);
    if (mode === "generate" || agent.capabilities.exploreModes?.includes(mode)) return undefined;
    return modeNeedsUpdate(agent.name, mode);
}

/** Why this runner cannot continue a stopped exploration or creation (its runner program is older than row 208), or undefined. */
export function continueProblem(agent: { name: string; capabilities: { exploreResume?: boolean } }): string | undefined {
    return agent.capabilities.exploreResume === true ? undefined : continueNeedsUpdate(agent.name);
}

/** Does this job continue a stopped one (explore-resume.ts: `resumeFrom` an exploration, `carryFrom` a creation)? */
export const continuesStopped = (options: { resumeFrom?: string; carryFrom?: string[] } | undefined): boolean => Boolean(options?.resumeFrom || options?.carryFrom?.length);
/**
 * P3-21: exploring by objectives (GenerationRequest.objectives, Phase 3). It is part of an exploration of an AI agent project whose
 * "Explore by objectives" switch is on (Settings → General; never saved means on, agent-inputs-store.ts); every level is Thorough or
 * above (engine/levels.ts). Data-changing operators need the server setting EXPLORE_DATA_OPERATORS=true as well (Decision 6; the engine
 * also needs the run's data-changes setting and reads no environment itself). A check agent's run (Agent Workspace D1: accessibility,
 * security, UX...) runs its own checks only: pursuing objectives writes functional tests, so it never explores by objectives. Nor does a
 * plan-only run, which creates nothing until the person picks, unless it is Test Case Generation's (owner decision 28, 2026-12-18).
 */
export function objectivesOf(project: { testingModes: readonly string[]; exploreByObjectives?: boolean }, dataOperatorsAllowed: boolean, run: { agentId?: string; planOnly?: boolean } = {}): { objectives?: true; dataOperators?: true } {
    if (!project.testingModes.includes("agent") || project.exploreByObjectives === false) return {};
    if (run.agentId ? run.agentId !== "test-generation" : run.planOnly) return {};
    return { objectives: true, ...(dataOperatorsAllowed ? { dataOperators: true } : {}) };
}

/** The one sentence a job gets when its runner program is older than exploring by objectives (it explores as before). */
export const objectivesNeedRunner = (runner: string): string => `Your runner “${runner}” is too old to explore by objectives, so this exploration runs as before; download the runner again to explore by objectives.`;

/** Why this runner cannot explore by objectives (it does not list "objectives" in `exploreModes`), or undefined. */
export function objectivesProblem(agent: { name: string; capabilities: { exploreModes?: string[] } }): string | undefined {
    return agent.capabilities.exploreModes?.includes("objectives") ? undefined : objectivesNeedRunner(agent.name);
}

/** The request without exploring by objectives: exactly what an exploration asked before Phase 3. */
export function withoutObjectives<T extends object>(request: T): T {
    const { objectives: _o, dataOperators: _d, exploredObjectives: _x, ...rest } = request as T & { objectives?: unknown; dataOperators?: unknown; exploredObjectives?: unknown };
    return rest as T;
}

/** The request with its requirements in a form the runner reads: the stored form only for a runner that says it can, else the one-line form. */
export function requirementsForRunner<T extends object>(request: T, agent: { capabilities: { storedRequirements?: boolean } } | undefined): T {
    const reqs = (request as { requirements?: { name: string; text: string } }).requirements;
    if (!reqs || agent?.capabilities.storedRequirements) return request;
    return { ...request, requirements: { ...reqs, text: legacyRequirementsText(reqs.text) } };
}

/** An exploration job's mode on a runner: "mobile" when its targets include a phone app (the request's own targets), else the job's. */
export const exploreModeOfRequest = (mode: ExploreMode | undefined, request: { targets?: unknown }): ExploreMode =>
    (mode ?? "generate") === "generate" && Array.isArray(request.targets) && request.targets.includes("mobile") ? "mobile" : (mode ?? "generate");

/** The mode of an explore task's offer (absent: an exploration). */
export const offerMode = (offer: { explore?: { mode?: ExploreMode } }): ExploreMode => offer.explore?.mode ?? "generate";

/** Every secret the request carries, as exact strings (the runner masks them in what it logs and sends; the platform scrubs its lines). */
export function requestSecrets(req: Partial<Pick<GenerationRequest, "credentials" | "roles" | "savedSession">>, more: string[] = []): string[] {
    const c = req.credentials;
    const out = [c?.password, c?.totpSecret, c?.apiToken, c?.apiAuthHeader, c?.oauth2?.clientSecret, ...(req.roles ?? []).flatMap((r) => [r.password, r.totpSecret, r.apiToken]), ...more];
    // A saved sign-in's cookies and stored values are secrets too.
    const state = req.savedSession?.storageState as { cookies?: Array<{ value?: unknown }>; origins?: Array<{ localStorage?: Array<{ value?: unknown }> }> } | undefined;
    for (const k of state?.cookies ?? []) out.push(typeof k.value === "string" ? k.value : undefined);
    for (const o of state?.origins ?? []) for (const v of o.localStorage ?? []) out.push(typeof v.value === "string" ? v.value : undefined);
    return [...new Set(out.filter((s): s is string => typeof s === "string" && s.length >= 4))].slice(0, 500);
}

/**
 * What an explore task carries, by mode: the engine's GenerationRequest (generate), PlainRequest (plain), or the agent run's facts (agent,
 * AgentOnRunnerRequest in agent-on-runner.ts). Each has the address it works on as `url`, so the offer's address rules apply to all three.
 */
export type ExploreRequest = { url: string; apiBaseUrl?: string; cleanup?: { enabled: boolean } };

/** The offer of an explore task: the request as data (the runner adds its own cleanup guard), with everything to mask. */
/** Whether the work drives a web browser that "Show the browser while exploring" can make visible: an exploration of a web app, a web test described in words. */
export function showsBrowserWindow(mode: ExploreMode, request: { kind?: unknown }): boolean {
    return mode === "generate" || (mode === "plain" && request.kind !== "api");
}

export function exploreOffer(o: { taskId: string; job: Pick<JobRow, "id">; mode?: ExploreMode; request: ExploreRequest; modelName: string; frameworkSettings?: unknown; secrets: string[]; leaseSeconds: number; showBrowser?: boolean }): TaskOffer {
    const { cleanup, ...rest } = o.request;
    const mode = o.mode ?? "generate";
    const explore: ExploreTask = {
        ...(mode !== "generate" ? { mode } : {}),
        request: JSON.parse(JSON.stringify(rest)) as Record<string, unknown>,
        modelName: o.modelName.slice(0, 200),
        ...(cleanup?.enabled ? { cleanup: true } : {}),
        ...(o.frameworkSettings !== undefined ? { frameworkSettings: o.frameworkSettings } : {}),
        ...(o.showBrowser === true && showsBrowserWindow(mode, o.request as { kind?: unknown }) ? { showBrowser: true } : {}),
        secrets: o.secrets,
    };
    return TaskOffer.parse({
        taskId: o.taskId,
        jobId: o.job.id,
        adapterId: EXPLORE_ADAPTER_ID,
        kind: "explore",
        leaseSeconds: o.leaseSeconds,
        workers: 1,
        scripts: [],
        // What offerTo checks the private-address switch against, and the runner its own address rule.
        env: { baseUrl: o.request.url, ...(o.request.apiBaseUrl ? { apiBaseUrl: o.request.apiBaseUrl } : {}), headless: true },
        explore,
    });
}

