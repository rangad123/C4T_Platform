/**
 * A local stand-in for the Azure DevOps REST endpoints the integration calls (client.ts and setup.ts): work items (get, batch get,
 * WIQL, JSON Patch update with a `test` of /rev, comments: add and list) and the setup calls (project + process lookup, picklist + field creation,
 * Bug type inheritance, shared query folder + queries (a folder's children carry their WIQL only with $expand=wiql, as in Azure DevOps; a
 * query is changed with PATCH by id or path), service hook subscriptions). `process: "basic"` is the Basic process: Issue, no Bug type. It listens on 127.0.0.1 on a free port; nothing
 * here ever reaches dev.azure.com.
 *
 * Paths are matched case-insensitively, as Azure DevOps does. Every request is recorded (method, path, query, parsed body, whether an
 * Authorization header came) so a test can prove what was sent. Only `Basic base64(<anything>:<pat>)` is accepted.
 */
import { randomUUID } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import type { AdoTarget, AdoWorkItem } from "../../src/platform/azure-devops/types.js";

export type FakeSetupArea = "project" | "process" | "queries" | "hooks";

export interface FakeAdoRequest {
    method: string;
    path: string;
    query: Record<string, string>;
    body: any;
    hasAuth: boolean;
    /** The raw Authorization header, so a test can check the PAT never went anywhere else. */
    authorization?: string;
}

export interface FakeAdo {
    /** https://dev.azure.com/<org> stand-in, no trailing slash. */
    orgUrl: string;
    project: string;
    projectId: string;
    pat: string;
    target: AdoTarget;
    requests: FakeAdoRequest[];
    items: Map<number, AdoWorkItem>;
    comments: Map<number, Array<{ text: string; format: string }>>;
    /** Org-level fields by reference name (created through POST _apis/wit/fields). */
    fields: Map<string, any>;
    /** Shared queries by path ("Shared Queries/AI Triage/Bugs"). */
    queries: Map<string, { id: string; name: string; path: string; isFolder: boolean; wiql?: string }>;
    subscriptions: any[];
    process: { typeId: string; name: string; customizationType: "system" | "inherited" | "custom" };
    /** Work item types of the process: referenceName → { name, customization, inherits, fields }. */
    witTypes: Map<string, { name: string; customization: string; inherits: string | null; fields: Set<string> }>;
    seed(item: { id: number; rev?: number; fields: Record<string, unknown>; relations?: AdoWorkItem["relations"] }): AdoWorkItem;
    /** The next `n` requests (any endpoint) answer `status`; 429 carries Retry-After when `retryAfterSec` is given. */
    failNext(n: number, status: 429 | 500 | 502 | 503, retryAfterSec?: number): void;
    /** The next `n` comment POSTs are saved, then answered only after `ms` (past the client's timeout: Azure DevOps did it, the caller never heard). */
    slowComments(n: number, ms: number): void;
    /** Writes in that setup area answer `status` (401 or 403) from now on. */
    refuse(area: FakeSetupArea, status: 401 | 403): void;
    close(): Promise<void>;
}

const SYSTEM_BUG = "Microsoft.VSTS.WorkItemTypes.Bug";

/** Azure DevOps' error body shape ($id, innerException, message, typeName, typeKey, errorCode, eventId). */
const adoError = (message: string, typeKey: string) => ({
    $id: "1",
    innerException: null,
    message,
    typeName: `Microsoft.TeamFoundation.WorkItemTracking.Server.${typeKey}, Microsoft.TeamFoundation.WorkItemTracking.Server`,
    typeKey,
    errorCode: 0,
    eventId: 3200,
});

export async function createFakeAdo(opts: { pat?: string; project?: string; process?: "system" | "inherited" | "custom" | "basic" } = {}): Promise<FakeAdo> {
    const pat = opts.pat ?? "fake-pat-0123456789abcdefghijklmnopqrstuvwxyz";
    const project = opts.project ?? "Fabrikam Web";
    const org = "fabrikam";
    const basic = opts.process === "basic";
    const kind: FakeAdo["process"]["customizationType"] = opts.process === "basic" ? "system" : (opts.process ?? "inherited");
    const requests: FakeAdoRequest[] = [];
    const items = new Map<number, AdoWorkItem>();
    const comments = new Map<number, Array<{ text: string; format: string }>>();
    const fields = new Map<string, any>();
    const queries: FakeAdo["queries"] = new Map();
    const subscriptions: any[] = [];
    const refused = new Map<FakeSetupArea, number>();
    let failures: { n: number; status: number; retryAfterSec?: number } = { n: 0, status: 503 };
    let slow = { n: 0, ms: 0 };
    const process = {
        typeId: basic ? "b8a3a935-7e91-48b8-a94c-606d37c3e9f2" : kind === "system" ? "adcc42ab-9882-485e-a3ed-7678f01f66bc" : "4bab314e-358e-4bf3-9508-806ba6ac0c30",
        name: basic ? "Basic" : kind === "system" ? "Agile" : "Fabrikam Agile",
        customizationType: kind,
    };
    const witTypes: FakeAdo["witTypes"] = new Map([
        basic ? ["Microsoft.VSTS.WorkItemTypes.Issue", { name: "Issue", customization: "system", inherits: null, fields: new Set<string>() }] : [SYSTEM_BUG, { name: "Bug", customization: "system", inherits: null, fields: new Set<string>() }],
    ]);
    const projectId = "6ce954b1-ce1f-45d1-b94d-e6bf2464ba2c";
    queries.set("Shared Queries", { id: randomUUID(), name: "Shared Queries", path: "Shared Queries", isFolder: true });
    const expectedAuth = (h: string | undefined) => {
        if (!h?.startsWith("Basic ")) return false;
        const decoded = Buffer.from(h.slice(6), "base64").toString("utf8");
        return decoded.slice(decoded.indexOf(":") + 1) === pat;
    };

    let base = "";
    const itemBody = (wi: AdoWorkItem, withRelations: boolean) => ({
        id: wi.id,
        rev: wi.rev,
        fields: wi.fields,
        ...(withRelations && wi.relations ? { relations: wi.relations } : {}),
        _links: { html: { href: `${base}/${encodeURIComponent(project)}/_workitems/edit/${wi.id}` } },
        url: `${base}/_apis/wit/workItems/${wi.id}`,
    });

    const server = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (c) => chunks.push(c));
        req.on("end", () => {
            const u = new URL(req.url ?? "/", "http://x");
            const raw = Buffer.concat(chunks).toString("utf8");
            let body: any = undefined;
            try {
                body = raw ? JSON.parse(raw) : undefined;
            } catch {
                body = raw;
            }
            const path = decodeURIComponent(u.pathname);
            requests.push({ method: req.method ?? "GET", path, query: Object.fromEntries(u.searchParams), body, hasAuth: !!req.headers.authorization, authorization: req.headers.authorization });
            const send = (status: number, json?: unknown, headers: Record<string, string> = {}) => {
                res.writeHead(status, { "content-type": "application/json; charset=utf-8", ...headers });
                res.end(json === undefined ? "" : JSON.stringify(json));
            };
            if (failures.n > 0) {
                failures.n--;
                return send(failures.status, adoError("TF400733: The request has been throttled or the service is unavailable.", "RequestBlockedException"), failures.retryAfterSec !== undefined ? { "retry-after": String(failures.retryAfterSec) } : {});
            }
            if (!expectedAuth(req.headers.authorization)) return send(401, adoError("TF400813: The user is not authorized to access this resource.", "UnauthorizedRequestException"));
            if (!u.searchParams.get("api-version")) return send(400, adoError("VS800003: No api-version was supplied for the request.", "VssVersionNotSpecifiedException"));
            const m = req.method ?? "GET";
            const lower = path.toLowerCase();
            const orgP = `/${org}/_apis/`;
            const projP = `/${org}/${project.toLowerCase()}/_apis/`;
            const deny = (area: FakeSetupArea) => {
                const s = refused.get(area);
                if (s) send(s, adoError("TF50309: The following account does not have sufficient permissions to complete the operation.", "UnauthorizedAccessException"));
                return !!s;
            };
            let rest: string;
            let mm: RegExpMatchArray | null;

            if (lower.startsWith(projP)) {
                rest = path.slice(projP.length);
                const r = rest.toLowerCase();
                // ---- work items
                if ((mm = r.match(/^wit\/workitems\/(\d+)$/))) {
                    const id = Number(mm[1]);
                    const wi = items.get(id);
                    if (!wi) return send(404, adoError(`TF401232: Work item ${id} does not exist, or you do not have permissions to read it.`, "WorkItemUnauthorizedAccessException"));
                    if (m === "GET") return send(200, itemBody(wi, (u.searchParams.get("$expand") ?? "").toLowerCase() === "relations"));
                    if (m === "PATCH") {
                        if (!String(req.headers["content-type"] ?? "").startsWith("application/json-patch+json"))
                            return send(415, adoError("VS402314: The content type must be application/json-patch+json.", "UnsupportedMediaTypeException"));
                        if (!Array.isArray(body)) return send(400, adoError("You must pass a valid patch document in the body of the request.", "VssPropertyValidationException"));
                        const next = structuredClone(wi);
                        for (const op of body) {
                            if (op.op === "test" && op.path === "/rev") {
                                if (op.value !== wi.rev)
                                    return send(400, adoError(`TF26071: This work item has been changed by someone else since you opened it. You will need to refresh it and discard your changes.`, "WorkItemRevisionMismatchException"));
                            } else if ((op.op === "add" || op.op === "replace") && op.path.startsWith("/fields/")) {
                                next.fields[op.path.slice(8)] = op.value;
                            } else if (op.op === "remove" && op.path.startsWith("/fields/")) {
                                delete next.fields[op.path.slice(8)];
                            } else if (op.op === "add" && op.path === "/relations/-") {
                                (next.relations ??= []).push(op.value);
                            } else {
                                return send(400, adoError(`VS403383: The patch operation '${op.op}' at '${op.path}' is not supported.`, "PatchOperationNotSupportedException"));
                            }
                        }
                        next.rev = wi.rev + 1;
                        next.fields["System.Rev"] = next.rev;
                        next.fields["System.ChangedDate"] = new Date().toISOString();
                        items.set(id, next);
                        return send(200, itemBody(next, true));
                    }
                }
                if (m === "POST" && r === "wit/workitemsbatch") {
                    const ids: number[] = body?.ids ?? [];
                    if (ids.length > 200) return send(400, adoError("VS402337: The number of work items requested exceeds the limit of 200.", "WorkItemBatchLimitExceededException"));
                    if (body?.fields && body?.$expand) return send(400, adoError("The expand parameter can not be used with the fields parameter.", "ConflictingParametersException"));
                    const missing = ids.filter((id) => !items.has(id));
                    if (missing.length && String(body?.errorPolicy ?? "fail").toLowerCase() !== "omit")
                        return send(404, adoError(`TF401232: Work item ${missing[0]} does not exist, or you do not have permissions to read it.`, "WorkItemUnauthorizedAccessException"));
                    const value = ids.map((id) => {
                        const wi = items.get(id);
                        if (!wi) return null;
                        const f: Record<string, unknown> = {};
                        for (const k of body?.fields ?? Object.keys(wi.fields)) if (k in wi.fields) f[k] = wi.fields[k];
                        return { ...itemBody(wi, false), fields: f };
                    });
                    return send(200, { count: value.length, value });
                }
                if (m === "POST" && r === "wit/wiql") {
                    // Only the form client.ts sends: Bugs of this project, optionally excluding one id, newest first.
                    const q = String(body?.query ?? "");
                    if (!/\[System\.WorkItemType\]\s*=\s*'Bug'/i.test(q) || !/ORDER BY \[System\.Id\] DESC/i.test(q))
                        return send(400, adoError("TF51005: The query references a field that does not exist.", "SyntaxException"));
                    const exclude = q.match(/\[System\.Id\]\s*<>\s*(\d+)/i);
                    const top = Number(u.searchParams.get("$top") ?? 20000);
                    const ids = [...items.values()]
                        .filter((wi) => wi.fields["System.WorkItemType"] === "Bug" && (!exclude || wi.id !== Number(exclude[1])))
                        .map((wi) => wi.id)
                        .sort((a, b) => b - a)
                        .slice(0, top);
                    return send(200, {
                        queryType: "flat",
                        queryResultType: "workItem",
                        asOf: new Date().toISOString(),
                        columns: [{ referenceName: "System.Id", name: "ID", url: `${base}/_apis/wit/fields/System.Id` }],
                        sortColumns: [{ field: { referenceName: "System.Id", name: "ID" }, descending: true }],
                        workItems: ids.map((id) => ({ id, url: `${base}/_apis/wit/workItems/${id}` })),
                    });
                }
                if (m === "POST" && (mm = r.match(/^wit\/workitems\/(\d+)\/comments$/))) {
                    const id = Number(mm[1]);
                    if (!items.has(id)) return send(404, adoError(`TF401232: Work item ${id} does not exist, or you do not have permissions to read it.`, "WorkItemUnauthorizedAccessException"));
                    const format = u.searchParams.get("format") ?? "html";
                    const list = comments.get(id) ?? [];
                    list.push({ text: String(body?.text ?? ""), format });
                    comments.set(id, list);
                    const answer = () => send(200, { workItemId: id, commentId: list.length, version: 1, text: body?.text, format, createdDate: new Date().toISOString() });
                    if (slow.n > 0) {
                        slow.n--;
                        setTimeout(() => (res.destroyed ? undefined : answer()), slow.ms).unref();
                        return;
                    }
                    return answer();
                }
                if (m === "GET" && (mm = r.match(/^wit\/workitems\/(\d+)\/comments$/))) {
                    // Comments - Get Comments (7.1-preview.4): newest first with order=desc, pages of $top, a continuationToken while more remain.
                    const id = Number(mm[1]);
                    if (!items.has(id)) return send(404, adoError(`TF401232: Work item ${id} does not exist, or you do not have permissions to read it.`, "WorkItemUnauthorizedAccessException"));
                    const all = (comments.get(id) ?? []).map((c, i) => ({ workItemId: id, id: i + 1, version: 1, text: c.text, format: c.format }));
                    if (u.searchParams.get("order") === "desc") all.reverse();
                    const top = Number(u.searchParams.get("$top") ?? 200);
                    const from = Number(u.searchParams.get("continuationToken") ?? 0);
                    const page = all.slice(from, from + top);
                    const more = from + top < all.length;
                    return send(200, { totalCount: all.length, count: page.length, comments: page, ...(more ? { continuationToken: String(from + top) } : {}) });
                }
                // ---- shared queries
                if ((mm = rest.match(/^wit\/queries\/(.+)$/i))) {
                    const p = mm[1]!.replace(/\/+$/, "");
                    const found = [...queries.values()].find((q) => q.path.toLowerCase() === p.toLowerCase() || q.id === p);
                    if (m === "GET") {
                        if (!found) return send(404, adoError(`TF401243: The query ${p} does not exist, or you do not have permission to read it.`, "QueryItemNotFoundException"));
                        const expand = (u.searchParams.get("$expand") ?? "").toLowerCase();
                        const withWiql = expand === "wiql" || expand === "all";
                        const children = [...queries.values()]
                            .filter((q) => q.path.toLowerCase().startsWith(found.path.toLowerCase() + "/") && !q.path.slice(found.path.length + 1).includes("/"))
                            .map(({ wiql, ...q }) => ({ ...q, ...(withWiql && wiql ? { wiql } : {}) }));
                        return send(200, { ...found, hasChildren: children.length > 0, isPublic: true, ...(found.isFolder ? { children } : {}) });
                    }
                    if (m === "PATCH") {
                        if (deny("queries")) return;
                        if (!found || found.isFolder) return send(404, adoError(`TF401243: The query ${p} does not exist, or you do not have permission to read it.`, "QueryItemNotFoundException"));
                        if (typeof body?.wiql === "string") found.wiql = body.wiql;
                        return send(200, { ...found, isPublic: true, hasChildren: false });
                    }
                    if (m === "POST") {
                        if (deny("queries")) return;
                        if (!found?.isFolder) return send(404, adoError(`TF401243: The query ${p} does not exist, or you do not have permission to read it.`, "QueryItemNotFoundException"));
                        const childPath = `${found.path}/${body?.name}`;
                        if (queries.has(childPath)) return send(409, adoError(`TF237018: The name ${body?.name} is already in use.`, "LegacyQueryItemException"));
                        const item = { id: randomUUID(), name: String(body?.name), path: childPath, isFolder: !!body?.isFolder, ...(body?.wiql ? { wiql: String(body.wiql) } : {}) };
                        queries.set(childPath, item);
                        return send(201, { ...item, isPublic: true, hasChildren: false });
                    }
                }
            } else if (lower.startsWith(orgP)) {
                rest = path.slice(orgP.length);
                const r = rest.toLowerCase();
                if (m === "GET" && r === `projects/${project.toLowerCase()}`) {
                    if (deny("project")) return;
                    return send(200, {
                        id: projectId,
                        name: project,
                        state: "wellFormed",
                        visibility: "private",
                        ...(u.searchParams.get("includeCapabilities") === "true"
                            ? { capabilities: { versioncontrol: { sourceControlType: "Git" }, processTemplate: { templateName: process.name, templateTypeId: process.typeId } } }
                            : {}),
                    });
                }
                if (m === "GET" && r === `work/processes/${process.typeId}`) {
                    return send(200, { typeId: process.typeId, referenceName: null, name: process.name, parentProcessTypeId: process.customizationType === "system" ? "00000000-0000-0000-0000-000000000000" : "adcc42ab-9882-485e-a3ed-7678f01f66bc", isEnabled: true, customizationType: process.customizationType, isDefault: false });
                }
                if ((mm = r.match(/^work\/processes\/([0-9a-f-]+)\/workitemtypes$/))) {
                    if (mm[1] !== process.typeId) return send(404, adoError("VS402360: Process does not exist.", "ProcessNotFoundException"));
                    if (m === "GET")
                        return send(200, { count: witTypes.size, value: [...witTypes].map(([ref, w]) => ({ referenceName: ref, name: w.name, customization: w.customization, inherits: w.inherits, color: "CC293D", icon: "icon_insect", isDisabled: false })) });
                    if (m === "POST") {
                        if (deny("process")) return;
                        if (process.customizationType !== "inherited") return send(400, adoError("VS402356: You cannot modify a system process.", "ProcessUpdateNotSupportedException"));
                        const ref = `${process.name.replace(/\W/g, "")}.${String(body?.name).replace(/\W/g, "")}`;
                        witTypes.set(ref, { name: String(body?.name), customization: body?.inheritsFrom ? "inherited" : "custom", inherits: body?.inheritsFrom ?? null, fields: new Set() });
                        if (body?.inheritsFrom) witTypes.delete(body.inheritsFrom);
                        return send(201, { referenceName: ref, name: body?.name, customization: "inherited", inherits: body?.inheritsFrom ?? null });
                    }
                }
                if ((mm = rest.match(/^work\/processes\/([0-9a-f-]+)\/workItemTypes\/([^/]+)\/fields(?:\/([^/]+))?$/i))) {
                    const wit = [...witTypes].find(([ref]) => ref.toLowerCase() === mm![2]!.toLowerCase())?.[1];
                    if (mm[1] !== process.typeId || !wit) return send(404, adoError("VS402362: Work item type does not exist.", "WorkItemTypeNotFoundException"));
                    if (m === "GET" && mm[3]) {
                        if (!wit.fields.has(mm[3])) return send(404, adoError(`VS402379: Field ${mm[3]} does not exist in the work item type.`, "FieldNotFoundException"));
                        return send(200, { referenceName: mm[3], name: fields.get(mm[3])?.name, type: "string", customization: "custom" });
                    }
                    if (m === "POST" && !mm[3]) {
                        if (deny("process")) return;
                        if (wit.customization === "system") return send(400, adoError("VS402356: You cannot modify a system work item type.", "ProcessWorkItemTypeUpdateNotSupportedException"));
                        if (!fields.has(body?.referenceName)) return send(404, adoError(`VS402379: Field ${body?.referenceName} does not exist.`, "FieldNotFoundException"));
                        wit.fields.add(body.referenceName);
                        return send(200, { referenceName: body.referenceName, name: fields.get(body.referenceName).name, type: "string", customization: "custom" });
                    }
                }
                if (m === "POST" && r === "work/processes/lists") {
                    if (deny("process")) return;
                    return send(200, { id: randomUUID(), name: body?.name, type: body?.type, items: body?.items, isSuggested: !!body?.isSuggested });
                }
                if ((mm = rest.match(/^wit\/fields\/([^/]+)$/i)) && m === "GET") {
                    const f = fields.get(mm[1]!);
                    return f ? send(200, f) : send(404, adoError(`TF51535: Cannot find field ${mm[1]}.`, "WorkItemTrackingFieldDefinitionNotFoundException"));
                }
                if (m === "POST" && r === "wit/fields") {
                    if (deny("process")) return;
                    if (process.customizationType === "system") return send(403, adoError("VS402356: You cannot modify a system process.", "ProcessUpdateNotSupportedException"));
                    fields.set(body.referenceName, { ...body, url: `${base}/_apis/wit/fields/${body.referenceName}` });
                    return send(200, fields.get(body.referenceName));
                }
                if (r === "hooks/subscriptions") {
                    if (m === "GET") {
                        const q = Object.fromEntries(u.searchParams);
                        const value = subscriptions
                            .filter((s) => (!q.publisherId || s.publisherId === q.publisherId) && (!q.eventType || s.eventType === q.eventType) && (!q.consumerId || s.consumerId === q.consumerId))
                            .map((s) => ({ ...s, consumerInputs: { ...s.consumerInputs, basicAuthPassword: "********" } }));
                        return send(200, { count: value.length, value });
                    }
                    if (m === "POST") {
                        if (deny("hooks")) return;
                        const sub = { id: randomUUID(), status: "enabled", ...body };
                        subscriptions.push(sub);
                        return send(200, { ...sub, consumerInputs: { ...sub.consumerInputs, basicAuthPassword: "********" } });
                    }
                }
            }
            send(404, adoError(`VS402371: No route for ${m} ${path} in the fake.`, "RouteNotFoundException"));
        });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;
    base = `http://127.0.0.1:${port}/${org}`;

    return {
        orgUrl: base,
        project,
        projectId,
        pat,
        target: { orgUrl: base, project, pat },
        requests,
        items,
        comments,
        fields,
        queries,
        subscriptions,
        process,
        witTypes,
        seed(item) {
            const wi: AdoWorkItem = {
                id: item.id,
                rev: item.rev ?? 1,
                url: `${base}/_apis/wit/workItems/${item.id}`,
                fields: { "System.Id": item.id, "System.WorkItemType": "Bug", "System.TeamProject": project, "System.State": "New", ...item.fields, "System.Rev": item.rev ?? 1 },
                ...(item.relations ? { relations: item.relations } : {}),
            };
            items.set(item.id, wi);
            return wi;
        },
        failNext(n, status, retryAfterSec) {
            failures = { n, status, retryAfterSec };
        },
        slowComments(n, ms) {
            slow = { n, ms };
        },
        refuse(area, status) {
            refused.set(area, status);
        },
        close: () => new Promise<void>((resolve) => server.close(() => resolve())),
    };
}
