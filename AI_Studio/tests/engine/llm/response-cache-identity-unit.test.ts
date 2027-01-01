/**
 * Phase 2 (P2-1) of the AI response cache (platform/ai/llm-response-cache.ts): what the key holds, and what is not kept.
 *  - the key is not in it (owner decision 2026-12-07): the server's own key shares answers with the project's key configurations of the
 *    same models, whatever its fallback chain (response-cache-leak-unit.test.ts has people, keys and projects); the models are (P1-#10), so
 *    another planning or main model misses; another answer size misses;
 *  - an answer a fallback model gave, or one json-tolerance salvaged or cut to a part, is not kept (G1, G2); a merely unwrapped one is;
 *  - the split understanding calls are cached (G3); the requirements reading through a person's route is cached (G4);
 *  - the job's summary counts lookups, hits, misses and the reasons answers were not kept.
 * Scripted models and an in-memory store only.
 */
import type { LanguageModel } from "ai";
import { MockLanguageModelV3 } from "ai/test";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { loadConfig, type Config } from "../../../src/config.js";
import type { EngineEvent } from "../../../src/engine/context.js";
import { setFallbackModelSource, llmClientFromModel, type LlmClient } from "../../../src/engine/llm/provider.js";
import { answeredSlot, ResilientModel, type ModelV3 } from "../../../src/engine/llm/resilience.js";
import { routedClient, setPlanningModelSource } from "../../../src/engine/llm/routing.js";
import { analyzeApplication } from "../../../src/engine/understanding/analyzer.js";
import type { AppModel, PageModel } from "../../../src/engine/understanding/app-model.js";
import { answerersOf, JobResponseCache, RESPONSE_CACHE_SUMMARY, type ResponseCacheStore } from "../../../src/platform/ai/llm-response-cache.js";

const Answer = z.object({ pages: z.array(z.object({ path: z.string(), purpose: z.string() })) });
const ANSWER = { pages: [{ path: "/cart", purpose: "Shows the basket" }] };
const ask = (o: Partial<Parameters<LlmClient["object"]>[0]> = {}) => ({ system: "You read pages.", prompt: "Pages: /cart", schema: Answer, purpose: "analysis" as const, cacheAs: "understanding" as const, ...o });

/** The store's two calls the cache makes, in memory. */
function memStore() {
    const rows = new Map<string, string>();
    return {
        rows,
        store: {
            get: async (p: string, k: string) => (rows.has(`${p}|${k}`) ? { answer: JSON.parse(rows.get(`${p}|${k}`)!), inputTokens: 1, outputTokens: 1 } : undefined),
            put: async (p: string, k: string, _c: string, a: unknown) => (rows.set(`${p}|${k}`, JSON.stringify(a)), true),
        } as unknown as ResponseCacheStore,
    };
}

/** A scripted client: counts calls; `answeredBy` is the model the resilient chain would say answered (a fallback, say). */
function scripted(o: { name?: string; answeredBy?: () => string | undefined; answer?: () => unknown } = {}) {
    const state = { calls: 0 };
    const client: LlmClient = {
        modelName: o.name ?? "main-model",
        model: undefined as never,
        usage: { inputTokens: 0, outputTokens: 0 },
        text: async () => "",
        object: (async () => {
            state.calls++;
            const slot = answeredSlot.getStore();
            const by = o.answeredBy?.();
            if (slot && by) slot.model = by;
            return o.answer ? o.answer() : ANSWER;
        }) as LlmClient["object"],
    };
    return { client, state };
}

const cfg = (extra: Record<string, string> = {}): Config => loadConfig({ LLM_PROVIDER: "anthropic", LLM_API_KEY: "sk-test-not-real-0123456789", LLM_MODEL: "main-model", ...extra } as never);
const server = { source: "server" as const };
const conf = (o: Record<string, unknown> = {}) => ({ source: "configuration" as const, configuration: { id: "k1", provider: "anthropic", model: "main-model", fastModel: null, planningModel: null, baseUrl: null, updatedAt: "2026-11-01T00:00:00Z", ...o } as never });

function cacheWith(store: ResponseCacheStore, config: Config, ai: Parameters<typeof answerersOf>[1], events: EngineEvent[] = [], modelName = "main-model") {
    const answerers = answerersOf(config, ai, modelName, true);
    return new JobResponseCache({ store, projectId: "p1", jobId: "j1", answerers, secrets: [], modelName, emit: (e) => void events.push(e) });
}

afterEach(() => {
    setPlanningModelSource(undefined);
    setFallbackModelSource(undefined);
});

describe("the key holds the project, the question and the AI's models, not the key", () => {
    it("the same models share answers through any key; a fallback chain is not in it; another planning or main model misses (P1-#10)", async () => {
        const { store } = memStore();
        const { client, state } = scripted();
        await cacheWith(store, cfg(), server).wrap(client).object(ask());
        setFallbackModelSource(() => ["openai:gpt-other"]);
        await cacheWith(store, cfg({ LLM_FALLBACK_MODELS: "openai:gpt-backup" }), server).wrap(client).object(ask());
        await cacheWith(store, cfg(), conf({ id: "k2", baseUrl: "https://gateway.example/v1" })).wrap(client).object(ask());
        expect(state.calls).toBe(1);
        // A better model is never served the weaker one's answer.
        setPlanningModelSource(() => "anthropic:strong-model");
        await cacheWith(store, cfg(), server).wrap(client).object(ask());
        await cacheWith(store, cfg(), conf({ planningModel: "strong-model" })).wrap(client).object(ask());
        await cacheWith(store, cfg(), conf({ model: "other-model" })).wrap(client).object(ask());
        expect(state.calls).toBe(3);
    });

    it("misses for a different answer size", async () => {
        const { store } = memStore();
        const { client, state } = scripted();
        await cacheWith(store, cfg(), server).wrap(client).object(ask());
        await cacheWith(store, cfg(), server).wrap(client).object(ask({ maxOutputTokens: 900 }));
        expect(state.calls).toBe(2);
    });
});

describe("what is not kept", () => {
    it("an answer a fallback model gave is not kept; the main model's answer is", async () => {
        const { store, rows } = memStore();
        let by: string | undefined = "backup-model";
        const { client, state } = scripted({ answeredBy: () => by });
        const events: EngineEvent[] = [];
        const cache = cacheWith(store, cfg({ LLM_FALLBACK_MODELS: "anthropic:backup-model" }), server, events);
        const llm = cache.wrap(client);
        await llm.object(ask());
        expect(rows.size).toBe(0);
        by = "main-model";
        await llm.object(ask());
        await llm.object(ask());
        expect(state.calls).toBe(2);
        expect(rows.size).toBe(1);
        expect(cache.summary()).toMatchObject({ kind: RESPONSE_CACHE_SUMMARY, data: { lookups: 3, hits: 1, misses: 2, kept: 1, notKept: { fallback: 1 } } });
    });

    it("the main model's answer for a planning model that failed is not kept, so the planning model is asked the next time (ai-calls-2)", async () => {
        setPlanningModelSource(() => "anthropic:strong-model");
        const { store, rows } = memStore();
        const main = scripted({ answeredBy: () => "main-model" });
        let strongDown = true;
        const strong = scripted({ name: "strong-model", answeredBy: () => "strong-model" });
        const flaky: LlmClient = {
            ...strong.client,
            object: (async (args: Parameters<LlmClient["object"]>[0]) => {
                if (strongDown) throw new Error("upstream failure");
                return strong.client.object(args);
            }) as LlmClient["object"],
        };
        const cache = cacheWith(store, cfg(), server);
        const llm = cache.wrap(routedClient(main.client, { strong: flaky }));
        // Understanding is planning-model work: the planning model fails, the main model answers it.
        expect(await llm.object(ask())).toEqual(ANSWER);
        expect(main.state.calls).toBe(1);
        expect(rows.size).toBe(0);
        // The planning model is back: it is asked, and its answer is the one kept.
        strongDown = false;
        await llm.object(ask());
        await llm.object(ask());
        expect(strong.state.calls).toBe(1);
        expect(rows.size).toBe(1);
        expect(cache.summary()?.data).toMatchObject({ lookups: 3, hits: 1, kept: 1, notKept: { fallback: 1 } });
    });

    it("an answer json-tolerance cut to a part (invalid items dropped) is not kept; an answer only unwrapped from a code fence is", async () => {
        let text = JSON.stringify({ pages: [{ path: "/cart", purpose: "Basket" }, { path: 7 }] });
        let calls = 0;
        const mock = new MockLanguageModelV3({
            doGenerate: async () => (calls++, { content: [{ type: "text", text }], finishReason: { unified: "stop", raw: "stop" }, usage: { inputTokens: { total: 5, noCache: 5, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 5, text: 5, reasoning: 0 } }, warnings: [] }),
        });
        const real = llmClientFromModel(new ResilientModel([{ name: "main-model", provider: "x", breakerKey: "x-tol", model: mock as unknown as ModelV3 }]) as unknown as LanguageModel, "main-model");
        const { store, rows } = memStore();
        const cache = cacheWith(store, cfg(), server);
        const llm = cache.wrap(real);
        expect(await llm.object(ask({ items: { key: "pages" } }))).toEqual({ pages: [{ path: "/cart", purpose: "Basket" }] });
        expect(rows.size).toBe(0);
        // The same question again: asked again (nothing kept), and this time the whole answer comes in a code fence.
        text = "```json\n" + JSON.stringify(ANSWER) + "\n```";
        await llm.object(ask({ items: { key: "pages" } }));
        await llm.object(ask({ items: { key: "pages" } }));
        expect(calls).toBe(2);
        expect(rows.size).toBe(1);
        expect(cache.summary()?.data).toMatchObject({ notKept: { salvaged: 1 } });
    });
});

describe("the split understanding (G3)", () => {
    const page = (path: string): PageModel => ({ url: `http://shop.test${path}`, path, title: path, type: "content", depth: 1, status: 200, headings: [], forms: [], components: [], links: [], aria: "", text: "", apiCalls: [], revealed: [], consoleErrors: [] });
    const paths = ["/", "/cart", ...Array.from({ length: 9 }, (_, i) => `/products/${i}`), ...Array.from({ length: 9 }, (_, i) => `/help/${i}`)];
    const base = (): Omit<AppModel, "siteType" | "purpose" | "features" | "journeys"> => ({
        url: "http://shop.test", origin: "http://shop.test", pages: paths.map(page), navigation: [], apis: [], externalDependencies: [], documentedTestCases: [],
        authentication: { required: false, mechanisms: [], loggedIn: false }, stats: { pagesVisited: paths.length, pagesSkipped: 0, apisFound: 0, durationMs: 0 },
    });
    let journeyPage = "/cart";
    const answer = (p: string) => {
        if (p.includes("Give the journeys only")) return JSON.stringify({ journeys: [{ name: "Buy", description: "d", steps: [{ action: "Add", page: journeyPage, endpoint: "" }], priority: "critical", pages: ["/", journeyPage], requiresAuth: false }] });
        if (p.includes("Describe the application and these pages only")) {
            const own = [...p.matchAll(/### (\/[^ \\]*)/g)].map((m) => m[1]!);
            return JSON.stringify({ siteType: "ecommerce", purpose: "A shop", features: [], pagePurposes: own.map((path) => ({ path, type: "content", purpose: `About ${path}` })), authenticationMechanisms: [] });
        }
        return "Too long to give as JSON.";
    };
    function model(prompts: string[]): LlmClient {
        const m = new MockLanguageModelV3({ doGenerate: async (o) => { const p = JSON.stringify(o.prompt); prompts.push(p); return { content: [{ type: "text", text: answer(p) }], finishReason: { unified: "stop", raw: "stop" }, usage: { inputTokens: { total: 7, noCache: 7, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 3, text: 3, reasoning: 0 } }, warnings: [] }; } });
        return llmClientFromModel(new ResilientModel([{ name: "main-model", provider: "x", breakerKey: "x-split", model: m as unknown as ModelV3 }], { policy: { baseDelayMs: 1, maxDelayMs: 2, attemptTimeoutMs: 2000, deadlineMs: 10_000, breakerFailures: 3, breakerCooldownMs: 60_000 } }) as unknown as LanguageModel, "main-model");
    }

    it("the page parts and the journeys are answered from the cache on the second run; only the whole call (never usable) is asked again", async () => {
        const { store } = memStore();
        const first: string[] = [];
        await analyzeApplication({ config: loadConfig({}), llm: cacheWith(store, cfg(), server).wrap(model(first)), emit: () => undefined }, base());
        expect(first.filter((p) => p.includes("these pages only") || p.includes("journeys only"))).toHaveLength(4);
        const second: string[] = [];
        await analyzeApplication({ config: loadConfig({}), llm: cacheWith(store, cfg(), server).wrap(model(second)), emit: () => undefined }, base());
        expect(second.filter((p) => p.includes("these pages only") || p.includes("journeys only"))).toHaveLength(0);
    });

    it("a journeys answer naming a page the crawl does not have is never kept, so the next run asks again instead of failing for good", async () => {
        const { store, rows } = memStore();
        journeyPage = "/checkout";
        const err = await analyzeApplication({ config: loadConfig({}), llm: cacheWith(store, cfg(), server).wrap(model([])), emit: () => undefined }, base()).catch((e) => e);
        expect(String(err?.message)).toContain("/checkout");
        // The three page parts were kept; the refused journeys answer was not.
        expect(rows.size).toBe(3);
        journeyPage = "/cart";
        const again: string[] = [];
        const out = await analyzeApplication({ config: loadConfig({}), llm: cacheWith(store, cfg(), server).wrap(model(again)), emit: () => undefined }, base());
        expect(again.filter((p) => p.includes("journeys only"))).toHaveLength(1);
        expect(out.journeys.map((j) => j.name)).toEqual(["Buy"]);
    });
});
