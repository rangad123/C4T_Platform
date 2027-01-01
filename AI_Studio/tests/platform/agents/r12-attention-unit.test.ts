/**
 * Whether an agent needs attention is answered once, on the server, for the Workspace and the Projects list (round 12): each agent's
 * outcome says what it leaves (`unresolved`, from the data its headline counts), and needsAttention puts the newest run's status to it.
 */
import { describe, expect, it } from "vitest";
import { DETAILS_EXPIRED } from "../../../src/engine/retention/rules.js";
import { AGENT_OUTCOMES } from "../../../src/platform/agent-outcomes/index.js";
import { partialNote } from "../../../src/platform/runs/job-runner.js";
import { foundProblemsNote, pagesCheckedNote, pagesNotCheckedNote } from "../../../src/platform/testing-agents/rule-based.js";
import { cardLine, needsAttention } from "../../../src/platform/testing-agents/workspace.js";

describe("what an outcome leaves", () => {
    const left = (agent: keyof typeof AGENT_OUTCOMES, o: unknown) => AGENT_OUTCOMES[agent]!.unresolved(o);

    it("UX: problems first, then pages not checked; dismissed ones leave nothing", () => {
        const o = (counts: object, pages = [{}]) => ({ pages, counts: { problems: 0, healthy: 0, notChecked: 0, dismissed: 0, ...counts } });
        expect(left("ux", o({ problems: 1, notChecked: 2 }))).toBe("problems");
        expect(left("ux", o({ healthy: 4, notChecked: 2 }))).toBe("unclear");
        expect(left("ux", o({ healthy: 4, dismissed: 1 }))).toBeNull();
        expect(left("ux", o({}, []))).toBe("unclear");
    });
    it("Accessibility: a rule below the level that fails is not a thing to fix", () => {
        const o = (rules: object[], notChecked = 0) => ({ rules, pages: [{}], counts: { notChecked } });
        expect(left("accessibility", o([{ rule: "image-alt" }], 1))).toBe("problems");
        expect(left("accessibility", o([{ rule: "region", belowLevel: true }], 1))).toBe("unclear");
        expect(left("accessibility", o([{ rule: "region", belowLevel: true }]))).toBeNull();
    });
    it("Security: an unrated or not confirmed problem, and a confirmed finding whose check passes now, are open", () => {
        const check = (result: string, over: object = {}) => ({ testId: "t1", result, dismissed: null, finding: null, problems: [], ...over });
        const o = (checks: object[], findings: object[] = []) => ({ checks, findings });
        expect(left("security", o([check("passed"), check("problem")]))).toBe("problems");
        expect(left("security", o([check("passed")], [{ id: "f1", testId: "t1" }]))).toBe("problems");
        expect(left("security", o([check("passed"), check("could-not-check")]))).toBe("unclear");
        expect(left("security", o([check("passed"), check("problem", { dismissed: "Not a bug" })]))).toBeNull();
    });
    it("API: a sign-in that did not work is not tested, neither failed nor fine", () => {
        const o = (kinds: string[], notRun = 0, tests = 39) => ({ problems: kinds.map((kind) => ({ kind })), summary: { tests, notRun } });
        expect(left("api", o(["sign-in", "review"]))).toBe("problems");
        expect(left("api", o(["sign-in"]))).toBe("unclear");
        expect(left("api", o([], 3))).toBe("unclear");
        expect(left("api", o([], 0, 0))).toBe("unclear");
        expect(left("api", o(["dismissed"]))).toBeNull();
    });
    it("Performance: a check without a timing counts and is said, unless the agent leaves it out on purpose", () => {
        const page = (verdict: string, note: string | null = null) => ({ testId: "t", path: "/", title: "", signedIn: false, verdict, note, metrics: [], jobId: null });
        const o = (pages: object[], calls: object[] = []) => ({ runs: 1, pages, calls, load: [] });
        expect(left("performance", o([page("over"), page("not-measured")]))).toBe("problems");
        expect(left("performance", o([page("within"), page("not-measured", "The run ended before this was timed.")]))).toBe("unclear");
        expect(left("performance", o([page("within"), page("not-measured", "Not checked: needs a sign-in. It was not among the pages timed signed in.")]))).toBeNull();
        const calls = o([page("within")], [{ testId: "c", endpoint: "GET /a", verdict: "not-measured", note: "The run ended before this was timed.", metrics: [] }]);
        expect([left("performance", calls), AGENT_OUTCOMES.performance!.headline(calls)]).toEqual(["unclear", "1 page timed, 1 API check without a timing"]);
    });
    it("Localization: nothing checked has no line; only what is to consider (unsure, in the source language too, quiet) is no problem, as its run says", () => {
        const o = (findings: object[], cells: object = { en: {} }) => ({ locales: ["en"], pages: [{ page: "/", cells }], findings });
        const problem = { confidence: 0.5, sourceToo: false, quiet: false };
        const consider = [{ ...problem, confidence: 0.4 }, { ...problem, sourceToo: true }, { ...problem, quiet: true }];
        expect([left("localization", o(consider)), AGENT_OUTCOMES.localization!.headline(o(consider))]).toEqual([null, "No problems found, 2 findings to consider, 1 page in 1 language"]);
        expect(left("localization", o([...consider, problem]))).toBe("problems");
        expect([left("localization", o([], {})), AGENT_OUTCOMES.localization!.headline(o([], {}))]).toEqual(["unclear", null]);
    });
    it("Responsive UI: a page that no longer looks like its approved picture", () => {
        const o = (cell: object) => ({ viewports: [{ id: "desktop", label: "Desktop", width: 1280, height: 800 }], pages: [{ path: "/", cells: { desktop: cell } }], issues: [], findings: [] });
        expect(left("responsive-ui", o({ status: "changed", finding: null }))).toBe("problems");
        expect(left("responsive-ui", o({ status: "changed", finding: { dismissed: true } }))).toBeNull();
        expect(left("responsive-ui", o({ status: "same" }))).toBeNull();
        expect(left("responsive-ui", o({ status: "pictured" }))).toBe("unclear");
    });
});

describe("whether the agent needs attention", () => {
    const done = (error: string | null = null, status = error ? "PARTIALLY_COMPLETED" : "COMPLETED") => ({ status, error }) as never;
    it("follows the outcome, whatever the newest run found", () => {
        for (const run of [done(), done(foundProblemsNote(1, 9)), done(DETAILS_EXPIRED)]) {
            expect(needsAttention("done", run, "problems")).toBe(true);
            expect(needsAttention("done", run, "unclear")).toBe(true);
            expect(needsAttention("done", run, null)).toBe(false);
        }
    });
    it("a run that ended partly for a reason no outcome holds needs attention; a note on its tests' results does not", () => {
        for (const note of [pagesNotCheckedNote(2, 12, ""), "The scan could not check everything it was asked to.", "Exploring stopped: the page crashed."]) expect(needsAttention("done", done(note), null)).toBe(true);
        for (const note of [pagesCheckedNote(4), partialNote({ testsValidated: 3, testsNeedingReview: 1, testsFailedValidation: 0 }, 4)]) expect(needsAttention("done", done(note), null)).toBe(false);
        // The line says it too, so a marked agent never reads only "Nothing to fix".
        const line = (note: string | null, left: "unclear" | null = null, headline: string | null = "Nothing to fix on 4 pages") => cardLine("done", done(note), { headline, left });
        expect(line("Exploring stopped: the page crashed.")).toBe("Nothing to fix on 4 pages, part of the last run could not be done");
        expect(line("Exploring stopped: the page crashed.", null, null)).toBe("Part of the last run could not be done");
        expect(line("Exploring stopped: the page crashed.", "unclear", "Nothing was checked")).toBe("Nothing was checked");
        expect(line(pagesCheckedNote(4))).toBe("Nothing to fix on 4 pages");
    });
    it("a stopped run for the problems it kept only; a failed one, one that did not start or misses an input always; a running or new agent never", () => {
        const stopped = done("Cancelled", "FAILED");
        expect((["problems", "unclear", null] as const).map((l) => needsAttention("stopped", stopped, l))).toEqual([true, false, false]);
        for (const s of ["failed", "not-started", "needs-input"] as const) expect(needsAttention(s, stopped, null)).toBe(true);
        expect(needsAttention("running", done(), "problems")).toBe(false);
        expect(needsAttention("needs-input", undefined, null)).toBe(false);
    });
});
