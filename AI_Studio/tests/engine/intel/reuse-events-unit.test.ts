/**
 * The recorded facts of Knowledge & Caching Phase 3 (PHASE_3_DESIGN.md §2), browser-free:
 *   N1 knowledge_recorded: a job's saves of its model as one running tally (saveModel runs 2–3 times a job with the same crawl);
 *   N2 knowledge_stale's sentence: the stale rows by reason;
 *   N3 probeActions: the browser actions a reused page's results stand for (interactions + menus + dialogs + revealed + conditional +
 *      validation entries);
 *   N4 a runner exploration's task, when it ends, writes the job's response_cache_summary (lookups, hits, misses).
 * Expected values come from the design, not from a run of the code. The crawler side of N3 is in tests/engine/intel/knowledge-reuse-pipeline.test.ts.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { LanguageModel } from "ai";
import { MockLanguageModelV3 } from "ai/test";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { remoteLlmClient } from "../../../src/agent/remote-llm.js";
import { loadConfig } from "../../../src/config.js";
import { probeActions } from "../../../src/engine/discovery/crawler.js";
import type { PageProbes } from "../../../src/engine/memory/probe-reuse.js";
import { llmClientFromModel } from "../../../src/engine/llm/provider.js";
import { AnalysisSchema } from "../../../src/engine/understanding/app-model.js";
import { bootstrap, type Platform } from "../../../src/platform/bootstrap.js";
import { forgetExploreLlm, handleExploreLlm } from "../../../src/platform/explore/llm.js";
import type { ExploreTaskRef } from "../../../src/platform/explore/task.js";
import { staleLine } from "../../../src/platform/runs/job-runner.js";
import { DEFAULT_JOB_OPTIONS } from "../../../src/platform/repo.js";
import { RepoSink } from "../../../src/platform/runs/repo-sink.js";
import { noStale } from "../../../src/platform/knowledge/reuse-metrics.js";
import { model, ORIGIN, page } from "../../fixtures/knowledge-model.js";

let dir: string;
let platform: Platform;
/** An understanding answer as the model gives it (the runner's stored answers must read back with the understanding schema). */
const ANALYSIS = AnalysisSchema.parse({
    siteType: "content",
    purpose: "A few pages",
    features: ["Read pages"],
    pagePurposes: [{ path: "/a", type: "content", purpose: "Page a" }],
    journeys: [{ name: "Read page a", description: "Read page a", steps: ["Open page a"], priority: "high", pages: ["/a"], requiresAuth: false }],
    authenticationMechanisms: [],
});
const mock = new MockLanguageModelV3({
    provider: "scripted",
    modelId: "main-model",
    doGenerate: async () => ({
        content: [{ type: "text", text: JSON.stringify(ANALYSIS) }],
        finishReason: { unified: "stop", raw: "end_turn" },
        usage: { inputTokens: { total: 40, noCache: 40, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 4, text: 4, reasoning: 0 } },
        warnings: [],
    }),
});

beforeAll(() => {
    for (const k of ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GOOGLE_GENERATIVE_AI_API_KEY", "LLM_API_KEY"]) process.env[k] = "";
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "aitp-reuse-events-"));
    platform = bootstrap(
        loadConfig({ DATA_DIR: dir, SCHEDULER_ENABLED: "false", WORKER_EMBEDDED: "false", LLM_PROVIDER: "anthropic", LLM_API_KEY: "sk-test-not-real-0123456789", LLM_MODEL: "main-model", SECRET_KEY: "reuse-events-secret-0123456789" } as never),
    );
});
afterAll(() => {
    platform?.db.close();
    fs.rmSync(dir, { recursive: true, force: true });
});

let n = 0;
async function newJob(projectId?: string): Promise<{ projectId: string; appId: string; jobId: string }> {
    const pid = projectId ?? (platform.repo.createProject({ name: `re${++n}` }) as { id: string }).id;
    const appId = platform.repo.createApplication(pid, `${ORIGIN}/`, {});
    const job = await platform.repo.createJob(pid, appId, { ...DEFAULT_JOB_OPTIONS, startedBy: { kind: "open", id: null } });
    return { projectId: pid, appId, jobId: job.id };
}
type Ev = { kind: string; message: string; data: Record<string, unknown> | null };
const eventsOf = (jobId: string) => platform.repo.listEvents(jobId, 0, 10_000) as unknown as Ev[];

describe("N1 knowledge_recorded", () => {
    it("a job's repeated saves of one crawl count each page once: new, changed, confirmed and gone", async () => {
        // Three pages known from an earlier job; this crawl: one of them changed, one gone (404), one confirmed, and one new page.
        const first = await newJob();
        const sink0 = new RepoSink(platform.repo, platform.store, { id: first.jobId, projectId: first.projectId, applicationId: first.appId });
        await sink0.saveModel(model([page("/"), page("/cart"), page("/old")]));
        await sink0.writes.flush();

        const job = await newJob(first.projectId);
        const sink = new RepoSink(platform.repo, platform.store, { id: job.jobId, projectId: job.projectId, applicationId: job.appId });
        const crawl = model([page("/"), page("/cart", { headings: ["Your cart, renamed"] }), page("/old", { status: 404, type: "error" }), page("/new")]);
        for (let i = 0; i < 3; i++) await sink.saveModel(crawl);
        await sink.writes.flush();
        const recorded = eventsOf(job.jobId).filter((e) => e.kind === "knowledge_recorded");
        expect(recorded).toHaveLength(3);
        // Every save says the tally so far; the last one is the job's.
        expect(recorded.map((e) => e.data)).toEqual([
            { added: 1, validated: 1, changed: 1, gone: 1, signedIn: false },
            { added: 1, validated: 1, changed: 1, gone: 1, signedIn: false },
            { added: 1, validated: 1, changed: 1, gone: 1, signedIn: false },
        ]);
        expect(recorded.at(-1)!.message).toBe("Kept for the next exploration: 1 new page, 1 changed page, 1 page confirmed unchanged, 1 page that no longer opens.");
    });

    it("a signed-in crawl says so, and a model without pages records nothing", async () => {
        const job = await newJob();
        const sink = new RepoSink(platform.repo, platform.store, { id: job.jobId, projectId: job.projectId, applicationId: job.appId });
        await sink.saveModel(model([]));
        await sink.saveModel(model([page("/"), page("/a")], { authentication: { required: true, mechanisms: ["saved-session"], loggedIn: true } }));
        await sink.writes.flush();
        const recorded = eventsOf(job.jobId).filter((e) => e.kind === "knowledge_recorded");
        expect(recorded.map((e) => e.data)).toEqual([{ added: 2, validated: 0, changed: 0, gone: 0, signedIn: true }]);
    });
});

describe("N2 knowledge_stale sentence", () => {
    it("names each reason with its count and leaves out reasons with none", () => {
        expect(staleLine({ pages: 1, reasons: { ...noStale(), refresh: 1 }, paths: ["/d"] })).toBe("1 stored page is not taken as it was this run: 1 because a refresh was asked for.");
        expect(staleLine({ pages: 3, reasons: { ...noStale(), refresh: 1, notSeen: 2 }, paths: ["/a", "/b", "/c"] })).toBe(
            "3 stored pages are not taken as they were this run: 1 because a refresh was asked for, 2 because they were not seen for a while.",
        );
    });
});

describe("N3 probeActions", () => {
    it("counts interactions, menus, dialogs, revealed items, conditional fields and validation messages, and nothing else", () => {
        const probes: PageProbes = {
            revealed: ["a", "b"],
            revealedLinks: [{ text: "x", href: "https://x.example/x" }],
            interactions: [{ control: "More", method: "GET", path: "/api/more" }],
            dialogs: ["Help"],
            menus: [{ name: "Main", items: ["A", "B"] }],
            tables: [{ name: "t", columns: ["c"], rows: 1 }] as unknown as PageProbes["tables"],
            conditional: [[{ when: "Business", shows: ["Company"] }, { when: "Other", shows: ["Why"] }], null],
            validation: [[{ check: "email", message: "Enter an e-mail" } as never, null], [null]],
        };
        // 1 interaction + 1 menu + 1 dialog + 2 revealed + 2 conditional + 1 validation; links and tables are not actions.
        expect(probeActions(probes)).toBe(8);
        expect(probeActions({ revealed: [], revealedLinks: [], interactions: [], dialogs: [], menus: [], tables: [], conditional: [], validation: [] })).toBe(0);
    });
});

describe("N4 a runner exploration's response cache summary", () => {
    const task = async (): Promise<ExploreTaskRef> => {
        const j = await newJob(shared);
        shared = j.projectId;
        return { taskId: `t${++n}`, attempt: 1, jobId: j.jobId, projectId: j.projectId, agentId: "a1" };
    };
    let shared: string | undefined;
    const ask = async (t: ExploreTaskRef) => {
        const deps = { repo: platform.repo, config: platform.config, makeLlm: () => llmClientFromModel(mock as unknown as LanguageModel, "main-model") };
        const llm = remoteLlmClient({ post: async (_route, body) => JSON.parse(JSON.stringify(await handleExploreLlm(deps, t, JSON.parse(JSON.stringify(body))))), modelName: "main-model" });
        return llm.object({ system: "You read pages.", prompt: "Describe page /a", schema: AnalysisSchema, purpose: "analysis", cacheAs: "understanding" });
    };

    it("the task's end writes lookups, hits and misses to the job, as a job run on the platform does", async () => {
        const t1 = await task();
        expect(await ask(t1)).toEqual(ANALYSIS);
        await forgetExploreLlm(t1.taskId);
        expect(eventsOf(t1.jobId).filter((e) => e.kind === "response_cache_summary").map((e) => e.data)).toEqual([{ lookups: 1, hits: 0, misses: 1, kept: 1, notKept: { masking: 0, salvaged: 0, fallback: 0, tooBig: 0, unreadable: 0 } }]);
        // A second exploration of the project asks the same question: answered from the kept answer.
        const t2 = await task();
        expect(await ask(t2)).toEqual(ANALYSIS);
        await forgetExploreLlm(t2.taskId);
        expect(eventsOf(t2.jobId).filter((e) => e.kind === "response_cache_summary").map((e) => e.data)).toEqual([{ lookups: 1, hits: 1, misses: 0, kept: 0, notKept: { masking: 0, salvaged: 0, fallback: 0, tooBig: 0, unreadable: 0 } }]);
    });

    it("a task that asked nothing cacheable writes no summary", async () => {
        const t = await task();
        const deps = { repo: platform.repo, config: platform.config, makeLlm: () => llmClientFromModel(mock as unknown as LanguageModel, "main-model") };
        const llm = remoteLlmClient({ post: async (_route, body) => JSON.parse(JSON.stringify(await handleExploreLlm(deps, t, JSON.parse(JSON.stringify(body))))), modelName: "main-model" });
        await llm.object({ system: "plan", prompt: "p", schema: AnalysisSchema, purpose: "planning" });
        await forgetExploreLlm(t.taskId);
        expect(eventsOf(t.jobId).some((e) => e.kind === "response_cache_summary")).toBe(false);
    });
});
