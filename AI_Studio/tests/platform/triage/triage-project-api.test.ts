/**
 * Bug Triage as a project type through the real server (stand-in Crowd4Test sign-in on port 9701): a new triage project gets the
 * default settings, refuses platforms, app details and agents, keeps its type, changes its settings by PATCH (what is left out keeps
 * its value), and is kept out of testing features: job and schedule creation answer 409, the testing-agent and review lists and the
 * dashboard leave it out. A testing project refuses triage settings.
 */
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "../../../src/config.js";
import { PERMISSIONS } from "../../../src/platform/auth/permissions.js";
import { bootstrap, type Platform } from "../../../src/platform/bootstrap.js";
import { buildServer } from "../../../src/platform/server.js";
import { DEFAULT_TRIAGE_SETTINGS } from "../../../src/platform/triage/types.js";

type App = Awaited<ReturnType<typeof buildServer>>;
const PAGE = { "x-requested-with": "ai-studio" };
const API_PORT = 9701;
const ACCOUNT = { data: { user: { id: "cora", email: "cora@people.example", role: "CUSTOMER", status: "ACTIVE", firstName: "Cora", lastName: "Person", emailVerified: true, permissions: PERMISSIONS, organisationId: "org-a" } } };
const NO_TESTS = "This is a Bug Triage project; it has no tests or runs.";

let api: http.Server;
let platform: Platform;
let app: App;
let dir = "";

const as = (method: string, url: string, payload?: unknown) =>
    app
        .inject({ method: method as "GET", url, headers: { cookie: "c4t_access=t-cora", ...(method === "GET" ? {} : PAGE) }, ...(payload !== undefined ? { payload: payload as object } : {}) })
        .then((r) => ({ status: r.statusCode, body: r.body && /^[[{]/.test(r.body) ? JSON.parse(r.body) : r.body }));

beforeAll(async () => {
    api = http.createServer((req, res) => {
        const ok = String(req.headers.authorization ?? "") === "Bearer t-cora";
        res.writeHead(ok ? 200 : 401, { "content-type": "application/json" });
        res.end(JSON.stringify(ok ? ACCOUNT : { error: { message: "Invalid access token" } }));
    });
    await new Promise<void>((r) => api.listen(API_PORT, "127.0.0.1", r));
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "aitp-triage-project-"));
    platform = bootstrap(loadConfig({ DATA_DIR: dir, SCHEDULER_ENABLED: "false", WORKER_EMBEDDED: "false", SECRET_KEY: "triage-project-secret-key-0123456789", C4T_API_ORIGIN: `http://127.0.0.1:${API_PORT}`, C4T_SITE_URL: "https://crowd4test.example" }));
    app = await buildServer(platform);
    await app.ready();
}, 60_000);

afterAll(async () => {
    await app?.close();
    platform?.db.close();
    await new Promise((r) => api?.close(r));
    fs.rmSync(dir, { recursive: true, force: true });
});

describe("a Bug Triage project", () => {
    it("starts with every option on and both sources, and keeps its type on the list and the project page", async () => {
        const made = await as("POST", "/api/projects", { name: "Bugs of the shop", projectType: "triage" });
        expect(made.status, JSON.stringify(made.body)).toBe(201);
        expect(made.body).toMatchObject({ projectType: "triage", triageSettings: DEFAULT_TRIAGE_SETTINGS });
        expect((await as("GET", `/api/projects/${made.body.id}`)).body).toMatchObject({ projectType: "triage", triageSettings: DEFAULT_TRIAGE_SETTINGS });
        const listed = (await as("GET", "/api/projects")).body as Array<{ id: string; projectType: string }>;
        expect(listed.find((p) => p.id === made.body.id)?.projectType).toBe("triage");
        const testing = await as("POST", "/api/projects", { name: "Plain testing" });
        expect(testing.body).toMatchObject({ projectType: "testing", triageSettings: null });
    });

    it("takes settings at create, and refuses no source, platforms, app details and agents", async () => {
        const made = await as("POST", "/api/projects", { name: "Manual only", projectType: "triage", triageSettings: { sources: ["manual"], options: { closure: false } } });
        expect(made.body.triageSettings).toEqual({ sources: ["manual"], options: { ...DEFAULT_TRIAGE_SETTINGS.options, closure: false } });
        expect((await as("POST", "/api/projects", { name: "No source", projectType: "triage", triageSettings: { sources: [] } })).status).toBe(400);
        for (const extra of [{ platforms: ["web"] }, { testingModes: ["agent"] }, { webUrl: "https://shop.example" }, { playStoreUrl: "https://play.google.com/store/apps/details?id=a.b" }, { agents: ["functional"] }]) {
            const r = await as("POST", "/api/projects", { name: `Refused ${Object.keys(extra)[0]}`, projectType: "triage", ...extra });
            expect(r.status, JSON.stringify(extra)).toBe(400);
            expect(r.body.error).toMatch(/A Bug Triage project has no platforms, app or testing agents/);
        }
        expect((await as("POST", "/api/projects", { name: "Odd type", projectType: "other" })).status).toBe(400);
        expect((await as("POST", "/api/projects", { name: "Testing with settings", triageSettings: { sources: ["manual"] } })).status).toBe(400);
    });

    it("changes its settings by PATCH, keeping what is left out; its type never changes; a testing project refuses them", async () => {
        const id = (await as("POST", "/api/projects", { name: "Settings", projectType: "triage" })).body.id as string;
        const p1 = await as("PATCH", `/api/projects/${id}`, { triageSettings: { options: { approval: false, rootCause: false } } });
        expect(p1.status, JSON.stringify(p1.body)).toBe(200);
        expect(p1.body.triageSettings).toEqual({ sources: ["import", "manual"], options: { ...DEFAULT_TRIAGE_SETTINGS.options, approval: false, rootCause: false } });
        const p2 = await as("PATCH", `/api/projects/${id}`, { triageSettings: { sources: ["import"] } });
        expect(p2.body.triageSettings).toEqual({ sources: ["import"], options: { ...DEFAULT_TRIAGE_SETTINGS.options, approval: false, rootCause: false } });
        expect((await as("PATCH", `/api/projects/${id}`, { triageSettings: { sources: [] } })).status).toBe(400);
        expect((await as("PATCH", `/api/projects/${id}`, { triageSettings: { options: { approval: "no" } } })).status).toBe(400);
        expect((await as("PATCH", `/api/projects/${id}`, { projectType: "testing" })).status).toBe(400);
        const testing = (await as("POST", "/api/projects", { name: "Testing settings" })).body.id as string;
        expect((await as("PATCH", `/api/projects/${testing}`, { triageSettings: { sources: ["manual"] } })).status).toBe(400);
    });

    it("refuses tests, runs and schedules with 409, and stays out of the testing lists", async () => {
        const id = (await as("POST", "/api/projects", { name: "No tests here", projectType: "triage" })).body.id as string;
        for (const [url, body] of [
            ["test-generation", { url: "https://shop.example" }],
            ["schedules", { name: "Nightly", cron: "0 2 * * *" }],
            ["runs", {}],
            ["manual-cases", { title: "A case" }],
        ] as const) {
            const r = await as("POST", `/api/projects/${id}/${url}`, body);
            expect([url, r.status, r.body.error]).toEqual([url, 409, NO_TESTS]);
        }
        const agents = (await as("GET", "/api/testing-agents")).body.agents as Array<{ projects: Array<{ id: string }> }>;
        expect(agents.flatMap((a) => a.projects.map((p) => p.id))).not.toContain(id);
        const dashboard = (await as("GET", "/api/dashboard")).body;
        expect(JSON.stringify(dashboard)).not.toContain(id);
        expect(JSON.stringify((await as("GET", "/api/reviews")).body)).not.toContain(id);
    });
});
