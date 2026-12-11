/**
 * "Not a bug" on a layout finding of the Responsive UI agent (its run's responsive report, agent-outcomes/responsive-ui.ts). The finding
 * lives only in the report, so the verdict is kept as a candidate finding in state not_a_bug, keyed by page, kind and element: the same
 * defect found by a later run shows as dismissed too. The Findings list shows it as "Not a bug", and reopening it there undoes this.
 *
 *   POST /api/projects/:id/layout-findings/:fid/not-a-bug   { reason } → { dismissed: true }   fid = the outcome row id (<jobId>:<RSP id>)
 */
import { z } from "zod";
import { actorLabel, currentActor } from "../auth/actor.js";
import { CandidateFindingStore } from "./candidate-finding-store.js";
import { LAYOUT_SOURCE, layoutFindingOf, layoutFingerprint } from "../agent-outcomes/responsive-ui.js";
import { HttpError } from "../http/http-error.js";
import type { RouteCtx } from "../routes/types.js";

const Body = z.object({ reason: z.string().trim().min(1, "Say why it is not a bug.").max(2000) }).strict();

export function registerLayoutDismissRoutes(ctx: RouteCtx): void {
    const { app, p } = ctx;
    const store = new CandidateFindingStore(p.sql);

    app.post("/api/projects/:id/layout-findings/:fid/not-a-bug", async (req) => {
        const { id, fid } = req.params as { id: string; fid: string };
        ctx.project(id);
        const b = Body.safeParse(req.body ?? {});
        if (!b.success) throw new HttpError(400, b.error.issues[0]!.message);
        const f = await layoutFindingOf(p, id, fid);
        if (!f) throw new HttpError(404, "Layout finding not found");
        const { finding } = await store.upsert({
            projectId: id,
            jobId: fid.slice(0, fid.lastIndexOf(":")),
            finding: {
                objective: null,
                actions: { stepCount: f.steps.length },
                expected: { text: f.expected, source: LAYOUT_SOURCE },
                observed: `${f.title} on ${f.path}${f.selector ? ` (${f.selector})` : ""}: ${f.observed}`,
                evidence: { screenshots: [], requests: [], console: [] },
                capture: "observed_only",
                independence: "not_run",
                confidence: "low",
                fingerprint: layoutFingerprint(f),
                modelVersion: null,
                replays: [],
            },
        });
        if (finding.state !== "not_a_bug") {
            try {
                await store.transition(id, finding.id, { to: "not_a_bug", by: "person", actor: { id: currentActor().id ?? null, label: actorLabel() }, reason: b.data.reason });
            } catch (e) {
                throw new HttpError(409, (e as Error).message);
            }
        }
        return { dismissed: true };
    });
}
