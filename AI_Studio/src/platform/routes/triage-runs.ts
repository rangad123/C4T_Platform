/**
 * Bug Triage: the AI run (triage/run.ts). A testing project gets 404.
 *
 *   POST /api/projects/:id/triage/runs          → 202 { run }  (422 no usable AI key, with a blocked run; 409 limit reached or a run going)
 *   GET  /api/projects/:id/triage/runs/latest   → { run | null }
 */
import { aiOwnerOfActor, personLlm } from "../ai-config.js";
import { userIdOf } from "../auth/access.js";
import { currentActor } from "../auth/actor.js";
import { HttpError } from "../http-error.js";
import { claimRun, runTriage } from "../triage/run.js";
import { TriageStore } from "../triage/store.js";
import { aiSkipReason, usageStoreFor } from "../usage-store.js";
import { triageProject, triageSettingsFor } from "./triage.js";
import type { RouteCtx } from "./types.js";

export const LIMIT_REACHED = "The AI token limit was reached, so the AI cannot analyse bugs now. Raise the limit in Settings or wait until next month.";
export const NO_AI_FOR_TRIAGE = "No AI is set up for you, so the AI cannot analyse bugs. Add your own key in Settings, AI keys.";

export function registerTriageRunRoutes(ctx: RouteCtx): void {
    const { app, p } = ctx;
    const store = new TriageStore(p.sql);

    app.post("/api/projects/:id/triage/runs", async (req, reply) => {
        const pid = (req.params as { id: string }).id;
        const settings = triageSettingsFor(ctx, pid);
        const startedBy = userIdOf(req);
        // The starting person's own chosen key, and who pays for it (ai-config.ts); never anyone else's.
        const { llm, billing, blocked } = await personLlm(p, aiOwnerOfActor(currentActor()), pid);
        if (llm.modelName === "unavailable") {
            const why = blocked ?? NO_AI_FOR_TRIAGE;
            await claimRun(p.sql, pid, startedBy, { model: llm.modelName, blocked: why });
            throw new HttpError(422, why, { modelMissing: true });
        }
        const usage = usageStoreFor(p.db, p.config);
        if (aiSkipReason(usage, pid)) throw new HttpError(409, LIMIT_REACHED);
        const { runId, bugIds } = await claimRun(p.sql, pid, startedBy, { model: llm.modelName });
        if (bugIds.length) void runTriage({ sql: p.sql, usage, llm, billing, projectId: pid, runId, startedBy, bugIds, settings });
        return reply.code(202).send({ run: await store.latestRun(pid) });
    });

    app.get("/api/projects/:id/triage/runs/latest", async (req) => {
        const pid = (req.params as { id: string }).id;
        triageProject(ctx, pid);
        return { run: await store.latestRun(pid) };
    });
}
