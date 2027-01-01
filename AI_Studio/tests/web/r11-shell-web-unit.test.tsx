/**
 * Round 11 (shell): the page around an agent's result. The checks before a run, a failed run, a finished run's steps, the report and the
 * findings list say one line each and fold the rest. No browser: the screens are rendered to HTML with their reads answered by a stand-in.
 *
 * A .tsx file: it imports the screens themselves, which the root tsconfig (no JSX) does not type-check.
 */
import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { DETAILS_EXPIRED, expiredReason } from "../../src/engine/retention/rules.js";
import type { PreflightItem, PreflightResult } from "../../src/engine/preflight/types.js";

const answers = new Map<string, { data?: unknown; error?: Error }>();
vi.mock("../../web/src/lib/hooks.js", async (orig) => ({
    ...(await orig<typeof import("../../web/src/lib/hooks.js")>()),
    useFetch: (path: string | null) => {
        const a = path === null ? undefined : [...answers].find(([k]) => path.startsWith(k))?.[1];
        return { data: a?.data, error: a?.error, loading: path !== null && !a, reload: async () => undefined };
    },
}));
(globalThis as { location?: unknown }).location ??= { hash: "" };

const { cleanReason, DETAILS_GONE, friendlyError, plainExpired } = await import("../../web/src/lib/labels.js");
const { ranLine } = await import("../../web/src/components/JobProgress.js");
const { ProjectAccessProvider } = await import("../../web/src/features/auth/project-access.js");
const { RunResults } = await import("../../web/src/features/agent-workspace/AgentPage.js");
const { RunPreflight } = await import("../../web/src/features/agent-workspace/Preflight.js");
const { RunProgress } = await import("../../web/src/features/agent-workspace/RunStatus.js");
const { CandidateFindings } = await import("../../web/src/features/runs/CandidateFindings.js");

const render = (node: ReactNode, permissions = ["ai_studio.tests.generate", "ai_studio.tests.write", "ai_studio.tests.run"]) =>
    renderToStaticMarkup(createElement(ProjectAccessProvider, { projectId: "p1", project: { id: "p1", access: { permissions } } as never, children: node })).replaceAll("<!-- -->", "");
/** The markup a person sees before opening any fold: each closed <details> leaves its summary only. */
const closed = (html: string): string => {
    const out = html.replace(/<details(?![^>]* open)[^>]*>(?:(?!<details|<\/details>)[\s\S])*<\/details>/g, (d) => (/<summary[^>]*>([\s\S]*?)<\/summary>/.exec(d)?.[1] ?? ""));
    return out === html ? html : closed(out);
};

const zero = { pagesDiscovered: 0, apisDiscovered: 0, journeysIdentified: 0, scenariosPlanned: 0, testsGenerated: 0, testsValidated: 0, testsFailedValidation: 0, testsNeedingReview: 0, scenariosSkipped: 0 };
const done = { discovery: "done", understanding: "done", planning: "done", generation: "done", validation: "done" };
const scriptsFailed = { ...done, generation: "failed", validation: "skipped" };
const run = (over: Record<string, unknown>) => ({ jobId: "j1", projectId: "p1", agentId: "ux", mode: "generate", status: "COMPLETED", error: null, progress: done, counters: { ...zero, pagesDiscovered: 40, testsValidated: 5, testsNeedingReview: 2 }, createdAt: "2026-12-30T10:00:00Z", startedAt: "2026-12-30T10:00:00Z", finishedAt: "2026-12-30T10:06:10Z", headline: "5 pages healthy", ...over });
const failed = (over: Record<string, unknown> = {}) => run({ jobId: "bad", status: "FAILED", error: DETAILS_EXPIRED, progress: scriptsFailed, counters: { ...zero, pagesDiscovered: 40 }, headline: "40 pages not checked", ...over });
beforeEach(() => answers.clear());

describe("failure text retention removed", () => {
    it("is said in words a person knows, once, wherever a reason or an error is shown", () => {
        // The stored text is the engine's: the screen's copy of it must follow.
        expect(plainExpired(DETAILS_EXPIRED)).toBe(DETAILS_GONE);
        expect(friendlyError(DETAILS_EXPIRED).body).toBe(DETAILS_GONE);
        const stored = expiredReason("Check headers — Security check failed: 2 browser security headers missing or weak.\n- [medium] No CSP\n- [low] No Referrer-Policy");
        expect(stored).toContain(DETAILS_EXPIRED);
        const shown = cleanReason(stored);
        expect(shown).toContain("2 browser security headers missing or weak.");
        expect(shown.split(DETAILS_GONE)).toHaveLength(2);
        expect(shown).not.toContain(DETAILS_EXPIRED);
    });
    it("leaves other text alone", () => {
        expect(plainExpired("The session expired.\n- [high] No CSP")).toBe("The session expired.\n- [high] No CSP");
    });
});

describe("a finished run's progress", () => {
    it("is one line: how long and what it did, with nothing it has none of", () => {
        expect(ranLine(run({}) as never)).toBe("Run took 6 min: 40 pages explored, 7 tests run");
        expect(ranLine(run({ counters: { ...zero, pagesDiscovered: 1 }, finishedAt: "2026-12-30T10:00:42Z" }) as never)).toBe("Run took 42 s: 1 page explored");
        expect(ranLine(failed() as never)).toBe("Run failed after 6 min: 40 pages explored");
        expect(ranLine(run({ status: "FAILED", error: "Cancelled", counters: zero }) as never)).toBe("Run stopped after 6 min");
        expect(ranLine(run({ startedAt: null, counters: zero }) as never)).toBe("What this run did");
    });
    it("keeps its steps and what it was started with, folded", () => {
        const html = render(createElement(RunProgress, { job: run({ asked: { url: "http://shop.test", level: "thorough" } }) as never, onChanged: () => undefined }));
        expect(html).toContain("Started with: http://shop.test · Thorough");
        expect(html).toContain("Application explored");
        expect(closed(html)).toContain("Run took 6 min: 40 pages explored, 7 tests run");
        expect(closed(html)).not.toMatch(/Started with|Application explored/);
    });
});

describe("under a run that failed", () => {
    const page = (jobs: unknown[], over: Record<string, unknown> = {}) => {
        answers.set("/projects/p1/workspace/ux/runs/", { data: { from: "start" } });
        answers.set("/projects/p1/workspace/ux/runs", { data: jobs });
        return render(createElement(RunResults, { projectId: "p1", agentId: "ux", job: jobs[0] as never, children: "THE RESULTS", ...over }));
    };
    it("with no run that has results there is the one notice and no empty result", () => {
        const html = page([failed()]);
        expect(closed(html)).toContain("The last run failed");
        expect(closed(html)).toContain(`It stopped at Create test scripts. ${DETAILS_GONE}`);
        expect(closed(html)).toContain("Retry explores the application again from the start, with the same inputs.");
        expect(html).toContain("Run the tests (not reached)");
        expect(html).not.toContain("THE RESULTS");
        expect(html).not.toContain("not checked");
    });
    it("an earlier run's results are shown, and said to be an earlier run's", () => {
        const html = page([failed(), failed({ jobId: "bad2" }), run({ jobId: "good" })]);
        expect(html).toContain("THE RESULTS");
        expect(html).toMatch(/The results below are from <a href="[^"]*good">an earlier run<\/a> started/);
    });
    it("what the failed run itself found before it stopped is shown as its own", () => {
        const html = page([failed({ progress: { ...done, validation: "failed" }, counters: { ...zero, testsValidated: 3 } }), run({ jobId: "good" })]);
        expect(html).toContain("THE RESULTS");
        expect(html).not.toContain("earlier run");
        // It broke between two batches: the first one's results are kept, and nothing is counted yet.
        expect(page([failed({ progress: { ...done, validation: "failed" }, counters: zero, headline: "4 API calls have a problem. 1 of 5 checks passed" })])).toContain("THE RESULTS");
        // The layout checks are made also when no test script could be.
        expect(page([failed({ agentId: "responsive-ui", headline: "No layout issues, 3 pages on 2 screen sizes" })])).toContain("THE RESULTS");
    });
    it("localization findings are never hidden: a run that finished has results whatever its steps recorded, a stopped scan has what it found", () => {
        const l10n = (over: Record<string, unknown>) => failed({ agentId: "localization", progress: { ...done, validation: "failed" }, ...over });
        const nothing = l10n({ headline: "Nothing to review, 0 pages in 0 languages" });
        expect(page([nothing])).not.toContain("THE RESULTS");
        expect(page([nothing, l10n({ jobId: "good", status: "COMPLETED", error: null, progress: {}, headline: "3 findings to review, 2 pages in 3 languages" })])).toMatch(/good">an earlier run<[^]*THE RESULTS/);
        expect(page([l10n({ headline: "1 finding to review, 0 pages in 0 languages" })])).toContain("THE RESULTS");
    });
    it("its own page does not show another run's results", () => {
        expect(page([failed(), run({ jobId: "good" })], { single: true })).not.toContain("THE RESULTS");
    });
    it("a list of runs that could not be read hides nothing", () => {
        answers.set("/projects/p1/workspace/ux/runs", { error: new Error("down") });
        expect(render(createElement(RunResults, { projectId: "p1", agentId: "ux", job: failed() as never, children: "THE RESULTS" }))).toContain("THE RESULTS");
    });
    it("a run that finished has no notice", () => {
        expect(page([run({})])).toBe("THE RESULTS");
    });
});

describe("the checks before a run", () => {
    const item = (id: string, over: Partial<PreflightItem> = {}): PreflightItem => ({ id, label: `Label ${id}`, kind: "input", level: "required", result: "ready", owner: "user", recovery: { attempted: false }, site: "server", ...over });
    const html = (items: PreflightItem[], over: Partial<PreflightResult>) => render(createElement(RunPreflight, { result: { version: 1, agentId: "ux", mode: "generate", checkedAt: "", durationMs: 1, where: "server", items, readiness: "ready", reducedCoverage: [], ...over } }));

    it("with less coverage: what is missing in one line, every check folded and counted", () => {
        const out = html([item("a"), item("b", { level: "optional", result: "degraded", reason: "None saved.", remediation: "Add test accounts." })], { readiness: "degraded", reducedCoverage: ["Access checks"] });
        expect(closed(out)).toContain("Not covered: Access checks.");
        expect(closed(out)).toContain("What was checked (2)");
        expect(closed(out)).not.toMatch(/Label [ab]/);
        expect(out).toContain("Add test accounts.");
    });
    it("blocked: only what blocks is open, the rest folded; a check left out because of it is not a second cause", () => {
        const out = html([item("a"), item("b", { result: "missing", reason: "There is no address.", remediation: "Add it." }), item("c", { result: "skipped" })], { readiness: "blocked", blockedBy: "user" });
        expect(closed(out)).toContain("Label b");
        expect(closed(out)).toContain("There is no address.");
        expect(closed(out)).toContain("The other checks (2)");
        expect(closed(out)).not.toMatch(/Label [ac]/);
        expect(out).toMatch(/Label a[\s\S]*Label c/);
    });
});

describe("the findings list on an agent's page", () => {
    const rec = { id: "f1", state: "confirmed", groupId: null, testId: "t1", seenCount: 1, finding: { observed: "The total is wrong.", capture: "captured", expected: { text: "12", source: null }, objective: null, actions: { stepCount: 1 }, replays: [], evidence: { screenshots: [], requests: [], console: [] } }, review: { label: "Confirmed high bug", severity: "high", confidence: "high", confidenceBasis: "", steps: [], reproduction: { same: 2, of: 3 }, personMay: { confirm: false, notABug: true }, stateRank: 0, stateLabel: "Confirmed" } };
    const list = (props: Record<string, unknown>, permissions?: string[]) => {
        answers.set("/projects/p1/candidate-findings", { data: { findings: [rec] } });
        answers.set("/projects/p1/integrations", { data: [] });
        answers.set("/projects/p1/code-host", { data: { connected: false } });
        return render(createElement(CandidateFindings, { projectId: "p1", explores: false, ...props } as never), permissions);
    };
    it("is folded under what a person can do there; the actions and what is missing for them are inside", () => {
        const html = list({ agentId: "ux" });
        expect(closed(html)).toContain("Confirm, dismiss or file these problems (1)");
        expect(closed(html)).not.toMatch(/The total is wrong|issue tracker|Integrations/);
        expect(html).toMatch(/<button[^>]*>(?:(?!<\/button>).)*Not a bug/);
        expect(html).toContain("connect an issue tracker");
    });
    it("does not offer a person who may not change findings to confirm them", () => {
        const html = list({ agentId: "ux" }, []);
        expect(closed(html)).toContain("The evidence for each problem (1)");
        expect(html).not.toContain("issue tracker");
    });
    it("stays open on a run's own page, where it is the result", () => {
        expect(closed(list({ jobId: "j1" }))).toContain("The total is wrong.");
    });
});
