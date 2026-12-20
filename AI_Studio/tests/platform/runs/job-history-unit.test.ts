/**
 * A project with a long run history (audit r4-server-1): the pages people keep open read only the runs they show, not every run the
 * project ever had. On SQLite every read blocks the whole server while it runs, so reading 10,000 runs (about 0.5 s each time, 8 s for a
 * findings page with 20 fix checks) froze every other request and runner call:
 *  - the project page reads its latest run only;
 *  - "is a run going?" (the run strip and run menu poll it every 3 s while one is) asks for the runs not yet finished: `?active=1`;
 *  - the findings page finds each fix check's run among the fix-check runs only;
 *  - starting a run checks for a running job without reading the finished ones, and still refuses while one is going.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import { loadConfig } from "../../../src/config.js";
import { bootstrap } from "../../../src/platform/bootstrap.js";
import { buildServer } from "../../../src/platform/server.js";
import { CandidateFindingStore } from "../../../src/platform/findings/candidate-finding-store.js";

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "aitp-job-history-"));
for (const k of ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GOOGLE_GENERATIVE_AI_API_KEY", "LLM_API_KEY"]) process.env[k] = "";
const platform = bootstrap(loadConfig({ DATA_DIR: dataDir, SECRET_KEY: "job-history-secret-key-0123456789", SCHEDULER_ENABLED: "false", WORKER_EMBEDDED: "true" }));
const server = await buildServer(platform);
afterAll(async () => {
    await server.close();
    platform.db.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
});
const call = async (method: string, url: string, payload?: unknown) => {
    const r = await server.inject({ method: method as "GET", url, ...(payload === undefined ? {} : { payload: payload as object }) });
    return { status: r.statusCode, body: r.body ? JSON.parse(r.body) : null };
};

/** Rows of generation_jobs the database handed back while `f` ran. */
async function jobRowsRead(f: () => Promise<unknown>): Promise<number> {
    let rows = 0;
    const db = platform.db as unknown as { all: (sql: string, ...a: unknown[]) => unknown[]; get: (sql: string, ...a: unknown[]) => unknown };
    const all = db.all.bind(db);
    const get = db.get.bind(db);
    db.all = (sql, ...a) => {
        const r = all(sql, ...a);
        if (/FROM generation_jobs\b/.test(sql)) rows += r.length;
        return r;
    };
    db.get = (sql, ...a) => {
        const r = get(sql, ...a);
        if (/FROM generation_jobs\b/.test(sql) && r) rows += 1;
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

const HISTORY = 300;
const pid = (await call("POST", "/api/projects", { name: "Long history" })).body.id as string;
const app = platform.repo.createApplication(pid, "https://shop.example/", {});
const insert = platform.db.raw.prepare("INSERT INTO generation_jobs (id, project_id, application_id, status, options_json, progress_json, counters_json, created_at, updated_at, finished_at) VALUES (?,?,?,?,?,?,?,?,?,?)");
const t0 = Date.parse("2026-06-01T00:00:00Z");
const at = (i: number) => new Date(t0 + i * 15 * 60_000).toISOString();
for (let i = 0; i < HISTORY; i++) insert.run(randomUUID(), pid, app, "COMPLETED", JSON.stringify({ mode: "validate", testIds: [randomUUID()], trigger: "schedule" }), "{}", "{}", at(i), at(i), at(i));
// Three findings a person claimed fixed; the fix check of the first one ran (a verify job naming it).
const findings = new CandidateFindingStore(platform.sql);
const fixed: string[] = [];
for (let i = 0; i < 3; i++) {
    const finding = { objective: null, actions: { stepCount: 2 }, expected: { text: "The order is placed", source: "R-1" }, observed: `Bug ${i}`, evidence: { screenshots: [], requests: [], console: [] }, capture: "captured", independence: "independent", confidence: "high", fingerprint: String(i).padStart(64, "0"), modelVersion: null, replays: [] };
    const { finding: row } = await findings.upsert({ projectId: pid, finding });
    await findings.note(pid, row.id, { by: "person", reason: "Fix claimed: deployed 1.4.2" });
    fixed.push(row.id);
}
const fixJob = randomUUID();
insert.run(fixJob, pid, app, "COMPLETED", JSON.stringify({ mode: "verify", fixCheck: { findingIds: [fixed[0]] } }), "{}", "{}", at(HISTORY), at(HISTORY), at(HISTORY));
const running = randomUUID();
insert.run(running, pid, app, "VALIDATING", JSON.stringify({ mode: "validate", testIds: [] }), "{}", "{}", at(HISTORY + 1), at(HISTORY + 1), null);

describe("a project with a long run history", () => {
    it("the project page reads its latest run, not the whole history", async () => {
        let page: { status: number; body: any } | undefined;
        const rows = await jobRowsRead(async () => (page = await call("GET", `/api/projects/${pid}`)));
        expect(page!.status).toBe(200);
        expect(page!.body.latestJob.jobId).toBe(running);
        expect(rows).toBeLessThan(10);
    });

    it("?active=1 lists only the runs not finished yet; without it every run is listed", async () => {
        const active = await call("GET", `/api/projects/${pid}/jobs?active=1`);
        expect(active.body.map((j: { jobId: string }) => j.jobId)).toEqual([running]);
        expect((await call("GET", `/api/projects/${pid}/jobs`)).body).toHaveLength(HISTORY + 2);
    });

    it("the findings page names each fix check's run without reading the whole history for each finding", async () => {
        let list: { status: number; body: any } | undefined;
        const rows = await jobRowsRead(async () => (list = await call("GET", `/api/projects/${pid}/candidate-findings`)));
        const byId = new Map((list!.body.findings as Array<{ id: string; review: { fixCheckJobId: string | null } }>).map((f) => [f.id, f.review.fixCheckJobId]));
        expect([byId.get(fixed[0]!), byId.get(fixed[1]!), byId.get(fixed[2]!)]).toEqual([fixJob, null, null]);
        expect(rows).toBeLessThan(HISTORY);
    });

    it("a new run is refused while one is going, without reading the finished runs", async () => {
        let start: { status: number; body: any } | undefined;
        const spec = { title: "Health answers", kind: "api", category: "API", steps: [{ action: "request", method: "GET", path: "/health" }, { action: "assertResponse", check: "status", expected: 200 }] };
        expect((await call("POST", `/api/projects/${pid}/specs`, { validate: false, specs: [spec] })).status).toBe(202);
        const rows = await jobRowsRead(async () => (start = await call("POST", `/api/projects/${pid}/runs`, {})));
        expect(start!.status).toBe(409);
        expect(start!.body.error).toContain(running);
        expect(rows).toBeLessThan(10);
    });
});
