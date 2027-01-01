/**
 * The merged test cases of a Test Case Generation project are kept between requests (src/platform/cases/outcome.ts mergedOf): a page
 * that asks every few seconds does not merge and compare thousands of cases again. Kept, but never old: everything that can change the
 * answer is changed here in turn. A platform on a temporary folder, no AI, no browser.
 *
 *   npx vitest run -c vitest.fast.config.ts tests/platform/cases/case-outcome-kept-unit.test.ts
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../../../src/config.js";
import { wordsOfCase } from "../../../src/engine/manual/case-similarity.js";
import { bootstrap, type Platform } from "../../../src/platform/bootstrap.js";
import { forgetCaseOutcome, mergedOf } from "../../../src/platform/cases/outcome.js";
import { RequirementStore } from "../../../src/platform/cases/requirement-store.js";

// Every merge splits every case into words, so a merge that was not done again calls this 0 times.
vi.mock("../../../src/engine/manual/case-similarity.js", async (original) => {
    const real = await original<typeof import("../../../src/engine/manual/case-similarity.js")>();
    return { ...real, wordsOfCase: vi.fn(real.wordsOfCase) };
});
const merges = vi.mocked(wordsOfCase);

let p: Platform;
let dir = "";
let n = 0;
beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "aitp-case-kept-"));
    p = bootstrap(loadConfig({ DATA_DIR: dir, SCHEDULER_ENABLED: "false", WORKER_EMBEDDED: "false", SECRET_KEY: "case-outcome-kept-secret-0123456789abcdef" } as never));
});
afterAll(() => {
    p.db.close();
    fs.rmSync(dir, { recursive: true, force: true });
});
beforeEach(() => void merges.mockClear());

interface Case {
    title: string;
    steps?: string[];
    requirement?: string;
    area?: string;
}
function project() {
    const pid = `kept-${++n}`;
    const at = "2026-12-01T09:00:00.000Z";
    p.db.run("INSERT INTO projects (id, owner_id, name, created_at, updated_at) VALUES (?,?,?,?,?)", pid, p.db.get<{ id: string }>("SELECT id FROM users LIMIT 1")!.id, pid, at, at);
    const appId = p.repo.createApplication(pid, "https://shop.test", {});
    return {
        pid,
        reqs: new RequirementStore(p.sql),
        async start(...cases: Case[]) {
            const { id } = await p.repo.createJob(pid, appId, { planOnly: true, agentId: "test-generation" } as never);
            p.repo.setJobStatus(id, "PLANNING");
            for (const c of cases) write(id, c);
            return id;
        },
        titles: async () => (await mergedOf(p, pid)).cases.map((c) => c.title),
    };
}
const write = (job: string, { steps = ["Press the button"], ...c }: Case) =>
    p.repo.addEvent(job, { stage: "planning", kind: "scenario_planned", message: `S-1 [Shop/high] ${c.title}`, data: { ...c, steps: steps.map((action) => ({ action, expected: "It works" })) } });
const visit = (job: string, at: string) => p.repo.addEvent(job, { stage: "discovery", kind: "page_visited", message: `Visited ${at}`, data: { url: `https://shop.test${at}` } });

describe("the merged test cases are kept", () => {
    it("asking again, also after the run found one more page, merges nothing again", async () => {
        const { pid, start } = project();
        const job = await start({ title: "Sign in" }, { title: "Sign out" });
        visit(job, "/");
        const first = await mergedOf(p, pid);
        expect(merges).toHaveBeenCalled();
        merges.mockClear();
        expect(await mergedOf(p, pid)).toEqual(first);
        visit(job, "/cart");
        expect((await mergedOf(p, pid)).pages.map((x) => x.path)).toEqual(["/", "/cart"]);
        expect(merges).not.toHaveBeenCalled();
    });

    it("what a caller does to its answer never reaches the next one", async () => {
        const { pid, start } = project();
        const job = await start({ title: "The cart lists a product", steps: ["Add a mug"] }, { title: "The cart lists a product twice", steps: ["Add a mug"] });
        p.repo.setJobStatus(job, "COMPLETED");
        const mine = await mergedOf(p, pid);
        const before = structuredClone(mine);
        expect(mine.cases[0]!.maybeSame).toEqual(["TC-002"]);
        const c = mine.cases[0]!;
        c.title = "Changed";
        c.steps[0]!.action = "Changed";
        c.steps.push({ action: "Changed", expected: "" });
        c.maybeSame!.push("TC-999");
        mine.cases.reverse().pop();
        mine.runs[0]!.addedCases = 99;
        mine.byRun.get(job)!.cases.length = 0;
        mine.written.clear();
        expect(await mergedOf(p, pid)).toEqual(before);
    });

    it("a going run's next case, the same case written again with other steps, another run and a run's removal each show at once", async () => {
        const { pid, start, titles } = project();
        const one = await start({ title: "Sign in" });
        expect(await titles()).toEqual(["Sign in"]);
        write(one, { title: "Sign out" });
        expect(await titles()).toEqual(["Sign in", "Sign out"]);
        p.repo.setJobStatus(one, "COMPLETED");
        const two = await start({ title: "Sign in", steps: ["Use a passkey"] });
        const merged = await mergedOf(p, pid);
        expect(merged.cases[0]!.steps.map((s) => s.action)).toEqual(["Use a passkey"]);
        expect(merged.runs.map((r) => [r.jobId, r.status])).toEqual([[two, "running"], [one, "completed"]]);
        p.db.run("DELETE FROM generation_jobs WHERE id = ?", two);
        expect((await mergedOf(p, pid)).cases[0]!.steps.map((s) => s.action)).toEqual(["Press the button"]);
    });

    it("a run that completes takes its requirement's older cases away, one that is stopped does not", async () => {
        const { start, titles, reqs, pid } = project();
        await reqs.create(pid, { ref: "REQ-1", title: "Names" }, "typed");
        const of = (title: string, step: string) => ({ title, steps: [step], requirement: "REQ-1", area: "REQ-1 Names" });
        p.repo.setJobStatus(await start(of("Three letters are accepted", "Type abc")), "COMPLETED");
        const stopped = await start(of("An empty name is refused", "Clear the field"));
        const both = ["Three letters are accepted", "An empty name is refused"];
        expect(await titles()).toEqual(both);
        p.repo.setJobStatus(stopped, "FAILED", "Cancelled");
        expect(await titles()).toEqual(both);
        const last = await start(of("Forty letters are cut", "Paste a long text"));
        expect(await titles()).toEqual([...both, "Forty letters are cut"]);
        p.repo.setJobStatus(last, "COMPLETED");
        expect(await titles()).toEqual(["Forty letters are cut"]);
    });

    it("a requirement that is added, renamed, retired or made active again shows at once", async () => {
        const { pid, start, titles, reqs } = project();
        await reqs.create(pid, { ref: "REQ-1", title: "Sign in" }, "typed");
        p.repo.setJobStatus(await start({ title: "Sign in", requirement: "REQ-1" }, { title: "Open the shop" }), "COMPLETED");
        expect(await titles()).toEqual(["Sign in", "Open the shop"]);
        const added = await reqs.create(pid, { ref: "REQ-2", title: "Pay" }, "typed");
        expect((await mergedOf(p, pid)).uncovered).toEqual([{ ref: "REQ-2", title: "Pay" }]);
        await reqs.update(pid, added.id, { title: "Pay by card" });
        expect((await mergedOf(p, pid)).uncovered).toEqual([{ ref: "REQ-2", title: "Pay by card" }]);
        const one = (await reqs.list(pid)).find((r) => r.ref === "REQ-1")!;
        await reqs.update(pid, one.id, { status: "retired" });
        expect(await titles()).toEqual(["Open the shop"]);
        await reqs.update(pid, one.id, { status: "active" });
        expect(await titles()).toEqual(["Sign in", "Open the shop"]);
    });

    it("Forget what we learned empties it, and another project never sees it", async () => {
        const a = project();
        const b = project();
        p.repo.setJobStatus(await a.start({ title: "Sign in" }), "COMPLETED");
        expect([await a.titles(), await b.titles()]).toEqual([["Sign in"], []]);
        await forgetCaseOutcome(p, a.pid, new Date(Date.now() + 1000).toISOString());
        expect(await a.titles()).toEqual([]);
    });

    it("keeps the last 20 projects only", async () => {
        const first = project();
        p.repo.setJobStatus(await first.start({ title: "Sign in" }), "COMPLETED");
        await first.titles();
        for (let i = 0; i < 20; i++) await project().titles();
        merges.mockClear();
        expect(await first.titles()).toEqual(["Sign in"]);
        expect(merges).toHaveBeenCalled();
    });
});
