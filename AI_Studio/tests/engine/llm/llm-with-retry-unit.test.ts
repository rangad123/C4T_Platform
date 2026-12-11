import { describe, expect, it } from "vitest";
import { withRetry } from "../../../src/engine/llm/provider.js";

describe("withRetry", () => {
    it("does not retry an unparsable structured answer", async () => {
        let calls = 0;
        await expect(
            withRetry(async () => {
                calls++;
                throw new Error("No object generated: could not parse the response.");
            }),
        ).rejects.toThrow(/No object generated/);
        expect(calls).toBe(1);
    });

    it("retries a rate limit", async () => {
        let calls = 0;
        const out = await withRetry(async () => {
            if (++calls === 1) throw new Error("Rate limit exceeded");
            return "ok";
        }, 2);
        expect(out).toBe("ok");
        expect(calls).toBe(2);
    });
});
