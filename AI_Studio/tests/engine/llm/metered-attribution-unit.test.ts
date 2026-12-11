/**
 * AI usage is filed under the model that actually answered (knowledge-cache PHASE_2_DESIGN §3, attribution): a fallback's tokens, its
 * prompt-cache reads and writes included, go to the fallback's row, the primary's to the primary's, and the authoring agent's direct
 * model steps follow the same rule. Provider cache tokens stay in cacheRead/WriteTokens, never in the app-level cachedCalls / saved_*.
 * Scripted models only.
 */
import { APICallError, generateText, stepCountIs, tool } from "ai";
import { MockLanguageModelV3 } from "ai/test";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { JobMeter, type MeterBackend } from "../../../src/engine/llm/metered.js";
import { addUsage } from "../../../src/engine/llm/prompt-cache.js";
import { llmClientFromModel, PROVIDER_OPTIONS } from "../../../src/engine/llm/provider.js";
import { resetBreakers, ResilientModel, type ChainEntry, type ModelV3 } from "../../../src/engine/llm/resilience.js";

const fast = { baseDelayMs: 1, maxDelayMs: 2, attemptTimeoutMs: 2000, deadlineMs: 10_000, breakerFailures: 99, breakerCooldownMs: 60_000 };
/** Out of credit: the chain moves to the next model at once. */
const noCredit = () => new APICallError({ message: "API error", url: "http://fake.invalid/v1", requestBodyValues: {}, statusCode: 402, responseHeaders: {}, responseBody: '{"error":{"message":"Insufficient credits"}}', isRetryable: false });
const usage = (input: number, read = 0, write = 0) => ({ inputTokens: { total: input, noCache: input - read - write, cacheRead: read, cacheWrite: write }, outputTokens: { total: 3, text: 3, reasoning: 0 } });
const textReply = (text: string, u = usage(10)) => ({ content: [{ type: "text" as const, text }], finishReason: { unified: "stop" as const, raw: "stop" }, usage: u, warnings: [] });

/** A step is an answer, or a function giving the error that attempt throws. */
type Step = (() => Error) | Record<string, unknown>;
function entry(name: string, steps: Step[]): ChainEntry {
    const m = new MockLanguageModelV3({
        doGenerate: async () => {
            const s = steps.shift()!;
            if (typeof s === "function") throw s();
            return s as never;
        },
    });
    return { name, provider: name, breakerKey: name, model: m as unknown as ModelV3 };
}
function meterRows() {
    const rows: Array<Parameters<MeterBackend["addUsage"]>[0]> = [];
    const backend: MeterBackend = { addUsage: (d) => void rows.push(d), totalsFor: () => ({ job: 0, project: 0, month: 0 }), capsFor: () => ({ caps: {}, warnPercent: 80 }), recordStop: () => {} };
    return { rows, meter: new JobMeter({ backend, jobId: "j", projectId: "p" }) };
}
const pick = (rows: ReturnType<typeof meterRows>["rows"]) => rows.map((r) => ({ model: r.model, calls: r.calls, failedCalls: r.failedCalls, inputTokens: r.inputTokens, cacheReadTokens: r.cacheReadTokens, cacheWriteTokens: r.cacheWriteTokens }));

afterEach(() => resetBreakers());

describe("usage filed under the model that answered", () => {
    it("a structured call the fallback answered: its tokens and cache reads/writes go to the fallback; the next call to the primary is the primary's", async () => {
        const chain = [entry("claude-main", [noCredit, textReply('{"a":"x"}', usage(100, 60, 20))]), entry("gpt-backup", [textReply('{"a":"y"}', usage(200, 150, 0))])];
        const { rows, meter } = meterRows();
        const llm = meter.wrap(llmClientFromModel(new ResilientModel(chain, { policy: fast, sleep: async () => {} }), "claude-main"));
        expect(await llm.object({ system: "s", prompt: "q", schema: z.object({ a: z.string() }) })).toEqual({ a: "y" });
        expect(await llm.object({ system: "s", prompt: "q", schema: z.object({ a: z.string() }) })).toEqual({ a: "x" });
        expect(pick(rows)).toEqual([
            { model: "gpt-backup", calls: 1, failedCalls: 0, inputTokens: 200, cacheReadTokens: 150, cacheWriteTokens: undefined },
            { model: "claude-main", calls: 1, failedCalls: 0, inputTokens: 100, cacheReadTokens: 60, cacheWriteTokens: 20 },
        ]);
        // Provider prompt-cache savings are not app-level avoided calls.
        for (const r of rows) expect(r.cachedCalls ?? 0).toBe(0);
    });

    it("a call that failed on every model is filed as failed under the last model tried", async () => {
        const chain = [entry("claude-main", [noCredit]), entry("gpt-backup", [noCredit])];
        const { rows, meter } = meterRows();
        const llm = meter.wrap(llmClientFromModel(new ResilientModel(chain, { policy: { ...fast, attempts: 1 }, sleep: async () => {} }), "claude-main"));
        await expect(llm.text({ system: "s", prompt: "q" })).rejects.toThrow();
        expect(pick(rows)).toEqual([{ model: "gpt-backup", calls: 1, failedCalls: 1, inputTokens: 0, cacheReadTokens: undefined, cacheWriteTokens: undefined }]);
    });

    it("the authoring agent's direct steps: a step the fallback answered is the fallback's, with its cache tokens", async () => {
        const toolCall = (i: number, u: ReturnType<typeof usage>) => ({ content: [{ type: "tool-call" as const, toolCallId: `t${i}`, toolName: "look", input: JSON.stringify({ step: i }) }], finishReason: { unified: "tool-calls" as const, raw: "tool_use" }, usage: u, warnings: [] });
        const chain = [entry("claude-main", [noCredit, textReply("done", usage(40, 30, 0))]), entry("gpt-backup", [toolCall(1, usage(50, 0, 45))])];
        const { rows, meter } = meterRows();
        const llm = meter.wrap(llmClientFromModel(new ResilientModel(chain, { policy: fast, sleep: async () => {} }), "claude-main"));
        await generateText({
            model: llm.model,
            prompt: "Scenario",
            tools: { look: tool({ description: "look", inputSchema: z.object({ step: z.number() }), execute: async () => "snapshot" }) },
            providerOptions: PROVIDER_OPTIONS,
            maxRetries: 0,
            stopWhen: stepCountIs(3),
            onStepFinish: (e) => addUsage(llm.usage, e.usage),
        });
        meter.finish();
        const tokens = (model: string) => rows.filter((r) => r.model === model).reduce((a, r) => ({ input: a.input + r.inputTokens, read: a.read + (r.cacheReadTokens ?? 0), write: a.write + (r.cacheWriteTokens ?? 0) }), { input: 0, read: 0, write: 0 });
        expect(tokens("gpt-backup")).toEqual({ input: 50, read: 0, write: 45 });
        expect(tokens("claude-main")).toEqual({ input: 40, read: 30, write: 0 });
    });
});
