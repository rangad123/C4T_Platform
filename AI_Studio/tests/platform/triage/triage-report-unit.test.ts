/**
 * The Bug Triage report workbook (triage/report.ts, GET /api/projects/:id/triage/report.xlsx): it opens with the platform's own
 * xlsx reader, and its numbers are the seeded bugs and decisions counted by hand. A period outside 1..366 days is refused.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "../../../src/config.js";
import { readSheet } from "../../../src/engine/manual/xlsx-read.js";
import { bootstrap, type Platform } from "../../../src/platform/bootstrap.js";
import { buildServer } from "../../../src/platform/server.js";

type App = Awaited<ReturnType<typeof buildServer>>;
let platform: Platform;
let app: App;
let dir: string;
let pid = "";
let testingPid = "";

const ago = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();

beforeAll(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "aitp-triage-report-"));
    platform = bootstrap(loadConfig({ DATA_DIR: dir, SCHEDULER_ENABLED: "false", WORKER_EMBEDDED: "false", SECRET_KEY: "report-test-secret-key-0123456789" }));
    app = await buildServer(platform);
    await app.ready();
    const made = await app.inject({ method: "POST", url: "/api/projects", payload: { name: "Shop", projectType: "triage" } });
    expect(made.statusCode, made.body).toBe(201);
    pid = JSON.parse(made.body).id;
    testingPid = platform.repo.createProject({ name: "Tests" }).id as string;

    const bug = (id: string, n: number, o: { source: string; created: number; area: string | null; status: string; priority: string | null; severity: string | null; jiraKey?: string; jiraStatus?: string; jiraError?: string }) =>
        platform.db.run(
            "INSERT INTO triage_bugs (id, project_id, number, source, title, content_hash, status, priority, severity, area, jira_key, jira_status, jira_error, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
            id,
            pid,
            n,
            o.source,
            `Bug ${n}`,
            "h",
            o.status,
            o.priority,
            o.severity,
            o.area,
            o.jiraKey ?? null,
            o.jiraStatus ?? null,
            o.jiraError ?? null,
            ago(o.created),
            ago(o.created),
        );
    const decide = (bugId: string, action: string, daysAgo: number) =>
        platform.db.run("INSERT INTO triage_decisions (id, project_id, bug_id, action, created_at) VALUES (?,?,?,?,?)", `${bugId}-${action}`, pid, bugId, action, ago(daysAgo));

    bug("b1", 1, { source: "import", created: 10, area: "Checkout", status: "verified", priority: "P1", severity: "high" });
    decide("b1", "MARK_FIXED", 8);
    decide("b1", "SEND_RETEST", 7);
    decide("b1", "VERIFY", 6);
    bug("b2", 2, { source: "manual", created: 5, area: "Checkout", status: "reopened", priority: "P0", severity: "critical" });
    decide("b2", "MARK_FIXED", 4);
    decide("b2", "SEND_RETEST", 3);
    decide("b2", "REOPEN", 2);
    bug("b3", 3, { source: "manual", created: 3, area: "Login", status: "new", priority: "P3", severity: "low", jiraKey: "SHOP-1", jiraStatus: "In Progress" });
    bug("b4", 4, { source: "import", created: 200, area: "Login", status: "duplicate", priority: null, severity: null });
    bug("b5", 5, { source: "manual", created: 1, area: null, status: "in_review", priority: null, severity: null, jiraKey: "SHOP-2", jiraError: "Jira did not answer in time." });
}, 60_000);

afterAll(async () => {
    await app?.close();
    platform?.db.close();
    fs.rmSync(dir, { recursive: true, force: true });
});

const download = async (query: string) => {
    const res = await app.inject({ method: "GET", url: `/api/projects/${pid}/triage/report.xlsx${query}` });
    return { status: res.statusCode, headers: res.headers, rows: res.statusCode === 200 ? readSheet(res.rawPayload, "Bug triage report") : [], body: res.body };
};

/** The value next to `label` in the section that starts with `section`. */
const cell = (rows: string[][], section: string, label: string) => {
    const from = rows.findIndex((r) => r[0] === section);
    expect(from, `section ${section}`).toBeGreaterThanOrEqual(0);
    const row = rows.slice(from + 1).find((r) => r[0] === label);
    return row?.[1];
};

describe("the triage report workbook", () => {
    it("counts the last 90 days by default", async () => {
        const { status, headers, rows } = await download("");
        expect(status).toBe(200);
        expect(String(headers["content-type"])).toContain("spreadsheetml");
        expect(String(headers["content-disposition"])).toContain("Shop bug triage report.xlsx");
        expect(rows[1]![0]).toMatch(/^Last 90 days/);

        expect(cell(rows, "Intake", "Bugs added")).toBe("4");
        expect(cell(rows, "Intake", "Imported from a file")).toBe("1");
        expect(cell(rows, "Intake", "Entered by hand")).toBe("3");

        const fix = "Time to fix (bugs added in this period)";
        expect(cell(rows, fix, "Bugs fixed")).toBe("2");
        expect(cell(rows, fix, "Median days to fix")).toBe("1.5");
        expect(cell(rows, fix, "Median days from fix to verified")).toBe("2");
        expect(cell(rows, fix, "Reopened after a fix")).toBe("50%");

        const st = "Bugs added in this period, by status";
        expect([cell(rows, st, "Verified"), cell(rows, st, "Reopened"), cell(rows, st, "New"), cell(rows, st, "In review"), cell(rows, st, "Duplicate")]).toEqual(["1", "1", "1", "1", "0"]);

        // The dashboard's tiles: b2 is critical (not counted under its priority), b3 low, b5 awaits approval; b4 is a duplicate.
        const now = "Now, as on the dashboard";
        expect(["Total bugs", "Critical (fix immediately)", "High priority", "Medium priority", "Low priority", "Possible duplicates", "Awaiting approval"].map((l) => cell(rows, now, l))).toEqual(["4", "1", "0", "0", "1", "0", "1"]);

        // Open now: b2, b3, b5 (verified and duplicate are done).
        expect([cell(rows, "Open bugs by priority", "P0"), cell(rows, "Open bugs by priority", "P1"), cell(rows, "Open bugs by priority", "P3"), cell(rows, "Open bugs by priority", "Not set")]).toEqual(["1", "0", "1", "1"]);
        expect([cell(rows, "Open bugs by severity", "Critical"), cell(rows, "Open bugs by severity", "High"), cell(rows, "Open bugs by severity", "Low")]).toEqual(["1", "0", "1"]);

        const dec = "Decisions made in this period";
        expect([cell(rows, dec, "Mark fixed"), cell(rows, dec, "Send retest"), cell(rows, dec, "Verify"), cell(rows, dec, "Reopen")]).toEqual(["2", "2", "1", "1"]);

        expect([cell(rows, "Retesting", "Retests sent"), cell(rows, "Retesting", "Passed"), cell(rows, "Retesting", "Reopened"), cell(rows, "Retesting", "Waiting for a result")]).toEqual(["2", "1", "1", "0"]);

        const areas = "Areas with most bugs (added in this period)";
        expect([cell(rows, areas, "Checkout"), cell(rows, areas, "Login")]).toEqual(["2", "1"]);

        const jira = "Jira (as last checked)";
        expect([cell(rows, jira, "Bugs in Jira"), cell(rows, jira, "Could not be checked"), cell(rows, jira, "Jira status: In Progress")]).toEqual(["2", "1", "1"]);
    });

    it("narrows to the chosen period", async () => {
        const { rows } = await download("?days=7");
        expect(cell(rows, "Intake", "Bugs added")).toBe("3");
        expect(cell(rows, "Time to fix (bugs added in this period)", "Bugs fixed")).toBe("1");
    });

    it("refuses a period outside 1 to 366 days, and a testing project", async () => {
        for (const q of ["?days=0", "?days=367", "?days=abc", "?days=1.5"]) {
            const r = await download(q);
            expect(r.status, q).toBe(422);
            expect(JSON.parse(r.body).error).toBe("Choose a period from 1 to 366 days.");
        }
        expect((await download("?days=366")).status).toBe(200);
        expect((await app.inject({ method: "GET", url: `/api/projects/${testingPid}/triage/report.xlsx` })).statusCode).toBe(404);
    });

    it("a retest sent again before a result is its own line, so the retest lines add up to the retests sent", async () => {
        const made = await app.inject({ method: "POST", url: "/api/projects", payload: { name: "Resent", projectType: "triage" } });
        const id = JSON.parse(made.body).id as string;
        platform.db.run("INSERT INTO triage_bugs (id, project_id, number, source, title, content_hash, status, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?)", "r1", id, 1, "manual", "Bug 1", "h", "verified", ago(5), ago(5));
        for (const [n, action, daysAgo] of [[1, "SEND_RETEST", 4], [2, "SEND_RETEST", 3], [3, "VERIFY", 2]] as const)
            platform.db.run("INSERT INTO triage_decisions (id, project_id, bug_id, action, created_at) VALUES (?,?,?,?,?)", `r1-${n}`, id, "r1", action, ago(daysAgo));
        const res = await app.inject({ method: "GET", url: `/api/projects/${id}/triage/report.xlsx` });
        const rows = readSheet(res.rawPayload, "Bug triage report");
        const lines = ["Retests sent", "Passed", "Reopened", "Waiting for a result", "Sent again before a result"].map((l) => cell(rows, "Retesting", l));
        expect(lines).toEqual(["2", "1", "0", "0", "1"]);
    });
});
