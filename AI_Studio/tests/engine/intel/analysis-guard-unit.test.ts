/**
 * The analysis guard across processes (knowledge-cache Phase 2, design §8, P2-3): a manual analysis is refused with the usual
 * ANALYSIS_RUNNING 409 while the project has an unfinished exploration job, because the worker analyses at that job's end in a process
 * the API cannot stop. Jobs that never analyse (requirements only, made from a plan, a findings verification) and finished ones do not
 * hold it. A fresh platform on a temporary folder; nothing is fetched (the OpenAPI read hangs until stopped).
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "../../../src/config.js";
import { ANALYSIS_RUNNING, startAnalysis, stopAnalysis } from "../../../src/platform/knowledge/app-analysis.js";
import { AgentInputsStore } from "../../../src/platform/testing-agents/inputs-store.js";
import { secretBoxOf } from "../../../src/platform/ai/config.js";
import { bootstrap, type Platform } from "../../../src/platform/bootstrap.js";

let p: Platform;
let dir = "";
const at = "2026-11-28T09:00:00.000Z";
const hanging = (_url: string, signal?: AbortSignal) => new Promise<string>((_ok, fail) => (signal?.aborted ? fail(new Error("stopped")) : signal?.addEventListener("abort", () => fail(new Error("stopped")), { once: true })));

beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "aitp-analysis-guard-"));
    p = bootstrap(loadConfig({ DATA_DIR: dir, SCHEDULER_ENABLED: "false", WORKER_EMBEDDED: "false", SECRET_KEY: "analysis-guard-secret-0123456789abcdef" } as never));
});
afterAll(() => {
    p.db.close();
    fs.rmSync(dir, { recursive: true, force: true });
});

let n = 0;
async function projectWith(options: Record<string, unknown> | null, status = "DISCOVERING"): Promise<string> {
    const pid = `guard-${++n}`;
    const owner = p.db.get<{ id: string }>("SELECT id FROM users LIMIT 1")!.id;
    p.db.run("INSERT INTO projects (id, owner_id, name, created_at, updated_at) VALUES (?,?,?,?,?)", pid, owner, pid, at, at);
    const appId = p.repo.createApplication(pid, "https://shop.test", {});
    new AgentInputsStore(p.db, secretBoxOf(p.config)).save(pid, { site: "https://shop.test", openApiUrl: "https://shop.test/openapi.json" });
    if (options) p.repo.setJobStatus((await p.repo.createJob(pid, appId, options as never)).id, status as never);
    return pid;
}

async function starts(pid: string): Promise<boolean> {
    const s = await startAnalysis(p, pid, null, { fetchText: hanging });
    stopAnalysis(p.db, pid);
    await s.done;
    return true;
}

describe("a manual analysis while the worker's exploration will analyse", () => {
    it("is refused with the usual sentence while an exploration job is queued or running", async () => {
        for (const status of ["QUEUED", "DISCOVERING", "PLANNING", "GENERATING"]) {
            const pid = await projectWith({ mode: "generate" }, status);
            await expect(startAnalysis(p, pid, null, { fetchText: hanging })).rejects.toMatchObject({ status: 409, message: ANALYSIS_RUNNING });
        }
        // A job stored before modes existed is an exploration too.
        await expect(startAnalysis(p, await projectWith({}), null, { fetchText: hanging })).rejects.toMatchObject({ status: 409 });
    });

    it("starts when the only job never analyses, or has finished, or there is none", async () => {
        expect(await starts(await projectWith(null))).toBe(true);
        expect(await starts(await projectWith({ mode: "generate", requirementsOnly: true, planOnly: true }))).toBe(true);
        expect(await starts(await projectWith({ mode: "generate", fromPlan: "plan-1" }))).toBe(true);
        expect(await starts(await projectWith({ mode: "verify" }, "VALIDATING"))).toBe(true);
        expect(await starts(await projectWith({ mode: "generate" }, "COMPLETED"))).toBe(true);
    });
});
