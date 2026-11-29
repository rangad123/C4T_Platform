/**
 * No AI answer crosses projects, AIs or identities it must not (PHASE_2_DESIGN.md §2.3, with the owner's Q1 decision of 2026-11-28: keys of
 * one project on the same provider, model and endpoint share answers):
 *  - people A and B with their own keys K1 and K2 on the same provider, model and endpoint in project P: B gets A's answer;
 *  - a different endpoint, model or provider, or another project with the same key, misses;
 *  - a row made with the server's own key is never given to work on a key configuration, and the other way round;
 *  - an answer holding A's run password or an e-mail address is not kept;
 *  - a runner question in project P2 cannot read P's row;
 *  - no column of any stored row holds a planted key, password or e-mail.
 * Also: a job's fallback answer through the usage meter, and the requirements reading of a person's route (G4). Scripted models only.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { LanguageModel } from "ai";
import { MockLanguageModelV3 } from "ai/test";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { loadConfig } from "../src/config.js";
import type { ExplorePost } from "../src/agent/explore-transport.js";
import { remoteLlmClient } from "../src/agent/remote-llm.js";
import { LlmCallError } from "../src/engine/llm/errors.js";
import { llmClientFromModel, type LlmClient } from "../src/engine/llm/provider.js";
import { answeredSlot, ResilientModel, type ModelV3 } from "../src/engine/llm/resilience.js";
import { forgetExploreLlm, handleExploreLlm } from "../src/platform/explore-llm.js";
import { JobMeter } from "../src/engine/llm/metered.js";
import type { WorkAi } from "../src/platform/ai-config.js";
import { bootstrap, type Platform } from "../src/platform/bootstrap.js";
import { jobLlm } from "../src/platform/job-runner.js";
import { aiIdentityOf, JobResponseCache, personResponseCache, ResponseCacheStore } from "../src/platform/llm-response-cache.js";
import { runnerCall } from "../src/platform/llm-response-cache-runner.js";
import { candidatesWithAi } from "../src/platform/requirement-store.js";
import { DEFAULT_JOB_OPTIONS, type JobRow } from "../src/platform/repo.js";
import { usageStoreFor } from "../src/platform/usage-store.js";

const PLANTED_KEY = "sk-ant-planted-key-7f3a9c0b1d2e";
const PASSWORD = "Planted-Pass-5521";
const EMAIL = "planted.person@shop.example";

const Answer = z.object({ pages: z.array(z.object({ path: z.string(), purpose: z.string() })) });
const ask = (prompt = "Pages: /cart") => ({ system: "You read pages.", prompt, schema: Answer, purpose: "analysis" as const, cacheAs: "understanding" as const });

let calls = 0;
let next: () => unknown = () => ({ pages: [{ path: "/cart", purpose: "Shows the basket" }] });
let answeredBy: string | undefined;
function scripted(name = "main-model"): LlmClient {
    return {
        modelName: name,
        model: undefined as never,
        usage: { inputTokens: 0, outputTokens: 0 },
        text: async () => "",
        object: (async () => {
            calls++;
            const slot = answeredSlot.getStore();
            if (slot && answeredBy) slot.model = answeredBy;
            return next();
        }) as LlmClient["object"],
    };
}

let dir: string;
let platform: Platform;
let n = 0;
const project = () => (platform.repo.createProject({ name: `leak${++n}` }) as { id: string }).id;
const key = (id: string, o: Record<string, unknown> = {}): WorkAi =>
    ({ source: "configuration", billing: { owner: "personal" }, key: PLANTED_KEY, configuration: { id, provider: "anthropic", model: "claude-x", fastModel: null, baseUrl: null, updatedAt: "2026-11-01T00:00:00Z", ...o } }) as never;
const serverAi = { source: "server" as const, billing: { owner: "crowd4test" } } as never as WorkAi;

function cacheOf(projectId: string, ai: WorkAi, secrets: string[] = [], modelName = "claude-x") {
    const { identity, answerers } = aiIdentityOf(platform.config, ai, modelName, true);
    return new JobResponseCache({ store: new ResponseCacheStore(platform.db.sql), projectId, jobId: `j${++n}`, ai: identity, answerers, secrets, modelName });
}
const ask1 = (projectId: string, ai: WorkAi, prompt?: string, secrets?: string[], modelName?: string) => cacheOf(projectId, ai, secrets, modelName).wrap(scripted(modelName)).object(ask(prompt));

beforeAll(() => {
    for (const k of ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GOOGLE_GENERATIVE_AI_API_KEY", "LLM_API_KEY", "LLM_RESPONSE_CACHE"]) process.env[k] = "";
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "aitp-cache-leak-"));
    platform = bootstrap(loadConfig({ DATA_DIR: dir, SCHEDULER_ENABLED: "false", WORKER_EMBEDDED: "false", LLM_PROVIDER: "anthropic", LLM_API_KEY: "sk-test-not-real-0123456789", LLM_MODEL: "claude-x", SECRET_KEY: "response-cache-leak-secret-0123456789" } as never));
});
afterAll(() => {
    platform.db.close();
    fs.rmSync(dir, { recursive: true, force: true });
});

describe("across people, keys and projects", () => {
    it("K1 and K2 on the same provider, model and endpoint in one project share; another endpoint, model, provider or project misses", async () => {
        const p = project();
        calls = 0;
        await ask1(p, key("K1"));
        await ask1(p, key("K2", { updatedAt: "2026-11-27T00:00:00Z" }));
        expect(calls).toBe(1);
        await ask1(p, key("K3", { baseUrl: "https://own-gateway.example/v1" }));
        await ask1(p, key("K4", { model: "claude-y" }), undefined, [], "claude-y");
        await ask1(p, key("K5", { provider: "openai" }));
        expect(calls).toBe(4);
        // Project P2 with the very same key misses.
        await ask1(project(), key("K1"));
        expect(calls).toBe(5);
    });

    it("keys share only on the provider's own endpoint: two keys on one custom base URL miss, the same key there hits (owner item 7)", async () => {
        const p = project();
        const gateway = { baseUrl: "https://own-gateway.example/v1" };
        calls = 0;
        await ask1(p, key("G1", gateway));
        await ask1(p, key("G2", gateway));
        expect(calls).toBe(2);
        await ask1(p, key("G1", gateway));
        expect(calls).toBe(2);
        // The same key changed (it may point at another model now) asks again.
        await ask1(p, key("G1", { ...gateway, updatedAt: "2026-11-28T00:00:00Z" }));
        expect(calls).toBe(3);
        // First-party Anthropic, written out or left empty, is one endpoint: two keys share it.
        await ask1(p, key("A1", { baseUrl: "https://api.anthropic.com/v1/" }));
        await ask1(p, key("A2"));
        expect(calls).toBe(4);
    });

    it("a server-key row is never given to work on a key configuration, nor the other way round", async () => {
        const p = project();
        calls = 0;
        await ask1(p, serverAi, "server first");
        await ask1(p, key("K1"), "server first");
        expect(calls).toBe(2);
        await ask1(p, key("K1"), "key first");
        await ask1(p, serverAi, "key first");
        expect(calls).toBe(4);
    });

    it("an answer holding the run's password or an e-mail address is not kept", async () => {
        const p = project();
        next = () => ({ pages: [{ path: "/login", purpose: `Signs in with ${PASSWORD}` }] });
        await ask1(p, key("K1"), "password", [PASSWORD]);
        next = () => ({ pages: [{ path: "/contact", purpose: `Write to ${EMAIL}` }] });
        await ask1(p, key("K1"), "email");
        next = () => ({ pages: [{ path: "/cart", purpose: "Shows the basket" }] });
        expect(await cacheOf(p, key("K1")).lookup("x")).toBeUndefined();
        expect(platform.db.all("SELECT * FROM llm_response_cache WHERE project_id = ?", p)).toEqual([]);
    });

    it("a runner question in another project cannot read this project's row", async () => {
        const p = project();
        const q = project();
        const options = { prompt: [{ role: "user", content: [{ type: "text", text: "Candidate requirements: [R-1] empty the basket" }] }], responseFormat: { type: "json" } };
        const text = JSON.stringify({ requirements: [{ id: "R-1", text: "A shopper can empty the basket", kind: "functional" }] });
        let generated = 0;
        const generate = async () => (generated++, { content: [{ type: "text", text }], finishReason: { unified: "stop" }, usage: { inputTokens: { total: 9 }, outputTokens: { total: 3 } } });
        await runnerCall(cacheOf(p, key("K1")), "requirements", "planning", options, generate);
        expect((await runnerCall(cacheOf(p, key("K2")), "requirements", "planning", options, generate)).hit).toBe(true);
        expect((await runnerCall(cacheOf(q, key("K1")), "requirements", "planning", options, generate)).hit).toBe(false);
        expect(generated).toBe(2);
    });

    it("no column of any stored row holds a planted key, password or e-mail address", async () => {
        const rows = platform.db.all<Record<string, unknown>>("SELECT * FROM llm_response_cache");
        expect(rows.length).toBeGreaterThan(3);
        const all = JSON.stringify(rows);
        for (const s of [PLANTED_KEY, PASSWORD, EMAIL, "K1", "K2"]) expect(all).not.toContain(s);
    });
});

describe("a job and a person's route", () => {
    async function job(): Promise<JobRow> {
        const pid = project();
        const app = platform.repo.createApplication(pid, "http://shop.test", { ...DEFAULT_JOB_OPTIONS });
        return platform.repo.createJob(pid, app, { ...DEFAULT_JOB_OPTIONS, startedBy: { kind: "open", id: null } });
    }

    it("a job's answer from a fallback model is not kept, and its usage is still filed under the model that answered", async () => {
        const j = await job();
        calls = 0;
        answeredBy = "backup-model";
        try {
            const { llm, meter } = await jobLlm({ repo: platform.repo, config: { ...platform.config, LLM_FALLBACK_MODELS: "anthropic:backup-model" }, makeLlm: () => scripted("claude-x") }, j, () => undefined);
            await llm.object(ask());
            await llm.object(ask());
            meter?.finish();
            expect(calls).toBe(2);
            expect(platform.db.all("SELECT * FROM llm_response_cache WHERE project_id = ?", j.projectId)).toEqual([]);
            expect(usageStoreFor(platform.db, platform.config).jobRows(j.id).map((r) => r.model)).toContain("backup-model");
        } finally {
            answeredBy = undefined;
        }
    });

    it("reading requirements with AI through a person's route asks once for the same text, and the saved call is counted", async () => {
        const pid = project();
        const reqs = { requirements: [{ id: "R-1", text: "A shopper can empty the basket", kind: "functional" }] };
        next = () => reqs;
        calls = 0;
        const usage = usageStoreFor(platform.db, platform.config);
        const read = async (purposeId: string) => {
            const llm = scripted("claude-x");
            const meter = new JobMeter({ backend: usage, jobId: purposeId, projectId: pid, billing: { owner: "personal" } as never });
            const cache = personResponseCache(platform, { projectId: pid, ai: key("K1"), llm, purposeId });
            expect(cache).not.toBeNull();
            const r = await candidatesWithAi({ config: platform.config, llm: cache!.wrap(llm, (c) => meter.wrap(c)) }, "R-1 A shopper can empty the basket.\nR-2 A shopper can pay.");
            meter.finish();
            return r;
        };
        const a = await read("requirements-a");
        const b = await read("requirements-b");
        expect(b.candidates).toEqual(a.candidates);
        expect(calls).toBe(1);
        expect(usage.jobRows("requirements-b").reduce((s, r) => s + (r.cachedCalls ?? 0), 0)).toBe(1);
        expect(usage.jobRows("requirements-b").reduce((s, r) => s + r.calls, 0)).toBe(0);
        next = () => ({ pages: [{ path: "/cart", purpose: "Shows the basket" }] });
        // A blocked person gets no cache at all.
        expect(personResponseCache(platform, { projectId: pid, ai: { source: "blocked", blocked: "No key" } as never, llm: scripted(), purposeId: "x" })).toBeNull();
    });

    it("a runner's call that a fallback model answered is not kept", async () => {
        const j = await job();
        const text = JSON.stringify({ requirements: [{ id: "R-1", text: "A shopper can empty the basket", kind: "functional" }] });
        let backupCalls = 0;
        const down = new MockLanguageModelV3({ doGenerate: async () => { throw new LlmCallError({ cls: "server" }, { modelName: "claude-x" }); } });
        const backup = new MockLanguageModelV3({ doGenerate: async () => (backupCalls++, { content: [{ type: "text", text }], finishReason: { unified: "stop", raw: "stop" }, usage: { inputTokens: { total: 9, noCache: 9, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 3, text: 3, reasoning: 0 } }, warnings: [] }) });
        const chain = () => new ResilientModel([
            { name: "claude-x", provider: "anthropic", breakerKey: "leak-down", model: down as unknown as ModelV3 },
            { name: "backup-model", provider: "anthropic", breakerKey: "leak-backup", model: backup as unknown as ModelV3 },
        ], { policy: { attempts: 1, baseDelayMs: 1, maxDelayMs: 2, attemptTimeoutMs: 2000, deadlineMs: 10_000, breakerFailures: 100, breakerCooldownMs: 60_000 } });
        const deps = { repo: platform.repo, config: platform.config, makeLlm: () => llmClientFromModel(chain() as unknown as LanguageModel, "claude-x") };
        const ask2 = { system: "You normalise requirements.", prompt: "Candidate requirements: [R-1] empty the basket", schema: z.object({ requirements: z.array(z.object({ id: z.string(), text: z.string(), kind: z.string() })) }), purpose: "planning" as const, cacheAs: "requirements" as const };
        for (const taskId of ["leak-rt1", "leak-rt2"]) {
            const post: ExplorePost = async (_route, body) => JSON.parse(JSON.stringify(await handleExploreLlm(deps, { taskId, attempt: 1, jobId: j.id, projectId: j.projectId, agentId: "a1" }, JSON.parse(JSON.stringify(body)))));
            await remoteLlmClient({ post, modelName: "claude-x" }).object(ask2);
            await forgetExploreLlm(taskId);
        }
        expect(backupCalls).toBe(2);
        expect(platform.db.all("SELECT * FROM llm_response_cache WHERE project_id = ?", j.projectId)).toEqual([]);
    });
});
