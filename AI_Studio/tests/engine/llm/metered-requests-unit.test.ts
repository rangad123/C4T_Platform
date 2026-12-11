/**
 * The usage meter around each kind of call (engine/llm/metered.ts): every call, a tool-loop step or a runner's call included, carries the
 * project's prompt-cache key for OpenAI (P1-#9), and the budget check before a call counts the answer's schema, the images and a direct
 * call's whole request (P1-#11), so a cap is not passed by one large call.
 */
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { IMAGE_TOKENS, JobMeter, modelCallPurpose, requestTokens, type MeterBackend } from "../../../src/engine/llm/metered.js";
import { promptCacheKeyOf } from "../../../src/engine/llm/prompt-cache.js";
import type { LlmClient } from "../../../src/engine/llm/provider.js";
import { isBudgetExceeded } from "../../../src/engine/llm/usage.js";

const backend = (jobCap?: number): MeterBackend => ({
    addUsage: () => {},
    totalsFor: () => ({ job: 0, project: 0, month: 0 }),
    capsFor: () => ({ caps: jobCap === undefined ? {} : { job: jobCap }, warnPercent: 80 }),
    recordStop: () => {},
});

/** A client that records what each call was given; its direct model records the request options. */
function recording() {
    const args: Record<string, unknown>[] = [];
    const requests: Array<{ providerOptions?: Record<string, unknown> }> = [];
    let modelCalls = 0;
    const inner: LlmClient = {
        modelName: "m",
        usage: { inputTokens: 0, outputTokens: 0 },
        model: {
            specificationVersion: "v3",
            provider: "scripted",
            modelId: "m",
            supportedUrls: {},
            doGenerate: async (o: { providerOptions?: Record<string, unknown> }) => {
                modelCalls++;
                requests.push(o);
                return { content: [], finishReason: "stop", usage: { inputTokens: { total: 1 }, outputTokens: { total: 1 } }, warnings: [] };
            },
            doStream: async () => {
                throw new Error("no streaming here");
            },
        } as never,
        object: (async (a: Record<string, unknown>) => (args.push(a), { ok: true })) as unknown as LlmClient["object"],
        text: async (a) => (args.push(a), "t"),
        imageObject: (async (a: Record<string, unknown>) => (args.push(a), { ok: true })) as unknown as NonNullable<LlmClient["imageObject"]>,
    };
    return { inner, args, requests, modelCalls: () => modelCalls };
}

const schema = z.object({ ok: z.boolean(), reasons: z.array(z.object({ field: z.string(), why: z.string(), severity: z.enum(["low", "medium", "high"]) })) });
const image = { data: new Uint8Array(10), mediaType: "image/png" };

describe("the prompt-cache key", () => {
    it("is given to text, image and structured calls, and set on a direct model call that has none", async () => {
        const r = recording();
        const llm = new JobMeter({ backend: backend(), jobId: "j", projectId: "p1" }).wrap(r.inner);
        await llm.object({ system: "s", prompt: "p", schema, purpose: "planning" });
        await llm.text({ system: "s", prompt: "p", purpose: "review" });
        await llm.imageObject!({ system: "s", prompt: "p", images: [image], schema });
        expect(r.args.map((a) => a.cacheKeyHint)).toEqual(["p1\u0000planning", "p1\u0000review", "p1\u0000vision"]);

        const model = llm.model as unknown as { doGenerate: (o: unknown) => Promise<unknown> };
        await modelCallPurpose.run("analysis", () => model.doGenerate({ prompt: [] }));
        await model.doGenerate({ prompt: [], providerOptions: { aitp: { cacheKey: "own", lowEffort: true } } });
        expect(r.requests.map((o) => o.providerOptions?.aitp)).toEqual([{ cacheKey: promptCacheKeyOf("p1\u0000analysis") }, { cacheKey: "own", lowEffort: true }]);
    });
});

describe("the budget check before a call", () => {
    it("counts the answer's schema and the images, not only the prompt text", async () => {
        // 40 tokens of room: the text alone (2 tokens) fits; with the schema, or with an image, it does not.
        const r = recording();
        const llm = new JobMeter({ backend: backend(40), jobId: "j", projectId: "p" }).wrap(r.inner);
        await expect(llm.object({ system: "s", prompt: "p", schema })).rejects.toSatisfy(isBudgetExceeded);
        const r2 = recording();
        const llm2 = new JobMeter({ backend: backend(IMAGE_TOKENS), jobId: "j", projectId: "p" }).wrap(r2.inner);
        await expect(llm2.imageObject!({ system: "s", prompt: "p", images: [image], schema: z.object({}) })).rejects.toSatisfy(isBudgetExceeded);
        expect(r.args.length + r2.args.length).toBe(0);
    });

    it("counts a direct model call's request (a tool-loop step), which counted 0", async () => {
        const r = recording();
        const llm = new JobMeter({ backend: backend(100), jobId: "j", projectId: "p" }).wrap(r.inner);
        const model = llm.model as unknown as { doGenerate: (o: unknown) => Promise<unknown> };
        await model.doGenerate({ prompt: [{ role: "user", content: [{ type: "text", text: "short" }] }] });
        const big = { prompt: [{ role: "user", content: [{ type: "text", text: "x".repeat(2000) }] }] };
        await expect(model.doGenerate(big)).rejects.toSatisfy(isBudgetExceeded);
        expect(r.modelCalls()).toBe(1);
    });
});

describe("a direct call's request estimate", () => {
    it("counts a screenshot in a tool's answer as an image, not as its base64 characters", () => {
        const shot = "iVBORw0KGgo".padEnd(200_000, "A");
        const n = requestTokens({ prompt: [{ role: "tool", content: [{ type: "tool-result", toolCallId: "c1", toolName: "lookAtScreen", output: { type: "content", value: [{ type: "media", data: shot, mediaType: "image/png" }] } }] }] } as never);
        expect(n).toBeGreaterThanOrEqual(IMAGE_TOKENS);
        expect(n).toBeLessThan(IMAGE_TOKENS + 200);
    });
});
