/**
 * Round 9, the Localization agent's screens without a browser (live run against a public site, 2026-12-25):
 *
 *   - l10nfix-2: its run shows its real steps (find the pages, check each page in each language), not "Identify user journeys", "Create
 *     test scripts" or "Run the tests"; its Stop question and its status words say what it does, never tests;
 *   - l10nfix-4: the "How much to explore" choices of a rule-based agent promise no tests from the AI and no AI screen review;
 *   - l10nfix-6: unticking the source language says which language is the source now;
 *   - l10nfix-7: a row seen in several languages lists them, and one the source language shows too says so.
 *
 * A .tsx file: it imports the screens themselves, which the root tsconfig (no JSX) does not type-check.
 */
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

/** What each address the screens read answers in a test: data, an error, or still loading (absent). */
const answers = new Map<string, { data?: unknown; error?: Error }>();
vi.mock("../../web/src/lib/hooks.js", () => ({
    useFetch: (path: string | null) => {
        const a = path === null ? undefined : [...answers].find(([k]) => path.startsWith(k))?.[1];
        return { data: a?.data, error: a?.error, loading: path !== null && !a, reload: async () => {} };
    },
    useOnFinish: () => {},
}));
const { treePhases } = await import("../../web/src/features/explore/explore-tree.js");
const { failedStage, jobLabel, phaseText } = await import("../../web/src/lib/labels.js");
const { jobHelp } = await import("../../web/src/lib/help.js");
const { stopQuestion } = await import("../../web/src/features/runs/run-text.js");
const { AgentDefaults } = await import("../../web/src/features/agent-workspace/AgentSettings.js");
const { view, withLocales } = await import("../../web/src/features/agent-workspace/agents/localization.js");
const { pagesCheckedNote } = await import("../../src/platform/testing-agents/rule-based.js");

const counters = { pagesDiscovered: 10 } as never;
const text = (el: ReturnType<typeof createElement>) => renderToStaticMarkup(el).replaceAll("<!-- -->", "");

describe("l10nfix-2: a Localization run's steps and words", () => {
    it("its steps are finding the pages and checking each in each language", () => {
        expect(treePhases({ agentId: "localization" })).toEqual(["discovery", "validation"]);
        expect(phaseText("validation", "running", counters, "localization").title).toBe("Checking each page in each language…");
        expect(phaseText("validation", "done", counters, "localization").title).toBe("Each page checked in each language");
        expect(failedStage({ progress: { discovery: "done", understanding: "skipped", planning: "skipped", generation: "skipped", validation: "failed" }, counters, agentId: "localization" } as never)).toBe("Check each page in each language");
    });

    it("other agents keep their steps and words", () => {
        expect(treePhases({ agentId: "accessibility" })).toEqual(["discovery", "understanding", "generation", "validation"]);
        expect(phaseText("validation", "pending", counters, "accessibility").title).toBe("Run the tests");
        expect(phaseText("generation", "pending", counters).title).toBe("Create test scripts");
    });

    it("its Stop question names no tests", () => {
        const q = stopQuestion("generate", { planned: 0, ran: 0 } as never, false, "localization");
        expect(q.title).toBe("Stop checking the languages?");
        expect(q.body).not.toMatch(/test/i);
        expect(stopQuestion("generate", { planned: 0, ran: 0 } as never, false).body).toBe("No tests have been created yet. Tests that were not run yet show as Not run yet.");
    });

    it("its status words name no test suite", () => {
        const done = { status: "COMPLETED", error: null, mode: "generate", agentId: "localization" } as const;
        expect(jobLabel(done).label).toBe("Completed, nothing to review");
        // While it checks the pages (its validation step), not "Running tests".
        expect(jobLabel({ ...done, status: "VALIDATING" }).label).toBe("Checking each page in each language");
        expect(jobHelp(done)).not.toMatch(/test/i);
        const found = { status: "PARTIALLY_COMPLETED", error: pagesCheckedNote(3), mode: "generate", agentId: "localization" } as const;
        expect(jobLabel(found).label).toBe("Completed, found problems");
        expect(jobHelp(found)).not.toMatch(/test/i);
        // Without an agent, the words are the test suite's as before.
        expect(jobLabel({ status: "COMPLETED", error: null, mode: "generate" }).label).toBe("Test suite ready");
    });
});

describe("l10nfix-4: How much to explore, for a rule-based agent", () => {
    beforeEach(() => answers.clear());
    const settingsOf = (agentId: string, keys: string[]) => {
        answers.clear();
        answers.set(`/projects/p1/workspace/${agentId}/settings`, { data: { keys, settings: {} } });
        answers.set("/projects/p1/ai-model", { data: { selected: null, choices: [] } });
        answers.set("/projects/p1", { data: { id: "p1", name: "Shop", application: null, access: { projectAdmin: true, permissions: ["ai_studio.project.settings"] } } });
        return text(createElement(AgentDefaults, { projectId: "p1", agentId }));
    };

    it("the Localization agent's levels promise no AI", () => {
        const out = settingsOf("localization", ["level", "localizationSettings"]);
        expect(out).toContain("How much to explore");
        expect(out).toContain("Up to 60 pages, 4 clicks deep; its checks run on the key pages among them. The default.");
        expect(out).not.toMatch(/from the AI|AI screen review|Uses more AI/);
    });

    it("an agent that uses the AI keeps its words", () => {
        expect(settingsOf("test-generation", ["level", "model"])).toContain("test cases from the AI");
        expect(settingsOf("ux", ["level", "model", "visionChecks"])).toContain("tests from the AI");
    });
});

describe("l10nfix-6: the source language moves only with a word", () => {
    const s = { locales: ["en", "de", "fr"], baselineLocale: "en", localeStrategy: "path" as const };
    it("unticking the source says which language is the source now", () => {
        const next = withLocales(s, ["de", "fr"]);
        expect(next.value.baselineLocale).toBe("de");
        expect(next.moved).toBe("English (en) is no longer chosen, so the source language is now German (de). Choose another below if that is not the one the others are compared with.");
    });
    it("a change that keeps the source says nothing", () => {
        expect(withLocales(s, ["en", "fr"])).toEqual({ value: { ...s, locales: ["en", "fr"] }, moved: null });
    });
});

describe("l10nfix-7: one row across languages", () => {
    beforeEach(() => answers.clear());
    const row = (over: Record<string, unknown>) => ({ id: "f1", jobId: "j1", title: 'Text is cut off. "Bluesky (@firefox.com)"', detector: "checks/overflow@1", category: "layout", severity: "major", confidence: 1, confidenceLabel: "high", page: "/de/", route: "/", where: [{ page: "/de/", route: "/" }], locale: "de", locales: ["de"], sourceToo: false, quiet: false, what: "The box is too small for its text.", fix: "Allow wrapping.", examples: [], element: ".bluesky", expected: "fits", actual: "cut off", evidence: [], steps: [], shots: [], missingShots: 0, ...over });
    const outcome = (findings: unknown[]) => {
        answers.set("/projects/p1/workspace/localization/runs", { data: [] });
        answers.set("/projects/p1/workspace/localization/outcome", { data: { runs: 1, locales: ["en-US", "de", "fr"], baselineLocale: "en-US", pages: [], findings, notes: [] } });
        return text(createElement(view.Outcome, { projectId: "p1" }));
    };

    it("a row the source shows too is under its own heading, with every language", () => {
        const out = outcome([row({ locales: ["de", "fr", "en-US"], sourceToo: true })]);
        expect(out).toContain("de, fr, en-US · 1 page");
        expect(out).toContain("Also in the source language (1)");
        expect(out).toContain("The translation did not cause this: look at the page’s own design.");
        expect(out).not.toContain("Start here");
    });

    it("a row only in a translation comes first and says nothing about the source causing it", () => {
        const out = outcome([row({})]);
        expect(out).toContain("1 thing to look at");
        expect(out).toContain("Start here (1)");
        expect(out).toContain("Only in a translation: the source language (en-US) does not show it.");
        expect(out).not.toContain("Also in the source language");
    });

    it("what a reader most likely does not see is folded, and is not one of the things to look at", () => {
        const out = outcome([row({ quiet: true, sourceToo: true })]);
        expect(out).toContain("Nothing to look at");
        expect(out).toContain("Probably fine today (1)");
        expect(out).not.toContain("Also in the source language");
    });

    it("says what the problem means, what to do, and each text with its language; what an engineer needs is under Technical details", () => {
        const out = outcome([row({ examples: [{ text: "Lang", locale: "de", page: "/de/", element: "a" }, { text: "Longue", locale: "fr", page: "/fr/", element: "b" }] })]);
        const [plain, technical] = out.split("Technical details") as [string, string];
        for (const said of ["The box is too small for its text.", "Allow wrapping.", "“Lang”", "“Longue”"]) expect(plain).toContain(said);
        for (const detail of [".bluesky", "cut off</dd>", "“Longue” on /fr/"]) expect(technical).toContain(detail);
        expect(plain.split("<summary>").at(-1)).not.toContain(".bluesky");
    });
});
