/**
 * Little thinking for short answers (src/engine/llm/effort.ts), over the real SDKs and a local fake provider (no real AI): a text call
 * with `effort: "low"` asks each provider in the form it accepts and sends nothing where that is unknown; a call without it is sent as
 * before. `cutOffFails` turns an answer cut off at its limit into a plain failure.
 */
import os from "node:os";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "../../../src/config.js";
import { isLlmCallError } from "../../../src/engine/llm/errors.js";
import { z } from "zod";
import { createLlmClient, CUT_OFF_DETAIL, SHORT_ANSWER_TOKENS, type LlmProviderId } from "../../../src/engine/llm/provider.js";
import { THINKING_ROOM_TOKENS } from "../../../src/engine/llm/effort.js";
import { resetBreakers } from "../../../src/engine/llm/resilience.js";
import { startFakeProvider, type FakeProvider } from "../../fixtures/fake-llm-provider.js";

const fast = { baseDelayMs: 5, maxDelayMs: 20, attemptTimeoutMs: 5000, deadlineMs: 20_000 };
const OPENROUTER = "https://openrouter.ai/api/v1";
/** An OpenRouter address whose public model list cannot be read. */
const OPENROUTER_NO_LIST = "https://eu.openrouter.ai/api/v1";
/** OpenRouter's public model list, in its own shape (as read on 2026-12-07). */
const MODEL_LIST = {
    data: [
        { id: "nvidia/nemotron-3-ultra-550b-a55b:free", reasoning: { mandatory: false, default_enabled: true, supported_efforts: ["high", "medium", "none"] } },
        { id: "openai/gpt-5.4-mini", reasoning: { mandatory: false, default_enabled: false, supported_efforts: ["xhigh", "high", "medium", "low", "none"] } },
        { id: "recursive/flint-v1.1:free", reasoning: { mandatory: true } },
        { id: "example/must-think", reasoning: { mandatory: true, supported_efforts: ["high", "medium", "low"] } },
        { id: "example/never-thinks" },
    ],
};
let fake: FakeProvider;
let listReads = 0;

/**
 * A client of one model at `baseURL`; OpenRouter's addresses (any *.openrouter.ai) are served by the fake provider, and the model list
 * from MODEL_LIST: at eu. it fails, at stall*. it never answers (until its signal ends it).
 */
function client(provider: LlmProviderId, model: string, baseURL: string, policy: Partial<typeof fast> = {}) {
    const cfg = loadConfig({ DATA_DIR: os.tmpdir(), LLM_API_KEY: "fake-key", LLM_PROVIDER: provider, LLM_MODEL: model, LLM_BASE_URL: baseURL });
    const toFake: typeof fetch = async (input, init) => {
        const url = String(input instanceof Request ? input.url : input);
        const host = new URL(url).hostname;
        if (url.endsWith("/models")) {
            listReads++;
            if (host.startsWith("stall")) return new Promise<Response>((_, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal!.reason)));
            return host === "eu.openrouter.ai" ? new Response("busy", { status: 503 }) : Response.json(MODEL_LIST);
        }
        return fetch(url.replace(/^https:\/\/[^/]*openrouter\.ai\/api\/v1/, `${fake.url}/openai/v1`), init);
    };
    return createLlmClient(cfg, { fallbacks: [], baseURLFor: () => baseURL, fetch: toFake, resilience: { policy: { ...fast, ...policy } } });
}

const responsesAnswer = { body: { id: "r1", object: "response", created_at: 1, model: "gpt-5.4", output: [{ type: "message", id: "m1", role: "assistant", status: "completed", content: [{ type: "output_text", text: "{}", annotations: [] }] }], usage: { input_tokens: 5, output_tokens: 2 } } };

beforeAll(async () => {
    fake = await startFakeProvider(0);
});
afterAll(async () => {
    await fake?.close();
});
afterEach(() => {
    fake.reset();
    resetBreakers();
});

describe("text({ effort: 'low' })", () => {
    const cases: Array<{ name: string; provider: LlmProviderId; model: string; base: () => string; low: (body: any) => void }> = [
        ...(
            [
                ["a model that may think or not (on by default): thinking off", "nvidia/nemotron-3-ultra-550b-a55b:free", OPENROUTER, { enabled: false }],
                ["a model that may think or not (off by default): thinking stays off", "openai/gpt-5.4-mini", OPENROUTER, { enabled: false }],
                ["a model that must think, no levels listed: the lowest effort", "recursive/flint-v1.1:free", OPENROUTER, { effort: "minimal" }],
                ["a model that must think: its lowest listed effort", "example/must-think", OPENROUTER, { effort: "low" }],
                ["a model that does not think: nothing", "example/never-thinks", OPENROUTER, undefined],
                ["a model the list does not know: nothing", "example/unknown", OPENROUTER, undefined],
                ["the model list cannot be read: nothing", "recursive/flint-v1.1:free", OPENROUTER_NO_LIST, undefined],
            ] as const
        ).map(([what, model, base, reasoning]) => ({
            name: `OpenRouter, ${what}`,
            provider: "openai-compatible" as const,
            model,
            base: () => base,
            low: (b: any) => {
                expect(b.reasoning).toEqual(reasoning);
                expect(b.reasoning_effort).toBeUndefined();
            },
        })),
        {
            name: "another OpenAI-compatible address: nothing (an unknown field could be refused)",
            provider: "openai-compatible",
            model: "local-model",
            base: () => `${fake.url}/openai/v1`,
            low: (b) => {
                expect(b.reasoning).toBeUndefined();
                expect(b.reasoning_effort).toBeUndefined();
            },
        },
        {
            name: "Anthropic's API (a MiniMax gateway model): nothing, it answered worse at low effort (owner's benchmark)",
            provider: "anthropic",
            model: "MiniMax-M2.7-highspeed",
            base: () => `${fake.url}/anthropic/v1`,
            low: (b) => {
                expect(b.output_config).toBeUndefined();
                expect(b.thinking).toBeUndefined();
            },
        },
        {
            name: "another gateway speaking Anthropic's API (Kimi): nothing, it may refuse the field",
            provider: "anthropic",
            model: "kimi-k2-thinking",
            base: () => `${fake.url}/anthropic/v1`,
            low: (b) => {
                expect(b.output_config).toBeUndefined();
                expect(b.thinking).toBeUndefined();
            },
        },
        {
            name: "a Claude 5 model: output_config.effort low",
            provider: "anthropic",
            model: "claude-opus-5-5",
            base: () => `${fake.url}/anthropic/v1`,
            low: (b) => expect(b.output_config).toEqual({ effort: "low" }),
        },
        {
            name: "a Claude 4 model, which thinks only when asked: nothing",
            provider: "anthropic",
            model: "claude-haiku-4-5",
            base: () => `${fake.url}/anthropic/v1`,
            low: (b) => {
                expect(b.output_config).toBeUndefined();
                expect(b.thinking).toBeUndefined();
            },
        },
        {
            name: "OpenAI direct, a reasoning model: reasoning effort low",
            provider: "openai",
            model: "gpt-5.4",
            base: () => `${fake.url}/openai/v1`,
            low: (b) => expect(b.reasoning).toEqual({ effort: "low" }),
        },
    ];

    for (const c of cases) {
        it(c.name, async () => {
            if (c.provider === "openai") fake.queue(c.model, responsesAnswer, responsesAnswer);
            const llm = client(c.provider, c.model, c.base());
            await llm.text({ system: "s", prompt: "p", maxOutputTokens: 100, effort: "low" });
            await llm.text({ system: "s", prompt: "p", maxOutputTokens: 4000 });
            expect(fake.seen).toHaveLength(2);
            c.low(fake.seen[0]!.body);
            // Without the hint the request is as it always was.
            const plain = fake.seen[1]!.body;
            for (const k of ["reasoning", "reasoning_effort", "output_config", "thinking"]) expect(plain[k]).toBeUndefined();
            expect(JSON.stringify(fake.seen[0]!.body)).not.toContain("aitp");
        });
    }
});

describe("room for thinking (bench-seeded-2)", () => {
    it("a gateway model on Anthropic's API, which thinks within the answer limit, is sent the limit plus room for it", async () => {
        const llm = client("anthropic", "MiniMax-M2.7-highspeed", `${fake.url}/anthropic/v1`);
        await llm.text({ system: "s", prompt: "p", maxOutputTokens: 600 });
        await llm.text({ system: "s", prompt: "p", maxOutputTokens: 8_000 });
        expect(fake.seen.map((x) => x.body.max_tokens)).toEqual([600 + THINKING_ROOM_TOKENS, 8_000 + THINKING_ROOM_TOKENS]);
    });

    it("Claude from 5 on, which thinks without being asked, gets the room too (r4-bshop-1: the 200-token defect verdict)", async () => {
        for (const m of ["claude-haiku-5-5", "claude-sonnet-5-5", "claude-opus-5-5"]) await client("anthropic", m, `${fake.url}/anthropic/v1`).text({ system: "s", prompt: "p", maxOutputTokens: 200 });
        expect(fake.seen.map((x) => x.body.max_tokens)).toEqual([200 + THINKING_ROOM_TOKENS, 200 + THINKING_ROOM_TOKENS, 200 + THINKING_ROOM_TOKENS]);
    });

    it("OpenAI's reasoning models and Gemini from 2.5 on, which count their thinking in the limit, get the room; their other models do not (ai-calls-1)", async () => {
        fake.queue("gpt-5.4", responsesAnswer);
        fake.queue("o4-mini", responsesAnswer);
        fake.queue("gpt-4.1", responsesAnswer);
        fake.queue("gpt-5-chat-latest", responsesAnswer);
        for (const m of ["gpt-5.4", "o4-mini", "gpt-4.1", "gpt-5-chat-latest"]) await client("openai", m, `${fake.url}/openai/v1`).text({ system: "s", prompt: "p", maxOutputTokens: 200 });
        expect(fake.seen.map((x) => x.body.max_output_tokens)).toEqual([200 + THINKING_ROOM_TOKENS, 200 + THINKING_ROOM_TOKENS, 200, 200]);
        fake.reset();
        for (const m of ["gemini-2.5-flash", "gemini-3-pro-preview", "gemini-2.0-flash"]) await client("google", m, `${fake.url}/google/v1beta`).text({ system: "s", prompt: "p", maxOutputTokens: 200 });
        expect(fake.seen.map((x) => x.body.generationConfig?.maxOutputTokens)).toEqual([200 + THINKING_ROOM_TOKENS, 200 + THINKING_ROOM_TOKENS, 200]);
    });

    it("Claude 4 and an OpenAI-compatible model are sent the limit as it is", async () => {
        await client("anthropic", "claude-haiku-4-5", `${fake.url}/anthropic/v1`).text({ system: "s", prompt: "p", maxOutputTokens: 600 });
        await client("openai-compatible", "local-model", `${fake.url}/openai/v1`).text({ system: "s", prompt: "p", maxOutputTokens: 600 });
        expect(fake.seen.map((x) => x.body.max_tokens ?? x.body.max_completion_tokens)).toEqual([600, 600]);
    });
});

describe("OpenRouter's model list", () => {
    it("is read once for many calls; a failed read is tried again", async () => {
        const before = listReads;
        const llm = client("openai-compatible", "recursive/flint-v1.1:free", OPENROUTER);
        for (let i = 0; i < 3; i++) await llm.text({ system: "s", prompt: "p", effort: "low" });
        expect(listReads - before).toBeLessThanOrEqual(1);
        const failing = client("openai-compatible", "recursive/flint-v1.1:free", OPENROUTER_NO_LIST);
        const mid = listReads;
        await failing.text({ system: "s", prompt: "p", effort: "low" });
        await failing.text({ system: "s", prompt: "p", effort: "low" });
        expect(listReads - mid).toBe(2);
    });
});

describe("OpenRouter's model list not answering", () => {
    it("the call goes out within a few seconds, without a reasoning setting", async () => {
        const t = Date.now();
        await client("openai-compatible", "recursive/flint-v1.1:free", "https://stall1.openrouter.ai/api/v1", { attemptTimeoutMs: 30_000, deadlineMs: 60_000 }).text({ system: "s", prompt: "p", effort: "low" });
        expect(Date.now() - t).toBeLessThan(8_000);
        expect(fake.seen).toHaveLength(1);
        expect(fake.seen[0]!.body.reasoning).toBeUndefined();
    }, 15_000);

    it("the call's own time limit still ends the wait", async () => {
        const t = Date.now();
        const err = await client("openai-compatible", "recursive/flint-v1.1:free", "https://stall2.openrouter.ai/api/v1", { attemptTimeoutMs: 300, deadlineMs: 1_000 })
            .text({ system: "s", prompt: "p", effort: "low" })
            .catch((e: unknown) => e);
        expect(isLlmCallError(err)).toBe(true);
        expect(Date.now() - t).toBeLessThan(3_000);
    }, 15_000);
});

describe("text({ cutOffFails })", () => {
    it("an answer cut off at its limit fails plainly; without the option the part is returned", async () => {
        fake.queue("m", { text: '{"verdicts": [', finish: "length" }, { text: '{"verdicts": [', finish: "length" });
        const llm = client("openai-compatible", "m", `${fake.url}/openai/v1`);
        const err = await llm.text({ system: "s", prompt: "p", cutOffFails: true }).catch((e: unknown) => e);
        expect(isLlmCallError(err) && err.cls === "bad_output" && err.info.detail === CUT_OFF_DETAIL && err.partial === '{"verdicts": [').toBe(true);
        expect(await llm.text({ system: "s", prompt: "p" })).toBe('{"verdicts": [');
    });
});

describe("a short answer limit", () => {
    it("is a low-effort call by itself, text and structured; a longer limit is sent as before", async () => {
        const llm = client("openai-compatible", "example/must-think", OPENROUTER);
        const schema = z.object({ ok: z.boolean() });
        const ok = { text: '{"ok":true}' };
        fake.queue("example/must-think", ok, ok, ok, ok, ok);
        await llm.text({ system: "s", prompt: "p", maxOutputTokens: SHORT_ANSWER_TOKENS });
        await llm.text({ system: "s", prompt: "p", maxOutputTokens: SHORT_ANSWER_TOKENS + 1 });
        await llm.object({ system: "s", prompt: "p", schema, maxOutputTokens: 300, purpose: "repair" });
        await llm.object({ system: "s", prompt: "p", schema, maxOutputTokens: 8000, purpose: "repair" });
        // The vision judge's short limit too, as `object` with the same limit.
        await llm.imageObject!({ system: "s", prompt: "p", images: [{ data: new Uint8Array([137, 80, 78, 71]), mediaType: "image/png" }], schema, maxOutputTokens: 600 });
        expect(fake.seen.map((r) => r.body.reasoning)).toEqual([{ effort: "low" }, undefined, { effort: "low" }, undefined, { effort: "low" }]);
    });
});

describe("temperature 0 for planning and analysis", () => {
    it("is sent on structured planning calls; a model that refuses it is asked again without, and not sent it again", async () => {
        const llm = client("openai-compatible", "local-model", `${fake.url}/openai/v1`);
        const schema = z.object({ ok: z.boolean() });
        const ok = { text: '{"ok":true}' };
        fake.queue("local-model", ok, ok, { status: 400, body: { error: { message: "Unsupported parameter: 'temperature' is not supported with this model." } } }, ok, ok);
        await llm.object({ system: "s", prompt: "p", schema, maxOutputTokens: 4000, purpose: "planning" });
        await llm.object({ system: "s", prompt: "p", schema, maxOutputTokens: 4000, purpose: "authoring" });
        expect(await llm.object({ system: "s", prompt: "p", schema, maxOutputTokens: 4000, purpose: "analysis" })).toEqual({ ok: true });
        await llm.object({ system: "s", prompt: "p", schema, maxOutputTokens: 4000, purpose: "planning" });
        expect(fake.seen.map((r) => r.body.temperature)).toEqual([0, undefined, 0, undefined, undefined]);
    });
});
