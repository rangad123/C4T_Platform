/**
 * The Bug Triage API through the real server (Fastify inject, real database), with Crowd4Test accounts from a stand-in sign-in
 * service (port 9700): manual bugs numbered per project, the list's tabs, filters, search and paging, the summary counts against
 * CONTRACT.md's definitions, the workflow with its permissions and retest rounds, a testing project's 404, the source switches, and
 * importing a CSV and an XLSX bug list.
 */
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "../../../src/config.js";
import { accessControlOf } from "../../../src/platform/auth/access.js";
import { PERMISSIONS } from "../../../src/platform/auth/permissions.js";
import { bootstrap, type Platform } from "../../../src/platform/bootstrap.js";
import { buildServer } from "../../../src/platform/server.js";
import { extractFacts } from "../../../src/platform/triage/extract.js";
import { notifyTriage } from "../../../src/platform/triage/notify.js";
import { bugInputOf } from "../../../src/platform/triage/store.js";
import { buildXlsx } from "../../../src/shared/xlsx.js";

type App = Awaited<ReturnType<typeof buildServer>>;
const PAGE = { "x-requested-with": "ai-studio" };
const API_PORT = 9700;
const me = (id: string, permissions: readonly string[]) => ({
    data: { user: { id, email: `${id}@people.example`, role: "CUSTOMER", status: "ACTIVE", firstName: id, lastName: "Person", emailVerified: true, permissions, organisationId: "org-a" } },
});
const BASE = ["ai_studio.access"];
const ACCOUNTS: Record<string, unknown> = {
    "t-cora": me("cora", PERMISSIONS),
    // Edits bugs and moves them along, but may not approve, close or set aside.
    "t-wren": me("wren", [...BASE, "ai_studio.tests.write"]),
    "t-abe": me("abe", [...BASE, "ai_studio.tests.write", "ai_studio.tests.approve"]),
    // Holds the approve permission but is not a Project Admin, so may not approve (as for tests).
    "t-rita": me("rita", [...BASE, "ai_studio.tests.write", "ai_studio.tests.approve"]),
};

let api: http.Server;
let platform: Platform;
let app: App;
let dir = "";
const ids: Record<string, string> = {};

const as = (token: string, method: string, url: string, payload?: unknown) =>
    app
        .inject({ method: method as "GET", url, headers: { cookie: `c4t_access=${token}`, ...(method === "GET" ? {} : PAGE) }, ...(payload !== undefined ? { payload: payload as object } : {}) })
        .then((r) => ({ status: r.statusCode, body: r.body && /^[[{]/.test(r.body) ? JSON.parse(r.body) : r.body }));
const newTriage = async (name: string, triageSettings?: unknown) => {
    const r = await as("t-cora", "POST", "/api/projects", { name, projectType: "triage", ...(triageSettings ? { triageSettings } : {}) });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    const pid = r.body.id as string;
    for (const who of ["wren", "abe", "rita"]) accessControlOf(app).projects.store.addMember(pid, ids[who]!, { role: "editor", projectAdmin: who === "abe", source: "added", addedBy: "test" });
    return pid;
};
const T = (pid: string) => `/api/projects/${pid}/triage`;

beforeAll(async () => {
    api = http.createServer((req, res) => {
        const auth = String(req.headers.authorization ?? "").replace(/^Bearer /, "");
        res.writeHead(ACCOUNTS[auth] ? 200 : 401, { "content-type": "application/json" });
        res.end(JSON.stringify(ACCOUNTS[auth] ?? { error: { message: "Invalid access token" } }));
    });
    await new Promise<void>((r) => api.listen(API_PORT, "127.0.0.1", r));
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "aitp-triage-api-"));
    platform = bootstrap(loadConfig({ DATA_DIR: dir, SCHEDULER_ENABLED: "false", WORKER_EMBEDDED: "false", SECRET_KEY: "triage-api-secret-key-0123456789ab", C4T_API_ORIGIN: `http://127.0.0.1:${API_PORT}`, C4T_SITE_URL: "https://crowd4test.example" }));
    app = await buildServer(platform);
    await app.ready();
    for (const t of Object.keys(ACCOUNTS)) ids[t.slice(2)] = (await as(t, "GET", "/api/auth/state")).body.me.id as string;
}, 60_000);

afterAll(async () => {
    await app?.close();
    platform?.db.close();
    await new Promise((r) => api?.close(r));
    fs.rmSync(dir, { recursive: true, force: true });
});

describe("bugs entered by hand", () => {
    it("numbers bugs per project from 1 and answers the bug page", async () => {
        const pid = await newTriage("Numbers");
        const one = await as("t-wren", "POST", `${T(pid)}/bugs`, { title: "Cart empties on reload", steps: "Add an item, reload", severity: "high" });
        expect(one.status, JSON.stringify(one.body)).toBe(201);
        expect(one.body).toMatchObject({ ref: "BUG-1", number: 1, source: "manual", status: "new", severity: "high", steps: "Add an item, reload", assignee: null, history: { signals: [] } });
        const two = await as("t-wren", "POST", `${T(pid)}/bugs`, { title: "Search is slow" });
        expect(two.body.ref).toBe("BUG-2");
        const other = await newTriage("Numbers elsewhere");
        expect((await as("t-wren", "POST", `${T(other)}/bugs`, { title: "First here" })).body.ref).toBe("BUG-1");
        expect((await as("t-wren", "POST", `${T(pid)}/bugs`, { title: "  " })).status).toBe(400);
    });

    it("refuses a bug entered by hand while that source is off, and a testing project answers 404", async () => {
        const pid = await newTriage("Import only", { sources: ["import"] });
        const r = await as("t-wren", "POST", `${T(pid)}/bugs`, { title: "Nope" });
        expect(r.status).toBe(409);
        const testing = await as("t-cora", "POST", "/api/projects", { name: "A testing one" });
        for (const url of ["summary", "bugs", "assignees"]) expect((await as("t-cora", "GET", `${T(testing.body.id)}/${url}`)).status).toBe(404);
        expect((await as("t-cora", "POST", `${T(testing.body.id)}/bugs`, { title: "x" })).status).toBe(404);
    });
});

describe("the list and the summary", () => {
    let pid = "";
    const seed: Array<[string, string, string | null, string | null]> = [
        // title, status, severity, priority
        ["B1 crash on pay", "new", "critical", null],
        ["B2 wrong total", "in_review", "high", "P0"],
        ["B3 slow search", "ai_analysed", null, "P1"],
        ["B4 search slow too", "assigned", null, "P2"],
        ["B5 typo", "fixed", null, "P3"],
        ["B6 old one", "closed", null, "P1"],
        ["B7 same as B2", "duplicate", null, "P1"],
        ["B8 works as designed", "not_a_bug", null, null],
        ["B9 cannot reproduce", "needs_info", null, "P3"],
    ];
    const bug: string[] = [];

    beforeAll(async () => {
        pid = await newTriage("Counts");
        for (const [title, status, severity, priority] of seed) {
            const r = await as("t-wren", "POST", `${T(pid)}/bugs`, { title });
            bug.push(r.body.id);
            platform.db.run("UPDATE triage_bugs SET status = ?, severity = ?, priority = ?, assignee_id = ? WHERE id = ?", status, severity, priority, title.startsWith("B4") ? ids.wren! : null, r.body.id);
        }
        const t = new Date().toISOString();
        const match = (id: string, a: number, b: number, kind: string, state: string) =>
            platform.db.run("INSERT INTO triage_matches (id, project_id, bug_id, candidate_id, kind, method, state, created_at) VALUES (?,?,?,?,?,?,?,?)", id, pid, bug[a]!, bug[b]!, kind, "system", state, t);
        match("m1", 3, 2, "likely", "proposed"); // B4 ~ B3: counts
        match("m2", 1, 0, "exact", "rejected"); // decided: does not count
        match("m3", 5, 4, "related", "proposed"); // related: does not count
    });

    it("counts tiles, insights and tabs as the contract defines them", async () => {
        const s = await as("t-wren", "GET", `${T(pid)}/summary`);
        expect(s.status).toBe(200);
        expect(s.body.tiles).toEqual({ total: 8, critical: 2, high: 1, medium: 1, low: 2, duplicates: 2, awaitingApproval: 2 });
        expect(s.body.insights).toEqual({ fixNow: 2, duplicates: 2, invalid: 2, deferred: 2, awaiting: 2 });
        // None of the seeded bugs was analysed by the AI, so none is under Triaged bugs.
        expect(s.body.tabs).toEqual({ all: 9, triaged: 0, needsReview: 2, duplicates: 2, critical: 2, defer: 2 });
        expect(s.body.can).toEqual({ write: true, approve: false, run: false, export: false });
        expect(s.body.settings.options.approval).toBe(true);
        expect(s.body.run).toBeNull();
    });

    it("every dashboard count opens a list of exactly that many bugs, and a critical bug a person set to P3 is only under fix now", async () => {
        platform.db.run("UPDATE triage_bugs SET priority = 'P3' WHERE id = ?", bug[0]!);
        try {
            const s = (await as("t-wren", "GET", `${T(pid)}/summary`)).body;
            const total = async (tab: string) => (await as("t-wren", "GET", `${T(pid)}/bugs?tab=${tab}`)).body.total as number;
            expect(s.tiles).toMatchObject({ critical: 2, low: 2 });
            expect(s.insights).toMatchObject({ fixNow: 2, deferred: 2 });
            for (const [tab, n] of [["critical", s.tiles.critical], ["high", s.tiles.high], ["medium", s.tiles.medium], ["defer", s.tiles.low], ["needsReview", s.tiles.awaitingApproval], ["duplicates", s.tiles.duplicates]] as const)
                expect(await total(tab), tab).toBe(n);
        } finally {
            platform.db.run("UPDATE triage_bugs SET priority = NULL WHERE id = ?", bug[0]!);
        }
    });

    it("lists by tab, filters, searches and pages", async () => {
        const refs = async (q: string) => {
            const r = await as("t-wren", "GET", `${T(pid)}/bugs?${q}`);
            expect(r.status, JSON.stringify(r.body)).toBe(200);
            return { refs: (r.body.items as Array<{ ref: string }>).map((i) => i.ref), total: r.body.total as number };
        };
        expect(await refs("tab=critical")).toEqual({ refs: ["BUG-2", "BUG-1"], total: 2 });
        expect(await refs("tab=needsReview&sort=oldest")).toEqual({ refs: ["BUG-2", "BUG-3"], total: 2 });
        // Still to decide, as the dashboard counts them; a bug already marked a duplicate is found by its status.
        expect(await refs("tab=duplicates")).toEqual({ refs: ["BUG-4", "BUG-3"], total: 2 });
        expect(await refs("status=duplicate")).toEqual({ refs: ["BUG-7"], total: 1 });
        expect(await refs("tab=high")).toEqual({ refs: ["BUG-3"], total: 1 });
        expect(await refs("tab=medium")).toEqual({ refs: ["BUG-4"], total: 1 });
        expect(await refs("tab=defer")).toEqual({ refs: ["BUG-9", "BUG-5"], total: 2 });
        expect(await refs("status=not_a_bug,needs_info")).toEqual({ refs: ["BUG-9", "BUG-8"], total: 2 });
        expect(await refs("priority=P1&status=closed")).toEqual({ refs: ["BUG-6"], total: 1 });
        expect(await refs("q=SEARCH")).toEqual({ refs: ["BUG-4", "BUG-3"], total: 2 });
        expect(await refs("q=bug-5")).toEqual({ refs: ["BUG-5"], total: 1 });
        expect(await refs("assignee=me")).toEqual({ refs: ["BUG-4"], total: 1 });
        expect((await refs("assignee=none")).total).toBe(8);
        expect(await refs("limit=2&offset=2")).toEqual({ refs: ["BUG-7", "BUG-6"], total: 9 });
        expect((await as("t-wren", "GET", `${T(pid)}/bugs?status=new,lost`)).status).toBe(400);
        expect((await as("t-wren", "GET", `${T(pid)}/bugs?tab=mine`)).status).toBe(400);
    });
});

describe("Bugs and Triaged bugs", () => {
    it("Bugs shows every bug as filed whatever triage changed; Triaged bugs shows only analysed bugs with their current values; filters follow the view", async () => {
        const pid = await newTriage("Views");
        const add = async (body: object) => (await as("t-wren", "POST", `${T(pid)}/bugs`, body)).body.id as string;
        const a = await add({ title: "Pay fails", severity: "low", priority: "P3", category: "ui" });
        const b = await add({ title: "Search slow", severity: "medium" });
        await add({ title: "Logo blurry" });
        // A and B analysed; the AI filled B's empty priority, as a run does.
        platform.db.run("UPDATE triage_bugs SET analysed_hash = content_hash, status = 'ai_analysed' WHERE id IN (?, ?)", a, b);
        platform.db.run("UPDATE triage_bugs SET priority = 'P1' WHERE id = ?", b);
        platform.db.run("INSERT INTO triage_recommendations (id, project_id, bug_id, kind, value_json, created_at) VALUES ('rv', ?, ?, 'severity', ?, ?)", pid, a, JSON.stringify({ severity: "critical" }), new Date().toISOString());
        const decide = (body: object) => as("t-wren", "POST", `${T(pid)}/bugs/${a}/decisions`, body);
        expect((await decide({ action: "ACCEPT_RECOMMENDATION", recommendationId: "rv" })).status).toBe(200);
        await decide({ action: "SET_PRIORITY", value: "P0" });
        await decide({ action: "SET_CATEGORY", value: "functional" });
        expect((await as("t-wren", "PATCH", `${T(pid)}/bugs/${a}`, { title: "Pay fails on checkout" })).status).toBe(200);

        const view = async (q: string) => {
            const r = await as("t-wren", "GET", `${T(pid)}/bugs?${q}`);
            expect(r.status, JSON.stringify(r.body)).toBe(200);
            return { rows: (r.body.items as Array<{ ref: string; category: string | null; severity: string | null; priority: string | null }>).map((i) => [i.ref, i.category, i.severity, i.priority]), total: r.body.total as number };
        };
        expect(await view("view=filed")).toEqual({ rows: [["BUG-3", null, null, null], ["BUG-2", null, "medium", null], ["BUG-1", "ui", "low", "P3"]], total: 3 });
        expect(await view("view=triaged")).toEqual({ rows: [["BUG-2", null, "medium", "P1"], ["BUG-1", "functional", "critical", "P0"]], total: 2 });
        // Without a view the list is as before: every bug, current values.
        expect((await view("")).rows).toEqual([["BUG-3", null, null, null], ["BUG-2", null, "medium", "P1"], ["BUG-1", "functional", "critical", "P0"]]);
        expect((await view("view=filed&severity=low")).rows.map((r) => r[0])).toEqual(["BUG-1"]);
        expect((await view("view=filed&severity=critical")).total).toBe(0);
        expect((await view("view=filed&category=ui")).rows.map((r) => r[0])).toEqual(["BUG-1"]);
        expect((await view("view=filed&priority=P1")).total).toBe(0);
        expect((await view("view=triaged&priority=P1")).rows.map((r) => r[0])).toEqual(["BUG-2"]);
        expect((await view("view=filed&sort=severity")).rows.map((r) => r[0])).toEqual(["BUG-2", "BUG-1", "BUG-3"]);
        expect((await view("view=triaged&sort=severity")).rows.map((r) => r[0])).toEqual(["BUG-1", "BUG-2"]);
        expect((await as("t-wren", "GET", `${T(pid)}/summary`)).body.tabs).toMatchObject({ all: 3, triaged: 2 });
        // The bug page says which values the run wrote: B's priority, until a person sets it (even to the same value).
        const runSet = async (id: string) => (await as("t-wren", "GET", `${T(pid)}/bugs/${id}`)).body.runSet;
        // As a run stores it: the bug's facts with the values it wrote.
        const facts = extractFacts(bugInputOf(platform.db.get("SELECT * FROM triage_bugs WHERE id = ?", b)!));
        platform.db.run("UPDATE triage_bugs SET profile_json = ? WHERE id = ?", JSON.stringify({ ...facts, aiSet: { priority: "P1", severity: "low" } }), b);
        expect(await runSet(b)).toEqual({ severity: false, priority: true, category: false, rootCause: false });
        expect(await runSet(a)).toEqual({ severity: false, priority: false, category: false, rootCause: false });
        const setB = (value: string) => as("t-wren", "POST", `${T(pid)}/bugs/${b}/decisions`, { action: "SET_PRIORITY", value });
        expect((await setB("P0")).status).toBe(200);
        expect((await setB("P1")).status).toBe(200);
        expect((await runSet(b)).priority).toBe(false);
        expect((await as("t-wren", "GET", `${T(pid)}/bugs?view=mine`)).status).toBe(400);
    });

    it("an import that updates a bug updates what was filed too", async () => {
        const pid = await newTriage("Views import");
        const b64 = (text: string) => Buffer.from(text).toString("base64");
        const importCsv = async (csv: string) => {
            const preview = await as("t-wren", "POST", `${T(pid)}/import/preview`, { filename: "bugs.csv", contentBase64: b64(csv) });
            return (await as("t-wren", "POST", `${T(pid)}/import`, { filename: "bugs.csv", contentBase64: b64(csv), mapping: preview.body.mapping })).body;
        };
        expect(await importCsv("Key,Summary,Severity\nS-1,Cart empties,Minor\n")).toMatchObject({ added: 1 });
        expect(await importCsv("Key,Summary,Severity\nS-1,Cart empties,Major\n")).toMatchObject({ updated: 1 });
        const filed = (await as("t-wren", "GET", `${T(pid)}/bugs?view=filed`)).body.items[0];
        expect(filed).toMatchObject({ ref: "BUG-1", severity: "high" });
    });
});

describe("decisions", () => {
    it("approves with the AI's suggestions left open: approval needs only the fields, not an accepted suggestion", async () => {
        const pid = await newTriage("Approve as is");
        const id = (await as("t-wren", "POST", `${T(pid)}/bugs`, { title: "Checkout fails", severity: "high", priority: "P1" })).body.id as string;
        const t = new Date().toISOString();
        // The AI agrees with both values; nobody accepts or rejects that.
        platform.db.run("INSERT INTO triage_recommendations (id, project_id, bug_id, kind, value_json, created_at) VALUES ('ag1', ?, ?, 'severity', ?, ?), ('ag2', ?, ?, 'priority', ?, ?)", pid, id, JSON.stringify({ severity: "high" }), t, pid, id, JSON.stringify({ priority: "P1" }), t);
        platform.db.run("UPDATE triage_bugs SET analysed_hash = content_hash, status = 'ai_analysed' WHERE id = ?", id);
        await as("t-wren", "POST", `${T(pid)}/bugs/${id}/decisions`, { action: "ASSIGN", assigneeId: ids.wren });
        const before = (await as("t-abe", "GET", `${T(pid)}/bugs/${id}`)).body;
        expect(before.approveMissing).toEqual([]);
        expect(before.allowedActions).toContain("APPROVE");
        const approved = await as("t-abe", "POST", `${T(pid)}/bugs/${id}/decisions`, { action: "APPROVE" });
        expect(approved.body).toMatchObject({ status: "assigned", severity: "high", priority: "P1" });
        expect(approved.body.recommendations.map((r: { state: string }) => r.state)).toEqual(["proposed", "proposed"]);
    });


    it("approve needs the approve permission and Project Admin, severity, priority and an assignee; retest rounds are recorded", async () => {
        const pid = await newTriage("Flow");
        const id = (await as("t-wren", "POST", `${T(pid)}/bugs`, { title: "Checkout fails" })).body.id as string;
        const decide = (who: string, body: object) => as(who, "POST", `${T(pid)}/bugs/${id}/decisions`, body);

        expect((await decide("t-wren", { action: "APPROVE" })).status).toBe(403);
        expect(await decide("t-rita", { action: "APPROVE" })).toMatchObject({ status: 403, body: { error: "Only a Project Admin with the approve permission can make this decision." } });
        expect((await as("t-abe", "GET", `${T(pid)}/bugs/${id}`)).body.approveMissing).toEqual(["severity", "priority", "assignee"]);
        expect(await decide("t-abe", { action: "APPROVE" })).toMatchObject({ status: 400, body: { error: "Set the severity first." } });
        expect((await decide("t-wren", { action: "SET_SEVERITY", value: "high" })).body).toMatchObject({ status: "in_review", severity: "high", approveMissing: ["priority", "assignee"] });
        expect(await decide("t-abe", { action: "APPROVE" })).toMatchObject({ status: 400, body: { error: "Set the priority first." } });
        await decide("t-wren", { action: "SET_PRIORITY", value: "P1" });
        expect(await decide("t-abe", { action: "APPROVE" })).toMatchObject({ status: 400, body: { error: "Choose who will fix it first." } });
        expect((await decide("t-wren", { action: "ASSIGN", assigneeId: "not-a-member" })).status).toBe(400);
        const assigned = await decide("t-wren", { action: "ASSIGN", assigneeId: ids.wren });
        expect(assigned.body).toMatchObject({ status: "in_review", assignee: { id: ids.wren }, approveMissing: [] });
        expect(assigned.body.allowedActions).not.toContain("APPROVE"); // wren cannot approve
        const approved = await decide("t-abe", { action: "APPROVE" });
        expect(approved.body).toMatchObject({ status: "assigned" });
        expect(approved.body.allowedActions).toContain("START");

        await decide("t-wren", { action: "START" });
        await decide("t-wren", { action: "MARK_FIXED" });
        expect((await decide("t-wren", { action: "SEND_RETEST", retesterId: ids.rita })).body.status).toBe("retesting");
        expect(await decide("t-rita", { action: "REOPEN" })).toMatchObject({ status: 400, body: { error: "Say why in a note." } });
        expect((await decide("t-rita", { action: "REOPEN", note: "Still fails on mobile" })).body.status).toBe("reopened");
        await decide("t-wren", { action: "MARK_FIXED" });
        await decide("t-wren", { action: "SEND_RETEST", retesterId: ids.rita });
        const verified = await decide("t-rita", { action: "VERIFY" });
        expect(verified.body.status).toBe("verified");
        expect(verified.body.retestRounds).toMatchObject([
            { round: 1, retester: { id: ids.rita }, sentBy: { id: ids.wren }, result: "reopened", note: "Still fails on mobile" },
            { round: 2, retester: { id: ids.rita }, result: "verified" },
        ]);
        expect(verified.body.decisions[0]).toMatchObject({ action: "VERIFY", fromValue: "retesting", toValue: "verified", actor: { id: ids.rita } });
        expect(verified.body.decisions.map((d: { action: string }) => d.action).reverse()).toEqual(["SET_SEVERITY", "SET_PRIORITY", "ASSIGN", "APPROVE", "START", "MARK_FIXED", "SEND_RETEST", "REOPEN", "MARK_FIXED", "SEND_RETEST", "VERIFY"]);

        expect((await decide("t-wren", { action: "CLOSE" })).status).toBe(403);
        expect((await decide("t-abe", { action: "CLOSE" })).body.status).toBe("closed");
        expect((await decide("t-wren", { action: "START" })).status).toBe(409);
    });

    it("an edit is recorded and moves a new bug to In review; an accepted match makes the newer bug a duplicate of the older", async () => {
        const pid = await newTriage("Dups");
        const a = (await as("t-wren", "POST", `${T(pid)}/bugs`, { title: "Login broken" })).body.id as string;
        const b = (await as("t-wren", "POST", `${T(pid)}/bugs`, { title: "Cannot log in", description: "x" })).body.id as string;
        const edited = await as("t-wren", "PATCH", `${T(pid)}/bugs/${b}`, { title: "Cannot log in at all", description: "" });
        expect(edited.body).toMatchObject({ status: "in_review", title: "Cannot log in at all", description: null, decisions: [{ action: "EDIT", fromValue: "new", toValue: "in_review", note: "Changed title, description." }] });
        // The edit form sends every field: only the changed ones are named.
        const stepsOnly = await as("t-wren", "PATCH", `${T(pid)}/bugs/${b}`, { title: "Cannot log in at all", description: "", steps: "1. Open Login" });
        expect(stepsOnly.body.decisions[0]).toMatchObject({ action: "EDIT", note: "Changed steps." });
        expect((await as("t-wren", "PATCH", `${T(pid)}/bugs/${b}`, { title: "" })).status).toBe(400);
        platform.db.run("INSERT INTO triage_matches (id, project_id, bug_id, candidate_id, kind, method, state, created_at) VALUES ('mx', ?, ?, ?, 'likely', 'system', 'proposed', ?)", pid, b, a, new Date().toISOString());
        expect((await as("t-wren", "POST", `${T(pid)}/bugs/${a}/decisions`, { action: "ACCEPT_MATCH", matchId: "mx" })).status).toBe(403);
        // Accepted on the older bug's page: still the newer one becomes the duplicate.
        const older = await as("t-abe", "POST", `${T(pid)}/bugs/${a}/decisions`, { action: "ACCEPT_MATCH", matchId: "mx" });
        expect(older.body).toMatchObject({ status: "new", matches: [{ state: "accepted", candidate: { ref: "BUG-2", status: "duplicate" } }] });
        expect((await as("t-abe", "GET", `${T(pid)}/bugs/${b}`)).body).toMatchObject({ status: "duplicate", duplicateOf: { id: a, ref: "BUG-1" } });
        expect((await as("t-abe", "POST", `${T(pid)}/bugs/${b}/decisions`, { action: "UNDO" })).body).toMatchObject({ status: "in_review", duplicateOf: null });
        // Undone, the pair can be decided again.
        const again = await as("t-abe", "POST", `${T(pid)}/bugs/${a}/decisions`, { action: "REJECT_MATCH", matchId: "mx" });
        expect(again.status, JSON.stringify(again.body)).toBe(200);
        // A related match is not a duplicate: accepting it is refused and nothing changes.
        const c = (await as("t-wren", "POST", `${T(pid)}/bugs`, { title: "Login page slow" })).body.id as string;
        platform.db.run("INSERT INTO triage_matches (id, project_id, bug_id, candidate_id, kind, method, state, created_at) VALUES ('mr', ?, ?, ?, 'related', 'system', 'proposed', ?)", pid, c, a, new Date().toISOString());
        const related = await as("t-abe", "POST", `${T(pid)}/bugs/${a}/decisions`, { action: "ACCEPT_MATCH", matchId: "mr" });
        expect(related.status).toBe(400);
        expect((await as("t-abe", "GET", `${T(pid)}/bugs/${c}`)).body).toMatchObject({ status: "new", duplicateOf: null });
    });

    it("tells the person a decision assigns the bug to: Assign, or an accepted assignee recommendation", async () => {
        const pid = await newTriage("Rec assignee");
        const id = (await as("t-wren", "POST", `${T(pid)}/bugs`, { title: "Checkout fails" })).body.id as string;
        platform.db.run("INSERT INTO triage_recommendations (id, project_id, bug_id, kind, value_json, created_at) VALUES ('ra', ?, ?, 'assignee', ?, ?)", pid, id, JSON.stringify({ userId: ids.abe }), new Date().toISOString());
        const accepted = await as("t-wren", "POST", `${T(pid)}/bugs/${id}/decisions`, { action: "ACCEPT_RECOMMENDATION", recommendationId: "ra" });
        expect(accepted.body).toMatchObject({ assignee: { id: ids.abe } });
        expect(platform.db.all("SELECT kind FROM notifications WHERE user_id = ? AND project_id = ?", ids.abe, pid)).toEqual([{ kind: "assigned" }]);
        const other = (await as("t-wren", "POST", `${T(pid)}/bugs`, { title: "Search slow" })).body.id as string;
        expect((await as("t-wren", "POST", `${T(pid)}/bugs/${other}/decisions`, { action: "ASSIGN", assigneeId: ids.abe })).body).toMatchObject({ assignee: { id: ids.abe } });
        expect(platform.db.all("SELECT kind FROM notifications WHERE user_id = ? AND project_id = ?", ids.abe, pid)).toEqual([{ kind: "assigned" }, { kind: "assigned" }]);
    });

    it("tells no one who has left the project: a reopened bug's notice reaches the assignee who stayed, not the removed retester", async () => {
        const pid = await newTriage("Left");
        const id = (await as("t-wren", "POST", `${T(pid)}/bugs`, { title: "Refund fails" })).body.id as string;
        platform.db.run("UPDATE triage_bugs SET assignee_id = ?, retester_id = ? WHERE id = ?", ids.wren, ids.rita, id);
        accessControlOf(app).projects.store.removeMember(pid, ids.rita!);
        await notifyTriage(platform.sql, { projectId: pid, bugId: id, event: "reopened", actorId: ids.cora! });
        const told = (who: string) => platform.db.all("SELECT kind FROM notifications WHERE user_id = ? AND project_id = ?", ids[who], pid);
        expect(told("wren")).toEqual([{ kind: "reopened" }]);
        expect(told("rita")).toEqual([]);
    });

    it("keeps which AI suggestion a decision accepted or rejected and its value, for the decision history", async () => {
        const pid = await newTriage("Rec history");
        const id = (await as("t-wren", "POST", `${T(pid)}/bugs`, { title: "Checkout fails" })).body.id as string;
        const now = new Date().toISOString();
        platform.db.run("INSERT INTO triage_recommendations (id, project_id, bug_id, kind, value_json, created_at) VALUES ('rs', ?, ?, 'severity', ?, ?)", pid, id, JSON.stringify({ severity: "critical" }), now);
        platform.db.run("INSERT INTO triage_recommendations (id, project_id, bug_id, kind, value_json, created_at) VALUES ('rp', ?, ?, 'priority', ?, ?)", pid, id, JSON.stringify({ priority: "P1" }), now);
        expect((await as("t-wren", "POST", `${T(pid)}/bugs/${id}/decisions`, { action: "ACCEPT_RECOMMENDATION", recommendationId: "rs" })).status).toBe(200);
        const rejected = await as("t-wren", "POST", `${T(pid)}/bugs/${id}/decisions`, { action: "REJECT_RECOMMENDATION", recommendationId: "rp" });
        expect(rejected.status, JSON.stringify(rejected.body)).toBe(200);
        // Rejecting changes nothing on the bug; the history still says what was turned down.
        expect(rejected.body.priority).toBeNull();
        const recDecisions = (rejected.body.decisions as Array<{ action: string; fromValue: string | null; toValue: string | null }>).filter((d) => d.action.endsWith("_RECOMMENDATION")).map((d) => [d.action, d.fromValue, d.toValue]);
        expect(recDecisions.sort()).toEqual([
            ["ACCEPT_RECOMMENDATION", "severity", "critical"],
            ["REJECT_RECOMMENDATION", "priority", "P1"],
        ]);
    });

    it("searches for the typed text literally: % and _ are not wildcards", async () => {
        const pid = await newTriage("Search");
        await as("t-wren", "POST", `${T(pid)}/bugs`, { title: "Load takes 500 ms" });
        await as("t-wren", "POST", `${T(pid)}/bugs`, { title: "Coupon 50% off is not applied" });
        const found = await as("t-wren", "GET", `${T(pid)}/bugs?q=${encodeURIComponent("50%")}`);
        expect(found.body.items.map((b: { title: string }) => b.title)).toEqual(["Coupon 50% off is not applied"]);
    });

    it("lists the project's members as assignees", async () => {
        const pid = await newTriage("People");
        const people = (await as("t-wren", "GET", `${T(pid)}/assignees`)).body.people as Array<{ id: string; name: string }>;
        expect(people.map((p) => p.id).sort()).toEqual([ids.abe, ids.cora, ids.rita, ids.wren].sort());
    });
});

describe("import", () => {
    it("previews and imports a CSV and an XLSX; a repeated external reference updates its bug", async () => {
        const pid = await newTriage("Imported");
        const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64");
        const csv = new TextEncoder().encode("Tracker export\nKey,Summary,Severity,Priority,Category\nS-1,Cart empties,Blocker,High,Crash\nS-2,Slow search,Minor,Low,Performance\n");
        const preview = await as("t-wren", "POST", `${T(pid)}/import/preview`, { filename: "bugs.csv", contentBase64: b64(csv) });
        expect(preview.status, JSON.stringify(preview.body)).toBe(200);
        expect(preview.body).toMatchObject({ headers: ["Key", "Summary", "Severity", "Priority", "Category"], total: 2, problems: [] });
        const done = await as("t-wren", "POST", `${T(pid)}/import`, { filename: "bugs.csv", contentBase64: b64(csv), mapping: preview.body.mapping });
        expect(done.body).toEqual({ added: 2, updated: 0, skipped: 0, problems: [] });

        const xlsx = buildXlsx([{ name: "Bugs", rows: [["Key", "Title", "Severity"], ["S-1", "Cart empties on reload", "Critical"], ["S-3", "Logo blurry", "Low"]] }]);
        const xPreview = await as("t-wren", "POST", `${T(pid)}/import/preview`, { filename: "bugs.xlsx", contentBase64: b64(xlsx) });
        const xDone = await as("t-wren", "POST", `${T(pid)}/import`, { filename: "bugs.xlsx", contentBase64: b64(xlsx), mapping: xPreview.body.mapping });
        expect(xDone.body).toEqual({ added: 1, updated: 1, skipped: 0, problems: [] });

        const list = (await as("t-wren", "GET", `${T(pid)}/bugs?sort=oldest`)).body;
        expect(list.items.map((i: { ref: string; externalRef: string; title: string; severity: string; priority: string; category: string; source: string }) => [i.ref, i.externalRef, i.title, i.severity, i.priority, i.category, i.source])).toEqual([
            ["BUG-1", "S-1", "Cart empties on reload", "critical", "P1", "crash", "import"],
            ["BUG-2", "S-2", "Slow search", "low", "P3", "performance", "import"],
            ["BUG-3", "S-3", "Logo blurry", "low", null, null, "import"],
        ]);
        expect((await as("t-wren", "POST", `${T(pid)}/import/preview`, { filename: "bugs.xls", contentBase64: b64(csv) })).status).toBe(415);
        expect((await as("t-rita", "PATCH", `/api/projects/${pid}`, { triageSettings: { sources: ["manual"] } })).status).toBe(403);
        expect((await as("t-cora", "PATCH", `/api/projects/${pid}`, { triageSettings: { sources: ["manual"] } })).status).toBe(200);
        expect((await as("t-wren", "POST", `${T(pid)}/import/preview`, { filename: "bugs.csv", contentBase64: b64(csv) })).status).toBe(409);
    });
});
