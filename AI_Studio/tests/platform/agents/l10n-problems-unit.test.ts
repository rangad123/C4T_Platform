/**
 * The problems behind a Localization run's findings (src/engine/localization/problems.ts), on the findings of a real run of
 * docs.github.com in en, de, fr and ja (2027-01-01): its 42 rows are a handful of things to look at.
 */
import { describe, expect, it } from "vitest";
import { isHidden, isQuiet, layoutOf, problemsOf, type Found } from "../../../src/engine/localization/problems.js";

const WORDS: Record<string, string> = {
    "text-overflow": "Text spills out of its box.",
    "ellipsis-truncation": "Text is truncated with an ellipsis (text-overflow: ellipsis).",
    "clipped-by-ancestor": "Text extends past an ancestor with overflow: hidden and is cut off.",
};
const at = (path: string) => `https://docs.github.com${path}`;
const found = (subcategory: string, locale: string, path: string, element: string, text: string, actual: string): Found => ({ detector: "checks/overflow@1", category: "layout", subcategory, locale, page: at(`/${locale}${path}`), element, description: `${WORDS[subcategory]} "${text}"`, actual });
const later = (path: string, element: string, text: string, how = "be clipped"): Found => ({ detector: "checks/predictive-overflow@1", category: "layout", subcategory: how === "be clipped" ? "predicted-clipping" : "predicted-overflow", locale: "en", page: at(`/en${path}`), element, description: `With text 40% longer, "${text}" would ${how}.`, actual: "new overflow 28px horizontal / 0px vertical (thresholds 10/10px)" });
const size = (sw: number, cw: number, sh: number, ch: number) => `scrollWidth ${sw} vs clientWidth ${cw}, scrollHeight ${sh} vs clientHeight ${ch}`;

const NOTES = "/enterprise-server@3.17/admin/release-notes";
const TASKS = "/get-started/writing-on-github/working-with-advanced-formatting/about-tasklists";
const SEARCH = '[data-testid="toggle-search"] > span > span';
const CARD = (n: number) => `div:nth-of-type(${n}) > [data-testid="article-card"] span > span`;
const PLANS = "Explore GitHub plans and features";
const RUN: Found[] = [
    found("clipped-by-ancestor", "fr", "", "div:nth-of-type(8) li:nth-of-type(4) > a", "Administrateurs d’entreprise", "text box 1089..1308 x 1086..1108 exceeds #main-content clip box 0..1280 x 135..1551"),
    found("clipped-by-ancestor", "fr", "", "div:nth-of-type(8) li:nth-of-type(2) > a", "Sécurisé à grande échelle", "text box 1089..1284 x 1030..1052 exceeds #main-content clip box 0..1280 x 135..1551"),
    ...["ja", "en", "de", "fr"].map((l) => found("clipped-by-ancestor", l, NOTES, ".visually-hidden > span > span", "Skip to content", "text box -8..39 x 83..120 exceeds div:nth-of-type(2) > div > .visually-hidden clip box 15..16 x 86..118")),
    found("text-overflow", "en", "", "h1", "GitHub Docs", size(1230, 1230, 79, 69)),
    found("text-overflow", "de", "/get-started", "h1", "Erste Schritte mit GitHub Dokumentation", size(768, 768, 118, 113)),
    found("text-overflow", "fr", TASKS, "h1", "À propos des listes de tâches", size(529, 529, 52, 48)),
    found("text-overflow", "de", TASKS, ".ghd-alert-accent > .ghd-alert-title", "Hinweis", size(684, 684, 19, 16)),
    found("ellipsis-truncation", "fr", "/get-started", "span > span > span > span > span:nth-of-type(2)", "Toutes les catégories", size(140, 96, 21, 21)),
    found("ellipsis-truncation", "fr", "/get-started", CARD(3), PLANS, size(228, 218, 21, 21)),
    found("ellipsis-truncation", "fr", "/get-started", "div:nth-of-type(6) span > span", PLANS, size(228, 218, 21, 21)),
    found("ellipsis-truncation", "en", "/get-started", "div:nth-of-type(4) span > span", PLANS, size(228, 219, 21, 21)),
    found("ellipsis-truncation", "de", "/get-started", "div:nth-of-type(5) span > span", PLANS, size(228, 218, 21, 21)),
    found("ellipsis-truncation", "ja", NOTES, SEARCH, "Copilotを検索または要求する", size(184, 47, 17, 17)),
    found("ellipsis-truncation", "en", NOTES, SEARCH, "Search or ask Copilot", size(134, 47, 17, 17)),
    found("ellipsis-truncation", "fr", "/get-started", SEARCH, "Rechercher ou poser des questions à Copilot", size(280, 47, 17, 17)),
    found("ellipsis-truncation", "de", NOTES, SEARCH, "Suchen oder Fragen Sie Copilot", size(199, 47, 17, 17)),
    later("/get-started", "span > span > span > span > span:nth-of-type(2)", "All categories"),
    later("/get-started", "div:nth-of-type(9) span > span", "Write and format content"),
    later("/get-started", "div:nth-of-type(8) span > span", "Share and reuse content"),
    later(TASKS, "li:nth-of-type(2) li:nth-of-type(10)", "Using keywords in issues and pull requests", "be clipped its parent ul:nth-child(2) > li:nth-of-type(2) > ul"),
    later("", "div:nth-of-type(4)", "CI/CD and DevOpsGitHub Actions", 'overflow its parent [data-testid="product"] > div'),
    later("", "div:nth-of-type(8)", "Enterprise and teams", 'overflow its parent [data-testid="product"] > div'),
];
const named = (list: readonly Found[]) => problemsOf(list, "en").map((p) => [layoutOf(p.members[0]!)?.title ?? p.members[0]!.description, [...new Set(p.members.map((m) => layoutOf(m)?.text ?? ""))], [...new Set(p.members.map((m) => m.locale))], p.sourceToo, p.quiet]);

const spill = (actual: string) => ({ subcategory: "text-overflow", actual });

describe("what a reader does not see", () => {
    it("leaves out only a box that hides its text on purpose", () => {
        expect([...new Set(RUN.filter(isHidden).map((f) => layoutOf(f)!.text))]).toEqual(["Skip to content"]);
        const clip = (box: string) => isHidden({ subcategory: "clipped-by-ancestor", actual: `text box 1..90 x 1..20 exceeds .a clip box ${box}` });
        expect([clip("15..16 x 86..118"), clip("0..300 x 40..40")]).toEqual([true, true]);
        // A longer neighbour squeezed the label to nothing: it is gone from the page.
        expect(clip("300..300 x 8..32")).toBe(false);
        expect(isHidden({ subcategory: "text-clipped", actual: size(90, 1, 20, 1) })).toBe(true);
        expect(isHidden({ subcategory: "text-clipped", actual: size(200, 120, 20, 20) })).toBe(false);
        expect(isHidden({ subcategory: "text-clipped", actual: "a sentence it cannot read" })).toBe(false);
    });
    it("keeps letters a few pixels taller than their box apart, and nothing wider, a whole line over, or cut off", () => {
        expect([size(1230, 1230, 79, 69), size(684, 684, 19, 16)].map((a) => isQuiet(spill(a)))).toEqual([true, true]);
        for (const a of [size(300, 200, 20, 20), size(200, 200, 32, 16), size(200, 200, 13, 8), size(200, 200, 320, 300), "the text is 38 px wider than its box"]) expect(isQuiet(spill(a)), a).toBe(false);
        // The same small overhang is a loss when the box hides it.
        expect(isQuiet({ subcategory: "text-clipped", actual: size(200, 200, 24, 20) })).toBe(false);
    });
});

describe("one row per problem", () => {
    it("the real run is five things to look at, and what a reader does not see apart from them", () => {
        const all = named(RUN.filter((f) => !isHidden(f)));
        expect(all.filter((p) => !p[4])).toEqual([
            ["Text is cut off", ["Administrateurs d’entreprise", "Sécurisé à grande échelle"], ["fr"], false, false],
            ["Text is cut short", ["Toutes les catégories"], ["fr"], false, false],
            ["Text is cut short", [PLANS], ["fr", "en", "de"], true, false],
            ["Text is cut short", ["Copilotを検索または要求する", "Search or ask Copilot", "Suchen oder Fragen Sie Copilot"], ["ja", "en", "de"], true, false],
            // On this page the English text fits and the French does not.
            ["Text is cut short", ["Rechercher ou poser des questions à Copilot"], ["fr"], false, false],
        ]);
        expect(all.filter((p) => p[4]).map((p) => [p[0], (p[1] as string[]).length])).toEqual([
            ["Text is a few pixels taller than its box", 3],
            ["Text is a few pixels taller than its box", 1],
            ["No room for longer text", 1],
            ["No room for longer text", 2],
            ["No room for longer text", 1],
            ["No room for longer text", 2],
        ]);
    });
    const cut = (l: string, path: string, element: string, text: string) => found("ellipsis-truncation", l, path, element, text, size(200, 100, 20, 20));
    const split = (list: Found[]) => named(list).map((p) => [p[1], p[3]]);
    it("a problem only a translation shows is never hidden in one the source language shows too", () => {
        expect(split([cut("en", "/a", "li:nth-of-type(1) > a", "Long link"), cut("de", "/a", "li:nth-of-type(1) > a", "Langer Link"), cut("de", "/a", "li:nth-of-type(2) > a", "Nur auf Deutsch zu lang")])).toEqual([
            [["Long link", "Langer Link"], true],
            [["Nur auf Deutsch zu lang"], false],
        ]);
    });
    it("the source language is blamed only for the same page, whether or not its address names it", () => {
        expect(split([cut("en", "/a", ".btn", "Start your free trial"), cut("de", "/b", ".btn", "Jetzt kostenpflichtig bestellen")])).toEqual([
            [["Start your free trial"], true],
            [["Jetzt kostenpflichtig bestellen"], false],
        ]);
        const bare = { ...cut("en", "/about", "h1 > a", "About"), page: at("/about") };
        expect(split([bare, cut("de", "/about", "h1 > a", "Über uns")])).toEqual([[["About", "Über uns"], true]]);
        const query = (l: string, text: string) => ({ ...cut(l, "", "h1 > a", text), page: at(`/about?lang=${l}&x=1`) });
        expect(split([query("en", "About"), query("de", "Über uns")])).toEqual([[["About", "Über uns"], true]]);
    });
    it("links of different pages are one problem only when the selector names them", () => {
        expect(split([cut("de", "/a", "li:nth-of-type(1) > a", "Eins"), cut("de", "/b", "li:nth-of-type(2) > a", "Zwei")])).toHaveLength(2);
        expect(split([cut("de", "/a", ".nav li:nth-of-type(1) > a", "Eins"), cut("de", "/b", ".nav li:nth-of-type(2) > a", "Zwei")])).toHaveLength(1);
    });
    it("a finding that links two problems by its text and its element makes them one, in the order found", () => {
        const list = [cut("de", "/a", "nav a", "Eins"), cut("de", "/a", "footer a", "Zwei"), cut("de", "/a", "nav a", "Zwei")];
        expect(problemsOf(list, "en").map((p) => p.members)).toEqual([list]);
    });
    it("findings of other checks are one only with the same words on the same element", () => {
        const lang = (page: string, description: string): Found => ({ detector: "checks/page-language@1", category: "language", subcategory: "lang-mismatch", locale: "de", page: at(page), element: "html", description, actual: "en" });
        expect(problemsOf([lang("/de/a", "Declares en."), lang("/de/b", "Declares en."), lang("/de/c", "Declares fr.")], "en").map((p) => p.members.length)).toEqual([2, 1]);
    });
});
