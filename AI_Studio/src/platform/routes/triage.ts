/**
 * Bug Triage projects (project_type 'triage'), CONTRACT.md HTTP API, under /api/projects/:id/triage:
 *
 *   GET   /summary                    tiles, insights, tab counts, what the asker may do
 *   GET   /bugs                       the list: view (filed or triaged values), search, filters, sort, paging
 *   GET   /bugs/:bugId                the bug page (BugDetail, with the decisions the asker may take now)
 *   POST  /bugs                       a bug entered by hand (when the manual source is on)
 *   PATCH /bugs/:bugId                its text changed (recorded as EDIT)
 *   POST  /bugs/:bugId/decisions      a step of the workflow (triage/machine.ts), recorded in triage_decisions
 *   GET   /assignees                  the project's members
 *   POST  /import/preview, /import    a CSV or XLSX bug list (when the import source is on)
 *
 * A testing project gets 404 on every one of them. Approver steps also need ai_studio.tests.approve here.
 */
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { accessControlOf, actorOf, assertHoldsHere, userIdOf } from "../auth/access.js";
import type { Permission } from "../auth/permissions.js";
import type { Row } from "../db.js";
import { HttpError } from "../http-error.js";
import { projectSetupOf, projectTypeOf } from "../project-setup.js";
import type { Sql, SqlParam } from "../sql.js";
import { commitImport, IMPORT_FIELDS, IMPORT_MAX_BYTES, previewImport, type Mapping } from "../triage/import.js";
import { allowedActions, approveMissing, needsApprove, nextStatus, type Can, type MachineBug } from "../triage/machine.js";
import { notifyTriage, type TriageNotice } from "../triage/notify.js";
import { MAX_TITLE, SORTS, TriageStore, VIEWS, type BugDetail } from "../triage/store.js";
import { BUG_STATUSES, CATEGORIES, DECISION_ACTIONS, PRIORITIES, SEVERITIES, type TriageSettings } from "../triage/types.js";
import { parsePlain } from "./project-settings.js";
import type { RouteCtx } from "./types.js";

const BASE = "/api/projects/:id/triage";
const NO_BUG = "This project has no bug with that id.";
const NOT_A_MEMBER = "Choose a member of this project.";

/** The project row of a Bug Triage project; a testing project is not found here. */
export function triageProject(ctx: RouteCtx, id: string): Row {
    const row = ctx.project(id);
    if (projectTypeOf(row) !== "triage") throw new HttpError(404, "Project not found");
    return row;
}
/** The settings of a Bug Triage project; a testing project is not found here. */
export const triageSettingsFor = (ctx: RouteCtx, id: string): TriageSettings => projectSetupOf(triageProject(ctx, id)).triageSettings!;

const holds = (app: FastifyInstance, req: FastifyRequest, pid: string, code: Permission): boolean => {
    const actor = actorOf(req);
    return !actor || Boolean(accessControlOf(app).projects.permissionsIn(actor, pid)?.has(code));
};
/** Approving triage is approving, as for tests: ai_studio.tests.approve and Project Admin here (canApprove). */
const approves = (app: FastifyInstance, req: FastifyRequest, pid: string): boolean => {
    const actor = actorOf(req);
    return !actor || accessControlOf(app).projects.canApprove(actor, pid);
};
const canIn = (app: FastifyInstance, req: FastifyRequest, pid: string): Can => ({ write: holds(app, req, pid, "ai_studio.tests.write"), approve: approves(app, req, pid) });

/** The bug page as CONTRACT.md BugDetail, with the decisions this person may take now. */
export async function bugDetailFor(ctx: RouteCtx, req: FastifyRequest, projectId: string, bugId: string): Promise<BugDetail> {
    const settings = triageSettingsFor(ctx, projectId);
    const parts = await new TriageStore(ctx.repo.db.sql).detailParts(projectId, bugId);
    if (!parts) throw new HttpError(404, NO_BUG);
    return {
        ...parts.base,
        allowedActions: allowedActions(parts.row as unknown as MachineBug, settings, canIn(ctx.app, req, projectId)),
        approveMissing: approveMissing(parts.row as unknown as MachineBug, settings),
        settings,
    };
}

const text = (max: number) => z.string({ error: "Text fields are text." }).max(max, `A text field is at most ${max.toLocaleString("en-US")} characters.`);
const TEXT_MAX = 8000;
const Title = z.string({ error: "A bug needs a title." }).trim().min(1, "A bug needs a title.").max(MAX_TITLE, `A title is at most ${MAX_TITLE} characters.`);
// An empty text clears the field (the store keeps it as null); the title is always required.
const TextFields = {
    description: text(TEXT_MAX).nullable().optional(),
    steps: text(TEXT_MAX).nullable().optional(),
    expected: text(TEXT_MAX).nullable().optional(),
    actual: text(TEXT_MAX).nullable().optional(),
    environment: text(1000).nullable().optional(),
    area: text(200).nullable().optional(),
    reporter: text(200).nullable().optional(),
};
const Severity = z.enum(SEVERITIES, { error: "A severity is critical, high, medium or low." });
const Priority = z.enum(PRIORITIES, { error: "A priority is P0, P1, P2 or P3." });
const Category = z.enum(CATEGORIES, { error: `A category is one of ${CATEGORIES.join(", ")}.` });
const CreateBody = z.object({ title: Title, ...TextFields, severity: Severity.nullable().optional(), priority: Priority.nullable().optional(), category: Category.nullable().optional() }).strict();
const PatchBody = z.object({ title: Title.optional(), ...TextFields }).strict();

/** "a,b" or "a": each value one of `all`. */
const listOf = <T extends string>(all: readonly T[], what: string) =>
    z
        .string()
        .max(300)
        .transform((v, ctx) => {
            const parts = v.split(",").map((x) => x.trim()).filter(Boolean);
            const bad = parts.find((x) => !(all as readonly string[]).includes(x));
            if (bad !== undefined) ctx.addIssue({ code: "custom", message: `"${bad.slice(0, 40)}" is not a ${what}. Use ${all.join(", ")}.` });
            return parts as T[];
        });
const ListQuery = z.object({
    view: z.enum(VIEWS, { error: `A view is ${VIEWS.join(" or ")}.` }).optional(),
    q: z.string().max(200, "Search for at most 200 characters.").optional(),
    severity: listOf(SEVERITIES, "severity").optional(),
    priority: listOf(PRIORITIES, "priority").optional(),
    status: listOf(BUG_STATUSES, "status").optional(),
    category: Category.optional(),
    assignee: z.string().max(64).optional(),
    sort: z.enum(SORTS, { error: `Sort by ${SORTS.join(", ")}.` }).optional(),
    limit: z.coerce.number({ error: "limit is a number from 1 to 100." }).int().min(1, "limit is a number from 1 to 100.").max(100, "limit is a number from 1 to 100.").optional(),
    offset: z.coerce.number({ error: "offset is a whole number, 0 or more." }).int().min(0, "offset is a whole number, 0 or more.").optional(),
});
const DecisionBody = z
    .object({
        action: z.enum(DECISION_ACTIONS, { error: "That is not a triage step." }),
        note: z.string().trim().max(2000, "A note is at most 2,000 characters.").optional(),
        value: z.string().max(40).optional(),
        assigneeId: z.string().max(64).optional(),
        retesterId: z.string().max(64).optional(),
    })
    .strict();
const FileBody = { filename: z.string({ error: "Send the file's name." }).min(1, "Send the file's name.").max(255), contentBase64: z.string({ error: "Send the file as base64 text." }) };
const MappingBody = z.object(Object.fromEntries(IMPORT_FIELDS.map((f) => [f, z.number().int().min(0).max(1000).nullable().optional()]))).strict();

const fileBytes = (content: string): Uint8Array => {
    const b64 = content.replace(/^data:[^,]*,/, "").replace(/\s+/g, "");
    if (!/^[A-Za-z0-9+/]*={0,2}$/.test(b64) || b64.length % 4 === 1) throw new HttpError(400, "The file could not be read: it was not sent as base64 text.");
    return new Uint8Array(Buffer.from(b64, "base64"));
};
const NOTE_NEEDED = new Set(["REOPEN", "REQUEST_INFO", "NOT_A_BUG"]);
const VALUE_OF = { SET_SEVERITY: ["severity", Severity], SET_PRIORITY: ["priority", Priority], SET_CATEGORY: ["category", Category] } as const;

export function registerTriageRoutes(ctx: RouteCtx): void {
    const { app, repo } = ctx;
    const sql: Sql = repo.db.sql;
    const store = new TriageStore(sql);
    const pidOf = (req: FastifyRequest) => (req.params as { id: string }).id;
    const isMember = async (pid: string, userId: string) => (await store.assignees(pid)).some((p) => p.id === userId);

    app.get(`${BASE}/summary`, async (req) => {
        const pid = pidOf(req);
        const settings = triageSettingsFor(ctx, pid);
        const can = canIn(app, req, pid);
        return {
            ...(await store.summary(pid)),
            settings,
            can: { ...can, run: holds(app, req, pid, "ai_studio.tests.generate"), export: holds(app, req, pid, "ai_studio.reports.export") },
        };
    });

    app.get(`${BASE}/bugs`, async (req) => {
        const pid = pidOf(req);
        triageProject(ctx, pid);
        return store.list(pid, { ...parsePlain(ListQuery, req.query), me: userIdOf(req) });
    });

    app.get(`${BASE}/bugs/:bugId`, async (req) => bugDetailFor(ctx, req, pidOf(req), (req.params as { bugId: string }).bugId));

    app.post(`${BASE}/bugs`, async (req, reply) => {
        const pid = pidOf(req);
        if (!triageSettingsFor(ctx, pid).sources.includes("manual")) throw new HttpError(409, "Entering bugs by hand is switched off for this project. Turn it on in Settings.");
        const body = parsePlain(CreateBody, req.body);
        const id = await store.create(pid, body, "manual", userIdOf(req));
        return reply.code(201).send(await bugDetailFor(ctx, req, pid, id));
    });

    app.patch(`${BASE}/bugs/:bugId`, async (req) => {
        const pid = pidOf(req);
        const { bugId } = req.params as { bugId: string };
        const settings = triageSettingsFor(ctx, pid);
        const body = parsePlain(PatchBody, req.body);
        await sql.tx(async (t) => {
            const bug = await store.bug(pid, bugId, t);
            if (!bug) throw new HttpError(404, NO_BUG);
            if (!(await store.updateText(pid, bugId, body, t))) return;
            const to = nextStatus("EDIT", bug as unknown as MachineBug, settings);
            if (to !== bug.status) await t.run("UPDATE triage_bugs SET status = ? WHERE id = ?", to, bugId);
            await store.addDecision({ projectId: pid, bugId, action: "EDIT", fromValue: bug.status as string, toValue: to, note: `Changed ${Object.keys(body).join(", ")}.`, actorId: userIdOf(req) }, t);
        });
        return bugDetailFor(ctx, req, pid, bugId);
    });

    app.post(`${BASE}/bugs/:bugId/decisions`, async (req) => {
        const pid = pidOf(req);
        const { bugId } = req.params as { bugId: string };
        const settings = triageSettingsFor(ctx, pid);
        const body = parsePlain(DecisionBody, req.body);
        const { action } = body;
        if (action === "EXTERNAL_ISSUE") throw new HttpError(400, "Use the Jira actions for this.");
        if (action === "EDIT") throw new HttpError(400, "Change the bug's text with Edit.");
        // The route's own permission is tests.write; approver steps need tests.approve and Project Admin too.
        if (needsApprove(action)) {
            assertHoldsHere(app, req, pid, "ai_studio.tests.approve");
            if (!approves(app, req, pid)) throw new HttpError(403, "Only a Project Admin with the approve permission can make this decision.");
        }
        if (NOTE_NEEDED.has(action) && !body.note) throw new HttpError(400, "Say why in a note.");
        const person = action === "ASSIGN" ? body.assigneeId : action === "SEND_RETEST" ? body.retesterId : undefined;
        if ((action === "ASSIGN" || action === "SEND_RETEST") && !person) throw new HttpError(400, action === "ASSIGN" ? "Choose who will fix it." : "Choose who will retest it.");
        if (person && !(await isMember(pid, person))) throw new HttpError(400, NOT_A_MEMBER);
        const actorId = userIdOf(req);
        const notices: TriageNotice[] = [];

        await sql.tx(async (t) => {
            const bug = await store.bug(pid, bugId, t);
            if (!bug) throw new HttpError(404, NO_BUG);
            const set: Record<string, SqlParam> = {};
            const now = new Date().toISOString();
            const to = nextStatus(action, bug as unknown as MachineBug, settings);
            let fromValue = (bug.status as string | null) ?? null;
            let toValue: string | null = to;

            if (action in VALUE_OF) {
                const [col, schema] = VALUE_OF[action as keyof typeof VALUE_OF];
                const v = parsePlain(schema, body.value);
                set[col] = v;
                fromValue = (bug[col] as string | null) ?? null;
                toValue = v;
            } else if (action === "ASSIGN") {
                fromValue = (bug.assignee_id as string | null) ?? null;
                toValue = person!;
                set.assignee_id = person!;
            } else if (action === "SEND_RETEST") {
                fromValue = (bug.retester_id as string | null) ?? null;
                toValue = person!;
                set.retester_id = person!;
                notices.push({ projectId: pid, bugId, event: "retest", actorId, targetUserId: person });
            } else if (action === "REOPEN") {
                notices.push({ projectId: pid, bugId, event: "reopened", actorId, targetUserId: (bug.assignee_id as string | null) ?? null });
            } else if (action === "UNDO") {
                set.duplicate_of = null;
            }

            // Whoever a decision makes the assignee is told, whichever decision it was.
            if (set.assignee_id !== undefined && set.assignee_id !== bug.assignee_id) notices.push({ projectId: pid, bugId, event: "assigned", actorId, targetUserId: set.assignee_id as string });
            set.status = to;
            set.updated_at = now;
            const cols = Object.keys(set);
            await t.run(`UPDATE triage_bugs SET ${cols.map((c) => `${c} = ?`).join(", ")} WHERE id = ?`, ...cols.map((c) => set[c]!), bugId);
            await store.addDecision({ projectId: pid, bugId, action, fromValue, toValue, note: body.note || null, actorId }, t);
        });
        // After the commit; a notification that fails never undoes the decision.
        for (const n of notices) await notifyTriage(sql, n).catch(() => undefined);
        return bugDetailFor(ctx, req, pid, bugId);
    });

    app.get(`${BASE}/assignees`, async (req) => {
        const pid = pidOf(req);
        triageProject(ctx, pid);
        return { people: await store.assignees(pid) };
    });

    const importOn = (pid: string) => {
        if (!triageSettingsFor(ctx, pid).sources.includes("import")) throw new HttpError(409, "Importing a file is switched off for this project. Turn it on in Settings.");
    };
    // A file of 10 MB is about 13.4 MB as base64; the server's usual limit is 8 MB.
    const bodyLimit = Math.ceil((IMPORT_MAX_BYTES * 4) / 3) + 64_000;
    app.post(`${BASE}/import/preview`, { bodyLimit }, async (req) => {
        const pid = pidOf(req);
        importOn(pid);
        const body = parsePlain(z.object(FileBody).strict(), req.body);
        return previewImport(body.filename, fileBytes(body.contentBase64));
    });
    app.post(`${BASE}/import`, { bodyLimit }, async (req) => {
        const pid = pidOf(req);
        importOn(pid);
        const body = parsePlain(z.object({ ...FileBody, mapping: MappingBody }).strict(), req.body);
        const mapping = Object.fromEntries(IMPORT_FIELDS.map((f) => [f, body.mapping[f] ?? null])) as Mapping;
        return commitImport(sql, pid, body.filename, fileBytes(body.contentBase64), mapping, userIdOf(req));
    });
}
