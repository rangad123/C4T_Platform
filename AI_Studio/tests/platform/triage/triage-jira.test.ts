/**
 * Jira for a triage bug (triage/jira-routes.ts, triage/jira.ts) against a local stand-in for Jira Cloud's REST API v3: create, link,
 * refresh, a bad key, no Jira connection, and our own status never moving because of Jira.
 */
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "../../../src/config.js";
import { bootstrap, type Platform } from "../../../src/platform/bootstrap.js";
import { buildServer } from "../../../src/platform/server.js";

const JIRA_PORT = 9710;
const JIRA = `http://127.0.0.1:${JIRA_PORT}`;
const EMAIL = "qa@example.com";
const TOKEN = "jira-api-token-for-triage-tests";

type App = Awaited<ReturnType<typeof buildServer>>;
let platform: Platform;
let app: App;
let jira: http.Server;
let dir: string;
let pid = "";
let bareId = "";
const created: Array<{ summary: string; description: unknown }> = [];
/** Issue key → status name; a key not here answers 404. */
const issues = new Map<string, string>([["SHOP-7", "In Progress"]]);

const send = (res: http.ServerResponse, code: number, obj: unknown) => {
    res.writeHead(code, { "content-type": "application/json" });
    res.end(JSON.stringify(obj));
};

beforeAll(async () => {
    jira = http.createServer((req, res) => {
        let raw = "";
        req.on("data", (d) => (raw += d));
        req.on("end", () => {
            if (req.headers.authorization !== `Basic ${Buffer.from(`${EMAIL}:${TOKEN}`).toString("base64")}`) return send(res, 401, { errorMessages: ["You are not authenticated."] });
            const url = new URL(req.url!, JIRA);
            if (url.pathname === "/rest/api/3/myself") return send(res, 200, { displayName: "QA Bot" });
            if (url.pathname === "/rest/api/3/project/SHOP") return send(res, 200, { key: "SHOP", name: "Shop" });
            if (url.pathname === "/rest/api/3/issue" && req.method === "POST") {
                const f = JSON.parse(raw).fields;
                const key = `SHOP-${100 + created.length}`;
                created.push({ summary: f.summary, description: f.description });
                issues.set(key, "To Do");
                return send(res, 201, { key });
            }
            const m = /^\/rest\/api\/3\/issue\/([A-Z0-9_-]+)$/.exec(url.pathname);
            if (m && req.method === "GET" && url.searchParams.get("fields") === "status") {
                const status = issues.get(m[1]!);
                return status ? send(res, 200, { key: m[1], fields: { status: { name: status } } }) : send(res, 404, { errorMessages: ["Issue does not exist or you do not have permission to see it."] });
            }
            send(res, 404, { errorMessages: ["not found"] });
        });
    });
    await new Promise<void>((r) => jira.listen(JIRA_PORT, "127.0.0.1", r));

    dir = fs.mkdtempSync(path.join(os.tmpdir(), "aitp-triage-jira-"));
    platform = bootstrap(loadConfig({ DATA_DIR: dir, SCHEDULER_ENABLED: "false", WORKER_EMBEDDED: "false", SECRET_KEY: "triage-jira-secret-key-0123456789" }));
    app = await buildServer(platform);
    await app.ready();
    const newTriage = async (name: string) => {
        const r = await app.inject({ method: "POST", url: "/api/projects", payload: { name, projectType: "triage" } });
        expect(r.statusCode, r.body).toBe(201);
        return JSON.parse(r.body).id as string;
    };
    pid = await newTriage("Shop bugs");
    bareId = await newTriage("No Jira here");
    const conn = await app.inject({ method: "POST", url: `/api/projects/${pid}/integrations`, payload: { kind: "jira", baseUrl: JIRA, projectKey: "SHOP", email: EMAIL, token: TOKEN } });
    expect(conn.statusCode, conn.body).toBe(201);
}, 60_000);

afterAll(async () => {
    await app?.close();
    platform?.db.close();
    jira?.close();
    fs.rmSync(dir, { recursive: true, force: true });
});

const call = async (url: string, payload: unknown = {}) => {
    const res = await app.inject({ method: "POST", url, payload: payload as object });
    return { status: res.statusCode, body: JSON.parse(res.body) };
};
const newBug = async (projectId: string, title: string) => {
    const r = await call(`/api/projects/${projectId}/triage/bugs`, { title, description: "The pay button does nothing.", steps: "1. Add an item\n2. Press Pay", severity: "high" });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    return r.body.id as string;
};
const row = (bugId: string) => platform.db.get<{ status: string; jira_key: string | null; jira_url: string | null; jira_status: string | null; jira_error: string | null; jira_checked_at: string | null }>("SELECT * FROM triage_bugs WHERE id = ?", bugId)!;
const externalDecisions = (bugId: string) => platform.db.all<{ from_value: string | null; to_value: string; note: string }>("SELECT from_value, to_value, note FROM triage_decisions WHERE bug_id = ? AND action = 'EXTERNAL_ISSUE' ORDER BY created_at", bugId);

describe("Jira for a triage bug", () => {
    it("creates an issue in the project's Jira, records it, and never moves our status", async () => {
        const bugId = await newBug(pid, "Pay button does nothing");
        const before = row(bugId).status;
        const r = await call(`/api/projects/${pid}/triage/bugs/${bugId}/jira`);
        expect(r.status, JSON.stringify(r.body)).toBe(200);
        expect(r.body.jira).toMatchObject({ key: "SHOP-100", url: `${JIRA}/browse/SHOP-100` });
        expect(created.at(-1)!.summary).toBe("Pay button does nothing");
        expect(JSON.stringify(created.at(-1)!.description)).toContain("Press Pay");
        expect(row(bugId).status).toBe(before);
        expect(externalDecisions(bugId)).toEqual([{ from_value: null, to_value: "SHOP-100", note: "Created in Jira" }]);

        // A second create is refused: the bug is already in Jira.
        const again = await call(`/api/projects/${pid}/triage/bugs/${bugId}/jira`);
        expect(again.status).toBe(409);
        expect(created).toHaveLength(1);

        // Refresh reads Jira's status, and our status still stays put even when Jira says Done.
        issues.set("SHOP-100", "Done");
        const fresh = await call(`/api/projects/${pid}/triage/bugs/${bugId}/jira/refresh`);
        expect(fresh.status).toBe(200);
        expect(row(bugId)).toMatchObject({ jira_status: "Done", jira_error: null, status: before });
        expect(row(bugId).jira_checked_at).not.toBeNull();
    });

    it("links an existing issue by key, after Jira confirms it exists", async () => {
        const bugId = await newBug(pid, "Search is slow");
        const r = await call(`/api/projects/${pid}/triage/bugs/${bugId}/jira/link`, { key: " shop-7 " });
        expect(r.status, JSON.stringify(r.body)).toBe(200);
        expect(row(bugId)).toMatchObject({ jira_key: "SHOP-7", jira_url: `${JIRA}/browse/SHOP-7`, jira_status: "In Progress" });
        expect(externalDecisions(bugId)).toEqual([{ from_value: null, to_value: "SHOP-7", note: "Linked to Jira" }]);

        const missing = await call(`/api/projects/${pid}/triage/bugs/${bugId}/jira/link`, { key: "SHOP-999" });
        expect(missing.status).toBe(502);
        expect(row(bugId).jira_key).toBe("SHOP-7");
    });

    it("refuses a key that is not a Jira key with a sentence", async () => {
        const bugId = await newBug(pid, "Bad key");
        for (const key of ["", "shop", "SHOP-", "7-SHOP", "SHOP-1; DROP"]) {
            const r = await call(`/api/projects/${pid}/triage/bugs/${bugId}/jira/link`, { key });
            expect(r.status, key).toBe(400);
            expect(r.body.error).toBe("Enter a Jira issue key like SHOP-123.");
        }
    });

    it("stores why a refresh failed instead of failing it", async () => {
        const bugId = await newBug(pid, "Gone from Jira");
        await call(`/api/projects/${pid}/triage/bugs/${bugId}/jira/link`, { key: "SHOP-7" });
        issues.delete("SHOP-7");
        const r = await call(`/api/projects/${pid}/triage/bugs/${bugId}/jira/refresh`);
        expect(r.status).toBe(200);
        expect(row(bugId).jira_error).toBeTruthy();
        expect(row(bugId).jira_status).toBe("In Progress");
        expect((await call(`/api/projects/${pid}/triage/bugs/${await newBug(pid, "Never in Jira")}/jira/refresh`)).status).toBe(409);
    });

    it("asks to connect Jira first when the project has none", async () => {
        const bugId = await newBug(bareId, "No connection");
        for (const suffix of ["", "/link", "/refresh"]) {
            const r = await call(`/api/projects/${bareId}/triage/bugs/${bugId}/jira${suffix}`, suffix === "/link" ? { key: "SHOP-7" } : {});
            expect(r.status, suffix).toBe(409);
            expect(r.body.error).toBe("Connect Jira in Integrations first.");
        }
    });

    it("answers 404 for a testing project and an unknown bug", async () => {
        const testing = platform.repo.createProject({ name: "Tests" }).id as string;
        expect((await call(`/api/projects/${testing}/triage/bugs/nope/jira`)).status).toBe(404);
        expect((await call(`/api/projects/${pid}/triage/bugs/nope/jira`)).status).toBe(404);
    });
});
