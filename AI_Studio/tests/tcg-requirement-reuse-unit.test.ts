/**
 * Test Case Generation reuses the cases of unchanged requirements (knowledge-cache Phase 2, design §5): a requirements-only run, then one
 * requirement edited, then a run: the scripted model sees only that requirement; the others' cases come back from the earlier run's own
 * events with `reusedFrom`. A changed AI, "Explore everything again" (no reuse), "Forget what we learned" and another agent's run all
 * mean no reuse. Scripted model, a fresh platform on a temporary folder, no browser.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import type { EngineEvent } from "../src/engine/context.js";
import type { LlmClient } from "../src/engine/llm/provider.js";
import { bootstrap, type Platform } from "../src/platform/bootstrap.js";
import { writeCasesFromRequirements, type CaseReuse } from "../src/platform/case-agent.js";
import { forgetCaseOutcome, readCaseRun } from "../src/platform/case-outcome.js";
import { RequirementStore } from "../src/platform/requirement-store.js";

let p: Platform;
let dir = "";
let appId = "";
const at = "2026-11-28T09:00:00.000Z";
const AI = { source: "configuration", provider: "anthropic", model: "claude-x", fast: null, base: null };

beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "aitp-tcg-reuse-"));
    p = bootstrap(loadConfig({ DATA_DIR: dir, SCHEDULER_ENABLED: "false", WORKER_EMBEDDED: "false", SECRET_KEY: "tcg-requirement-reuse-secret-0123456789abcdef" } as never));
});
afterAll(() => {
    p.db.close();
    fs.rmSync(dir, { recursive: true, force: true });
});

/** The scripted model: per requirement in the prompt, two cases. Records which requirements each call was asked about. */
function scripted(): LlmClient & { asked: string[][] } {
    const asked: string[][] = [];
    return {
        modelName: "scripted",
        asked,
        object: (async ({ prompt }: { prompt: string }) => {
            const refs = [...prompt.matchAll(/^Reference: (\S+)$/gm)].map((m) => m[1]!);
            asked.push(refs);
            return { cases: refs.flatMap((ref) => [1, 2].map((i) => ({ requirement: ref, title: `Verify ${ref} case ${i} (${prompt.includes("v2") && ref === "REQ-2" ? "new" : "old"})`, priority: "high", type: "manual", steps: [{ action: "Open it", expected: "It opens" }] }))) };
        }) as LlmClient["object"],
    } as unknown as LlmClient & { asked: string[][] };
}

async function newProject(n: number): Promise<{ pid: string; reqs: RequirementStore }> {
    const pid = `tcg-${n}`;
    const owner = p.db.get<{ id: string }>("SELECT id FROM users LIMIT 1")!.id;
    p.db.run("INSERT INTO projects (id, owner_id, name, created_at, updated_at) VALUES (?,?,?,?,?)", pid, owner, pid, at, at);
    appId = p.repo.createApplication(pid, "https://shop.test", {});
    const reqs = new RequirementStore(p.sql);
    for (let i = 1; i <= 7; i++) await reqs.create(pid, { ref: `REQ-${i}`, title: `Requirement ${i}`, description: `It must do thing ${i}.` }, "typed");
    return { pid, reqs };
}

/** One requirements-only run as the job runner makes it: its events stored on its job, then finished. */
async function run(pid: string, llm: LlmClient, reuse: CaseReuse | undefined, options: Record<string, unknown> = { requirementsOnly: true, planOnly: true, agentId: "test-generation" }) {
    const job = await p.repo.createJob(pid, appId, options as never);
    p.repo.setJobStatus(job.id, "PLANNING");
    const events: EngineEvent[] = [];
    const n = await writeCasesFromRequirements(p.repo, pid, llm, (e) => (events.push(e), p.repo.addEvent(job.id, e)), new AbortController().signal, reuse);
    p.repo.setJobStatus(job.id, "COMPLETED");
    const planned = p.db.all<{ data_json: string }>("SELECT data_json FROM agent_events WHERE job_id = ? AND kind = 'scenario_planned' ORDER BY id", job.id).map((r) => JSON.parse(r.data_json) as Record<string, unknown>);
    return { jobId: job.id, n, planned, summary: events.find((e) => e.kind === "cases_reused")?.data };
}

describe("TCG reuse of cases for unchanged requirements", () => {
    it("run, edit one of seven, run: only the edited one is sent to the model; the rest come back from the earlier run", async () => {
        const { pid, reqs } = await newProject(1);
        const reuse = { store: p.store, ai: AI };
        const first = scripted();
        const a = await run(pid, first, reuse);
        expect(first.asked).toEqual([["REQ-1", "REQ-2", "REQ-3", "REQ-4", "REQ-5"], ["REQ-6", "REQ-7"]]);
        expect(a.n).toBe(14);
        expect(a.planned.every((d) => typeof d.requirementFp === "string" && !("reusedFrom" in d))).toBe(true);
        expect(a.summary).toEqual({ reused: 0, generated: 7 });

        const r2 = (await reqs.list(pid)).find((r) => r.ref === "REQ-2")!;
        await reqs.update(pid, r2.id, { description: "It must do thing 2, v2." });
        const second = scripted();
        const b = await run(pid, second, reuse);
        expect(second.asked).toEqual([["REQ-2"]]);
        expect(b.n).toBe(14);
        expect(b.summary).toEqual({ reused: 6, generated: 1 });
        const reused = b.planned.filter((d) => d.reusedFrom);
        expect(reused).toHaveLength(12);
        expect(new Set(reused.map((d) => d.reusedFrom))).toEqual(new Set([a.jobId]));
        expect(reused.map((d) => d.requirement)).not.toContain("REQ-2");
        // The reused cases are the earlier run's own, and the outcome reads them like any run's (case-outcome.ts unchanged).
        expect(reused.map((d) => d.title)).toEqual(a.planned.filter((d) => d.requirement !== "REQ-2").map((d) => d.title));
        expect(b.planned.filter((d) => d.requirement === "REQ-2").map((d) => d.title)).toEqual(["Verify REQ-2 case 1 (new)", "Verify REQ-2 case 2 (new)"]);
        expect(new Set(b.planned.map((d) => d.scenarioId)).size).toBe(14);
        const part = await readCaseRun(p, p.repo.getJob(b.jobId)!);
        expect(part.cases).toHaveLength(14);

        // Run again with nothing changed: no model call at all, and the cases of the run before (itself partly reused) come back.
        const third = scripted();
        const c = await run(pid, third, reuse);
        expect(third.asked).toEqual([]);
        expect(c.summary).toEqual({ reused: 7, generated: 0 });
        expect(c.planned.map((d) => d.title)).toEqual(b.planned.map((d) => d.title).sort((x, y) => Number(/REQ-(\d)/.exec(String(x))![1]) - Number(/REQ-(\d)/.exec(String(y))![1])));
    });

    it("a requirement made inactive is not written again, and a new one is generated alone", async () => {
        const { pid, reqs } = await newProject(2);
        const reuse = { store: p.store, ai: AI };
        await run(pid, scripted(), reuse);
        const r3 = (await reqs.list(pid)).find((r) => r.ref === "REQ-3")!;
        await reqs.update(pid, r3.id, { status: "retired" });
        await reqs.create(pid, { ref: "REQ-8", title: "Requirement 8", description: "New." }, "typed");
        const llm = scripted();
        const b = await run(pid, llm, reuse);
        expect(llm.asked).toEqual([["REQ-8"]]);
        expect(b.planned.map((d) => d.requirement)).not.toContain("REQ-3");
    });

    it("another AI, no reuse (Explore everything again), Forget what we learned, or only another agent's run: everything is written", async () => {
        const { pid } = await newProject(3);
        await run(pid, scripted(), { store: p.store, ai: AI });

        const otherModel = scripted();
        await run(pid, otherModel, { store: p.store, ai: { ...AI, model: "claude-y" } });
        expect(otherModel.asked.flat()).toHaveLength(7);

        const full = scripted();
        const f = await run(pid, full, undefined);
        expect(full.asked.flat()).toHaveLength(7);
        expect(f.summary).toBeUndefined();

        // The run with no reuse is now the latest such run, and its events carry no fingerprint: nothing to reuse from it.
        const after = scripted();
        await run(pid, after, { store: p.store, ai: AI });
        expect(after.asked.flat()).toHaveLength(7);

        await forgetCaseOutcome(p, pid, new Date(Date.now() + 1000).toISOString());
        const forgotten = scripted();
        await run(pid, forgotten, { store: p.store, ai: AI });
        expect(forgotten.asked.flat()).toHaveLength(7);
    });

    it("never reads another agent's run, even one with matching events", async () => {
        const { pid } = await newProject(4);
        const reuse = { store: p.store, ai: AI };
        // An exploration (not requirements-only) that carried the same events: not this agent's kind of run, so never a source.
        await run(pid, scripted(), reuse, { planOnly: true, agentId: "accessibility" });
        const llm = scripted();
        await run(pid, llm, reuse);
        expect(llm.asked.flat()).toHaveLength(7);
    });
});
