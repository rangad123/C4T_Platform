/**
 * The Workspace, the project list and the Quality card say what the newest results say (round 11), without a browser:
 *
 *   - the Workspace shows each agent once: what needs attention first, then the other results, then the agents that never ran with Run only;
 *   - "Details expired." (what retention leaves of a reason) is said in words; how work moves between agents is folded;
 *   - the Quality card leaves out zeros and empty lists, and is not there when nothing is left;
 *   - a project's row says "Needs attention", "Nothing to fix" or "Last run failed" with the Workspace's own line, never a count of its own
 *     or a pipeline stage, and names the agent when it has several.
 */
import { createElement, type FunctionComponent } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { answers } from "../fixtures/web-screen.js";

vi.mock("../../web/src/lib/hooks.js", async (orig) => ({ ...(await orig<object>()), ...(await import("../fixtures/web-screen.js")) }));
(globalThis as { location?: unknown }).location ??= { hash: "" };

const { Workspace } = await import("../../web/src/features/agent-workspace/WorkspacePage.js");
const { groupOf } = await import("../../web/src/features/agent-workspace/workspace.js");
const { QualityCard } = await import("../../web/src/features/dashboard/QualityCard.js");
const { rowStatus } = await import("../../web/src/pages/Home.js");

const render = (c: unknown, props: Record<string, unknown>) => renderToStaticMarkup(createElement(c as FunctionComponent<Record<string, unknown>>, props));
beforeEach(() => answers.clear());

const job = (status: string, error: string | null = null) => ({ jobId: "j1", status, error, createdAt: "2026-11-26T10:00:00Z", finishedAt: "2026-11-26T10:10:00Z", progress: {}, counters: {} });
const agent = (id: string, name: string, status: string, lastRun: unknown = null, headline: string | null = null, attention = false) => ({ id, name, summary: `${name} summary.`, status, needs: [], runs: lastRun ? 1 : 0, lastRun, headline, attention });
const detail = { id: "p1", name: "Shop", testingModes: ["agent"], platforms: ["web"], application: null, mobile: null, latestJob: null, suites: [], test_count: 0, validated_count: 0, created_at: "2026-11-20T00:00:00Z" };

describe("the Workspace", () => {
    it("shows each agent once: what needs attention, then other results, then the ones that never ran", () => {
        answers.set("/projects/p1/workspace", {
            workspace: true,
            agents: [
                agent("ux", "UX Testing Agent", "not-run"),
                agent("security", "Security Testing Agent", "done", job("COMPLETED"), "14 of 14 checks passed"),
                agent("api", "API Testing Agent", "done", job("PARTIALLY_COMPLETED", "Details expired."), "39 API tests: 33 passed, 6 failed", true),
                agent("accessibility", "Accessibility Testing Agent", "failed", job("FAILED", "Details expired."), null, true),
            ],
        });
        const html = render(Workspace, { id: "p1", p: detail, needsSecrets: [] });
        expect([...html.matchAll(/data-agent="([^"]+)"/g)].map((m) => m[1])).toEqual(["api", "accessibility", "security", "ux"]);
        for (const title of ["Needs attention", "Running or finished", "Not run yet"]) expect(html).toContain(`aria-label="${title}"`);
        expect(html).not.toContain("Details expired.");
        expect(html).toContain("The reason is no longer kept");
        const row = (id: string) => html.slice(html.indexOf(`data-agent="${id}"`)).split("</article>")[0]!;
        // A result opens its agent and does not repeat what the agent is for; one that never ran says it, and runs.
        expect(row("api")).toContain("39 API tests: 33 passed, 6 failed");
        expect(row("api")).not.toContain("summary.");
        expect(row("api")).toMatch(/Open<span/);
        expect(row("api")).not.toMatch(/Run<span/);
        expect(row("ux")).toContain("UX Testing Agent summary.");
        expect(row("ux")).toMatch(/Run<span/);
        expect(row("ux")).not.toMatch(/Open<span/);
        expect(html).toMatch(/<details class="disclosure"><summary>(?:(?!<\/summary>).)*How work moves between agents/);
    });

    it("groups by the server's answer, and an agent that never ran is not run yet whatever it misses", () => {
        const a = (status: string, attention: boolean) => groupOf({ status, lastRun: job("COMPLETED"), attention } as never);
        for (const status of ["done", "stopped", "failed", "not-started", "needs-input"]) expect(a(status, true)).toBe("attention");
        for (const status of ["running", "done", "stopped"]) expect(a(status, false)).toBe("other");
        expect(groupOf({ status: "needs-input", lastRun: null, attention: false })).toBe("not-run");
        expect(groupOf({ status: "not-run", lastRun: null, attention: false })).toBe("not-run");
    });
});

describe("the Quality card", () => {
    const quality = (numbers: object, areas: unknown[] = []) => ({
        card: { numbers: { confirmed: 0, reopened: 0, passRate: 84.6, workflowSteps: null, hoursToConfirm: null, pullRequests: 0, ...numbers }, areas: { total: areas.length, items: areas }, flaky: { total: 0, items: [] }, weeks: 4, runs: 10 },
        history: { stability: { runs: 3 } },
    });
    it("leaves out zeros and empty lists, and on the Workspace the pass rate too", () => {
        answers.set("/projects/p1/quality", quality({}));
        expect(render(QualityCard, { projectId: "p1", passRate: false })).toBe("");
        const html = render(QualityCard, { projectId: "p1" });
        expect(html).toContain("84.6%");
        for (const gone of ["Bugs confirmed", "Came back after a fix", "Areas that keep failing", "Unreliable tests", "None"]) expect(html).not.toContain(gone);
    });
    it("keeps what there is something to say about", () => {
        answers.set("/projects/p1/quality", quality({ confirmed: 2, reopened: 1 }, [{ area: "/cart", runs: 2, tests: 1, testId: "t1" }]));
        const html = render(QualityCard, { projectId: "p1", passRate: false });
        for (const kept of ["Bugs confirmed", "Came back after a fix", "Areas that keep failing", "/cart"]) expect(html).toContain(kept);
        expect(html).not.toContain("Pass rate");
    });
});

describe("a project's row", () => {
    const names = new Map([["api", "API"], ["accessibility", "Accessibility"], ["security", "Security"], ["responsive-ui", "Responsive UI"], ["test-generation", "Test Case Generation"]]);
    const run = (agentId: string | null, status: string, error: string | null = null) => ({ agentId, jobId: "j1", status, error });
    /** An agent's Workspace card. */
    const card = (id: string, status: string, attention: boolean, headline: string | null, needs: string[] = []) => ({ id, status, attention, headline, needs });
    const row = (runs: Array<ReturnType<typeof run>>, agents: string[] = [], cards: Array<ReturnType<typeof card>> = [], more: object = {}) =>
        rowStatus({ id: "p1", name: "Shop", created_at: "2026-12-01T00:00:00Z", test_count: 0, validated_count: 0, url: "https://shop.example", testingModes: ["agent"], platforms: ["web"], last_job_status: runs[0]!.status, last_job_mode: null, latest_runs: runs, ...more } as never, undefined, agents as never, names as never, cards as never);

    it("one agent: the Workspace's own line and mark", () => {
        // Seen on production: the list said "14 of 14 checks did not pass" of checks that never ran.
        const untested = "Nothing looks broken on desktop, 10 of 14 pages on 1 of 3 screen sizes";
        expect(row([run("responsive-ui", "PARTIALLY_COMPLETED")], ["responsive-ui"], [card("responsive-ui", "done", true, untested)])).toMatchObject({ word: "Needs attention", tone: "warning", line: untested });
        // A clean newest run does not hide what an earlier one left open.
        expect(row([run("security", "COMPLETED")], ["security"], [card("security", "done", true, "Problems: 1 low. 6 of 7 checks passed")])).toMatchObject({ word: "Needs attention", line: "Problems: 1 low. 6 of 7 checks passed" });
        // Everything it found was dealt with.
        expect(row([run("security", "PARTIALLY_COMPLETED")], ["security"], [card("security", "done", false, "13 of 14 checks passed")])).toMatchObject({ word: "Nothing to fix", tone: "success", line: "13 of 14 checks passed" });
        expect(row([run("api", "COMPLETED")], ["api"], [card("api", "needs-input", true, null, ["The API Testing Agent needs the API documentation."])])).toMatchObject({ word: "Needs attention", line: "The API Testing Agent needs the API documentation." });
        expect(row([run("test-generation", "COMPLETED")], ["test-generation"], [card("test-generation", "done", false, "79 test cases for 40 pages")])).toMatchObject({ word: "Test cases written" });
    });

    it("an answer that could not be read is not called clean", () => {
        for (const status of ["COMPLETED", "PARTIALLY_COMPLETED"]) expect(row([run("security", status)], ["security"])).toMatchObject({ word: "Last run finished", tone: "neutral", line: undefined });
    });

    it("a failed run is a failed run, never a failed exploration, and says what was found", () => {
        expect(row([run("api", "FAILED", "Details expired.")], ["api"], [card("api", "failed", true, "4 API calls have a problem. 17 of 23 checks passed")])).toMatchObject({ word: "Last run failed", tone: "danger", line: "4 API calls have a problem. 17 of 23 checks passed" });
        expect(row([run("api", "FAILED", "Worker lost")], ["api"], [card("api", "failed", true, null)])).toMatchObject({ word: "Last run failed", line: undefined });
        // A run a person stopped did not fail; what it kept may still need a look, as in the Workspace.
        expect(row([run("api", "FAILED", "Cancelled")], ["api"], [card("api", "stopped", false, null)])).toMatchObject({ word: "Stopped", tone: "neutral" });
        expect(row([run("api", "FAILED", "Cancelled")], ["api"], [card("api", "stopped", true, "1 thing to check. 2 of 3 checks passed")])).toMatchObject({ word: "Needs attention", line: "1 thing to check. 2 of 3 checks passed" });
        expect(row([run(null, "FAILED", "Cancelled")])).toEqual({ job: { status: "FAILED", error: "Cancelled" } });
        expect(row([run(null, "FAILED", "Worker lost")])).toMatchObject({ word: "Last run failed" });
    });

    it("several agents: how many failed and which, with what the others found", () => {
        const all = ["api", "accessibility", "security", "localization", "test-generation"];
        const api = card("api", "done", true, "Not fully tested: the sign-in did not work. 31 of 39 checks passed");
        expect(row([run("accessibility", "FAILED", "Details expired."), run("api", "PARTIALLY_COMPLETED")], all, [card("accessibility", "failed", true, null), api])).toMatchObject({
            word: "1 of 5 agents failed",
            tone: "danger",
            line: "Accessibility: last run failed · API: Not fully tested: the sign-in did not work. 31 of 39 checks passed",
        });
        const clean = card("security", "done", false, "14 of 14 checks passed");
        expect(row([run("security", "COMPLETED"), run("api", "PARTIALLY_COMPLETED")], all, [clean, api])).toMatchObject({ word: "Needs attention", line: "API: Not fully tested: the sign-in did not work. 31 of 39 checks passed" });
        // An agent the project no longer has says nothing about it.
        expect(row([run("localization", "FAILED", "Worker lost"), run("security", "COMPLETED")], ["api", "security"], [clean])).toMatchObject({ word: "Nothing to fix" });
    });

    it("a project of test scripts says what its tests say", () => {
        const code = { testingModes: ["code"], test_count: 4, validated_count: 4 };
        expect(row([run(null, "COMPLETED")], [], [], code)).toMatchObject({ word: "All tests pass" });
        expect(row([run(null, "COMPLETED")], [], [], { ...code, validated_count: 3 })).toMatchObject({ word: "Last run passed" });
        expect(row([run(null, "PARTIALLY_COMPLETED")], [], [], { ...code, validated_count: 3 })).toMatchObject({ word: "Some tests need a look" });
    });
});
