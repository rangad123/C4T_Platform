/**
 * The shared "which run is going now" lookup (web/src/features/runs/runs.ts, audit web-ui-3): one failed look while a run goes must not
 * leave "a run is going" on the page for good (Run switched off, the test page never refreshed). No browser: fetch and the page's
 * window and document are stood in for, the timers are fake.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { activeStoreFor } from "../../web/src/features/runs/runs.js";

afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
});

describe("the active run after a failed look", () => {
    it("looks again, and sees the run has ended", async () => {
        vi.useFakeTimers();
        const listeners = { addEventListener: () => undefined, removeEventListener: () => undefined };
        vi.stubGlobal("window", { ...listeners, setTimeout: (f: () => void, ms: number) => setTimeout(f, ms), dispatchEvent: () => true });
        vi.stubGlobal("document", { ...listeners, hidden: false, cookie: "" });
        const answers: Array<() => Response> = [
            () => Response.json([{ jobId: "j1", status: "VALIDATING" }]),
            () => new Response("<html>502 Bad Gateway</html>", { status: 502 }),
            () => Response.json([{ jobId: "j1", status: "COMPLETED" }]),
        ];
        vi.stubGlobal("fetch", async () => (answers.shift() ?? (() => Response.json([])))());

        const store = activeStoreFor("p-web-ui-3");
        const off = store.subscribe(() => undefined);
        await vi.advanceTimersByTimeAsync(0);
        expect(store.get()?.jobId).toBe("j1");
        // The next look (3 s on) fails; the one after it sees the run finished.
        await vi.advanceTimersByTimeAsync(3000);
        await vi.advanceTimersByTimeAsync(10_000);
        expect(store.get()).toBeUndefined();
        off();
    });
});
