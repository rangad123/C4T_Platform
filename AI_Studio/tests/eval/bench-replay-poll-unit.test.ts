/**
 * The benchmark's replays (eval/bench/controller.ts `replay`) notice a finished replay job within 100 ms. The per-seed pin stage runs
 * hundreds of 1–3 s jobs one after another (shop: 580–640 per trial), and a 1 s status poll left about half a second idle after each.
 * A scripted platform client and fake timers: no platform, no browser, no AI.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Answer, PlatformClient } from "../../src/eval/client.js";
import { replay } from "../../src/eval/bench/controller.js";

afterEach(() => vi.useRealTimers());

describe("replay polling", () => {
    it("reads the verdict within 100 ms of the job finishing", async () => {
        vi.useFakeTimers();
        let reads = 0;
        const client: PlatformClient = {
            mode: "in-process",
            upload: async () => ({ status: 500, body: null }),
            async call(method, url): Promise<Answer> {
                if (method === "POST") return { status: 202, body: { jobId: "j1" } };
                if (url.startsWith("/api/test-generation/")) return { status: 200, body: { status: ++reads >= 3 ? "COMPLETED" : "RUNNING" } };
                return { status: 200, body: { tests: [{ id: "t1", state: "failed" }] } };
            },
        };
        let verdicts: Map<string, string> | undefined;
        void replay(client, "p1", ["t1"], {} as never, new AbortController().signal).then((v) => (verdicts = v));
        // The job finishes at the third status read: two polls in, so well under one 1 s poll.
        await vi.advanceTimersByTimeAsync(250);
        expect(verdicts?.get("t1")).toBe("failed");
        expect(reads).toBe(3);
    });

    it("says it is still running every 2 minutes, so with-lock does not stop a long silent stage", async () => {
        vi.useFakeTimers();
        const client: PlatformClient = {
            mode: "in-process",
            upload: async () => ({ status: 500, body: null }),
            async call(method, url): Promise<Answer> {
                if (method === "POST") return { status: 202, body: { jobId: "j1" } };
                if (url.startsWith("/api/test-generation/")) return { status: 200, body: { status: "RUNNING" } };
                return { status: 200, body: { tests: [] } };
            },
        };
        const lines: string[] = [];
        const stop = new AbortController();
        const done = replay(client, "p1", ["t1"], { log: (l: string) => lines.push(l) } as never, stop.signal).catch(() => undefined);
        await vi.advanceTimersByTimeAsync(5 * 60_000);
        stop.abort();
        await vi.advanceTimersByTimeAsync(200);
        await done;
        expect(lines).toEqual(["  replay still running, 120 s", "  replay still running, 240 s"]);
    });
});
