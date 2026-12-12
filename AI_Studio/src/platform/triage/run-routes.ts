/**
 * Bug Triage: the AI run (triage/run.ts). A testing project gets 404.
 *
 *   POST /api/projects/:id/triage/runs          → 202 { run }  (422 no usable AI key, with a blocked run; 409 limit reached or a run going);
 *                                                  body { all: true } analyses every open bug again, not only new or changed ones
 *   POST /api/projects/:id/triage/runs/:runId/stop → { run }  (409 the run is not going)
 *   GET  /api/projects/:id/triage/runs/latest   → { run | null }
 */
import { aiOwnerOfActor, personLlm } from "../ai/config.js";
import { userIdOf } from "../auth/access.js";
import { currentActor } from "../auth/actor.js";
import { HttpError } from "../http/http-error.js";
import { z } from "zod";
import { claimRun, runTriage } from "./run.js";
import { TriageStore } from "./store.js";
import { aiSkipReason, usageStoreFor } from "../ai/usage-store.js";
import { parsePlain } from "../projects/routes.js";
import { triageProject, triageSettingsFor } from "./routes.js";
import type { RouteCtx } from "../routes/types.js";

export const LIMIT_REACHED = "The AI token limit was reached, so the AI cannot analyse bugs now. Raise the limit in Settings or wait until next month.";
export const NOT_GOING = "This AI triage run is not going.";
export const NO_AI_FOR_TRIAGE = "No AI is set up for you, so the AI cannot analyse bugs. Add your own key in Settings, AI keys.";

const StartBody = z.object({ all: z.boolean().optional() }).strict();

export function registerTriageRunRoutes(ctx: RouteCtx): void {
    const { app, p } = ctx;
    const store = new TriageStore(p.sql);

    app.post("/api/projects/:id/triage/runs", async (req, reply) => {
        const pid = (req.params as { id: string }).id;
        const settings = triageSettingsFor(ctx, pid);
        const { all } = parsePlain(StartBody, req.body);
        const startedBy = userIdOf(req);
        // The starting person's own chosen key, and who pays for it (ai-config.ts); never anyone else's.
        const { llm, billing, blocked } = await personLlm(p, aiOwnerOfActor(currentActor()), pid);
        if (llm.modelName === "unavailable") {
            const why = blocked ?? NO_AI_FOR_TRIAGE;
            await claimRun(p.sql, pid, startedBy, { model: llm.modelName, blocked: why });
            throw new HttpError(422, why, { modelMissing: true });
        }
        const usage = usageStoreFor(p.db, p.config);
        if (aiSkipReason(usage, pid, billing)) throw new HttpError(409, LIMIT_REACHED);
        const { runId, bugIds } = await claimRun(p.sql, pid, startedBy, { model: llm.modelName, all });
        if (bugIds.length) void runTriage({ sql: p.sql, usage, llm, billing, projectId: pid, runId, startedBy, bugIds, settings });
        return reply.code(202).send({ run: await store.latestRun(pid) });
    });

    // Ends the run where it is: what it analysed so far stays, a bug still being analysed is not stored (run.ts).
    app.post("/api/projects/:id/triage/runs/:runId/stop", async (req) => {
        const { id: pid, runId } = req.params as { id: string; runId: string };
        triageProject(ctx, pid);
        const by = currentActor().name;
        await p.sql.tx(async (t) => {
            const r = await t.get<{ done: number; total: number }>("SELECT done, total FROM triage_runs WHERE id = ? AND project_id = ? AND status = 'running'", runId, pid);
            if (!r) throw new HttpError(409, NOT_GOING);
            const now = new Date().toISOString();
            const total = Number(r.total);
            await t.run("UPDATE triage_runs SET status = 'stopped', message = ?, finished_at = ?, heartbeat_at = ? WHERE id = ?", `Stopped by ${by}. Analysed ${Number(r.done)} of ${total} ${total === 1 ? "bug" : "bugs"}.`, now, now, runId);
        });
        return { run: await store.latestRun(pid) };
    });

    app.get("/api/projects/:id/triage/runs/latest", async (req) => {
        const pid = (req.params as { id: string }).id;
        triageProject(ctx, pid);
        return { run: await store.latestRun(pid) };
    });
}
