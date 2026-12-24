/**
 * useFetch's loop (web/src/lib/hooks.ts startPolling): a reload made while a poll is still out. The older answer, which arrives last,
 * must not replace the newer one, and polling must go on as one chain. No browser: fetch and the timers are stood in for.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { startPolling } from "../../web/src/lib/hooks.js";

afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
});

describe("a reload during a poll", () => {
    it("shows the newer answer, and keeps one polling chain", async () => {
        vi.useFakeTimers();
        const listeners = { addEventListener: () => undefined, removeEventListener: () => undefined };
        vi.stubGlobal("window", { ...listeners, setTimeout: (f: () => void, ms: number) => setTimeout(f, ms) });
        vi.stubGlobal("document", { ...listeners, hidden: false, cookie: "" });
        const out: Array<(r: Response) => void> = [];
        let calls = 0;
        vi.stubGlobal("fetch", () => new Promise<Response>((res) => (calls++, out.push(res))));
        const shown: string[] = [];
        const p = startPolling<{ s: string }>("/x", () => () => 1000, (d) => shown.push(d.s), () => undefined);

        const poll = p.run(); // a poll goes out, saying "running"
        const reload = p.run(); // the person acts; the reload goes out
        out[1]!(Response.json({ s: "stopped" }));
        await reload;
        out[0]!(Response.json({ s: "running" })); // the older answer comes last
        await poll;
        expect(shown).toEqual(["stopped"]);

        calls = 0;
        await vi.advanceTimersByTimeAsync(1000);
        expect(calls).toBe(1); // one chain, not two
        p.stop();
    });
});
