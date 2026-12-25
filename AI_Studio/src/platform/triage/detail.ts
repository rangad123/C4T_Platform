/**
 * The parts of the bug page worked out when it is read (BugDetail history, seenElsewhere, plan, suggestedAssignee); triage/routes.ts
 * bugDetailFor adds them to the stored parts.
 */
import type { FastifyRequest } from "fastify";
import { actorOf } from "../auth/access.js";
import { visibleProjectsOf } from "../auth/project-scope.js";
import type { Row } from "../db/db.js";
import type { Sql } from "../db/sql.js";
import { seenElsewhere } from "./crossproject.js";
import { extractFacts, NORMALISER_VERSION, type ReportFacts } from "./extract.js";
import { historySignals } from "./history.js";
import { buildPlan } from "./recommend.js";
import { bugInputOf, parseJson, TriageStore, type BugDetail } from "./store.js";
import type { TriageSettings } from "./types.js";

type Extras = Pick<BugDetail, "history" | "seenElsewhere" | "plan" | "suggestedAssignee">;

export async function detailExtras(sql: Sql, req: FastifyRequest, projectId: string, settings: TriageSettings, row: Row, base: Pick<BugDetail, "recommendations" | "matches">): Promise<Extras> {
    // The stored facts only while the text is as analysed; before the first analysis, or after an edit (steps added), read from the text.
    // And only when read by the current rules (NORMALISER_VERSION), as crossproject.ts reads them.
    const stored = row.analysed_hash != null && row.analysed_hash === row.content_hash ? parseJson<ReportFacts | null>(row.profile_json, null) : null;
    const profile = stored?.version === NORMALISER_VERSION ? stored : extractFacts(bugInputOf(row));

    let suggestedAssignee: Extras["suggestedAssignee"] = null;
    const rec = settings.options.assignment ? base.recommendations.find((r) => r.kind === "assignee" && r.state === "proposed") : undefined;
    const v = rec?.value as { userId?: string; reason?: string } | undefined;
    if (v?.userId) {
        // Only someone who is still a member of the project.
        const member = (await new TriageStore(sql).assignees(projectId)).find((p) => p.id === v.userId);
        if (member) suggestedAssignee = { ...member, reason: v.reason ?? "" };
    }

    return {
        history: { signals: await historySignals(sql, projectId, row) },
        seenElsewhere: await seenElsewhere(sql, projectId, row, visibleProjectsOf(req, actorOf(req))),
        plan: buildPlan({ profile, recommendations: base.recommendations, matches: base.matches }),
        suggestedAssignee,
    };
}
