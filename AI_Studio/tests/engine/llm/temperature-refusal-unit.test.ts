/**
 * Only a provider's refusal of the temperature setting is asked again without it. An answer that was unusable twice is already a
 * failure: its words may mention a field called "temperature" (a weather page's data), and asking the whole call again would pay for
 * two more AI calls and switch the setting off for every later call of the job.
 *
 *   node scripts/with-lock.mjs q5 -- npx vitest run -c vitest.fast.config.ts tests/engine/llm/temperature-refusal-unit.test.ts
 */
import { MockLanguageModelV3 } from "ai/test";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { llmClientFromModel } from "../../../src/engine/llm/provider.js";
import { ResilientModel, type ModelV3 } from "../../../src/engine/llm/resilience.js";

const reply = (text: string) => ({
    content: [{ type: "text" as const, text }],
    finishReason: { unified: "stop" as const, raw: "stop" },
    usage: { inputTokens: { total: 7, noCache: 7, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 3, text: 3, reasoning: 0 } },
    warnings: [],
});
const fast = { baseDelayMs: 1, maxDelayMs: 2, attemptTimeoutMs: 2000, deadlineMs: 10_000, breakerFailures: 3, breakerCooldownMs: 60_000 };

describe("a temperature that is not refused", () => {
    it("an answer that is unusable twice costs two AI calls, not four", async () => {
        let calls = 0;
        const m = new MockLanguageModelV3({
            doGenerate: async () => {
                calls++;
                return reply(JSON.stringify({ temperature: "warm" }));
            },
        });
        const llm = llmClientFromModel(new ResilientModel([{ name: "m", provider: "x", breakerKey: "x-temp", model: m as unknown as ModelV3 }], { policy: fast }), "m");
        await expect(llm.object({ system: "s", prompt: "p", schema: z.object({ temperature: z.number() }), purpose: "planning" })).rejects.toThrow();
        // The first answer and the one re-ask: nothing more.
        expect(calls).toBe(2);
    });
});
