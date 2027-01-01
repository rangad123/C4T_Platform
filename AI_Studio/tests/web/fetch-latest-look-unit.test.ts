/**
 * useFetch's loop (web/src/lib/hooks.ts startPolling): a reload made while a poll is still out. The older answer, which arrives last,
 * must not replace the newer one, and polling must go on as one chain. No browser: fetch and the timers are stood in for.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { refreshUnder, startPolling } from "../../web/src/lib/hooks.js";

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

describe("something on the page changed what other parts of it read", () => {
    it("the reads under that address ask again and keep their answer until then; an unrelated or closed one does not", async () => {
        vi.stubGlobal("window", { setTimeout: (f: () => void, ms: number) => setTimeout(f, ms) });
        vi.stubGlobal("document", { cookie: "" });
        const asked: string[] = [];
        let n = 0;
        vi.stubGlobal("fetch", async (url: string) => (asked.push(String(url).replace(/^.*\/api/, "")), n++ < 4 ? Response.json({ n }) : Response.json({ error: "down" }, { status: 500 })));
        const paths = ["/projects/p1/workspace?agent=ux", "/projects/p1/workspace/ux/outcome", "/projects/p2/workspace/ux/outcome", "/projects/p1/workspace/ux/report"];
        const shown: unknown[] = [];
        const reads = paths.map((path) => startPolling(path, () => undefined, (d) => shown.push(d), () => undefined));
        for (const r of reads) await r.run();
        reads[3]!.stop();
        asked.length = 0;
        refreshUnder("/projects/p1/workspace");
        await vi.waitFor(() => expect(asked).toEqual(paths.slice(0, 2)));
        // Its own answers stay: nothing was shown in their place by asking, and a failed look changes nothing.
        expect(shown).toHaveLength(4);
        for (const r of reads) r.stop();
    });
});
