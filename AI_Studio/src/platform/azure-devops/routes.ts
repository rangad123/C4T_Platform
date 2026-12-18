/**
 * Azure DevOps bug triage (azure-devops/): a Bug Triage project's connections to Azure DevOps projects, and the webhook Azure DevOps calls.
 * A testing project gets 404. No answer ever holds the PAT; the hook secret is in the create answer only (shown once).
 *
 *   POST   /api/hooks/azure-devops/:connectionId                 Azure DevOps' service hook. Basic auth, password = the hook secret
 *                                                                (401 otherwise). Only workitem.created of a Bug is queued; every
 *                                                                accepted delivery answers 202 { queued | duplicate | ignored }
 *   GET    /api/projects/:id/azure-devops                        { connections } with their webhook addresses
 *   POST   /api/projects/:id/azure-devops                        { orgUrl, project, pat } → 201 { connection, webhookUrl, hookSecret };
 *                                                                409 when any project is already connected to that Azure DevOps project
 *   PATCH  /api/projects/:id/azure-devops/:cid                   { aiSetsFields } → { connection }: whether the AI sets Severity and Priority
 *   DELETE /api/projects/:id/azure-devops/:cid                   204
 *   POST   /api/projects/:id/azure-devops/:cid/setup             { statusField?, hook? } → { statusField, bugTypeMissing, queries, manualSteps, connection } (setup.ts)
 *   GET    /api/projects/:id/azure-devops/:cid/items             { items }: recent queue rows with the work item's address, no bug text
 *   POST   /api/projects/:id/azure-devops/:cid/work-items/:wid/retriage   202 { item }: queued again from the start (409 while it is
 *                                                                          being triaged)
 *   POST   /api/projects/:id/azure-devops/:cid/items/:itemId/retry        202 { item }: a Failed row queued again (409 otherwise)
 */
import { z } from "zod";
import { aiOwnerOfActor } from "../ai/config.js";
import { currentActor } from "../auth/actor.js";
import { createAdoClient, createAdoRest } from "./client.js";
import { AdoStore, type AdoConnection } from "./store.js";
import { setupAdoProject } from "./setup.js";
import { AdoError } from "./types.js";
import { HttpError } from "../http/http-error.js";
import { SecretBox } from "../secrets/secrets.js";
import { parsePlain } from "../projects/routes.js";
import { triageProject } from "../triage/routes.js";
import type { RouteCtx } from "../routes/types.js";

export const HOOK_REFUSED = "The hook secret does not match this connection.";
export const ORG_NOT_ALLOWED = "Enter the organisation address as https://dev.azure.com/<organisation> or https://<organisation>.visualstudio.com.";
const NO_CONNECTION = "This project has no Azure DevOps connection with that id.";
export const ALREADY_CONNECTED = "That Azure DevOps project is already connected to an AI Studio project. Remove that connection first.";
export const BUSY = "This work item is being triaged right now. Try again when it has finished.";
const MAX_HOOK_BODY = 1_000_000;

/**
 * The organisation address a PAT may be sent to: Azure DevOps Services, or the Azure DevOps Server collection this server was set up with
 * (AZURE_DEVOPS_SERVER_URL). Anything else is refused, so a PAT never goes to an address someone typed in.
 */
export function allowedOrgUrl(raw: string): string | undefined {
    const url = raw.trim().replace(/\/+$/, "");
    if (/^https:\/\/dev\.azure\.com\/[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(url) || /^https:\/\/[A-Za-z0-9][A-Za-z0-9-]{0,99}\.visualstudio\.com$/.test(url)) return url;
    const server = process.env.AZURE_DEVOPS_SERVER_URL?.trim().replace(/\/+$/, "");
    return server && URL.canParse(server) && (url === server || url.startsWith(`${server}/`)) && !url.slice(server.length).includes("..") ? url : undefined;
}

const CreateBody = z.object({ orgUrl: z.string().min(1).max(300), project: z.string().trim().min(1).max(128), pat: z.string().trim().min(1).max(500) }).strict();
const SetupBody = z.object({ statusField: z.boolean().optional(), hook: z.boolean().optional() }).strict();
const ChangeBody = z.object({ aiSetsFields: z.boolean() }).strict();

/** The password of a Basic Authorization header, or undefined. */
function basicPassword(header: unknown): string | undefined {
    if (typeof header !== "string" || !/^Basic /i.test(header)) return undefined;
    const decoded = Buffer.from(header.slice(6).trim(), "base64").toString("utf8");
    const i = decoded.indexOf(":");
    return i < 0 ? undefined : decoded.slice(i + 1);
}

/** Azure DevOps' refusal in plain words for the person setting up; an outage is a 502. */
function upstream(e: unknown): never {
    if (e instanceof AdoError) {
        if (e.status === 401 || e.status === 403) throw new HttpError(400, "Azure DevOps refused the personal access token. It needs the Work Items (Read & write) scope for this organisation.");
        if (e.status === 404) throw new HttpError(400, "Azure DevOps has no such project in this organisation, or the token cannot see it.");
        throw new HttpError(502, `Azure DevOps could not be reached (${e.status ?? "no answer"}). Try again.`);
    }
    throw e;
}

export function registerAzureDevOpsRoutes(ctx: RouteCtx): void {
    const { app, p } = ctx;
    const store = new AdoStore(p.sql, new SecretBox(p.config.dataDir, p.config.SECRET_KEY));
    const hookUrl = (id: string) => `${p.config.PUBLIC_URL?.trim().replace(/\/+$/, "") ?? ""}/api/hooks/azure-devops/${id}`;
    const shown = (c: AdoConnection) => ({ ...c, webhookUrl: hookUrl(c.id) });
    const connectionOf = async (pid: string, cid: string): Promise<AdoConnection> => {
        triageProject(ctx, pid);
        const c = await store.get(cid);
        if (!c || c.projectId !== pid) throw new HttpError(404, NO_CONNECTION);
        return c;
    };

    app.post("/api/hooks/azure-devops/:connectionId", { bodyLimit: MAX_HOOK_BODY }, async (req, reply) => {
        const { connectionId } = req.params as { connectionId: string };
        const secret = basicPassword(req.headers.authorization);
        // An unknown connection and a wrong secret get the same answer.
        const c = secret ? await store.byHookSecret(connectionId, secret) : undefined;
        if (!c) throw new HttpError(401, HOOK_REFUSED);
        const body = (req.body ?? {}) as { eventType?: unknown; resource?: { id?: unknown; fields?: Record<string, unknown> } };
        const ignored = (why: string) => reply.code(202).send({ ignored: why });
        // Our own write-back fires workitem.updated: only a new Bug is triaged, once.
        if (body.eventType !== "workitem.created") return ignored("only new work items are triaged");
        const fields = body.resource?.fields ?? {};
        if (fields["System.WorkItemType"] !== "Bug") return ignored("only Bugs are triaged");
        const project = fields["System.TeamProject"];
        if (typeof project === "string" && project.toLowerCase() !== c.adoProject.toLowerCase()) return ignored("the work item is in another Azure DevOps project");
        const id = body.resource?.id;
        if (!Number.isSafeInteger(id) || (id as number) <= 0) return ignored("the delivery has no work item id");
        const { duplicate } = await store.enqueue(c.id, id as number);
        return reply.code(202).send(duplicate ? { duplicate: true } : { queued: true });
    });

    app.get("/api/projects/:id/azure-devops", async (req) => {
        const pid = (req.params as { id: string }).id;
        triageProject(ctx, pid);
        return { connections: (await store.list(pid)).map(shown) };
    });

    app.post("/api/projects/:id/azure-devops", async (req, reply) => {
        const pid = (req.params as { id: string }).id;
        triageProject(ctx, pid);
        const b = parsePlain(CreateBody, req.body);
        const orgUrl = allowedOrgUrl(b.orgUrl);
        if (!orgUrl) throw new HttpError(400, ORG_NOT_ALLOWED);
        // One connection per Azure DevOps project: two would triage, reword and comment on each Bug twice.
        if (await store.exists(orgUrl, b.project)) throw new HttpError(409, ALREADY_CONNECTED);
        // One read call proves the token and the project before anything is stored.
        try {
            await createAdoClient({ orgUrl, project: b.project, pat: b.pat }, { maxAttempts: 2 }).recentBugIds(1);
        } catch (e) {
            upstream(e);
        }
        const { connection, hookSecret } = await store.create({ projectId: pid, orgUrl, adoProject: b.project, pat: b.pat, createdBy: aiOwnerOfActor(currentActor()) });
        return reply.code(201).send({ connection: shown(connection), webhookUrl: hookUrl(connection.id), hookSecret });
    });

    app.patch("/api/projects/:id/azure-devops/:cid", async (req) => {
        const { id: pid, cid } = req.params as { id: string; cid: string };
        await connectionOf(pid, cid);
        const b = parsePlain(ChangeBody, req.body);
        await store.setAiSetsFields(cid, b.aiSetsFields);
        return { connection: shown((await store.get(cid))!) };
    });

    app.delete("/api/projects/:id/azure-devops/:cid", async (req, reply) => {
        const { id: pid, cid } = req.params as { id: string; cid: string };
        await connectionOf(pid, cid);
        await store.remove(pid, cid);
        return reply.code(204).send();
    });

    app.post("/api/projects/:id/azure-devops/:cid/setup", async (req) => {
        const { id: pid, cid } = req.params as { id: string; cid: string };
        const c = await connectionOf(pid, cid);
        const b = parsePlain(SetupBody, req.body);
        if (b.hook && !p.config.PUBLIC_URL?.trim()) throw new HttpError(400, "This server has no public address (PUBLIC_URL), so Azure DevOps cannot reach the webhook. Set it, or create the service hook by hand.");
        const target = (await store.target(cid))!;
        let setup;
        try {
            setup = await setupAdoProject(createAdoRest(target), target, { ...(b.statusField === false ? { statusField: false } : { current: c.statusField }), ...(b.hook ? { hook: { url: hookUrl(cid), secret: (await store.hookSecret(cid))! } } : {}) });
        } catch (e) {
            upstream(e);
        }
        // A process that could not be read this time keeps what the last setup found.
        await store.setSetup(cid, setup.statusField, setup.bugTypeMissing ?? c.bugTypeMissing);
        return { ...setup, connection: shown((await store.get(cid))!) };
    });

    app.get("/api/projects/:id/azure-devops/:cid/items", async (req) => {
        const { id: pid, cid } = req.params as { id: string; cid: string };
        const c = await connectionOf(pid, cid);
        return { items: (await store.items(cid)).map((i) => ({ ...i, webUrl: `${c.orgUrl}/${encodeURIComponent(c.adoProject)}/_workitems/edit/${i.workItemId}` })) };
    });

    app.post("/api/projects/:id/azure-devops/:cid/work-items/:wid/retriage", async (req, reply) => {
        const { id: pid, cid, wid } = req.params as { id: string; cid: string; wid: string };
        await connectionOf(pid, cid);
        const workItemId = Number(wid);
        if (!/^\d{1,10}$/.test(wid) || !Number.isSafeInteger(workItemId) || workItemId <= 0) throw new HttpError(400, "Enter the work item's number.");
        if (!(await store.reset(cid, workItemId))) throw new HttpError(409, BUSY);
        return reply.code(202).send({ item: await store.item(cid, workItemId) });
    });

    app.post("/api/projects/:id/azure-devops/:cid/items/:itemId/retry", async (req, reply) => {
        const { id: pid, cid, itemId } = req.params as { id: string; cid: string; itemId: string };
        await connectionOf(pid, cid);
        if (!(await store.retryFailed(cid, itemId))) throw new HttpError(409, "Only a failed triage can be tried again.");
        return reply.code(202).send({ item: await store.itemById(cid, itemId) });
    });
}
