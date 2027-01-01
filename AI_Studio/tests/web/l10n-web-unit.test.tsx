/**
 * The Localization agent's screens without a browser (web/src/features/agent-workspace/agents/localization.tsx, RunStatus.tsx):
 *
 *   - the picker refuses, before anything is sent, exactly what the server refuses (src/engine/localization/settings.ts), and the server
 *     refuses what the engine would refuse once the run has crawled the site (vendor/l10n-engine resolveConfig);
 *   - Setup does not say "None saved yet" while the saved languages load or when they could not be read;
 *   - the page × language grid can be scrolled from the keyboard on a phone;
 *   - a run's "Started with" line names its languages.
 *
 * A .tsx file: it imports the screens themselves, which the root tsconfig (no JSX) does not type-check.
 */
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { resolveConfig } from "@l10n/report";
import { checkLocalizationSettings, type LocalizationSettings } from "../../src/engine/localization/settings.js";
import { localizationConfig } from "../../src/engine/localization/index.js";
import { answers } from "../fixtures/web-screen.js";

vi.mock("../../web/src/lib/hooks.js", () => import("../fixtures/web-screen.js"));
const { localizationProblem, isTag, view } = await import("../../web/src/features/agent-workspace/agents/localization.js");
const { askedLine } = await import("../../web/src/features/agent-workspace/RunStatus.js");

const s = (locales: string[], baselineLocale = locales[0] ?? "", localeStrategy: LocalizationSettings["localeStrategy"] = "path"): LocalizationSettings => ({ locales, baselineLocale, localeStrategy });
const CASES: LocalizationSettings[] = [
    s(["en", "de"]),
    s(["en", "pt-BR", "zh-Hant-TW", "de-CH-1901"], "pt-BR", "cookie"),
    s(["en"]),
    s(["en", "de"], "fr"),
    s(["en", "FR", "fr"]),
    s(["en", "de"], "EN"),
    s(["en", "en-12"]),
    s(["en", "en-US-US"]),
    s(["en", "de-de-de"]),
    s(["en", "not a tag"]),
    s(["en", "de", "fr", "es", "it", "nl", "sv", "pl", "tr", "ru", "ja"]),
];

describe("the picker and the server agree on what can start a run", () => {
    it("the screen refuses exactly what the server refuses, in the server's words", () => {
        for (const c of CASES) {
            const server = checkLocalizationSettings(c);
            expect(localizationProblem(c), JSON.stringify(c)).toBe(server.ok ? null : server.problem);
        }
    });

    it("what the server takes, the engine takes too: no run that crawls the site and then fails at the languages", async () => {
        for (const c of CASES) {
            const server = checkLocalizationSettings(c);
            if (!server.ok) continue;
            const config = await localizationConfig("http://127.0.0.1:4100/", ["/"], server.settings);
            expect(() => resolveConfig(config), JSON.stringify(c)).not.toThrow();
        }
        // The tags the shape alone let through, which the engine refuses as "not a BCP 47 tag".
        for (const t of ["en-12", "en-US-US", "de-de-de"]) expect(isTag(t), t).toBe(false);
        for (const t of ["en", "pt-BR", "sv-FI", "zh-Hant-TW"]) expect(isTag(t), t).toBe(true);
        // A source in another case is the chosen language's spelling, which the engine matches exactly.
        expect(checkLocalizationSettings(s(["en", "de"], "EN"))).toMatchObject({ ok: true, settings: { baselineLocale: "en" } });
    });
});

describe("Setup: the languages saved for this agent", () => {
    beforeEach(() => answers.clear());
    const html = () => renderToStaticMarkup(createElement(view.Setup!, { projectId: "p1" }));
    const inputs = { application: { url: "http://shop.test" }, signIn: {} };

    it("waits for the saved languages rather than saying none are saved", () => {
        answers.set("/projects/p1/agent-inputs", inputs);
        expect(html()).not.toContain("None saved yet");
    });

    it("says the saved languages could not be loaded when that read failed", () => {
        answers.set("/projects/p1/agent-inputs", inputs);
        answers.set("/projects/p1/workspace/localization/settings", new Error("Network down"));
        const out = html();
        expect(out).not.toContain("None saved yet");
        expect(out).toContain("The saved languages could not be loaded.");
    });

    it("shows the saved languages, the source and how the site picks one", () => {
        answers.set("/projects/p1/agent-inputs", inputs);
        answers.set("/projects/p1/workspace/localization/settings", { keys: ["localizationSettings"], settings: { localizationSettings: s(["en", "de"], "en", "query") } });
        expect(html()).toContain("en, de (source: en; the site picks its language by its address query)");
    });
});

describe("Outcome: the page × language grid", () => {
    beforeEach(() => answers.clear());

    it("what was not checked is one box: the plain sentences first, the engine's own words only under What went wrong", () => {
        answers.set("/projects/p1/workspace/localization/runs", []);
        answers.set("/projects/p1/workspace/localization/outcome", { runs: 1, locales: ["en", "de"], baselineLocale: "en", pages: [{ page: "/", cells: { en: { status: "checked", findings: 0 } } }], findings: [], notes: [{ jobId: "j1", text: "28 of 36 were not checked. 2 long pages were only read in part. What went wrong: /de/: HTTP 500.", engine: "The text-leak check ran out of its in-page time budget." }] });
        const out = renderToStaticMarkup(createElement(view.Outcome, { projectId: "p1" }));
        expect(out.split("Not everything was checked")).toHaveLength(2);
        const [said, why] = out.split("What went wrong") as [string, string];
        expect(said).toContain("28 of 36 were not checked. 2 long pages were only read in part.</p>");
        expect(said).not.toContain("text-leak");
        expect(why).toContain("/de/: HTTP 500. The text-leak check ran out of its in-page time budget.");
    });

    it("its scroll area takes keyboard focus and is named as its fold is", () => {
        answers.set("/projects/p1/workspace/localization/runs", []);
        answers.set("/projects/p1/workspace/localization/outcome", { runs: 1, locales: ["en", "de"], baselineLocale: "en", pages: [{ page: "/about", cells: { en: { status: "checked", findings: 0 }, de: { status: "to-review", findings: 1 } } }], findings: [], notes: [] });
        const out = renderToStaticMarkup(createElement(view.Outcome, { projectId: "p1" }));
        const wrap = out.match(/<div[^>]*data-testid="l10n-grid-scroll"[^>]*>/)?.[0] ?? "";
        expect(wrap).toContain('tabindex="0"');
        expect(wrap).toContain('role="region"');
        expect(wrap).toContain('aria-label="Pages in each language"');
    });

    it("counts the languages really checked, as the card and the report do, and lists every page of one problem", () => {
        const finding = { id: "f1", jobId: "j1", title: "The <html> element has no lang attribute.", detector: "checks/page-language@1", category: "language", severity: "major", confidence: 1, confidenceLabel: "high", page: "/de/about", route: "/about", where: [{ page: "/de/about", route: "/about" }, { page: "/de/", route: "/" }], locale: "de", locales: ["de"], sourceToo: false, quiet: false, what: null, fix: null, examples: [], element: "html", expected: 'lang="de"', actual: "no lang attribute", evidence: [], steps: [], shots: [], missingShots: 0 };
        answers.set("/projects/p1/workspace/localization/runs", []);
        // fr was chosen, but none of its pages opened: no cell.
        answers.set("/projects/p1/workspace/localization/outcome", { runs: 1, locales: ["en", "de", "fr"], baselineLocale: "en", pages: [{ page: "/", cells: { en: { status: "checked", findings: 0 }, de: { status: "to-review", findings: 1 } } }, { page: "/about", cells: { en: { status: "checked", findings: 0 }, de: { status: "to-review", findings: 1 } } }], findings: [finding], notes: [] });
        // React's markup separates text parts with empty comments.
        const out = renderToStaticMarkup(createElement(view.Outcome, { projectId: "p1" })).replaceAll("<!-- -->", "");
        expect(out).toContain("Checked: 2 pages in 2 languages (en, de).");
        expect(out).toContain("<dt>Pages (2)</dt>");
        expect(out).toContain("/de/about, /de/");
    });

    it("a problem on many pages lists the first 10 and how many more, and its pictures say one of its pages, as the report does", () => {
        const where = Array.from({ length: 12 }, (_, n) => ({ page: `/de/p${n + 1}`, route: `/p${n + 1}` }));
        const finding = { id: "f2", jobId: "j1", title: "Text overflows its box.", detector: "checks/overflow@1", category: "layout", severity: "minor", confidence: 1, confidenceLabel: "high", page: "/de/p1", route: "/p1", where, locale: "de", locales: ["de"], sourceToo: false, quiet: false, what: null, fix: null, examples: [], element: "h1", expected: "fits", actual: "cut off", evidence: [], steps: [], shots: ["a1"], missingShots: 0 };
        answers.set("/projects/p1/workspace/localization/runs", []);
        answers.set("/projects/p1/workspace/localization/outcome", { runs: 1, locales: ["en", "de"], baselineLocale: "en", pages: [], findings: [finding], notes: [] });
        const out = renderToStaticMarkup(createElement(view.Outcome, { projectId: "p1" })).replaceAll("<!-- -->", "");
        expect(out).toContain("<dt>Pages (12)</dt>");
        expect(out).toContain("/de/p9, /de/p10 and 2 more");
        expect(out).not.toContain("/de/p11");
        expect(out).toContain('alt="One of its pages in de"');
        expect(out).not.toContain('alt="/de/p1 in de"');
    });
});

describe("a run's Started with line", () => {
    it("names the languages a Localization run compares, the source marked", () => {
        expect(askedLine({ url: "http://shop.test", level: "thorough", languages: { locales: ["en", "de", "fr"], source: "en" } })).toBe("http://shop.test · Thorough · 3 languages: en (source), de, fr");
        expect(askedLine({ url: "http://shop.test", level: "quick" })).toBe("http://shop.test · Quick");
    });
});
