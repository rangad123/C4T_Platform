/**
 * Owner decision 32 (audit r4-server-4): "All runs" shows the newest 200 runs with "Show older runs" for the next page, the poll while a
 * run goes asks for the runs not finished only, and the knowledge page reads each agent's latest run instead of the whole history.
 * Without paging options GET /jobs still answers every run (the smoke runner and older callers).
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import { loadConfig } from "../../../src/config.js";
import { bootstrap } from "../../../src/platform/bootstrap.js";
import { buildServer } from "../../../src/platform/server.js";
import { mergeRuns } from "../../../web/src/features/runs/run-text.js";
import type { Job } from "../../../web/src/api.js";

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "aitp-run-list-page-"));
for (const k of ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GOOGLE_GENERATIVE_AI_API_KEY", "LLM_API_KEY"]) process.env[k] = "";
const platform = bootstrap(loadConfig({ DATA_DIR: dataDir, SECRET_KEY: "run-list-page-secret-key-0123456789", SCHEDULER_ENABLED: "false", WORKER_EMBEDDED: "true" }));
const server = await buildServer(platform);
afterAll(async () => {
    await server.close();
    platform.db.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
});
const call = async (url: string) => {
    const r = await server.inject({ method: "GET", url });
    return { status: r.statusCode, body: r.body ? JSON.parse(r.body) : null };
};
const ids = (body: Array<{ jobId: string }>) => body.map((j) => j.jobId);

/** Run rows (whole rows of generation_jobs) the database handed back while `f` ran; the per-run "ran on" lookups are not counted. */
async function jobRowsRead(f: () => Promise<unknown>): Promise<number> {
    let rows = 0;
    const db = platform.db as unknown as { all: (sql: string, ...a: unknown[]) => unknown[]; get: (sql: string, ...a: unknown[]) => unknown };
    const [all, get] = [db.all.bind(db), db.get.bind(db)];
    db.all = (sql, ...a) => {
        const r = all(sql, ...a);
        if (/SELECT \* FROM generation_jobs\b/.test(sql)) rows += r.length;
        return r;
    };
    db.get = (sql, ...a) => {
        const r = get(sql, ...a);
        if (/SELECT \* FROM generation_jobs\b/.test(sql) && r) rows += 1;
        return r;
    };
    try {
        await f();
    } finally {
        db.all = all;
        db.get = get;
    }
    return rows;
}

const pid = (await server.inject({ method: "POST", url: "/api/projects", payload: { name: "Long history" } }).then((r) => JSON.parse(r.body))).id as string;
const app = platform.repo.createApplication(pid, "https://shop.example/", {});
const insert = platform.db.raw.prepare("INSERT INTO generation_jobs (id, project_id, application_id, status, options_json, progress_json, counters_json, created_at, updated_at, finished_at) VALUES (?,?,?,?,?,?,?,?,?,?)");
const add = (status: string, options: object, at: string) => {
    const id = randomUUID();
    insert.run(id, pid, app, status, JSON.stringify(options), "{}", "{}", at, at, status === "COMPLETED" ? at : null);
    return id;
};
const t0 = Date.parse("2026-06-01T00:00:00Z");
const at = (i: number) => new Date(t0 + i * 15 * 60_000).toISOString();
// The API agent ran once, long ago; then 450 scheduled test runs; one is going now.
const apiRun = add("COMPLETED", { agentId: "api", mode: "generate" }, at(-1));
const HISTORY = 450;
for (let i = 0; i < HISTORY; i++) add("COMPLETED", { mode: "validate", testIds: [randomUUID()], trigger: "schedule" }, at(i));
const running = add("VALIDATING", { mode: "validate", testIds: [] }, new Date().toISOString());
// Newest first, as every list is sent.
const everyRun = ids((await call(`/api/projects/${pid}/jobs`)).body);

describe("a run list of a project with a long history", () => {
    it("without paging options every run is listed, newest first (older callers)", () => {
        expect(everyRun).toHaveLength(HISTORY + 2);
        expect(everyRun[0]).toBe(running);
        expect(everyRun.at(-1)).toBe(apiRun);
    });

    it("?limit=200 sends the newest 200 runs and reads no more; offset gives the next older pages", async () => {
        let first: { status: number; body: Array<{ jobId: string }> } | undefined;
        const rows = await jobRowsRead(async () => (first = await call(`/api/projects/${pid}/jobs?limit=200`)));
        expect(ids(first!.body)).toEqual(everyRun.slice(0, 200));
        expect(rows).toBeLessThanOrEqual(200);
        expect(ids((await call(`/api/projects/${pid}/jobs?limit=200&offset=200`)).body)).toEqual(everyRun.slice(200, 400));
        expect(ids((await call(`/api/projects/${pid}/jobs?limit=200&offset=400`)).body)).toEqual(everyRun.slice(400));
    });

    it("a page size that is not a number from 1 to 1000 is refused", async () => {
        for (const q of ["limit=0", "limit=1001", "limit=x", "limit=10&offset=-1"]) expect((await call(`/api/projects/${pid}/jobs?${q}`)).status).toBe(400);
    });

    it("the knowledge page names each agent's latest run without reading the whole history", async () => {
        let k: { status: number; body: { byAgent: Array<{ agentId: string; jobId: string }> } } | undefined;
        const rows = await jobRowsRead(async () => (k = await call(`/api/projects/${pid}/knowledge`)));
        expect(k!.status).toBe(200);
        expect(k!.body.byAgent.map((a) => [a.agentId, a.jobId])).toEqual([["api", apiRun]]);
        expect(rows).toBeLessThan(20);
    });
});

describe("the page lays each answer over the runs it shows (run-text.ts mergeRuns)", () => {
    it("the first page and \"Show older runs\" (offset = runs shown) list every run once, newest first", async () => {
        const first: Job[] = (await call(`/api/projects/${pid}/jobs?limit=200`)).body;
        const older: Job[] = (await call(`/api/projects/${pid}/jobs?limit=200&offset=${first.length}`)).body;
        expect(ids(mergeRuns(first, older))).toEqual(everyRun.slice(0, 400));
    });
    it("a newer answer for a run replaces the one shown, and a run in no earlier answer takes its place by age", async () => {
        const shown: Job[] = (await call(`/api/projects/${pid}/jobs?limit=3`)).body;
        expect(shown[0]!.jobId).toBe(running);
        const ended = { ...shown[0]!, status: "COMPLETED" as const };
        const merged = mergeRuns(shown, [ended]);
        expect(merged.map((j) => [j.jobId, j.status])).toEqual([[running, "COMPLETED"], ...shown.slice(1).map((j) => [j.jobId, j.status])]);
        const newest = { ...shown[1]!, jobId: "new-run", createdAt: new Date(Date.now() + 60_000).toISOString() };
        expect(ids(mergeRuns(shown, [newest]))).toEqual(["new-run", ...ids(shown)]);
    });
});

describe("who did a run's work (rule-based.ts ruleBasedRun, decided once on the server)", () => {
    it("a rule-based agent's run and a UX run without AI screen review are byRules; a UX run with it and a test generation run are not", async () => {
        const runs = { a11y: add("COMPLETED", { agentId: "accessibility" }, at(-10)), uxPlain: add("COMPLETED", { agentId: "ux" }, at(-11)), uxVision: add("COMPLETED", { agentId: "ux", visionChecks: true }, at(-12)), gen: add("COMPLETED", { agentId: "test-generation" }, at(-13)) };
        const byRules = async (id: string) => (await call(`/api/test-generation/${id}`)).body.byRules ?? false;
        expect(await byRules(runs.a11y)).toBe(true);
        expect(await byRules(runs.uxPlain)).toBe(true);
        expect(await byRules(runs.uxVision)).toBe(false);
        expect(await byRules(runs.gen)).toBe(false);
    });
});
