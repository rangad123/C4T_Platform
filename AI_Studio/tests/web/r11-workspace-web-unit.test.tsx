/**
 * The Workspace, the project list and the Quality card say what the newest results say (round 11), without a browser:
 *
 *   - the Workspace shows each agent once: what needs attention first, then the other results, then the agents that never ran with Run only;
 *   - "Details expired." (what retention leaves of a reason) is said in words; how work moves between agents is folded;
 *   - the Quality card leaves out zeros and empty lists, and is not there when nothing is left;
 *   - a project's row says "Problems found", "Nothing to fix" or "Last run failed" with what was found, never a pipeline stage, and names
 *     the agent when it has several; a failed run that saved results says both.
 */
import { createElement, type FunctionComponent } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { pagesCheckedNote, pagesNotCheckedNote } from "../../src/platform/testing-agents/rule-based.js";

const answers = new Map<string, unknown>();
vi.mock("../../web/src/lib/hooks.js", async (orig) => ({
    ...(await orig<typeof import("../../web/src/lib/hooks.js")>()),
    useFetch: (path: string | null) => ({ data: path === null ? undefined : answers.get(path), error: undefined, loading: false, reload: async () => undefined }),
}));
(globalThis as { location?: unknown }).location ??= { hash: "" };

const { Workspace } = await import("../../web/src/features/agent-workspace/WorkspacePage.js");
const { groupOf } = await import("../../web/src/features/agent-workspace/workspace.js");
const { QualityCard } = await import("../../web/src/features/dashboard/QualityCard.js");
const { rowStatus } = await import("../../web/src/pages/Home.js");

const render = (c: unknown, props: Record<string, unknown>) => renderToStaticMarkup(createElement(c as FunctionComponent<Record<string, unknown>>, props));
beforeEach(() => answers.clear());

const job = (status: string, error: string | null = null) => ({ jobId: "j1", status, error, createdAt: "2026-11-26T10:00:00Z", finishedAt: "2026-11-26T10:10:00Z", progress: {}, counters: {} });
const agent = (id: string, name: string, status: string, lastRun: unknown = null, headline: string | null = null) => ({ id, name, summary: `${name} summary.`, status, needs: [], runs: lastRun ? 1 : 0, lastRun, headline });
const detail = { id: "p1", name: "Shop", testingModes: ["agent"], platforms: ["web"], application: null, mobile: null, latestJob: null, suites: [], test_count: 0, validated_count: 0, created_at: "2026-11-20T00:00:00Z" };

describe("the Workspace", () => {
    it("shows each agent once: what needs attention, then other results, then the ones that never ran", () => {
        answers.set("/projects/p1/workspace", {
            workspace: true,
            agents: [
                agent("ux", "UX Testing Agent", "not-run"),
                agent("security", "Security Testing Agent", "done", job("COMPLETED"), "14 of 14 checks passed"),
                agent("api", "API Testing Agent", "done", job("PARTIALLY_COMPLETED", "Details expired."), "39 API tests: 33 passed, 6 failed"),
                agent("accessibility", "Accessibility Testing Agent", "failed", job("FAILED", "Details expired.")),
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

    it("an agent whose findings were all dealt with is not in Needs attention; one with findings to review is, whatever its newest run says", () => {
        const a = (status: string, run: string, headline: string) => groupOf({ status, lastRun: job(run), headline } as never);
        expect(a("done", "PARTIALLY_COMPLETED", "Nothing to review, 4 pages in 3 languages")).toBe("other");
        expect(a("done", "PARTIALLY_COMPLETED", "No layout issues, 4 pages on 3 screen sizes")).toBe("other");
        // Every agent's own line for "something to do" (agent-outcomes `headline`), whatever the run's status.
        for (const line of ["4 API calls have a problem. 17 of 23 checks passed", "3 problems in 2 API calls. 1 of 4 checks passed", "1 thing to check. 2 of 3 checks passed", "Not fully tested: the sign-in did not work. 3 of 6 checks passed", "Problems: 1 low. 6 of 7 checks passed", "1 access problem not verified yet. 8 of 9 checks passed", "9 of 9 checks passed, 1 confirmed finding still open", "9 pages timed, 1 thing to fix", "5 things to fix on 1 page, 12 pages checked", "2 layout problems, 4 pages on 3 screen sizes"])
            expect([line, a("done", "COMPLETED", line)]).toEqual([line, "attention"]);
        for (const line of ["Nothing to fix. 14 of 14 checks passed", "No problem found, 2 checks without a clear answer", "14 of 14 checks passed", "9 pages timed", "79 test cases for 40 pages"]) expect([line, a("done", "COMPLETED", line)]).toEqual([line, "other"]);
        expect(a("done", "COMPLETED", "42 findings to review, 4 pages in 3 languages")).toBe("attention");
        expect(a("done", "COMPLETED", "3 pages, 2 test cases")).toBe("other");
        expect(a("running", "VALIDATING", "42 findings to review")).toBe("other");
        expect(a("not-started", "FAILED", "")).toBe("attention");
        expect(a("needs-input", "COMPLETED", "")).toBe("attention");
        // Never run and missing an input: still not run yet, with its need and Run.
        expect(groupOf({ status: "needs-input", lastRun: null, headline: null })).toBe("not-run");
        expect(a("stopped", "FAILED", "")).toBe("other");
        // A stopped run keeps what it found, and a run that got no answer for part of it is never a clean one.
        expect(a("stopped", "FAILED", "Problems: 3 critical. 5 of 8 checks passed")).toBe("attention");
        for (const line of ["Nothing was checked, 14 pages", "Nothing to fix, 1 page checked, 9 pages not checked", "No problem found, 12 checks without a clear answer. 0 of 12 checks passed", "No API call was tested"]) expect([line, a("done", "PARTIALLY_COMPLETED", line)]).toEqual([line, "attention"]);
        expect(a("done", "COMPLETED", "1 page looks different from the approved picture, 4 pages on 3 screen sizes")).toBe("attention");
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
    const names = new Map([["api", "API"], ["accessibility", "Accessibility"], ["security", "Security"], ["localization", "Localization"], ["test-generation", "Test Case Generation"]]);
    const run = (agentId: string | null, status: string, more: object = {}) => ({ agentId, status, error: null, checks: null, saved: false, ...more });
    const row = (runs: Array<ReturnType<typeof run>>, agents: string[] = [], more: object = {}) =>
        rowStatus({ id: "p1", name: "Shop", created_at: "2026-12-01T00:00:00Z", test_count: 0, validated_count: 0, url: "https://shop.example", testingModes: ["agent"], platforms: ["web"], last_job_status: runs[0]!.status, last_job_mode: null, latest_runs: runs, ...more } as never, undefined, agents as never, names as never);
    const checks = (total: number, found: number, unclear = 0) => ({ checks: { total, found, unclear }, saved: true });

    it("one agent: what its newest run found, in words", () => {
        expect(row([run("security", "PARTIALLY_COMPLETED", { ...checks(28, 8), error: "Details expired." })], ["security"])).toMatchObject({ word: "Problems found", tone: "warning", line: "8 of 28 checks did not pass" });
        expect(row([run("security", "COMPLETED", checks(14, 0))], ["security"], { test_count: 14, validated_count: 14 })).toMatchObject({ word: "Nothing to fix", tone: "success", line: "14 checks passed" });
        expect(row([run("localization", "PARTIALLY_COMPLETED", { error: pagesCheckedNote(42) })], ["localization"])).toMatchObject({ word: "Problems found", line: "42 findings to review" });
        expect(row([run("localization", "PARTIALLY_COMPLETED", { error: pagesNotCheckedNote(2, 12, "") })], ["localization"])).toMatchObject({ word: "Needs a look", line: "2 pages not checked" });
        expect(row([run("test-generation", "COMPLETED")], ["test-generation"])).toMatchObject({ word: "Test cases written" });
    });

    it("checks of earlier runs that do not pass are not hidden by a clean newest run", () => {
        expect(row([run("security", "COMPLETED", checks(1, 0))], ["security"], { test_count: 14, validated_count: 12 })).toMatchObject({ word: "Last run passed", line: "2 of 14 checks from all runs not passing" });
    });

    it("a failed run is a failed run, never a failed exploration, and says when it saved results", () => {
        expect(row([run("localization", "FAILED", { error: "Worker lost", saved: true })], ["localization"])).toMatchObject({ word: "Last run failed", tone: "danger", line: "Some results were saved" });
        expect(row([run("api", "FAILED", { error: "Details expired.", ...checks(39, 6) })], ["api"])).toMatchObject({ word: "Last run failed", line: "6 of 39 checks did not pass" });
        expect(row([run("api", "FAILED", { error: "Worker lost" })], ["api"])).toMatchObject({ word: "Last run failed", line: undefined });
        // A run a person stopped did not fail; the list used to call it "Exploration failed".
        expect(row([run("api", "FAILED", { error: "Cancelled" })], ["api"])).toMatchObject({ word: "Stopped", tone: "neutral" });
        expect(row([run(null, "FAILED", { error: "Cancelled" })])).toEqual({ job: { status: "FAILED", error: "Cancelled" } });
        expect(row([run(null, "FAILED", { error: "Worker lost" })])).toMatchObject({ word: "Last run failed" });
    });

    it("several agents: how many failed and which, with what the others found", () => {
        const all = ["api", "accessibility", "security", "localization", "test-generation"];
        expect(row([run("accessibility", "FAILED", { error: "Details expired." }), run("api", "PARTIALLY_COMPLETED", checks(39, 6))], all)).toMatchObject({
            word: "1 of 5 agents failed",
            tone: "danger",
            line: "Accessibility: last run failed · API: 6 of 39 checks did not pass",
        });
        expect(row([run("security", "COMPLETED", checks(14, 0)), run("api", "PARTIALLY_COMPLETED", checks(39, 6))], all)).toMatchObject({ word: "Problems found", line: "API: 6 of 39 checks did not pass" });
        // An agent the project no longer has says nothing about it.
        expect(row([run("localization", "FAILED", { error: "Worker lost" }), run("api", "COMPLETED", checks(3, 0))], ["api", "security"], { test_count: 3, validated_count: 3 })).toMatchObject({ word: "Nothing to fix" });
    });

    it("a project of test scripts says what its tests say", () => {
        const code = { testingModes: ["code"], test_count: 4, validated_count: 4 };
        expect(row([run(null, "COMPLETED", checks(4, 0))], [], code)).toMatchObject({ word: "All tests pass" });
        expect(row([run(null, "COMPLETED", checks(1, 0))], [], { ...code, validated_count: 3 })).toMatchObject({ word: "Last run passed" });
        expect(row([run(null, "PARTIALLY_COMPLETED", checks(4, 1))], [], { ...code, validated_count: 3 })).toMatchObject({ word: "Some tests need a look" });
    });
});
