/**
 * Preflight before a run (CONTRACT.md §6 API):
 *
 *   GET /api/projects/:id/workspace/:agentId/preflight → PreflightResult (engine/preflight/types.ts)
 *
 * A dry run of the checks the agent's Run would make at its start (preflight/requirements.ts), with nothing stored, no job made and nothing
 * installed (a GET, since the agent page asks on every view; a browser the run would download is "at-start"): the
 * agent page shows it above Run, and "Check again" asks again. Where the engine runs on this server it checks everything, the browser and
 * the addresses included; on a platform whose runs go to runners it checks the server's part, the runner's last report of its browser among
 * them, and the runner checks the rest for real when the run starts. Same permission as starting the run (auth/roles.ts); one at a time per
 * project (a browser launch is not something to queue up).
 */
import { BROWSER_CHECKS } from "../../engine/preflight/browser.js";
import { runPreflight } from "../../engine/preflight/run.js";
import { aiOwnerOfActor, resolveAiFor } from "../ai/config.js";
import { currentActor } from "../auth/actor.js";
import { requirementsOnlyRun } from "../cases/agent.js";
import { HttpError } from "../http/http-error.js";
import { serverChecks } from "./adapters.js";
import { preflightInputOf, requirementsOf } from "./service.js";
import { DEFAULT_JOB_OPTIONS, type JobOptions, type JobRow } from "../repo.js";
import { runnersOnly } from "../runners/runner-only.js";
import { agentById, agentRunOptions, withAgentSettings } from "../testing-agents/agents.js";
import { workspaceAgents } from "../testing-agents/workspace.js";
import { savedInputsFor } from "../testing-agents/inputs-routes.js";
import { testingAgentsOf } from "../testing-agents/routes.js";
import { NOT_THIS_PROJECTS_AGENT } from "../testing-agents/workspace-routes.js";
import type { RouteCtx } from "../routes/types.js";

export const PREFLIGHT_GOING = "The checks are already being made for this project. Wait for them to finish.";

export function registerPreflightRoutes(ctx: RouteCtx): void {
    const { app, p, repo } = ctx;
    const store = testingAgentsOf(p, repo);
    const going = new Set<string>();

    app.get("/api/projects/:id/workspace/:agentId/preflight", async (req) => {
        const { id, agentId } = req.params as { id: string; agentId: string };
        const row = ctx.project(id);
        const agent = agentById(agentId);
        if (!agent || !(await workspaceAgents(store, row))?.includes(agent.id)) throw new HttpError(404, NOT_THIS_PROJECTS_AGENT);
        if (going.has(id)) throw new HttpError(409, PREFLIGHT_GOING);
        going.add(id);
        try {
            const latest = repo.getLatestApplicationPublic(id);
            const url = (latest?.url as string | undefined) || undefined;
            // The options its Run would start with: the agent's own saved defaults, narrowed to its switches (server.ts POST …/test-generation).
            const d = withAgentSettings(await store.settingsOf(id, agent.id), { ...DEFAULT_JOB_OPTIONS }, {});
            const saved = url ? savedInputsFor(p, id, url) : {};
            let options: JobOptions = { ...agentRunOptions(agent.id, d.options, d.asked), ...(saved.openApiUrl ? { openApiUrl: saved.openApiUrl } : {}) };
            if (!url && agent.id === "test-generation" && (await requirementsOnlyRun(repo, id).catch(() => false))) options = { ...options, requirementsOnly: true };
            const actor = currentActor();
            if (actor.kind === "user" || actor.kind === "key" || actor.kind === "open") options = { ...options, startedBy: { kind: actor.kind, id: actor.id ?? null } };
            // Never stored: a job as it would be made, so the checks read the same state a real start reads.
            const now = new Date().toISOString();
            const job: JobRow = { id: `preflight-${id}`, projectId: id, applicationId: (latest?.id as string | undefined) ?? "", status: "QUEUED", options, progress: {} as JobRow["progress"], counters: {} as JobRow["counters"], error: null, attempts: 0, cancelRequested: false, createdAt: now, startedAt: null, finishedAt: null, updatedAt: now };
            const ai = await resolveAiFor({ sql: p.sql, config: p.config }, aiOwnerOfActor(actor), id, options.aiModel);
            const onRunner = runnersOnly(p.config);
            const reqs = requirementsOf(job).filter((r) => !onRunner || r.site === "server");
            const adapters = { ...serverChecks({ repo, config: p.config, store: p.store, job, ai }), ...BROWSER_CHECKS };
            return await runPreflight(reqs, preflightInputOf(repo, p.config, job), adapters, {}, AbortSignal.timeout(90_000), { where: "server", checkOnly: true });
        } finally {
            going.delete(id);
        }
    });
}
