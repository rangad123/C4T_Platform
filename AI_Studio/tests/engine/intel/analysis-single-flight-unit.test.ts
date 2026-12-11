/**
 * One analysis at a time across processes (knowledge-cache Phase 3, closing the Phase 2 residual): a manual analysis already running in
 * the API process when a worker's exploration job reaches its own analysis. The worker cannot stop the API's analysis, so it waits for it
 * to end and then runs, reusing what it stored: the OpenAPI document the manual one processed is not processed again. Two platforms on one
 * data folder stand for the two processes (each has its own in-memory map of running analyses, as two processes do). Nothing is fetched.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "../../../src/config.js";
import { analyseAfterExploration, ANALYSIS_STOPPED, MANUAL_ANALYSIS_BEAT_MS, startAnalysis } from "../../../src/platform/knowledge/app-analysis.js";
import { AgentInputsStore } from "../../../src/platform/testing-agents/inputs-store.js";
import { secretBoxOf } from "../../../src/platform/ai/config.js";
import { bootstrap, type Platform } from "../../../src/platform/bootstrap.js";

const SPEC = JSON.stringify({ openapi: "3.0.0", info: { title: "Shop", version: "1" }, paths: { "/api/orders": { get: { responses: { "200": { description: "ok" } } } } } });
let api: Platform;
let worker: Platform;
let dir = "";
const at = "2026-11-29T09:00:00.000Z";
const tick = (ms = 30) => new Promise((r) => setTimeout(r, ms));

beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "aitp-analysis-sf-"));
    const cfg = () => loadConfig({ DATA_DIR: dir, SCHEDULER_ENABLED: "false", WORKER_EMBEDDED: "false", SECRET_KEY: "analysis-sf-secret-0123456789abcdef" } as never);
    api = bootstrap(cfg());
    worker = bootstrap(cfg());
});
afterAll(() => {
    worker.db.close();
    api.db.close();
    fs.rmSync(dir, { recursive: true, force: true });
});

let n = 0;
function project(): string {
    const pid = `sf-${++n}`;
    const owner = api.db.get<{ id: string }>("SELECT id FROM users LIMIT 1")!.id;
    api.db.run("INSERT INTO projects (id, owner_id, name, created_at, updated_at) VALUES (?,?,?,?,?)", pid, owner, pid, at, at);
    api.repo.createApplication(pid, "https://shop.test", {});
    new AgentInputsStore(api.db, secretBoxOf(api.config)).save(pid, { site: "https://shop.test", openApiUrl: "https://shop.test/openapi.json" });
    return pid;
}

/** An OpenAPI read that answers only when released. */
function gate() {
    let release!: () => void;
    const open = new Promise<void>((r) => (release = r));
    return { release, fetchText: async () => (await open, SPEC) };
}

describe("a manual analysis running in the API when the worker's job reaches its analysis", () => {
    it("is waited for, then the job's analysis runs and reuses what it stored", async () => {
        const pid = project();
        const g = gate();
        const manual = await startAnalysis(api, pid, null, { fetchText: g.fetchText });
        let workerReads = 0;
        const job = analyseAfterExploration(worker, pid, { noAi: "No key.", signal: new AbortController().signal, pollMs: 10, fetchText: async () => (workerReads++, SPEC) });
        await tick(150);
        // Still waiting: the worker has not read anything while the API's analysis runs.
        expect(workerReads).toBe(0);
        g.release();
        const first = await manual.done;
        expect(first?.processed.some((x) => x.startsWith("openapi"))).toBe(true);
        const second = await job;
        expect(second.error).toBeUndefined();
        expect(workerReads).toBe(1);
        // The unchanged document the manual analysis processed is reused, not processed again.
        expect(second.result!.processed.some((x) => x.startsWith("openapi"))).toBe(false);
    });

    it("does not wait for a note a crashed API left behind, and the job's cancel ends a wait", async () => {
        const pid = project();
        api.db.run("INSERT INTO ops_heartbeats (name, at, pid) VALUES (?, ?, ?)", `analysis:${pid}`, Date.now() - 4 * MANUAL_ANALYSIS_BEAT_MS, 1);
        const r = await analyseAfterExploration(worker, pid, { noAi: "No key.", signal: new AbortController().signal, pollMs: 10, fetchText: async () => SPEC });
        expect(r.error).toBeUndefined();

        const pid2 = project();
        const g = gate();
        const manual = await startAnalysis(api, pid2, null, { fetchText: g.fetchText });
        const stop = new AbortController();
        const job = analyseAfterExploration(worker, pid2, { noAi: "No key.", signal: stop.signal, pollMs: 10, fetchText: async () => SPEC });
        await tick();
        stop.abort();
        expect(await job).toEqual({ error: ANALYSIS_STOPPED });
        g.release();
        await manual.done;
        // Its note is gone when it ends.
        expect(api.db.get("SELECT 1 AS x FROM ops_heartbeats WHERE name = ?", `analysis:${pid2}`)).toBeUndefined();
    });
});
