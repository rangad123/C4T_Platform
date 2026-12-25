/**
 * `ai-test run --server` while it waits for the run (quality round 3, pipelines-4), against a stand-in platform on a port (no browser,
 * no real platform): a status read that fails for a moment (a platform restart, a proxy answering 502) is asked again, and a command that
 * ends before the run does stops that run, so the next pipeline run is not refused because this one is still going.
 */
import http from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { parseCli } from "../../src/cli/args.js";
import { runCommand } from "../../src/cli/run.js";

type Answer = [number, unknown];
let close: (() => void) | undefined;
afterEach(() => close?.());

/** A platform with one project, one test and one run "j1", whose status reads answer `polls` in turn (the last one repeats). */
async function platform(polls: Answer[], starts: Answer[] = [[202, { jobId: "j1", testCount: 1 }]]) {
    const seen: string[] = [];
    let n = 0;
    let starting = 0;
    const routes: Record<string, () => Answer> = {
        "GET /api/projects?archived=include": () => [200, [{ id: "p1", name: "Shop" }]],
        "POST /api/projects/p1/validation": () => starts[Math.min(starting++, starts.length - 1)]!,
        "POST /api/projects/p1/test-generation": () => starts[Math.min(starting++, starts.length - 1)]!,
        "GET /api/test-generation/j1": () => polls[Math.min(n++, polls.length - 1)]!,
        "DELETE /api/test-generation/j1": () => [200, { cancelled: true }],
        "GET /api/projects/p1/tests": () => [200, [{ id: "t1", testId: "API-001", title: "Health", suite: "API", kind: "api", type: "functional", priority: "high", validationStatus: "VALIDATED", validationReason: null, severity: null, attempts: 1 }]],
        "GET /api/projects/p1/tests?jobId=j1": () => [200, []],
        "GET /api/projects/p1/runs/j1": () => [200, { heldBack: [] }],
        "GET /api/tests/t1": () => [200, { executions: [{ jobId: "j1", durationMs: 5, steps: [], artifacts: [] }] }],
    };
    const server = http.createServer((req, res) => {
        const key = `${req.method} ${req.url}`;
        seen.push(key);
        req.resume();
        const [code, body] = routes[key]?.() ?? [404, { error: "Not found" }];
        res.writeHead(code, { "content-type": "application/json" }).end(JSON.stringify(body));
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    close = () => server.close();
    return { url: `http://127.0.0.1:${(server.address() as { port: number }).port}`, seen };
}

const run = (url: string, extra: string[] = []) => {
    const parsed = parseCli(["run", "--server", url, "--project", "Shop", ...extra]);
    if (parsed.command !== "run") throw new Error("not a run");
    const lines: string[] = [];
    return { lines, done: runCommand(parsed.args, { env: {}, out: (l) => lines.push(l), err: (l) => lines.push(l) }) };
};

describe("starting while the project is busy", () => {
    it("waits for the run that holds the project, then runs", async () => {
        const p = await platform([[200, { status: "COMPLETED", error: null }]], [
            [409, { error: "Job j0 is still VALIDATING; wait for it to finish or cancel it" }],
            [202, { jobId: "j1", testCount: 1 }],
        ]);
        const { done, lines } = run(p.url);
        expect(await done).toBe(0);
        expect(p.seen.filter((s) => s === "POST /api/projects/p1/validation")).toHaveLength(2);
        expect(lines.join("\n")).toContain("The project is busy with another run");
    }, 30_000);

    it("an analysis (--analyze) waits for the run that holds the project too", async () => {
        const p = await platform([[200, { status: "COMPLETED", error: null }]], [
            [409, { error: "Job j0 is still DISCOVERING; wait for it to finish or cancel it" }],
            [202, { jobId: "j1" }],
        ]);
        const { done, lines } = run(p.url, ["--analyze", "--url", "https://shop.example.com"]);
        await done.catch(() => undefined);
        expect(p.seen.filter((s) => s === "POST /api/projects/p1/test-generation")).toHaveLength(2);
        expect(p.seen).toContain("GET /api/test-generation/j1");
        expect(lines.join("\n")).toContain("The project is busy with another run");
    }, 30_000);

    it("does not wait for any other refusal", async () => {
        const p = await platform([[200, { status: "COMPLETED", error: null }]], [[409, { error: "No tests can run here" }]]);
        const { done } = run(p.url);
        await expect(done).rejects.toThrow("No tests can run here");
        expect(p.seen.filter((s) => s === "POST /api/projects/p1/validation")).toHaveLength(1);
    }, 30_000);
});

describe("waiting for the run", () => {
    it("asks again after a 502 and reports the run's result", async () => {
        const p = await platform([
            [200, { status: "VALIDATING", error: null }],
            [502, { error: "Bad Gateway" }],
            [200, { status: "COMPLETED", error: null }],
        ]);
        const { done } = run(p.url);
        expect(await done).toBe(0);
        expect(p.seen.filter((s) => s === "GET /api/test-generation/j1")).toHaveLength(3);
        expect(p.seen).not.toContain("DELETE /api/test-generation/j1");
    }, 30_000);

    it("stops the run when it gives up waiting", async () => {
        const p = await platform([
            [200, { status: "VALIDATING", error: null }],
            [403, { error: "You may not read this run" }],
        ]);
        const { done } = run(p.url);
        await expect(done).rejects.toThrow("You may not read this run");
        expect(p.seen.at(-1)).toBe("DELETE /api/test-generation/j1");
    }, 30_000);
});
