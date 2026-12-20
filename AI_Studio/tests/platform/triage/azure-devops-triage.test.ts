/**
 * Azure DevOps bug triage end to end: a real server (azure-devops/routes.ts), the queue and worker (azure-devops/store.ts, worker.ts,
 * process.ts), the real client against the local fake Azure DevOps (fixtures/fake-ado.ts) and a scripted LlmClient (never a real model).
 * Covers: a new Bug's delivery is queued and triaged; the project's earlier Bugs are read; an exact and a partial duplicate are found; a
 * poorly written report is reworded and an invented fact is refused; the work item gets the new wording with the original kept, tags,
 * Related links and one comment; the shared queries select the right items; a second delivery and our own workitem.updated do nothing;
 * a 503 is tried again, the last attempt ends Failed and the retry route queues it again; a bad hook secret is 401; no key is Failed
 * without retrying; the PAT and the hook secret are in no answer (but the create answer's secret) and no log line. Re-processing is safe:
 * a re-triage rewrites only our own part, a retry after the comment posts no second one, a worker whose lease ran out writes nothing,
 * and one Azure DevOps project has one connection.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../../../src/config.js";
import type { LlmClient } from "../../../src/engine/llm/provider.js";
import { createAdoClient } from "../../../src/platform/azure-devops/client.js";
import { adoDepsOf, clearAdoHistory, OWNER_GONE, type AdoDeps } from "../../../src/platform/azure-devops/process.js";
import { ADO_QUERY_FOLDER } from "../../../src/platform/azure-devops/setup.js";
import { LEASE_LOST, MAX_ATTEMPTS } from "../../../src/platform/azure-devops/store.js";
import { ProjectAccessStore } from "../../../src/platform/auth/project-access-store.js";
import { ROUTE_PERMISSIONS } from "../../../src/platform/auth/roles.js";
import { UserStore } from "../../../src/platform/auth/user-store.js";
import { ALREADY_CONNECTED, BUSY } from "../../../src/platform/azure-devops/routes.js";
import { createAdoWorker, type AdoWorker } from "../../../src/platform/azure-devops/worker.js";
import { bootstrap, type Platform } from "../../../src/platform/bootstrap.js";
import { buildServer } from "../../../src/platform/server.js";
import { PROMPT_VERSIONS, TRIAGE_PROMPTS } from "../../../src/platform/triage/prompts.js";
import { createFakeAdo, type FakeAdo } from "../../fixtures/fake-ado.js";

type App = Awaited<ReturnType<typeof buildServer>>;

/** Keeps the session cookies and echoes the CSRF cookie on changes, like the web page; records every answer. */
class Browser {
    jar = new Map<string, string>();
    answers: string[] = [];
    constructor(private readonly app: App) {}
    async call(method: string, url: string, body?: unknown) {
        const cookie = [...this.jar].map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join("; ");
        const csrf = this.jar.get("aitp_csrf");
        const res = await this.app.inject({
            method: method as "GET",
            url,
            headers: { host: "localhost:80", ...(cookie ? { cookie } : {}), ...(csrf && method !== "GET" ? { "x-csrf-token": csrf, origin: "http://localhost:80" } : {}) },
            ...(body !== undefined ? { payload: body as object } : {}),
        });
        const set = res.headers["set-cookie"];
        for (const c of Array.isArray(set) ? set : set ? [set] : []) {
            const [pair] = c.split(";");
            const i = pair!.indexOf("=");
            this.jar.set(pair!.slice(0, i), decodeURIComponent(pair!.slice(i + 1)));
        }
        this.answers.push(res.body);
        return { status: res.statusCode, text: res.body, body: res.body ? JSON.parse(res.body) : null };
    }
}

// ── the scripted AI ──────────────────────────────────────────────────────────────────────────────────────────────────────────────────
/** Per work item: the compare verdicts, the rewrite answer, whether the AI lists missing information, and `sure`: the analysis quotes the title, so its items count. */
const script = new Map<string, { title?: string; verdicts?: unknown[]; rewrite?: Record<string, string | null>; missing?: string[]; sure?: boolean }>();
const prompts: string[] = [];
const scripted: LlmClient = {
    modelName: "scripted-model",
    usage: { inputTokens: 0, outputTokens: 0 },
    model: "scripted-model",
    async text(args: { system: string; prompt: string }) {
        prompts.push(args.prompt);
        // The rewrite is sent the report without its id: it is told by its title.
        const id = /"bugId":"(\d+)"/.exec(args.prompt)?.[1] ?? [...script].find(([, v]) => v.title && args.prompt.includes(JSON.stringify(v.title)))?.[0] ?? "";
        const s = script.get(id) ?? {};
        if (args.system === TRIAGE_PROMPTS.compare[PROMPT_VERSIONS.compare]) return JSON.stringify({ verdicts: s.verdicts ?? [] });
        if (args.system === TRIAGE_PROMPTS.rewrite[PROMPT_VERSIONS.rewrite]) return JSON.stringify(s.rewrite ?? {});
        const quote = s.sure ? { field: "title", quote: s.title } : {};
        const item = (value: unknown) => ({ value, rationale: "The report says so.", evidence: [{ type: "bug", id, ...quote }], confidence: 85 });
        return JSON.stringify({
            SUMMARY: item({ text: "Placing an order fails." }),
            ...(s.missing ? { MISSING_INFO: item({ items: s.missing }) } : {}),
            CLASSIFICATION: item({ category: "FUNCTIONAL" }),
            SEVERITY: item({ severity: "HIGH" }),
            PRIORITY: item({ priority: "P1", factors: ["orders lost"] }),
        });
    },
    async object() {
        throw new Error("not used");
    },
} as unknown as LlmClient;

let fake: FakeAdo;
let platform: Platform;
let app: App;
let dir: string;
let me: Browser;
let pid = "";
let cid = "";
let hookSecret = "";
let worker: AdoWorker;
let deps: AdoDeps;
const logged: string[] = [];

const hook = (connectionId: string, body: unknown, secret = hookSecret) =>
    app.inject({
        method: "POST",
        url: `/api/hooks/azure-devops/${connectionId}`,
        headers: { authorization: `Basic ${Buffer.from(`azure:${secret}`).toString("base64")}`, "content-type": "application/json" },
        payload: body as object,
    });
const created = (wi: { id: number; fields: Record<string, unknown> }) => ({ eventType: "workitem.created", resource: { id: wi.id, rev: 1, fields: { "System.WorkItemType": "Bug", ...wi.fields } } });
const row = (workItemId: number) => platform.db.get<Record<string, any>>("SELECT * FROM ado_triage_items WHERE connection_id = ? AND work_item_id = ?", cid, workItemId)!;
/** A row pushed back for later becomes due now (the test does not wait 30 s). */
const makeDue = () => platform.db.run("UPDATE ado_triage_items SET next_attempt_at = ? WHERE status = 'Pending'", new Date(0).toISOString());
const field = (id: number, name: string) => String(fake.items.get(id)!.fields[name] ?? "");
const tags = (id: number) => field(id, "System.Tags").split(";").map((t) => t.trim()).filter(Boolean);

/** Each shared query's WHERE evaluated over the fake's items (the WIQL forms setup.ts writes: =, CONTAINS, AND, OR, parentheses). */
function select(wiql: string): number[] {
    const where = /WHERE (.*) ORDER BY/.exec(wiql)![1]!;
    const js = where
        .replace(/\[System\.TeamProject\] = @project/g, "true")
        .replace(/\[([\w.]+)\] CONTAINS '((?:[^']|'')*)'/g, (_m, f, v) => `has(${JSON.stringify(f)}, ${JSON.stringify(v.replace(/''/g, "'"))})`)
        .replace(/\[([\w.]+)\] = '((?:[^']|'')*)'/g, (_m, f, v) => `eq(${JSON.stringify(f)}, ${JSON.stringify(v.replace(/''/g, "'"))})`)
        .replace(/\bAND\b/g, "&&")
        .replace(/\bOR\b/g, "||");
    expect(js, `unread WIQL: ${where}`).not.toMatch(/\[|@/);
    const test = new Function("eq", "has", `return ${js};`) as (eq: (f: string, v: string) => boolean, has: (f: string, v: string) => boolean) => boolean;
    return [...fake.items.values()]
        .filter((wi) =>
            test(
                (f, v) => String(wi.fields[f] ?? "") === v,
                (f, v) => String(wi.fields[f] ?? "").toLowerCase().includes(v.toLowerCase()),
            ),
        )
        .map((wi) => wi.id)
        .sort();
}

// ── the reports ──────────────────────────────────────────────────────────────────────────────────────────────────────────────────────
const CRASH = "TypeError: Cannot read properties of undefined (reading 'total')";
const BUG_200 = {
    id: 200,
    fields: {
        "System.Title": "checkout broken",
        "System.Description": `<div>order dont work. POST /api/orders gives ${CRASH}</div>`,
        "Microsoft.VSTS.TCM.ReproSteps": "<div>1. add item<br>2. click pay</div>",
        "System.Tags": "customer",
        "Microsoft.VSTS.Common.Severity": "3 - Medium",
        "Microsoft.VSTS.Common.Priority": 2,
    },
};
const BUG_201 = {
    id: 201,
    fields: {
        "System.Title": "addresses gone",
        "System.Description": "<div>My saved addresses vanish when I sign out and sign in again.</div>",
        "Microsoft.VSTS.TCM.ReproSteps": "<div>1. Save an address<br>2. Sign out<br>3. Sign in<br>Expected: the address is there<br>Actual: the list is empty</div>",
        "Microsoft.VSTS.TCM.SystemInfo": "Firefox on Ubuntu",
    },
};

beforeAll(async () => {
    for (const k of ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GOOGLE_GENERATIVE_AI_API_KEY", "LLM_API_KEY"]) process.env[k] = "";
    for (const level of ["log", "warn", "error", "info"] as const) vi.spyOn(console, level).mockImplementation((...a: unknown[]) => void logged.push(a.map(String).join(" ")));
    fake = await createFakeAdo();
    process.env.AZURE_DEVOPS_SERVER_URL = fake.orgUrl;
    fake.seed({ id: 101, fields: { "System.Title": "Placing an order crashes", "System.Description": `<p>Placing an order fails: POST /api/orders answers 500 and the console shows ${CRASH}</p>`, "System.CreatedDate": "2026-12-01T10:00:00Z" } });
    fake.seed({ id: 102, fields: { "System.Title": "Saved addresses are lost after logging out", "System.Description": "<p>After logging out and in, the address book is empty.</p>", "System.CreatedDate": "2026-12-02T10:00:00Z" } });
    fake.seed({ id: 103, fields: { "System.Title": "Footer link colour is wrong", "System.Description": "<p>The footer links are grey on grey.</p>", "System.CreatedDate": "2026-12-03T10:00:00Z" } });
    fake.seed({ id: 104, fields: { "System.WorkItemType": "Task", "System.Title": "Write the release notes" } });

    dir = fs.mkdtempSync(path.join(os.tmpdir(), "aitp-ado-triage-"));
    platform = bootstrap(loadConfig({ DATA_DIR: dir, SCHEDULER_ENABLED: "false", WORKER_EMBEDDED: "false", SECRET_KEY: "ado-triage-secret-key-0123456789ab", PUBLIC_URL: "https://studio.example.test" }));
    app = await buildServer(platform);
    await app.ready();
    me = new Browser(app);
    expect((await me.call("POST", "/api/auth/setup", { email: "owner@example.com", name: "Olga", password: "a fine long password" })).status).toBe(201);
    const r = await me.call("POST", "/api/projects", { name: "Shop bugs", projectType: "triage", triageSettings: { options: {} } });
    expect(r.status, r.text).toBe(201);
    pid = r.body.id;
    const meId = platform.db.get<{ id: string }>("SELECT id FROM users WHERE email = 'owner@example.com'")!.id;
    // The real client with no waiting and one attempt, so the worker's own retry is what is tested.
    deps = adoDepsOf(platform, {
        apiFor: (t) => createAdoClient(t, { sleep: async () => {}, maxAttempts: 1 }),
        aiFor: async () => ({ llm: scripted, billing: { owner: "personal", personId: meId } }),
    });
    worker = createAdoWorker(deps);
    clearAdoHistory();
}, 60_000);

afterAll(async () => {
    await worker?.stop();
    await app?.close();
    platform?.db.close();
    await fake?.close();
    delete process.env.AZURE_DEVOPS_SERVER_URL;
    vi.restoreAllMocks();
    fs.rmSync(dir, { recursive: true, force: true });
});

describe("connecting", () => {
    it("refuses an address that is not Azure DevOps, and a token Azure DevOps refuses", async () => {
        expect((await me.call("POST", `/api/projects/${pid}/azure-devops`, { orgUrl: "https://evil.example.test/x", project: fake.project, pat: fake.pat })).status).toBe(400);
        const bad = await me.call("POST", `/api/projects/${pid}/azure-devops`, { orgUrl: fake.orgUrl, project: fake.project, pat: "not-the-pat" });
        expect(bad.status, bad.text).toBe(400);
        expect(bad.body.error).toMatch(/refused the personal access token/);
    });

    it("tests the PAT with one read, then answers the webhook address and the hook secret once", async () => {
        const r = await me.call("POST", `/api/projects/${pid}/azure-devops`, { orgUrl: fake.orgUrl, project: fake.project, pat: fake.pat });
        expect(r.status, r.text).toBe(201);
        cid = r.body.connection.id;
        hookSecret = r.body.hookSecret;
        expect(hookSecret.length).toBeGreaterThan(20);
        expect(r.body.webhookUrl).toBe(`https://studio.example.test/api/hooks/azure-devops/${cid}`);
        expect(fake.requests.filter((q) => q.path.toLowerCase().endsWith("/_apis/wit/wiql"))).toHaveLength(2);
        const list = await me.call("GET", `/api/projects/${pid}/azure-devops`);
        expect(list.body.connections).toHaveLength(1);
        expect(list.text).not.toContain(hookSecret);
        expect((await me.call("POST", `/api/projects/${pid}/azure-devops`, { orgUrl: fake.orgUrl, project: fake.project, pat: fake.pat })).status).toBe(409);
    });

    it("refuses a second AI Studio project on the same Azure DevOps project: each Bug would be triaged twice", async () => {
        const other = await me.call("POST", "/api/projects", { name: "More shop bugs", projectType: "triage", triageSettings: { options: {} } });
        expect(other.status, other.text).toBe(201);
        const r = await me.call("POST", `/api/projects/${other.body.id}/azure-devops`, { orgUrl: fake.orgUrl, project: fake.project.toUpperCase(), pat: fake.pat });
        expect([r.status, r.body.error]).toEqual([409, ALREADY_CONNECTED]);
    });

    it("re-triage and retry need the permission that starts a triage run: they spend the connection owner's AI key", () => {
        const run = ROUTE_PERMISSIONS["POST /api/projects/:id/triage/runs"];
        expect(ROUTE_PERMISSIONS["POST /api/projects/:id/azure-devops/:cid/work-items/:wid/retriage"]).toBe(run);
        expect(ROUTE_PERMISSIONS["POST /api/projects/:id/azure-devops/:cid/items/:itemId/retry"]).toBe(run);
    });

    it("is not found under a testing project", async () => {
        const t = await me.call("POST", "/api/projects", { name: "Web tests" });
        expect(t.status, t.text).toBe(201);
        expect((await me.call("GET", `/api/projects/${t.body.id}/azure-devops`)).status).toBe(404);
        expect((await me.call("GET", `/api/projects/${t.body.id}/azure-devops/${cid}/items`)).status).toBe(404);
    });

    it("sets the project up: the status field and the shared queries", async () => {
        const r = await me.call("POST", `/api/projects/${pid}/azure-devops/${cid}/setup`, {});
        expect(r.status, r.text).toBe(200);
        expect(r.body.connection.statusField).toBe("Custom.AITriageStatus");
        expect(r.body.statusField).toBe("Custom.AITriageStatus");
        expect(r.body.queries.every((q: { result: string }) => q.result === "created")).toBe(true);
    });

    it("a project whose process has no Bug type is flagged on the connection until setup finds one", async () => {
        const kept = new Map(fake.witTypes);
        fake.witTypes.clear();
        fake.witTypes.set("Microsoft.VSTS.WorkItemTypes.Issue", { name: "Issue", customization: "system", inherits: null, fields: new Set() });
        try {
            const r = await me.call("POST", `/api/projects/${pid}/azure-devops/${cid}/setup`, {});
            expect(r.status, r.text).toBe(200);
            expect([r.body.bugTypeMissing, r.body.connection.bugTypeMissing]).toEqual([true, true]);
            expect((await me.call("GET", `/api/projects/${pid}/azure-devops`)).body.connections[0].bugTypeMissing).toBe(true);
        } finally {
            fake.witTypes.clear();
            for (const [k, v] of kept) fake.witTypes.set(k, v);
        }
        const again = await me.call("POST", `/api/projects/${pid}/azure-devops/${cid}/setup`, {});
        expect([again.body.connection.bugTypeMissing, again.body.connection.statusField]).toEqual([false, "Custom.AITriageStatus"]);
    });

    it("the switch that lets the AI set Severity and Priority is off until a person turns it on", async () => {
        const url = `/api/projects/${pid}/azure-devops/${cid}`;
        expect((await me.call("GET", `/api/projects/${pid}/azure-devops`)).body.connections[0].aiSetsFields).toBe(false);
        for (const body of [{}, { aiSetsFields: "yes" }, { aiSetsFields: true, statusField: "x" }]) expect((await me.call("PATCH", url, body)).status, JSON.stringify(body)).toBe(400);
        const on = await me.call("PATCH", url, { aiSetsFields: true });
        expect([on.status, on.body.connection.aiSetsFields]).toEqual([200, true]);
        expect((await me.call("GET", `/api/projects/${pid}/azure-devops`)).body.connections[0].aiSetsFields).toBe(true);
        expect((await me.call("PATCH", url, { aiSetsFields: false })).body.connection.aiSetsFields).toBe(false);
        expect(ROUTE_PERMISSIONS["PATCH /api/projects/:id/azure-devops/:cid"]).toBe(ROUTE_PERMISSIONS["POST /api/projects/:id/azure-devops"]);
    });

    it("connecting, setting up and removing need the permission to manage keys and connections: an editor gets 403", async () => {
        const users = new UserStore(platform.db);
        const token = users.createToken(users.create({ email: "ed@example.com", name: "Ed", role: "editor" }).id, { name: "t", role: "editor" }).token;
        const as = (method: "GET" | "POST" | "PATCH" | "DELETE", url: string, body?: object) => app.inject({ method, url, headers: { "x-api-key": token }, ...(body ? { payload: body } : {}) });
        expect((await as("GET", `/api/projects/${pid}/azure-devops`)).statusCode).toBe(200);
        expect((await as("POST", `/api/projects/${pid}/azure-devops`, { orgUrl: fake.orgUrl, project: "Other", pat: fake.pat })).statusCode).toBe(403);
        expect((await as("POST", `/api/projects/${pid}/azure-devops/${cid}/setup`, {})).statusCode).toBe(403);
        expect((await as("PATCH", `/api/projects/${pid}/azure-devops/${cid}`, { aiSetsFields: true })).statusCode).toBe(403);
        expect((await as("DELETE", `/api/projects/${pid}/azure-devops/${cid}`)).statusCode).toBe(403);
    });

    it("keeps a working status field when a later setup is refused (a token with fewer rights)", async () => {
        fake.refuse("project", 403);
        const r = await me.call("POST", `/api/projects/${pid}/azure-devops/${cid}/setup`, {});
        expect(r.status, r.text).toBe(200);
        expect([r.body.statusField, r.body.connection.statusField]).toEqual(["Custom.AITriageStatus", "Custom.AITriageStatus"]);
    });
});

describe("the webhook", () => {
    it("answers 401 to a wrong secret, no secret, or an unknown connection, the same way", async () => {
        const wrong = await hook(cid, created(fake.seed(BUG_200)), "wrong-secret");
        const unknown = await hook("no-such-connection", created(BUG_200));
        const none = await app.inject({ method: "POST", url: `/api/hooks/azure-devops/${cid}`, payload: created(BUG_200) });
        for (const r of [wrong, unknown, none]) expect(r.statusCode).toBe(401);
        expect(unknown.body).toBe(wrong.body);
        expect(platform.db.all("SELECT id FROM ado_triage_items")).toHaveLength(0);
    });

    it("queues a new Bug once (1, 8) and ignores anything else with 202", async () => {
        const first = await hook(cid, created(BUG_200));
        expect([first.statusCode, first.json()]).toEqual([202, { queued: true }]);
        const again = await hook(cid, created(BUG_200));
        expect([again.statusCode, again.json()]).toEqual([202, { duplicate: true }]);
        const task = await hook(cid, { eventType: "workitem.created", resource: { id: 104, fields: { "System.WorkItemType": "Task" } } });
        expect([task.statusCode, task.json()]).toEqual([202, { ignored: "only Bugs are triaged" }]);
        expect(platform.db.all("SELECT work_item_id FROM ado_triage_items")).toEqual([{ work_item_id: 200 }]);
    });
});

describe("the triage", () => {
    it("triages the queued Bug against the project's earlier Bugs (1, 2, 3 exact)", async () => {
        script.set("200", {
            title: "checkout broken",
            rewrite: {
                title: "Placing an order fails",
                description: "Placing an order does not work: POST /api/orders gives an error, cannot read properties of undefined (reading 'total').",
                steps: "1. Add an item\n2. Click Pay",
                expected: "The order is placed.",
                actual: null,
            },
        });
        await worker.runOnce();
        expect(row(200)).toMatchObject({ status: "Needs Information", attempts: 1, last_error: null });
        // The project's Bugs were read: the WIQL for Bugs, then the batch with their fields (not the Task, not the new one).
        const batch = fake.requests.find((q) => q.path.toLowerCase().endsWith("/_apis/wit/workitemsbatch"))!;
        expect([...batch.body.ids].sort()).toEqual([101, 102, 103]);
        expect(prompts.some((p) => p.includes("Saved addresses are lost after logging out"))).toBe(true);
        const result = JSON.parse(row(200).result_json);
        expect(result).toMatchObject({ linked: [101], model: "scripted-model", titleRewritten: true });
        // No bug text is kept.
        expect(row(200).result_json).not.toContain("order");
    });

    it("writes the clearer wording with the original kept, tags, the status field and one comment (4, 5)", () => {
        expect(field(200, "System.Title")).toBe("Placing an order fails");
        const description = field(200, "System.Description");
        expect(description).toContain("Placing an order does not work:");
        expect(description).toContain("Original report (as submitted)");
        expect(description).toContain(BUG_200.fields["System.Description"]);
        const repro = field(200, "Microsoft.VSTS.TCM.ReproSteps");
        // The reporter's title is kept on the work item itself, above the original steps, for a re-triage to read.
        expect(repro).toContain("<hr><p><strong>Original title (as submitted)</strong></p><p>checkout broken</p><p><strong>Original steps (as submitted)</strong></p>");
        expect(repro).toContain("Original steps (as submitted)");
        expect(repro).toContain(BUG_200.fields["Microsoft.VSTS.TCM.ReproSteps"]);
        // The report had no expected result: the AI's is not written, only listed as missing.
        expect(repro).not.toContain("The order is placed.");
        expect(tags(200)).toEqual(expect.arrayContaining(["customer", "AI Triaged", "AI: Possible Duplicate", "AI: Needs Information"]));
        expect(field(200, "Custom.AITriageStatus")).toBe("Needs Information");
        // Suggestions only: severity, priority and state stay as filed.
        expect(fake.items.get(200)!.fields).toMatchObject({ "Microsoft.VSTS.Common.Severity": "3 - Medium", "Microsoft.VSTS.Common.Priority": 2, "System.State": "New" });
        const comments = fake.comments.get(200)!;
        expect(comments).toHaveLength(1);
        expect(comments[0]!.format).toBe("markdown");
        expect(comments[0]!.text).toContain("checkout broken");
        expect(comments[0]!.text).toMatch(/exact duplicate/);
    });

    it("links the exact duplicate as Related (6)", () => {
        const rel = fake.items.get(200)!.relations!.filter((r) => r.rel === "System.LinkTypes.Related");
        expect(rel).toHaveLength(1);
        expect(rel[0]!.url).toMatch(/\/workItems\/101$/);
        expect(String(rel[0]!.attributes?.comment)).toMatch(/^AI triage: exact duplicate \(\d+%\)$/);
        expect(fake.items.get(200)!.relations!.some((r) => /Duplicate/.test(r.rel))).toBe(false);
    });

    it("finds a partial duplicate (same meaning, other words) and refuses an invented fact (3, 4, 6)", async () => {
        script.set("201", {
            title: "addresses gone",
            verdicts: [{ candidateBugId: "102", kind: "LIKELY_DUPLICATE", confidence: 80, explanation: "Both say saved addresses disappear after signing out.", evidence: [{ type: "bug", id: "201", field: "title", quote: "addresses gone" }, { type: "bug", id: "102", field: "title", quote: "Saved addresses are lost after logging out" }] }],
            rewrite: {
                title: "Saved addresses disappear after signing out and in",
                description: "Saved addresses vanish after signing out and in again on Chrome 120.",
                steps: "1. Save an address\n2. Sign out\n3. Sign in",
                expected: "The address is there.",
                actual: "The list is empty.",
            },
        });
        expect((await hook(cid, created(fake.seed(BUG_201)))).statusCode).toBe(202);
        await worker.runOnce();
        expect(row(201).status).toBe("Triaged");
        expect(field(201, "System.Title")).toBe("Saved addresses disappear after signing out and in");
        // "Chrome 120" is not in the report: the description stays as written, and the comment says why.
        expect(field(201, "System.Description")).toBe(BUG_201.fields["System.Description"]);
        expect(fake.comments.get(201)![0]!.text).toMatch(/Chrome/);
        const rel = fake.items.get(201)!.relations!.filter((r) => r.rel === "System.LinkTypes.Related");
        expect(rel.map((r) => r.url.replace(/.*\//, ""))).toEqual(["102"]);
        expect(String(rel[0]!.attributes?.comment)).toMatch(/likely duplicate/);
        expect(field(201, "Custom.AITriageStatus")).toBe("Triaged");
    });

    it("ignores the workitem.updated our write-back causes, and a second delivery: no second triage (8, 9)", async () => {
        const before = fake.requests.length;
        const updated = await hook(cid, { eventType: "workitem.updated", resource: { workItemId: 200, revision: { id: 200, fields: { "System.WorkItemType": "Bug" } } } });
        expect([updated.statusCode, updated.json()]).toEqual([202, { ignored: "only new work items are triaged" }]);
        expect((await hook(cid, created(BUG_200))).json()).toEqual({ duplicate: true });
        await worker.runOnce();
        expect(fake.requests.length).toBe(before);
        expect(fake.comments.get(200)).toHaveLength(1);
    });

    it("a re-triage reads only the report as submitted, its title included, and replaces only our own wording; the title stays", async () => {
        script.set("200", {
            title: "checkout broken",
            rewrite: {
                title: "Orders cannot be placed",
                description: "Placing an order fails: POST /api/orders gives an error, cannot read properties of undefined (reading 'total').",
                steps: "1. Add an item\n2. Click Pay",
                expected: null,
                actual: null,
            },
        });
        const asked = prompts.length;
        const r = await me.call("POST", `/api/projects/${pid}/azure-devops/${cid}/work-items/200/retriage`);
        expect(r.status, r.text).toBe(202);
        await worker.runOnce();
        expect(row(200).status).toBe("Needs Information");
        const description = field(200, "System.Description");
        expect(description.split("Original report (as submitted)")).toHaveLength(2);
        expect(description.startsWith("<p>Placing an order fails: POST")).toBe(true);
        expect(description.endsWith(BUG_200.fields["System.Description"])).toBe(true);
        expect(description).not.toContain("Placing an order does not work");
        expect(field(200, "Microsoft.VSTS.TCM.ReproSteps").split("Original steps (as submitted)")).toHaveLength(2);
        // The AI was sent the report as submitted, never the first triage's wording.
        expect(prompts.slice(asked).some((p) => p.includes("Placing an order does not work"))).toBe(false);
        // Nor our clearer title: the reporter's, read back from the description.
        const rewritePrompt = prompts.slice(asked).find((p) => p.includes('"report":{"title"'))!;
        expect(rewritePrompt).toContain('"title":"checkout broken"');
        expect(rewritePrompt).not.toContain("Placing an order fails");
        expect(field(200, "Microsoft.VSTS.TCM.ReproSteps").split("Original title (as submitted)")).toHaveLength(2);
        expect(field(200, "Microsoft.VSTS.TCM.ReproSteps")).toContain("<p><strong>Original title (as submitted)</strong></p><p>checkout broken</p>");
        expect(field(200, "System.Title")).toBe("Placing an order fails");
        // A re-triage asked for by a person posts its own comment; it does not call our title the original.
        expect(fake.comments.get(200)).toHaveLength(2);
        expect(fake.comments.get(200)![1]!.text).not.toContain("Original title");
    });

    it("two Bugs filed together are compared with each other, though the earlier Bugs were read before either arrived", async () => {
        const a = { id: 290, fields: { "System.Title": "Wishlist button does nothing", "System.Description": "<p>Pressing Add to wishlist does nothing.</p>" } };
        const b = { id: 291, fields: { "System.Title": "Wishlist heart icon is dead", "System.Description": "<p>The heart icon on a product never adds it to the wishlist.</p>" } };
        script.set("290", {});
        script.set("291", {});
        expect((await hook(cid, created(fake.seed(a)))).statusCode).toBe(202);
        expect((await hook(cid, created(fake.seed(b)))).statusCode).toBe(202);
        const asked = prompts.length;
        await worker.runOnce();
        expect([row(290).status, row(291).status]).not.toContain("Failed");
        // The second one to be read saw the first among the project's Bugs.
        expect(prompts.slice(asked).some((p) => p.includes(a.fields["System.Title"]) && p.includes(b.fields["System.Title"]))).toBe(true);
        // Removed again, so the shared queries test sees only its own Bugs.
        for (const id of [290, 291]) {
            fake.items.delete(id);
            platform.db.run("DELETE FROM ado_triage_items WHERE work_item_id = ?", id);
        }
        clearAdoHistory();
    });
});

describe("failures", () => {
    it("tries a 503 again and finishes (10)", async () => {
        script.set("202", {});
        expect((await hook(cid, created(fake.seed({ id: 202, fields: { "System.Title": "Search shows nothing", "System.Description": "<p>Searching for shoes shows no results.</p>" } })))).statusCode).toBe(202);
        fake.failNext(1, 503);
        await worker.runOnce();
        expect(row(202)).toMatchObject({ status: "Pending", attempts: 1 });
        expect(row(202).last_error).toMatch(/503/);
        expect(Date.parse(row(202).next_attempt_at) - Date.now()).toBeGreaterThan(20_000);
        makeDue();
        await worker.runOnce();
        expect(row(202)).toMatchObject({ status: "Needs Information", attempts: 2 });
        expect(fake.comments.get(202)).toHaveLength(1);
    });

    it("ends Failed after the last attempt, on the work item too, and the retry route queues it again (10)", async () => {
        script.set("203", {});
        expect((await hook(cid, created(fake.seed({ id: 203, fields: { "System.Title": "Logo blurry", "System.Description": "<p>The logo is blurry on the home page.</p>" } })))).statusCode).toBe(202);
        // Every attempt's first call fails; the Failed status after the last one gets through.
        fake.failNext(MAX_ATTEMPTS, 503);
        for (let i = 0; i < MAX_ATTEMPTS; i++) {
            await worker.runOnce();
            makeDue();
        }
        expect(row(203)).toMatchObject({ status: "Failed", attempts: MAX_ATTEMPTS });
        expect(field(203, "Custom.AITriageStatus")).toBe("Failed");
        const items = await me.call("GET", `/api/projects/${pid}/azure-devops/${cid}/items`);
        const failed = items.body.items.find((i: { workItemId: number }) => i.workItemId === 203);
        expect(failed).toMatchObject({ status: "Failed", webUrl: `${fake.orgUrl}/${encodeURIComponent(fake.project)}/_workitems/edit/203` });
        expect((await me.call("POST", `/api/projects/${pid}/azure-devops/${cid}/items/${row(200).id}/retry`)).status).toBe(409);
        const retry = await me.call("POST", `/api/projects/${pid}/azure-devops/${cid}/items/${failed.id}/retry`);
        expect([retry.status, retry.body.item.status]).toEqual([202, "Pending"]);
        await worker.runOnce();
        expect(row(203).status).toBe("Needs Information");
    });

    it("re-triages a work item on request", async () => {
        const r = await me.call("POST", `/api/projects/${pid}/azure-devops/${cid}/work-items/201/retriage`);
        expect([r.status, r.body.item.status]).toEqual([202, "Pending"]);
        await worker.runOnce();
        expect(row(201).status).toBe("Triaged");
        expect(fake.comments.get(201)).toHaveLength(2);
    });

    it("plans again on a person's edit made while the AI worked (412), keeping it and without the rewording made before it", async () => {
        script.set("205", { title: "Price wrong", rewrite: { title: "The price is wrong", description: "The price shows twice the amount.", steps: null, expected: null, actual: null } });
        let updates = 0;
        const editing = createAdoWorker({
            ...deps,
            apiFor: (t) => {
                const api = createAdoClient(t, { sleep: async () => {}, maxAttempts: 1 });
                return {
                    ...api,
                    async updateWorkItem(id, rev, ops) {
                        // After the Processing write, a person adds a tag before the result is written.
                        if (++updates === 2) fake.items.set(id, { ...fake.items.get(id)!, rev: fake.items.get(id)!.rev + 1, fields: { ...fake.items.get(id)!.fields, "System.Tags": "edited by a person" } });
                        return api.updateWorkItem(id, rev, ops);
                    },
                };
            },
        });
        expect((await hook(cid, created(fake.seed({ id: 205, fields: { "System.Title": "Price wrong", "System.Description": "<p>The price shows twice the amount.</p>" } })))).statusCode).toBe(202);
        await editing.runOnce();
        expect(updates).toBe(3);
        expect(row(205).status).toBe("Needs Information");
        expect(tags(205)).toEqual(expect.arrayContaining(["edited by a person", "AI Triaged"]));
        expect(field(205, "System.Title")).toBe("Price wrong");
        expect(field(205, "System.Description")).toBe("<p>The price shows twice the amount.</p>");
    });

    /** A worker whose client lets `before` change the work item ahead of chosen updates (a person saving in Azure DevOps). */
    const personSaves = (when: (n: number) => boolean) => {
        let n = 0;
        const w = createAdoWorker({
            ...deps,
            apiFor: (t) => {
                const api = createAdoClient(t, { sleep: async () => {}, maxAttempts: 1 });
                return {
                    ...api,
                    async updateWorkItem(id, rev, ops) {
                        if (when(++n)) fake.items.set(id, { ...fake.items.get(id)!, rev: fake.items.get(id)!.rev + 1 });
                        return api.updateWorkItem(id, rev, ops);
                    },
                };
            },
        });
        return { w, updates: () => n };
    };
    /** Bugs of the tests below are removed again, so the shared queries test sees only the ones above. */
    const drop = (id: number) => {
        fake.items.delete(id);
        platform.db.run("DELETE FROM ado_triage_items WHERE work_item_id = ?", id);
    };

    it("writes Processing again when a person saved the new Bug at that moment (412)", async () => {
        script.set("208", {});
        const { w, updates } = personSaves((n) => n === 1);
        expect((await hook(cid, created(fake.seed({ id: 208, fields: { "System.Title": "Coupon ignored", "System.Description": "<p>The coupon code is ignored at checkout.</p>" } })))).statusCode).toBe(202);
        await w.runOnce();
        // Processing (412), Processing again on the fresh item, then the result.
        expect(updates()).toBe(3);
        expect(row(208)).toMatchObject({ status: "Needs Information", attempts: 1 });
        drop(208);
    });

    it("tries a work item again later when people keep saving it while it is written (412 is not a failure)", async () => {
        script.set("209", {});
        const { w } = personSaves(() => true);
        expect((await hook(cid, created(fake.seed({ id: 209, fields: { "System.Title": "Busy item", "System.Description": "<p>Saved all the time.</p>" } })))).statusCode).toBe(202);
        await w.runOnce();
        expect(row(209)).toMatchObject({ status: "Pending", attempts: 1 });
        drop(209);
    });

    it("a retry after the comment was posted posts no second one", async () => {
        script.set("206", {});
        let failFinish = true;
        // The comment goes out, then recording the result fails once (the database was busy).
        const store = new Proxy(deps.store, {
            get(target, key) {
                if (key === "finish" && failFinish) {
                    failFinish = false;
                    return async () => {
                        throw new Error("database busy");
                    };
                }
                const v = Reflect.get(target, key);
                return typeof v === "function" ? v.bind(target) : v;
            },
        });
        expect((await hook(cid, created(fake.seed({ id: 206, fields: { "System.Title": "Wishlist empty", "System.Description": "<p>The wishlist is empty after a reload.</p>" } })))).statusCode).toBe(202);
        await createAdoWorker({ ...deps, store }).runOnce();
        expect(row(206)).toMatchObject({ status: "Pending", attempts: 1 });
        expect(fake.comments.get(206)).toHaveLength(1);
        makeDue();
        await worker.runOnce();
        expect(row(206)).toMatchObject({ status: "Needs Information", attempts: 2 });
        expect(fake.comments.get(206)).toHaveLength(1);
        drop(206);
    });

    it("a comment POST that timed out after Azure DevOps saved it is not posted again", async () => {
        script.set("211", {});
        // The real client's own retries on: before the fix they sent the POST again at once.
        const timing = createAdoWorker({ ...deps, apiFor: (t) => createAdoClient(t, { sleep: async () => {}, maxAttempts: 3, timeoutMs: 300 }) });
        expect((await hook(cid, created(fake.seed({ id: 211, fields: { "System.Title": "Avatar upload hangs", "System.Description": "<p>Uploading an avatar never ends.</p>" } })))).statusCode).toBe(202);
        fake.slowComments(1, 2000);
        await timing.runOnce();
        expect(fake.comments.get(211)).toHaveLength(1);
        expect(row(211)).toMatchObject({ status: "Needs Information", attempts: 1 });
        drop(211);
    });

    it("a worker that lost its lease between the comment and recording it: the worker that takes over posts no second comment", async () => {
        script.set("212", {});
        let failSave = true;
        // The comment goes out, then the row turns out to be another worker's (its lease ran out meanwhile).
        const store = new Proxy(deps.store, {
            get(target, key) {
                if (key === "progress" && failSave) {
                    failSave = false;
                    return async () => false;
                }
                const v = Reflect.get(target, key);
                return typeof v === "function" ? v.bind(target) : v;
            },
        });
        expect((await hook(cid, created(fake.seed({ id: 212, fields: { "System.Title": "Map blank", "System.Description": "<p>The store map is blank.</p>" } })))).statusCode).toBe(202);
        await createAdoWorker({ ...deps, store }).runOnce();
        expect(fake.comments.get(212)).toHaveLength(1);
        expect(row(212)).toMatchObject({ status: "Processing", attempts: 1 });
        platform.db.run("UPDATE ado_triage_items SET claimed_at = ? WHERE connection_id = ? AND work_item_id = 212", new Date(Date.now() - 6 * 60_000).toISOString(), cid);
        await worker.runOnce();
        expect(row(212)).toMatchObject({ status: "Needs Information", attempts: 2 });
        expect(fake.comments.get(212)).toHaveLength(1);
        drop(212);
    });

    it("a worker whose lease ran out while the AI worked writes nothing: the worker that took the row over finishes it", async () => {
        script.set("207", {});
        let raced = false;
        const slow = createAdoWorker({
            ...deps,
            aiFor: async (owner, project) => {
                if (!raced) {
                    raced = true;
                    platform.db.run("UPDATE ado_triage_items SET claimed_at = ? WHERE connection_id = ? AND work_item_id = 207", new Date(Date.now() - 6 * 60_000).toISOString(), cid);
                    await worker.runOnce();
                }
                return deps.aiFor(owner, project);
            },
        });
        expect((await hook(cid, created(fake.seed({ id: 207, fields: { "System.Title": "Filter resets", "System.Description": "<p>The size filter resets on page two.</p>" } })))).statusCode).toBe(202);
        await slow.runOnce();
        expect(row(207)).toMatchObject({ status: "Needs Information", attempts: 2 });
        expect(fake.comments.get(207)).toHaveLength(1);
        expect(logged.some((l) => l.includes("work item 207") && l.includes("another worker has taken it over"))).toBe(true);
        drop(207);
    });

    it("a triage whose AI work outlasts the lease keeps its row: the next poll does not start the same work item again (r4-server-2)", async () => {
        script.set("230", {});
        // The AI answers after six minutes (a slow provider retrying): meanwhile the worker polls again, as it does every 3 s.
        const slowAi = {
            ...scripted,
            async text(args: { system: string; prompt: string }) {
                if (args.prompt.includes("Coupon refused")) {
                    await vi.advanceTimersByTimeAsync(6 * 60_000);
                    await worker.runOnce();
                }
                return scripted.text(args as never);
            },
        } as unknown as LlmClient;
        const slow = createAdoWorker({ ...deps, aiFor: async (owner, project) => ({ ...(await deps.aiFor(owner, project)), llm: slowAi }) });
        expect((await hook(cid, created(fake.seed({ id: 230, fields: { "System.Title": "Coupon refused", "System.Description": "<p>A valid coupon is refused at checkout.</p>" } })))).statusCode).toBe(202);
        vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
        try {
            await slow.runOnce();
        } finally {
            vi.useRealTimers();
        }
        expect(row(230)).toMatchObject({ status: "Needs Information", attempts: 1 });
        expect(logged.some((l) => l.includes("work item 230") && l.includes("another worker has taken it over"))).toBe(false);
        expect(fake.comments.get(230)).toHaveLength(1);
        drop(230);
    });

    it("answers 409 to a re-triage while the work item is being triaged", async () => {
        platform.db.run("UPDATE ado_triage_items SET status = 'Processing', claimed_at = ? WHERE connection_id = ? AND work_item_id = 201", new Date().toISOString(), cid);
        const r = await me.call("POST", `/api/projects/${pid}/azure-devops/${cid}/work-items/201/retriage`);
        expect([r.status, r.body.error]).toEqual([409, BUSY]);
        platform.db.run("UPDATE ado_triage_items SET status = 'Triaged', claimed_at = NULL WHERE connection_id = ? AND work_item_id = 201", cid);
    });

    it("a row whose process died on its last attempt ends Failed on the work item too", async () => {
        fake.seed({ id: 210, fields: { "System.Title": "Stuck", "System.Description": "<p>Stuck.</p>", "Custom.AITriageStatus": "Processing" } });
        const old = new Date(Date.now() - 6 * 60_000).toISOString();
        platform.db.run(
            "INSERT INTO ado_triage_items (id, connection_id, work_item_id, status, attempts, next_attempt_at, claimed_at, created_at, updated_at) VALUES ('lost-210', ?, 210, 'Processing', ?, ?, ?, ?, ?)",
            cid, MAX_ATTEMPTS, old, old, old, old,
        );
        await worker.runOnce();
        expect(row(210)).toMatchObject({ status: "Failed", last_error: LEASE_LOST });
        expect(field(210, "Custom.AITriageStatus")).toBe("Failed");
        drop(210);
    });

    it("drops a delivery for a work item that does not exist (the service hook's Test button), without failing", async () => {
        expect((await hook(cid, { eventType: "workitem.created", resource: { id: 999, fields: { "System.WorkItemType": "Bug" } } })).json()).toEqual({ queued: true });
        await worker.runOnce();
        expect(platform.db.get("SELECT id FROM ado_triage_items WHERE work_item_id = 999")).toBeUndefined();
    });

    it("without a usable AI key: Failed with a plain reason, not tried again", async () => {
        const noKey = createAdoWorker({ ...deps, aiFor: async () => ({ llm: { modelName: "unavailable" } as LlmClient, billing: { owner: "personal" }, blocked: "You have no AI key." }) });
        expect((await hook(cid, created(fake.seed({ id: 204, fields: { "System.Title": "Cart empty", "System.Description": "<p>The cart empties itself.</p>" } })))).statusCode).toBe(202);
        await noKey.runOnce();
        expect(row(204)).toMatchObject({ status: "Failed", attempts: 1, last_error: "You have no AI key." });
    });

    it("with the switch on, sets Severity and Priority the AI is sure of, says the old values, and never State", async () => {
        script.set("220", { title: "Total wrong", sure: true });
        await me.call("PATCH", `/api/projects/${pid}/azure-devops/${cid}`, { aiSetsFields: true });
        try {
            const bug = fake.seed({ id: 220, fields: { "System.Title": "Total wrong", "System.Description": "<p>The cart total ignores the discount.</p>", "Microsoft.VSTS.Common.Severity": "4 - Low", "Microsoft.VSTS.Common.Priority": 4 } });
            expect((await hook(cid, created(bug))).statusCode).toBe(202);
            await worker.runOnce();
            // The scripted AI: High and P1, 85% each.
            expect(fake.items.get(220)!.fields).toMatchObject({ "Microsoft.VSTS.Common.Severity": "2 - High", "Microsoft.VSTS.Common.Priority": 2, "System.State": "New" });
            const text = fake.comments.get(220)![0]!.text;
            expect(text).toContain("- Severity: 4 - Low → 2 - High (set by the AI, 85%)");
            expect(text).toContain("- Priority: 4 → 2 (set by the AI, 85%)");
        } finally {
            await me.call("PATCH", `/api/projects/${pid}/azure-devops/${cid}`, { aiSetsFields: false });
            drop(220);
        }
    });

    it("with the switch on, a Severity a person changed while the AI worked stays theirs", async () => {
        script.set("221", { title: "Search slow", sure: true });
        await me.call("PATCH", `/api/projects/${pid}/azure-devops/${cid}`, { aiSetsFields: true });
        try {
            let updates = 0;
            const editing = createAdoWorker({
                ...deps,
                apiFor: (t) => {
                    const api = createAdoClient(t, { sleep: async () => {}, maxAttempts: 1 });
                    return {
                        ...api,
                        async updateWorkItem(id, rev, ops) {
                            // After the Processing write, a person sets Severity before the result is written.
                            if (++updates === 2) {
                                const wi = fake.items.get(id)!;
                                fake.items.set(id, { ...wi, rev: wi.rev + 1, fields: { ...wi.fields, "Microsoft.VSTS.Common.Severity": "1 - Critical" } });
                            }
                            return api.updateWorkItem(id, rev, ops);
                        },
                    };
                },
            });
            const bug = fake.seed({ id: 221, fields: { "System.Title": "Search slow", "System.Description": "<p>Search takes a long time.</p>", "Microsoft.VSTS.Common.Severity": "4 - Low", "Microsoft.VSTS.Common.Priority": 4 } });
            expect((await hook(cid, created(bug))).statusCode).toBe(202);
            await editing.runOnce();
            expect(updates).toBe(3);
            expect(fake.items.get(221)!.fields).toMatchObject({ "Microsoft.VSTS.Common.Severity": "1 - Critical", "Microsoft.VSTS.Common.Priority": 2 });
            const text = fake.comments.get(221)![0]!.text;
            expect(text).not.toContain("Severity: 4 - Low →");
            expect(text).toContain("- Priority: 4 → 2 (set by the AI, 85%)");
        } finally {
            await me.call("PATCH", `/api/projects/${pid}/azure-devops/${cid}`, { aiSetsFields: false });
            drop(221);
        }
    });

    it("after the connection's creator loses the project: Failed with a plain reason, and their AI key is not used", async () => {
        const users = new UserStore(platform.db);
        const gone = users.create({ email: "gone@example.com", name: "Gus", role: "editor" });
        new ProjectAccessStore(platform.db).set(gone.id, { mode: "only", projects: [] });
        const was = platform.db.get<{ created_by: string }>("SELECT created_by FROM ado_connections WHERE id = ?", cid)!.created_by;
        platform.db.run("UPDATE ado_connections SET created_by = ? WHERE id = ?", gone.id, cid);
        const aiFor = vi.fn(deps.aiFor);
        try {
            expect((await hook(cid, created(fake.seed({ id: 211, fields: { "System.Title": "Gone", "System.Description": "<p>Gone.</p>" } })))).statusCode).toBe(202);
            await createAdoWorker({ ...deps, aiFor }).runOnce();
            expect(row(211)).toMatchObject({ status: "Failed", attempts: 1, last_error: OWNER_GONE });
            expect(aiFor).not.toHaveBeenCalled();
        } finally {
            platform.db.run("UPDATE ado_connections SET created_by = ? WHERE id = ?", was, cid);
            fake.items.delete(211);
            platform.db.run("DELETE FROM ado_triage_items WHERE work_item_id = 211");
        }
    });
});

describe("the shared queries (7)", () => {
    it("select the right work items", () => {
        const wiql = (name: string) => fake.queries.get(`Shared Queries/${ADO_QUERY_FOLDER}/${name}`)!.wiql!;
        expect(select(wiql("Bugs"))).toEqual([101, 102, 103, 200, 201, 202, 203, 204, 205]);
        expect(select(wiql("Triaged Bugs"))).toEqual([201]);
        expect(select(wiql("Needs Attention"))).toEqual([200, 201, 202, 203, 205]);
        expect(select(wiql("Pending Triage"))).toEqual([]);
        // 204 failed for want of a key; the work item shows it too.
        expect(select(wiql("Triage Failed"))).toEqual([204]);
    });
});

describe("secrets", () => {
    it("the PAT is in no answer and no log line; the hook secret only in the create answer", () => {
        expect(me.answers.join("\n")).not.toContain(fake.pat);
        expect(me.answers.filter((a) => a.includes(hookSecret))).toHaveLength(1);
        const logs = logged.join("\n");
        expect(logs).not.toContain(fake.pat);
        expect(logs).not.toContain(hookSecret);
        // Only the fake ever saw the PAT, as Basic auth.
        expect(platform.db.get<{ secret_enc: string }>("SELECT secret_enc FROM ado_connections")!.secret_enc).not.toContain(fake.pat);
    });
});
