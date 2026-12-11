/**
 * Provider prompt caching per provider (knowledge-cache PHASE_2_DESIGN §3), over the real SDKs and a local fake provider (no real AI):
 *   - OpenAI direct gets `prompt_cache_key`: a hash of project + call family, the same for one family of one project, different across
 *     projects, with no project id or secret in it; the off switch drops it;
 *   - an OpenAI-compatible endpoint, Google and Anthropic get no such field; Anthropic's markers are as before;
 *   - each provider's cache reads (and writes, where it reports them) land in the usage row of the model that answered;
 *   - the TCG batch prompt and the split analysis parts send their stable start as the marked prefix block, the rest after it.
 */
import { MockLanguageModelV3 } from "ai/test";
import os from "node:os";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { loadConfig, type Config } from "../../../src/config.js";
import type { EngineContext } from "../../../src/engine/context.js";
import { generateCasesForBatch, casesPrompt } from "../../../src/engine/manual/generate.js";
import { JobMeter, type MeterBackend } from "../../../src/engine/llm/metered.js";
import { cachePlan, promptCacheKeyOf, setPromptCacheSource } from "../../../src/engine/llm/prompt-cache.js";
import { createLlmClient, llmClientFromModel, type LlmProviderId } from "../../../src/engine/llm/provider.js";
import { resetBreakers, ResilientModel, type ModelV3 } from "../../../src/engine/llm/resilience.js";
import { analyzeApplication } from "../../../src/engine/understanding/analyzer.js";
import type { AppModel, PageModel } from "../../../src/engine/understanding/app-model.js";
import { startFakeProvider, type FakeProvider } from "../../fixtures/fake-llm-provider.js";

const fast = { baseDelayMs: 5, maxDelayMs: 20, attemptTimeoutMs: 5000, deadlineMs: 20_000 };
const cfg = (env: Record<string, string>): Config => loadConfig({ DATA_DIR: os.tmpdir(), LLM_API_KEY: "fake-key", ...env });
const Answer = z.object({ answer: z.string() });
const SYSTEM = "You are a careful QA engineer.";

let fake: FakeProvider;
const base = (p: LlmProviderId) => (p === "anthropic" ? `${fake.url}/anthropic/v1` : p === "google" ? `${fake.url}/google/v1beta` : `${fake.url}/openai/v1`);

function metered(c: Config, projectId: string) {
    const rows: Array<Parameters<MeterBackend["addUsage"]>[0]> = [];
    const backend: MeterBackend = { addUsage: (d) => void rows.push(d), totalsFor: () => ({ job: 0, project: 0, month: 0 }), capsFor: () => ({ caps: {}, warnPercent: 80 }), recordStop: () => {} };
    const llm = new JobMeter({ backend, jobId: "j1", projectId }).wrap(createLlmClient(c, { fallbacks: [], baseURLFor: base, resilience: { policy: fast } }));
    return { llm, rows };
}

const openaiAnswer = (usage: Record<string, unknown> = { input_tokens: 2000, output_tokens: 5 }) => ({
    body: { id: "r1", object: "response", created_at: 1, model: "gpt-5.4", output: [{ type: "message", id: "m1", role: "assistant", status: "completed", content: [{ type: "output_text", text: '{"answer":"ok"}', annotations: [] }] }], usage },
});

beforeAll(async () => {
    fake = await startFakeProvider(0);
});
afterAll(async () => {
    await fake?.close();
});
afterEach(() => {
    fake.reset();
    resetBreakers();
    setPromptCacheSource(undefined);
});

describe("OpenAI direct: promptCacheKey", () => {
    const openai = (extra: Record<string, string> = {}) => cfg({ LLM_PROVIDER: "openai", LLM_MODEL: "gpt-5.4", ...extra });

    it("one key per project and call family, none of the project id in it; cache reads land under the answering model", async () => {
        fake.queue("gpt-5.4", openaiAnswer({ input_tokens: 2000, output_tokens: 5, input_tokens_details: { cached_tokens: 1536 } }), openaiAnswer(), openaiAnswer(), openaiAnswer());
        const a = metered(openai(), "project-secret-1");
        const b = metered(openai(), "project-2");
        expect(await a.llm.object({ system: SYSTEM, prompt: "page one", schema: Answer, purpose: "planning" })).toEqual({ answer: "ok" });
        await a.llm.object({ system: SYSTEM, prompt: "page two", schema: Answer, purpose: "planning" });
        await a.llm.object({ system: SYSTEM, prompt: "page one", schema: Answer, purpose: "analysis" });
        await b.llm.object({ system: SYSTEM, prompt: "page one", schema: Answer, purpose: "planning" });
        const keys = fake.seen.map((s) => s.body.prompt_cache_key);
        expect(keys[0]).toBe(promptCacheKeyOf("project-secret-1\u0000planning"));
        expect(keys[0]).toMatch(/^aitp:[0-9a-f]{32}$/);
        expect(keys[1]).toBe(keys[0]);
        expect(new Set(keys).size).toBe(3);
        for (const s of fake.seen) expect(JSON.stringify(s.body)).not.toMatch(/project-secret|project-2|fake-key|aitp"/);
        expect(a.rows[0]).toMatchObject({ model: "gpt-5.4", inputTokens: 2000, cacheReadTokens: 1536 });
    });

    it("the off switch sends no key; a call outside a metered job sends none either", async () => {
        fake.queue("gpt-5.4", openaiAnswer(), openaiAnswer());
        await metered(openai({ LLM_PROMPT_CACHE: "off" }), "p1").llm.object({ system: SYSTEM, prompt: "page", schema: Answer });
        await createLlmClient(openai(), { fallbacks: [], baseURLFor: base, resilience: { policy: fast } }).object({ system: SYSTEM, prompt: "page", schema: Answer });
        expect(fake.seen).toHaveLength(2);
        for (const s of fake.seen) expect(s.body.prompt_cache_key).toBeUndefined();
    });
});

describe("the other providers get no key", () => {
    it("an OpenAI-compatible endpoint: the body has no prompt_cache_key", async () => {
        fake.queue("llama3.1", { text: '{"answer":"ok"}' });
        await metered(cfg({ LLM_PROVIDER: "openai-compatible", LLM_BASE_URL: "http://unused.invalid/v1", LLM_MODEL: "llama3.1" }), "p1").llm.object({ system: SYSTEM, prompt: "page", schema: Answer });
        expect(fake.seen).toHaveLength(1);
        expect(JSON.stringify(fake.seen[0]!.body)).not.toMatch(/prompt_cache_key|cache_control|aitp/);
    });

    it("Google: nothing extra sent (implicit caching); its cache reads are counted, and it reports no write", async () => {
        fake.queue("gemini-2.5-flash", { body: { candidates: [{ content: { role: "model", parts: [{ text: '{"answer":"ok"}' }] }, finishReason: "STOP", index: 0 }], usageMetadata: { promptTokenCount: 3000, candidatesTokenCount: 4, totalTokenCount: 3004, cachedContentTokenCount: 2048 } } });
        const { llm, rows } = metered(cfg({ LLM_PROVIDER: "google", LLM_MODEL: "gemini-2.5-flash" }), "p1");
        await llm.object({ system: SYSTEM, prompt: "page", schema: Answer });
        expect(JSON.stringify(fake.seen[0]!.body)).not.toMatch(/cachedContent|prompt_cache_key|aitp/);
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({ model: "gemini-2.5-flash", inputTokens: 3000, cacheReadTokens: 2048 });
        expect(rows[0]!.cacheWriteTokens).toBeUndefined();
    });

    it("Anthropic: the instructions marker as before, no key field; reads and writes counted under the model", async () => {
        fake.queue("claude-sonnet-5-5", { body: { id: "msg_1", type: "message", role: "assistant", model: "claude-sonnet-5-5", content: [{ type: "text", text: '{"answer":"ok"}' }], stop_reason: "end_turn", stop_sequence: null, usage: { input_tokens: 100, output_tokens: 4, cache_read_input_tokens: 1800, cache_creation_input_tokens: 300 } } });
        const { llm, rows } = metered(cfg({ LLM_PROVIDER: "anthropic", LLM_MODEL: "claude-sonnet-5-5" }), "p1");
        await llm.object({ system: SYSTEM, prompt: "page", schema: Answer, purpose: "planning" });
        const body = fake.seen[0]!.body;
        expect(body.system.at(-1)).toEqual({ type: "text", text: SYSTEM, cache_control: { type: "ephemeral" } });
        expect(JSON.stringify(body)).not.toMatch(/prompt_cache_key|aitp/);
        expect(rows[0]).toMatchObject({ model: "claude-sonnet-5-5", cacheReadTokens: 1800, cacheWriteTokens: 300 });
    });
});

// ── stable block first ───────────────────────────────────────────────────────

const reply = (text: string) => ({
    content: [{ type: "text" as const, text }],
    finishReason: { unified: "stop" as const, raw: "stop" },
    usage: { inputTokens: { total: 7, noCache: 7, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 3, text: 3, reasoning: 0 } },
    warnings: [],
});
type SeenPrompt = Parameters<ModelV3["doGenerate"]>[0]["prompt"];
/** A scripted model behind Anthropic's marking, recording each prompt as the provider would get it. */
function anthropicScripted(answer: (prompt: string) => string, seen: SeenPrompt[]) {
    const m = new MockLanguageModelV3({
        doGenerate: async (o) => {
            seen.push(o.prompt);
            return reply(answer(JSON.stringify(o.prompt)));
        },
    });
    const marked = cachePlan("anthropic", "claude-sonnet-5-5", () => true).wrap(m as unknown as ModelV3);
    return llmClientFromModel(new ResilientModel([{ name: "claude-sonnet-5-5", provider: "anthropic", breakerKey: "t", model: marked }], { policy: fast }), "claude-sonnet-5-5");
}
const userParts = (p: SeenPrompt) => (p.find((m) => m.role === "user")!.content as Array<{ type: string; text?: string; providerOptions?: any }>).filter((c) => c.type === "text");

describe("stable block first, variable input last", () => {
    it("TCG: the application block is the marked prefix, the requirement batch follows unmarked, the text is the whole prompt", async () => {
        const seen: SeenPrompt[] = [];
        const llm = anthropicScripted(() => '{"cases":[]}', seen);
        const app = { address: "https://shop.test", platform: "web" as const };
        const batch = [{ id: "r1", ref: "REQ-1", title: "Sign in", description: "With a password", acceptanceCriteria: "" }];
        await generateCasesForBatch(llm, batch, app);
        await generateCasesForBatch(llm, [{ ...batch[0]!, id: "r2", ref: "REQ-2", title: "Sign out" }], app);
        const [first, second] = seen.map(userParts);
        expect(first!.map((p) => p.text).join("")).toBe(casesPrompt(batch, app));
        expect(first![0]!.text).toBe(second![0]!.text);
        expect(first![0]!.text).toContain("https://shop.test");
        expect(first![0]!.text).not.toContain("REQ-1");
        expect(first![0]!.providerOptions?.anthropic?.cacheControl).toEqual({ type: "ephemeral" });
        expect(first![1]!.providerOptions?.anthropic).toBeUndefined();
    });

    it("split analysis: every part and the journeys call start with the same marked head block", async () => {
        const page = (path: string): PageModel => ({ url: `http://shop.test${path}`, path, title: path, type: "content", depth: 1, status: 200, headings: [], forms: [], components: [], links: [], aria: "", text: "", apiCalls: [], revealed: [], consoleErrors: [] });
        const paths = ["/", ...Array.from({ length: 19 }, (_, i) => `/p/${i}`)];
        const model: Omit<AppModel, "siteType" | "purpose" | "features" | "journeys"> = {
            url: "http://shop.test", origin: "http://shop.test", pages: paths.map(page), navigation: [], apis: [], externalDependencies: [], documentedTestCases: [],
            authentication: { required: false, mechanisms: [], loggedIn: false }, stats: { pagesVisited: paths.length, pagesSkipped: 0, apisFound: 0, durationMs: 0 },
        };
        const seen: SeenPrompt[] = [];
        const llm = anthropicScripted((p) => {
            if (p.includes("Give the journeys only")) return JSON.stringify({ journeys: [] });
            if (p.includes("Describe the application and these pages only")) {
                const own = [...p.matchAll(/### (\/[^ \\]*)/g)].map((m) => m[1]!);
                return JSON.stringify({ siteType: "docs", purpose: "Help", features: [], pagePurposes: own.map((path) => ({ path, type: "content", purpose: path })), authenticationMechanisms: [] });
            }
            return "not JSON";
        }, seen);
        const ctx: EngineContext = { config: loadConfig({}), llm, emit: () => {} };
        await analyzeApplication(ctx, model);
        const split = seen.map(userParts).filter((parts) => parts.length === 2);
        expect(split.length).toBeGreaterThanOrEqual(3);
        const heads = new Set(split.map((parts) => parts[0]!.text));
        expect(heads.size).toBe(1);
        for (const parts of split) {
            expect(parts[0]!.providerOptions?.anthropic?.cacheControl).toEqual({ type: "ephemeral" });
            expect(parts[1]!.text).toMatch(/^(Describe the application and these pages only|The pages of the application)/);
        }
    });
});
