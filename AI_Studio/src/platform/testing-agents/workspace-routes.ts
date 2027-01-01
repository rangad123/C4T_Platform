/**
 * The Agent Workspace (agent-workspace.ts; .scratch/agent-workspace/SPEC.md):
 *
 *   GET /api/projects/:id/workspace[?agent=]              → { workspace, agents: [{ id, name, summary, status, needs, runs, lastRun, headline, attention }] }
 *                                                           workspace false and no agents for a project without one (code, mixed, no choice saved);
 *                                                           ?agent= answers that agent's card alone (an agent page); headline and attention: workspace.ts cardResultOf, needsAttention
 *   GET /api/projects/:id/workspace/:agentId/outcome[?run=]  → that agent's outcome (agent-outcomes/<agentId>.ts), or one run's part of it;
 *                                                           501 for an agent whose outcome is not built yet, 404 for an agent the project did not choose
 *   GET /api/projects/:id/workspace/:agentId/report[?run=][&format=json|html|pdf] → that agent's report (reports/compose.ts), of one run
 *                                                           or of all: JSON to read; a file (reports/agent-report-html.ts) needs ai_studio.reports.export
 *   GET /api/projects/:id/workspace/api/report[?run=][&format=html|pdf] → the API agent's report as a file (its old address; exporting only)
 *   ?run=latest is the agent's newest finished run (404 before one).
 *   GET /api/projects/:id/workspace/:agentId/runs[?active=1][&limit=&offset=] → that agent's runs only, newest first (the jobs list's shape), a check
 *                                                           agent's run with its own one line (`headline`: what that run found),
 *                                                           every run with `reuseLine` (what it reused, reuse-metrics.ts; null when nothing)
 *   GET /api/projects/:id/workspace/:agentId/settings        → { keys, settings }: the defaults this agent has and the ones saved (testing-agents.ts)
 *   PUT /api/projects/:id/workspace/:agentId/settings        { level?, model?, variants?, visionChecks?, localizationSettings? } → the same; replaces them all
 *   GET  /api/projects/:id/workspace/:agentId/runs/:jobId/retry → { from }: where a Retry of that run would carry on now (explore-resume.ts resumeFrom)
 *   POST /api/projects/:id/workspace/:agentId/runs/:jobId/retry → { jobId, status, from }: a failed run again, with the same inputs, from where
 *                                                           it failed (explore-resume.ts): what it explored and the journeys it found are reused
 *
 * Who may read the project reads them; saving an agent's settings is a project setting (auth/roles.ts). A model is saved only when the
 * person saving may use it (as the project's AI model, ai/project-model-routes.ts).
 */
import { z } from "zod";
import { agentStatusOf, cardLine, cardResultOf, jobBelongsTo, needsAttention, resultsStamp, workspaceAgents, type CardResult } from "./workspace.js";
import { outcome as apiOutcome } from "../agent-outcomes/api.js";
import { AGENT_OUTCOMES } from "../agent-outcomes/index.js";
import { toPdf } from "../reports/pdf.js";
import type { FastifyReply, FastifyRequest } from "fastify";
import { apiDetailHtml } from "../reports/api-report.js";
import { agentReportFileName, renderAgentReportHtml } from "../reports/agent-report-html.js";
import { composeAgentReport } from "../reports/compose.js";
import { REPORT_PARTS } from "../reports/compose-parts.js";
import type { AgentOutcomeCtx } from "../agent-outcomes/types.js";
import { NO_ADDRESS_OR_REQUIREMENTS } from "../cases/agent.js";
import type { AppModelReader } from "../cases/outcome.js";
import { HttpError } from "../http/http-error.js";
import { resumeFrom, resumeRun } from "../explore/resume.js";
import { EXPLORING_OFF_MESSAGE, refuseUnlessRunsStart } from "../runs/suite-run.js";
import type { Row } from "../db/db.js";
import { TERMINAL_STATES, type JobRow } from "../repo.js";
import { isSizeVariant, VARIANTS } from "../../engine/validation/variants.js";
import { RequirementStore } from "../cases/requirement-store.js";
import { projectSetupOf } from "../projects/setup.js";
import { agentById, agentSettingKeys, parseAgentSettings, type AgentId } from "./agents.js";
import { aiOwnerOfActor, modelChoicesOf, PROJECT_MODEL_NOT_YOURS } from "../ai/config.js";
import { actorOf, assertHoldsHere } from "../auth/access.js";
import { actorLabel, currentActor } from "../auth/actor.js";
import { capturedApisFor, missingInputs, savedInputsFor } from "./inputs-routes.js";
import { testingAgentsOf } from "./routes.js";
import { reuseLineOf, REUSE_LINE_KINDS } from "../knowledge/reuse-metrics.js";
import { reuseEventsByJob } from "../knowledge/project-routes.js";
import { RunListQuery, type RouteCtx } from "../routes/types.js";

export const NOT_THIS_PROJECTS_AGENT = "This testing agent is not one of this project's agents.";
export const outcomeNotBuilt = (name: string) => `The ${name}'s outcome is not shown here yet.`;
export const NO_SUCH_AGENT_RUN = "This run is not one of this agent's runs.";
export const ONLY_FAILED_RETRIES = "Only a failed run can be retried. Run the agent to start a new one.";

export function registerAgentWorkspaceRoutes(ctx: RouteCtx, appModel: AppModelReader): void {
    const { app, p, repo } = ctx;
    const store = testingAgentsOf(p, repo);

    /** What the agent cannot run without, as the sentences its refusal says (testing-agents/inputs-routes.ts REQUIRED_INPUTS, case-agent.ts). */
    const needsOf = async (row: Row, agentId: AgentId): Promise<string[]> => {
        const id = String(row.id);
        const latest = repo.getLatestApplicationPublic(id);
        const openApiUrl = latest ? savedInputsFor(p, id, String(latest.url)).openApiUrl : undefined;
        const needs = missingInputs([agentId], { openApiUrl, capturedApis: agentId === "api" && capturedApisFor(repo, id, latest?.url as string | undefined) }).map((m) => m.text);
        if (agentId === "test-generation" && !latest?.url && !row.url && !latest?.config?.mobile) {
            if (!(await new RequirementStore(p.db.sql).list(id)).some((r) => r.status === "active")) needs.push(NO_ADDRESS_OR_REQUIREMENTS);
        }
        return needs;
    };
    const runsOf = (projectId: string, agentId: AgentId, jobs = repo.listJobs(projectId)) => jobs.filter((j) => jobBelongsTo(j, agentId));
    /** The project row and one of its Workspace agents, or a 404. */
    const agentOf = async (id: string, raw: string) => {
        const row = ctx.project(id);
        const a = agentById(raw);
        if (!a || !(await workspaceAgents(store, row))?.includes(a.id)) throw new HttpError(404, NOT_THIS_PROJECTS_AGENT);
        return { row, agent: a };
    };
    const outcomeCtx = (projectId: string, agentId: AgentId, jobs?: JobRow[]): AgentOutcomeCtx => ({ p, projectId, agentId, runs: runsOf(projectId, agentId, jobs), appModel });
    /** `?run=`: one of this agent's runs, "latest" its newest finished one; undefined when it is neither. */
    const runOf = (c: AgentOutcomeCtx, run: string) => (run === "latest" ? c.runs.find((j) => TERMINAL_STATES.includes(j.status)) : c.runs.find((j) => j.id === run));

    app.get("/api/projects/:id/workspace", async (req) => {
        const { id } = req.params as { id: string };
        const row = ctx.project(id);
        const chosen = await workspaceAgents(store, row);
        if (!chosen) return { workspace: false, agents: [] };
        const only = (req.query as { agent?: unknown }).agent;
        const jobs = repo.listJobs(id);
        const going = jobs.filter((j) => !TERMINAL_STATES.includes(j.status)).map((j) => j.id);
        const stamp = await resultsStamp(p.db.sql, id, going);
        const agents = [];
        for (const agentId of chosen) {
            if (typeof only === "string" && only && only !== agentId) continue;
            const a = agentById(agentId)!;
            const c = outcomeCtx(id, agentId, jobs);
            const needs = await needsOf(row, agentId);
            const module = AGENT_OUTCOMES[agentId];
            let result: CardResult = { headline: null, left: null };
            try {
                if (module && c.runs.length)
                    result = await cardResultOf(id, agentId, c.runs, stamp, async () => {
                        const o = await module.outcome(c);
                        return { headline: module.headline(o), left: module.unresolved(o) };
                    });
            } catch (err) {
                // One agent's outcome that cannot be read leaves its card without a headline; the Workspace still shows.
                console.error(`[agents] the ${agentId} outcome of project ${id.slice(0, 8)} could not be read:`, err);
            }
            const status = agentStatusOf(c.runs[0], needs);
            agents.push({ id: agentId, name: a.name, summary: a.summary, status, needs, runs: c.runs.length, lastRun: c.runs[0] ? ctx.publicJob(c.runs[0]) : null, headline: cardLine(status, c.runs[0], result), attention: needsAttention(status, c.runs[0], result.left) });
        }
        return { workspace: true, agents };
    });

    app.get("/api/projects/:id/workspace/:agentId/outcome", async (req) => {
        const { id, agentId } = req.params as { id: string; agentId: string };
        const { agent } = await agentOf(id, agentId);
        const module = AGENT_OUTCOMES[agent.id];
        if (!module) throw new HttpError(501, outcomeNotBuilt(agent.name));
        const c = outcomeCtx(id, agent.id);
        const run = (req.query as { run?: unknown }).run;
        if (typeof run === "string" && run) {
            const job = runOf(c, run);
            const one = job ? await module.runOutcome(c, job.id) : undefined;
            if (!one) throw new HttpError(404, NO_SUCH_AGENT_RUN);
            return one;
        }
        return module.outcome(c);
    });

    /**
     * One agent's report (reports/compose.ts composeAgentReport), of every run or of one (`run`): JSON for the web's report view, or a
     * file (HTML, or PDF from that page) for who may export reports. The API agent's file also carries its full test list.
     */
    const report = async (req: FastifyRequest, reply: FastifyReply, agentId: string, fallback: "json" | "html") => {
        const { id } = req.params as { id: string };
        const { agent } = await agentOf(id, agentId);
        if (!AGENT_OUTCOMES[agent.id]) throw new HttpError(501, outcomeNotBuilt(agent.name));
        const { format, run } = z.object({ format: z.enum(["json", "html", "pdf"]).default(fallback), run: z.string().optional() }).parse(req.query);
        const c = outcomeCtx(id, agent.id);
        const job = run ? runOf(c, run) : undefined;
        if (run && !job) throw new HttpError(404, NO_SUCH_AGENT_RUN);
        const generatedAt = new Date();
        const r = await composeAgentReport(c, { ...(job ? { jobId: job.id } : {}), now: generatedAt }, REPORT_PARTS);
        if (!r) throw new HttpError(404, NO_SUCH_AGENT_RUN);
        if (format === "json") return r;
        assertHoldsHere(app, req, id, "ai_studio.reports.export");
        const appendix = agent.id === "api" ? { title: "All API tests", html: apiDetailHtml(job ? (await apiOutcome.runOutcome(c, job.id))! : await apiOutcome.outcome(c), r) } : undefined;
        const html = renderAgentReportHtml(r, { appendix });
        const base = agentReportFileName(r, generatedAt);
        if (format === "pdf") {
            const pdf = await toPdf(html, p.config.HEADLESS);
            return reply.header("content-type", "application/pdf").header("content-disposition", `attachment; filename="${base}.pdf"`).send(pdf);
        }
        return reply.header("content-type", "text/html; charset=utf-8").header("content-disposition", `attachment; filename="${base}.html"`).send(html);
    };
    app.get("/api/projects/:id/workspace/:agentId/report", (req, reply) => report(req, reply, (req.params as { agentId: string }).agentId, "json"));
    // The API agent's download address from before the shared report: the same report, a file by default (exporting only).
    app.get("/api/projects/:id/workspace/api/report", (req, reply) => report(req, reply, "api", "html"));

    /** What a run was started with (sheet 35.6): its address, level, screen sizes and screen review, still shown on its page once it ends. */
    // Every size a run with screen sizes checks, narrowest first: the chosen ones, and the desktop of the main run, which always runs.
    const sizesAsked = (variants: readonly string[]) => {
        const chosen = variants.filter(isSizeVariant).map((v) => ({ label: VARIANTS[v].label, ...VARIANTS[v].viewport }));
        if (!chosen.length) return {};
        const desktop = { label: "Desktop", ...VARIANTS["chromium-desktop"].viewport };
        if (!chosen.some((v) => v.width === desktop.width && v.height === desktop.height)) chosen.push(desktop);
        return { sizes: chosen.sort((a, b) => a.width - b.width).map((v) => `${v.label} ${v.width} × ${v.height}`) };
    };
    const askedOf = (j: JobRow) => ({
        url: repo.db.all<{ url: string }>("SELECT url FROM applications WHERE id = ?", j.applicationId)[0]?.url ?? null,
        level: j.options.level ?? "thorough",
        ...sizesAsked(j.options.variants ?? []),
        ...(j.options.visionChecks !== undefined ? { screenReview: j.options.visionChecks } : {}),
        // A Localization run's languages: said while it runs and after it failed, before any report names them.
        ...(j.options.localizationChecks === true && j.options.localizationSettings ? { languages: { locales: j.options.localizationSettings.locales, source: j.options.localizationSettings.baselineLocale } } : {}),
    });

    app.get("/api/projects/:id/workspace/:agentId/runs", async (req) => {
        const { id, agentId } = req.params as { id: string; agentId: string };
        const { agent } = await agentOf(id, agentId);
        const c = outcomeCtx(id, agent.id);
        const module = AGENT_OUTCOMES[agent.id];
        // ?active=1 and ?limit=&offset= as on the project's run list (RunListQuery): only the rows asked are answered.
        const q = RunListQuery.parse(req.query);
        const wanted = c.runs.filter((j) => !q.active || !TERMINAL_STATES.includes(j.status));
        const rows = q.limit === undefined ? wanted : wanted.slice(q.offset, q.offset + q.limit);
        // Each row's one line of what the run reused (reuse-metrics.ts reuseLineOf; no AI or cost figure), from one event query for all runs.
        const lines = reuseLinesOf(rows.map((j) => j.id));
        const reuseLine = (jobId: string) => lines.get(jobId) ?? null;
        // Test Case Generation's run rows say what each added to the tree (CaseRuns); a check agent's say what that run found.
        if (!module || agent.id === "test-generation") return rows.map((j) => ({ ...ctx.publicJob(j), reuseLine: reuseLine(j.id) }));
        const out = [];
        // shortcut: one run outcome per row on every read (the list polls while a run goes); cache finished runs' lines if a long list gets slow.
        for (const j of rows) {
            let headline: string | null = null;
            try {
                const one = await module.runOutcome(c, j.id);
                headline = one === undefined ? null : module.headline(one);
            } catch (err) {
                console.error(`[agents] the ${agent.id} run ${j.id.slice(0, 8)} could not be read:`, err);
            }
            out.push({ ...ctx.publicJob(j), headline, reuseLine: reuseLine(j.id), asked: askedOf(j) });
        }
        return out;
    });

    function reuseLinesOf(jobIds: string[]): Map<string, string | null> {
        return new Map([...reuseEventsByJob(repo.db, { jobIds }, REUSE_LINE_KINDS)].map(([id, es]) => [id, reuseLineOf(es)]));
    }

    // The keys for this project's platforms (no AI model for a rule-based agent that explores no phone app here), and the saved values
    // of those (settingsOf filters by the same platforms).
    const settingsAnswer = async (id: string, agentId: AgentId) => ({ keys: agentSettingKeys(agentId, projectSetupOf(ctx.project(id)).platforms), settings: await store.settingsOf(id, agentId) });

    app.get("/api/projects/:id/workspace/:agentId/settings", async (req) => {
        const { id, agentId } = req.params as { id: string; agentId: string };
        const { agent } = await agentOf(id, agentId);
        return settingsAnswer(id, agent.id);
    });

    app.put("/api/projects/:id/workspace/:agentId/settings", async (req) => {
        const { id, agentId } = req.params as { id: string; agentId: string };
        const { agent } = await agentOf(id, agentId);
        const settings = parseAgentSettings(agent.id, req.body, projectSetupOf(ctx.project(id)).platforms);
        const before = (await store.settingsOf(id, agent.id)).model;
        const changed = settings.model && (settings.model.provider !== before?.provider || settings.model.model !== before?.model);
        if (changed && !(await modelChoicesOf({ sql: p.sql, config: p.config }, aiOwnerOfActor(currentActor()))).some((c) => c.provider === settings.model!.provider && c.model === settings.model!.model)) throw new HttpError(403, PROJECT_MODEL_NOT_YOURS);
        await store.setSettings(id, agent.id, settings, actorLabel(actorOf(req) ?? currentActor()));
        return settingsAnswer(id, agent.id);
    });

    /**
     * Retry a failed run: a new run of the same agent with the same inputs that starts from the failed one's newest checkpoint (the crawl,
     * and the AI's reading of the user journeys when it had finished), so it explores nothing again. `from` says where it carries on:
     * "pages", "reading", or "start" when the failed run kept nothing yet. The new run makes its own checks before it starts (preflight).
     */
    /** What Retry keeps, said before the person chooses: from the checkpoint stored now, which a newer run of the agent may have replaced. */
    app.get("/api/projects/:id/workspace/:agentId/runs/:jobId/retry", async (req) => {
        const { id, agentId, jobId } = req.params as { id: string; agentId: string; jobId: string };
        const { agent } = await agentOf(id, agentId);
        if (!runsOf(id, agent.id).some((j) => j.id === jobId)) throw new HttpError(404, NO_SUCH_AGENT_RUN);
        return { from: await resumeFrom(repo, p.store, jobId) };
    });

    app.post("/api/projects/:id/workspace/:agentId/runs/:jobId/retry", async (req, reply) => {
        const { id, agentId, jobId } = req.params as { id: string; agentId: string; jobId: string };
        const { agent } = await agentOf(id, agentId);
        const job = runsOf(id, agent.id).find((j) => j.id === jobId);
        if (!job) throw new HttpError(404, NO_SUCH_AGENT_RUN);
        if (agentStatusOf(job, []) !== "failed" || (job.options.mode ?? "generate") !== "generate") throw new HttpError(409, ONLY_FAILED_RETRIES);
        refuseUnlessRunsStart(p, EXPLORING_OFF_MESSAGE);
        await ctx.assertNoActiveJob(id, { verifyYields: true });
        return reply.code(202).send(await resumeRun(repo, p.store, job));
    });
}
