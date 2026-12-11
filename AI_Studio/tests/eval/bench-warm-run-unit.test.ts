/**
 * The discovery bench's --warm-run (Knowledge & Caching Phase 3, PHASE_3_DESIGN.md §7.3): each app's project is explored once, unscored,
 * before the scored exploration, so detection is scored with caching in play; the on and off arms use the repeat bench's switches. The
 * warm run's AI use is taken off the app's numbers, and the scorer is unchanged. A stub platform client; no app or model.
 */
import { describe, expect, it } from "vitest";
import { parseBenchArgs } from "../../src/eval/bench/cli.js";
import { lessUsage, warmExploration } from "../../src/eval/bench/controller.js";
import type { PlatformClient } from "../../src/eval/client.js";

const signal = new AbortController().signal;

describe("--warm-run options", () => {
    it("takes the arm, on or off, and gives each arm a results folder of its own", () => {
        const on = parseBenchArgs(["--warm-run", "on"]);
        const off = parseBenchArgs(["--warm-run", "off"]);
        expect(on.warmRun).toBe("on");
        expect(off.warmRun).toBe("off");
        expect(on.out).toMatch(/bench-warm-on$/);
        expect(off.out).toMatch(/bench-warm-off$/);
        expect(parseBenchArgs([]).warmRun).toBeUndefined();
        expect(parseBenchArgs([]).out).toMatch(/bench$/);
    });

    it("refuses another arm and refuses to record a warm trial as the baseline", () => {
        expect(() => parseBenchArgs(["--warm-run", "maybe"])).toThrow(/--warm-run is on or off/);
        expect(() => parseBenchArgs(["--warm-run", "on", "--baseline"])).toThrow(/cannot be recorded as the baseline/);
    });
});

describe("the warm run", () => {
    /** A project whose exploration runs for two polls, and whose usage records settle one read after the job ends. */
    function platform(final: "COMPLETED" | "FAILED") {
        const sent: Array<{ method: string; url: string; body?: unknown }> = [];
        let polls = 0;
        let usageReads = 0;
        const client = {
            mode: "in-process",
            call: async (method: string, url: string, body?: unknown) => {
                sent.push({ method, url, body });
                if (method === "POST") return { status: 202, body: { jobId: "warm-1" } };
                if (url.startsWith("/api/test-generation/")) return { status: 200, body: { status: ++polls < 3 ? "RUNNING" : final, ...(final === "FAILED" ? { error: "no model" } : {}) } };
                // The analysis after the exploration lands on the project a moment later: 4 calls, then 6, then 6.
                usageReads++;
                return { status: 200, body: { totals: { calls: usageReads === 1 ? 4 : 6, inputTokens: 600, outputTokens: 60, cacheReadTokens: 100, cacheWriteTokens: 50, cost: 0.006 } } };
            },
        } as unknown as PlatformClient;
        return { client, sent };
    }

    it("explores the project once with the exploration it is given and returns the project's settled AI use", async () => {
        const { client, sent } = platform("COMPLETED");
        const body = { url: "http://localhost:1/", plan: true, targets: ["web", "api"] };
        const w = await warmExploration(client, "p1", body, { pollMs: 1 }, signal, () => undefined, "2026-11-20T10:00:00.000Z");
        expect(sent.filter((x) => x.method === "POST")).toEqual([{ method: "POST", url: "/api/projects/p1/test-generation", body }]);
        expect(w.jobId).toBe("warm-1");
        expect(w.usage).toEqual({ aiCalls: 6, inputTokens: 600, outputTokens: 60, cacheReadTokens: 100, cacheWriteTokens: 50, cost: 0.006 });
        expect(sent.some((x) => /^\/api\/usage\?projectId=p1&from=2026-11-20&to=/.test(x.url))).toBe(true);
    });

    it("stops the app when the warm run fails: an unmatched scored run is not scored", async () => {
        const { client } = platform("FAILED");
        await expect(warmExploration(client, "p1", {}, { pollMs: 1 }, signal, () => undefined, new Date().toISOString())).rejects.toThrow(/The warm run failed: no model/);
    });

    it("its AI use is taken off the app's records, field by field, never below 0", () => {
        const app = { aiCalls: 50, inputTokens: 9000, outputTokens: 900, cacheReadTokens: 400, cacheWriteTokens: 100, cost: 0.05 };
        const warm = { aiCalls: 6, inputTokens: 600, outputTokens: 60, cacheReadTokens: 100, cacheWriteTokens: 150, cost: 0.006 };
        const left = lessUsage(app, warm);
        expect(left).toMatchObject({ aiCalls: 44, inputTokens: 8400, outputTokens: 840, cacheReadTokens: 300, cacheWriteTokens: 0 });
        expect(left.cost).toBeCloseTo(0.044, 10);
        expect(lessUsage({ ...app, cost: null }, warm).cost).toBeNull();
    });
});
