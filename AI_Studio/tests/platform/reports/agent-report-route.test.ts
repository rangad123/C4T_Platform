/**
 * An agent's report over the API (GET /api/projects/:id/workspace/:agentId/report, testing-agents/workspace-routes.ts), with Crowd4Test accounts
 * against a stand-in Crowd4Test API on a local port (as tests/platform/cases/case-workbook.test.ts does):
 *   - a member who may read the project gets the report as JSON, of every run or of one;
 *   - the HTML and PDF files also need ai_studio.reports.export: refused (403) for a member without it, before any PDF is made;
 *   - another organisation's person gets a 404 for every format; an unknown run or another agent's run is a 404;
 *   - the file is an attachment named for the agent, the project and the run, with no script and no picture in it.
 * No browser, no AI: runs are seeded as a finished accessibility run leaves its job row.
 */
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "../../../src/config.js";
import { PERMISSIONS } from "../../../src/platform/auth/permissions.js";
import { permissionRuleFor } from "../../../src/platform/auth/roles.js";
import { bootstrap, type Platform } from "../../../src/platform/bootstrap.js";
import { DEFAULT_JOB_OPTIONS } from "../../../src/platform/repo.js";
import { buildServer } from "../../../src/platform/server.js";

type App = Awaited<ReturnType<typeof buildServer>>;
const KEY = "agent-report-key-5c1f0e";
const SITE = "http://127.0.0.1:6533";
const accounts = new Map<string, { status: number; body: unknown }>();
let api: http.Server;
let platform: Platform;
let app: App;
let dir = "";
let PA = "";
let run1 = "";
let otherAgentRun = "";

const c4t = (id: string, role: string, permissions: readonly string[], organisationId: string | null = null) => ({
    status: 200,
    body: { data: { user: { id, email: `${id}@people.example`, role, status: "ACTIVE", firstName: id, lastName: "Person", emailVerified: true, permissions, organisationId } } },
});
const as = (token: string, url: string) =>
    app.inject({ method: "GET", url, headers: { cookie: `c4t_access=${token}` } }).then((r) => ({ status: r.statusCode, headers: r.headers, body: r.body && /^[[{]/.test(r.body) ? JSON.parse(r.body) : r.body }));
const asKey = (method: "GET" | "POST" | "PUT", url: string, payload?: unknown) =>
    app.inject({ method, url, headers: { "x-api-key": KEY }, ...(payload !== undefined ? { payload: payload as object } : {}) }).then((r) => ({ status: r.statusCode, body: r.body && /^[[{]/.test(r.body) ? JSON.parse(r.body) : r.body }));
const personOf = async (token: string): Promise<string> => (await as(token, "/api/auth/state")).body.me.id;

beforeAll(async () => {
    api = http.createServer((req, res) => {
        const token = String(req.headers.authorization ?? "").replace(/^Bearer /, "");
        const answer = req.url === "/v1/auth/me" ? accounts.get(token) : undefined;
        res.writeHead(answer?.status ?? 401, { "content-type": "application/json" });
        res.end(JSON.stringify(answer?.body ?? { error: { message: "Invalid access token" } }));
    });
    await new Promise<void>((r) => api.listen(0, "127.0.0.1", r));
    const port = (api.address() as AddressInfo).port;
    for (const k of ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GOOGLE_GENERATIVE_AI_API_KEY", "LLM_API_KEY"]) process.env[k] = "";
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "aitp-agent-report-"));
    platform = bootstrap(loadConfig({ DATA_DIR: dir, SCHEDULER_ENABLED: "false", WORKER_EMBEDDED: "false", API_KEY: KEY, SECRET_KEY: "agent-report-secret-0123456789abcdef", C4T_API_ORIGIN: `http://127.0.0.1:${port}`, C4T_SITE_URL: "https://crowd4test.example" } as never));
    app = await buildServer(platform);
    await app.ready();

    accounts.set("t-cora", c4t("cora", "CUSTOMER", PERMISSIONS, "org-a"));
    accounts.set("t-bea", c4t("bea", "CUSTOMER", PERMISSIONS, "org-b"));
    accounts.set("t-reader", c4t("rita", "SUB_ADMIN", ["ai_studio.access"]));
    const made = await asKey("POST", "/api/projects", { name: "Alpha Shop", organizationId: "org-a", platforms: ["web"], testingModes: ["agent"], agents: ["accessibility", "ux"] });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    PA = made.body.id;
    const appId = platform.repo.createApplication(PA, SITE, { ...DEFAULT_JOB_OPTIONS });
    for (const t of ["t-cora", "t-reader"]) expect((await asKey("POST", `/api/projects/${PA}/members`, { personId: await personOf(t) })).status).toBe(201);
    const job = async (agentId: string) => {
        const j = await platform.repo.createJob(PA, appId, { ...DEFAULT_JOB_OPTIONS, agentId: agentId as never });
        platform.repo.setJobStatus(j.id, "COMPLETED");
        return j.id as string;
    };
    run1 = await job("accessibility");
    otherAgentRun = await job("ux");
}, 60_000);

afterAll(async () => {
    await app?.close();
    platform?.db.close();
    await new Promise((r) => api?.close(r));
    fs.rmSync(dir, { recursive: true, force: true });
});

const url = (q = "") => `/api/projects/${PA}/workspace/accessibility/report${q}`;

describe("an agent's report", () => {
    it("is read as JSON like the outcome: by every member, of every run or of one", async () => {
        expect(permissionRuleFor("GET", "/api/projects/:id/workspace/:agentId/report")).toBe("read");
        for (const who of ["t-cora", "t-reader"]) {
            const r = await as(who, url());
            expect(r.status, who).toBe(200);
            expect(r.body).toMatchObject({ version: 1, agentId: "accessibility", scope: { projectName: "Alpha Shop", single: false } });
        }
        const one = await as("t-reader", url(`?run=${run1}`));
        expect(one.status).toBe(200);
        expect(one.body.scope).toMatchObject({ single: true, runs: [{ jobId: run1, number: 1 }] });
    });

    it("downloads as a web page for who may export reports, named for the agent, project and run", async () => {
        const r = await as("t-cora", url(`?run=${run1}&format=html`));
        expect(r.status).toBe(200);
        expect(r.headers["content-type"]).toContain("text/html");
        expect(r.headers["content-disposition"]).toMatch(/^attachment; filename="accessibility-report-alpha-shop-run-1-\d{4}-\d{2}-\d{2}\.html"$/);
        expect(r.body).toContain("Alpha Shop");
        expect(r.body).not.toMatch(/<script|<img/);
    });

    it("refuses the HTML and PDF files to a member without ai_studio.reports.export, who still reads the JSON", async () => {
        for (const format of ["html", "pdf"]) {
            const r = await as("t-reader", url(`?format=${format}`));
            expect(r.status, format).toBe(403);
            expect(r.body.error).toMatch(/permission/);
        }
    });

    it("is a 404 for another organisation's person, and for a run that is not this agent's", async () => {
        for (const format of ["json", "html", "pdf"]) expect((await as("t-bea", url(`?format=${format}`))).status, format).toBe(404);
        expect((await as("t-cora", url(`?run=${otherAgentRun}`))).status).toBe(404);
        expect((await as("t-cora", url("?run=nope"))).status).toBe(404);
        expect((await as("t-cora", url("?format=doc"))).status).toBe(400);
    });
});
