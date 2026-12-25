/**
 * Bug Triage: Jira for one bug, and the project's report workbook (triage/jira.ts, triage/report.ts). A testing project gets 404.
 *
 *   POST /api/projects/:id/triage/bugs/:bugId/jira           {}      → BugDetail (creates the issue in the project's Jira)
 *   POST /api/projects/:id/triage/bugs/:bugId/jira/link      {key}   → BugDetail
 *   POST /api/projects/:id/triage/bugs/:bugId/jira/refresh   {}      → BugDetail (stores Jira's status, or why it could not be read)
 *   GET  /api/projects/:id/triage/report.xlsx?days=90                → the workbook (1 to 366 days)
 */
import { z } from "zod";
import { userIdOf } from "../auth/access.js";
import { HttpError } from "../http/http-error.js";
import { IntegrationStore } from "../issues/store.js";
import { SecretBox } from "../secrets/secrets.js";
import { BAD_JIRA_KEY, createInJira, JIRA_KEY, jiraFor, linkToJira, refreshFromJira, type TriageBugForJira } from "./jira.js";
import { buildTriageReport } from "./report.js";
import { XLSX_CONTENT_TYPE } from "../../shared/xlsx.js";
import { parsePlain } from "../projects/routes.js";
import { bugDetailFor, triageProject, triageSettingsFor } from "./routes.js";
import type { RouteCtx } from "../routes/types.js";

export const DAYS_RANGE = "Choose a period from 1 to 366 days.";
export const JIRA_BUSY = "A Jira issue is already being created for this bug.";

const LinkBody = z.object({ key: z.string({ message: BAD_JIRA_KEY }).trim().toUpperCase().regex(JIRA_KEY, BAD_JIRA_KEY) });

export function registerTriageJiraRoutes(ctx: RouteCtx): void {
    const { app, p } = ctx;
    const integrations = new IntegrationStore(p.db, new SecretBox(p.config.dataDir, p.config.SECRET_KEY));
    /** Bugs with a create in flight: a double click must not make two Jira issues. */
    const creating = new Set<string>();

    const bugOf = async (projectId: string, bugId: string): Promise<TriageBugForJira> => {
        triageProject(ctx, projectId);
        const bug = await p.sql.get<TriageBugForJira>(
            "SELECT id, project_id, number, title, description, steps, expected, actual, environment, area, severity, priority, jira_key FROM triage_bugs WHERE id = ? AND project_id = ?",
            bugId,
            projectId,
        );
        if (!bug) throw new HttpError(404, "Bug not found");
        return bug;
    };
    type BugParams = { id: string; bugId: string };

    app.post("/api/projects/:id/triage/bugs/:bugId/jira", async (req) => {
        const { id, bugId } = req.params as BugParams;
        const bug = await bugOf(id, bugId);
        const jira = jiraFor(integrations, id);
        if (creating.has(bug.id)) throw new HttpError(409, JIRA_BUSY);
        creating.add(bug.id);
        try {
            const base = (p.config.PUBLIC_URL || `${req.protocol}://${req.headers.host}`).replace(/\/+$/, "");
            await createInJira(p.sql, jira, bug, `${base}/#/projects/${id}/triage/${bug.id}`, userIdOf(req));
        } finally {
            creating.delete(bug.id);
        }
        return bugDetailFor(ctx, req, id, bug.id);
    });

    app.post("/api/projects/:id/triage/bugs/:bugId/jira/link", async (req) => {
        const { id, bugId } = req.params as BugParams;
        const bug = await bugOf(id, bugId);
        const { key } = parsePlain(LinkBody, req.body);
        await linkToJira(p.sql, jiraFor(integrations, id), bug, key, userIdOf(req));
        return bugDetailFor(ctx, req, id, bug.id);
    });

    app.post("/api/projects/:id/triage/bugs/:bugId/jira/refresh", async (req) => {
        const { id, bugId } = req.params as BugParams;
        const bug = await bugOf(id, bugId);
        await refreshFromJira(p.sql, jiraFor(integrations, id), bug);
        return bugDetailFor(ctx, req, id, bug.id);
    });

    app.get("/api/projects/:id/triage/report.xlsx", async (req, reply) => {
        const { id } = req.params as { id: string };
        const project = triageProject(ctx, id);
        const raw = (req.query as { days?: unknown }).days;
        const days = raw === undefined || raw === "" ? 90 : Number(raw);
        if (!Number.isInteger(days) || days < 1 || days > 366) throw new HttpError(422, DAYS_RANGE);
        const name = `${String(project.name ?? "").replace(/[\r\n"\\/]+/g, " ").trim() || "Project"} bug triage report.xlsx`;
        return reply
            .header("content-type", XLSX_CONTENT_TYPE)
            .header("content-disposition", `attachment; filename="${name.replace(/[^\x20-\x7e]+/g, "_")}"; filename*=UTF-8''${encodeURIComponent(name)}`)
            .header("cache-control", "no-store")
            .send(Buffer.from(await buildTriageReport(p.sql, id, String(project.name ?? ""), days, triageSettingsFor(ctx, id).options.duplicates)));
    });
}
