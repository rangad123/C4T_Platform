/**
 * The Localization Testing Agent's outcome, read from the `l10n-report` artifact its runs saved (a real scan, trimmed:
 * tests/fixtures/l10n-report.json):
 *
 *   - a page × language grid from the report's checked scopes and findings; a cell is checked or to review, never pass or fail;
 *   - one row per fingerprint, with severity, confidence, page, language, element, evidence and the picture kept;
 *   - the newest run that checked a page in a language decides it: an older finding it did not see again is not shown;
 *   - a run with no report, an unreadable report, or a scan that stopped (exit code 2) says so in plain words, and what the page said is redacted;
 *   - the Workspace card's headline.
 *
 * Browser-free: node scripts/with-lock.mjs build -- npx vitest run tests/platform/agents/agent-outcome-localization.test.ts
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "../../../src/config.js";
import { outcome as module, pageName, routeName, scopeOf, type LocalizationOutcome } from "../../../src/platform/agent-outcomes/localization.js";
import { bootstrap, type Platform } from "../../../src/platform/bootstrap.js";
import { buildServer } from "../../../src/platform/server.js";
import { L10N_FIXTURE, seedL10nReports, seedLocalization, type L10nSeeded } from "../../fixtures/l10n-seed.js";

const KEY = "agent-outcome-l10n-key-5c2d";
let platform: Platform;
let app: Awaited<ReturnType<typeof buildServer>>;
let dir = "";
let s: L10nSeeded;

const call = async (url: string) => {
    const r = await app.inject({ method: "GET", url, headers: { "x-api-key": KEY } });
    return { status: r.statusCode, body: JSON.parse(r.body) } as { status: number; body: any };
};
const outcomeOf = async (run?: string, pid = s.pid): Promise<LocalizationOutcome> => (await call(`/api/projects/${pid}/workspace/localization/outcome${run ? `?run=${run}` : ""}`)).body;
const clone = () => JSON.parse(JSON.stringify(L10N_FIXTURE));
/** One run of its own project, from the fixture's report changed by `edit`. */
const oneRun = async (name: string, edit: (r: any) => void) => {
    const r = clone();
    edit(r);
    const { pid, runs } = await seedL10nReports(platform, name, [r]);
    return outcomeOf(runs[0], pid);
};

beforeAll(async () => {
    for (const k of ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GOOGLE_GENERATIVE_AI_API_KEY", "LLM_API_KEY"]) process.env[k] = "";
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "aitp-agent-l10n-"));
    platform = bootstrap(loadConfig({ DATA_DIR: dir, SCHEDULER_ENABLED: "false", WORKER_EMBEDDED: "false", API_KEY: KEY, SECRET_KEY: "agent-outcome-l10n-0123456789abcd" } as never));
    app = await buildServer(platform);
    await app.ready();
    s = await seedLocalization(platform);
}, 60_000);

afterAll(async () => {
    await app?.close();
    platform?.db.close();
    fs.rmSync(dir, { recursive: true, force: true });
});

describe("the Localization agent's outcome", () => {
    it("builds the page × language grid, one row per page in every language; a cell is checked or to review", async () => {
        const o = await outcomeOf(s.fresh);
        expect(o.locales).toEqual(["en", "de"]);
        expect(o.baselineLocale).toBe("en");
        // The scan opened /en/about and /de/about for the one configured page /about: one row, a cell per language.
        expect(o.pages.map((p) => p.page)).toEqual(["/", "/about"]);
        const cells = Object.fromEntries(o.pages.map((p) => [p.page, p.cells]));
        expect(cells["/about"]).toEqual({ de: { status: "to-review", findings: 1 }, en: { status: "checked", findings: 0 } });
        expect(cells["/"]).toEqual({ de: { status: "to-review", findings: 1 }, en: { status: "checked", findings: 0 } });
    });

    it("a language whose pages were not checked has no cell, and is not counted as checked", async () => {
        const o = await oneRun("Three languages, fr not opened", (r) => {
            r.scan.config.locales = ["en", "de", "fr"];
            r.verdict.exitCode = 2;
            r.scan.errors = ["http://127.0.0.1:4100/fr/: HTTP 404", "http://127.0.0.1:4100/fr/about: HTTP 404"];
            r.findings = [];
        });
        expect(o.locales).toEqual(["en", "de", "fr"]);
        expect(o.pages.every((p) => p.cells.fr === undefined)).toBe(true);
        expect(module.headline(o)).toBe("Nothing to review, 2 pages in 2 languages");
    });

    it("lists each fingerprint once, with severity, confidence, page, language, element, evidence and its kept picture", async () => {
        const o = await outcomeOf(s.fresh);
        // The report repeats the first finding: one row. Most severe first.
        expect(o.findings.map((f) => f.id)).toEqual([s.lang, s.overflow]);
        expect(o.findings[0]).toMatchObject({ severity: "major", confidence: 1, confidenceLabel: "high", page: "/de/about", locale: "de", element: "html", expected: 'lang="de"', actual: "no lang attribute", shots: [], missingShots: 0 });
        expect(o.findings[0]!.evidence[0]).toEqual({ kind: "dom", summary: "html[lang]=(absent)" });
        // The engine checked it again in a fresh browser (status "reproduced"): said with the evidence. The overflow was not re-checked.
        expect(o.findings[0]!.evidence.map((e) => e.summary)).toContain("Checked again in a new browser window: it showed again.");
        expect(o.findings[1]!.evidence.map((e) => e.kind)).not.toContain("recheck");
        expect(o.findings[0]!.route).toBe("/about");
        expect(o.findings[0]!.steps).toContain("Go to http://127.0.0.1:4100/de/about");
        expect(o.findings[1]).toMatchObject({ severity: "minor", confidence: 0.4, confidenceLabel: "low", page: "/de/", locale: "de", element: "nav a.cta", shots: [s.shot], missingShots: 0 });
    });

    it("never calls a finding a failure: it is to review, whatever its severity", async () => {
        const all = JSON.stringify(await outcomeOf());
        expect(all).not.toMatch(/"status":"(failed|passed|failing)"/);
        expect(all).toContain("to-review");
    });

    it("the newest run that checked a page in a language decides it; an older finding it did not see again is gone", async () => {
        expect((await outcomeOf(s.old)).findings.map((f) => f.title)).toContain("An older finding that the next run did not see again.");
        const all = await outcomeOf();
        expect(all.findings.map((f) => f.title)).not.toContain("An older finding that the next run did not see again.");
    });

    it("a run with no report, an unreadable report, or a scan that stopped says so in plain words", async () => {
        const none = await outcomeOf(s.none);
        expect(none).toMatchObject({ pages: [], findings: [], notes: [{ jobId: s.none, text: "This run saved no localization report, so nothing from it is shown." }] });
        const broken = await outcomeOf(s.broken);
        expect(broken.notes).toEqual([{ jobId: s.broken, text: "This run's localization report could not be read, so nothing from it is shown." }]);
        const stopped = await outcomeOf(s.stopped);
        expect(stopped.notes[0]!.text).toContain("The scan could not check everything it was asked to.");
        expect(module.headline(none)).toBeNull();
    });

    it("hides what a page said that looks personal; the element stays as data for the page to escape", async () => {
        const stopped = await outcomeOf(s.stopped);
        const text = JSON.stringify(stopped);
        expect(text).not.toContain("ana.keller@example.com");
        expect(stopped.findings[0]!.title).toContain("[email hidden]");
        expect(stopped.findings[0]!.element).toBe("<img src=x onerror=alert(1)>");
    });

    it("answers one run, and refuses a run of another agent", async () => {
        expect((await call(`/api/projects/${s.pid}/workspace/localization/outcome?run=nope`)).status).toBe(404);
    });

    it("says on the Workspace card what it found", async () => {
        const ws = await call(`/api/projects/${s.pid}/workspace`);
        const card = ws.body.agents.find((a: any) => a.id === "localization");
        // The stopped run (the newest) found one on the fr home page: / and /about, in en, de and fr.
        expect(card.headline).toBe("3 findings to review, 2 pages in 3 languages");
        expect(module.headline({ runs: 1, locales: ["en", "de"], baselineLocale: "en", pages: [{ page: "/", cells: { en: { status: "checked", findings: 0 }, de: { status: "checked", findings: 0 } } }], findings: [], notes: [] })).toBe("Nothing to review, 1 page in 2 languages");
    });
});

describe("what a run could not check is said, never shown as a finding or as nothing", () => {
    it("every problem the scan reported is a note, also when the scan completed, with how many were left out", async () => {
        const truncated = await oneRun("Report cut to size", (r) => {
            r.scan.errors = ["1 lower-ranked finding(s) were left out because the report grew too large."];
        });
        expect(truncated.notes.map((n) => n.text)).toEqual(["The scan could not check everything it was asked to. What went wrong: 1 lower-ranked finding(s) were left out because the report grew too large."]);
        const many = await oneRun("Seven pages not opened", (r) => {
            r.verdict.exitCode = 2;
            r.scan.errors = [1, 2, 3, 4, 5, 6, 7].map((n) => `http://127.0.0.1:4100/de/p${n}: HTTP 500`);
        });
        expect(many.notes[0]!.text).toMatch(/de\/p5: HTTP 500; and 2 more\.$/);
    });

    it("a check that could not run, or content it could not enter, is a note; the cell stays checked", async () => {
        const base = clone().findings[0];
        const frame = (page: string, fp: string) => ({ ...base, fingerprint: fp, page, element: "iframe", category: "functional", subcategory: "not-checked", detector: "checks/coverage@1", severity: "info", confidence: 1, description: "The frame https://video.example/embed is cross-origin, so its content was not checked.", expected: "content the checks can enter", actual: "cross-origin-frame", evidence: [], status: "detected" });
        const o = await oneRun("Engine records", (r) => {
            r.verdict.exitCode = 2;
            r.scan.errors = ["checks/overflow@1 did not run on http://127.0.0.1:4100/en/: Check \"overflow\" failed to run: boom"];
            r.findings = [
                { ...base, fingerprint: "c0000000000000000000000000000001", page: "http://127.0.0.1:4100/en/", locale: "en", category: "functional", subcategory: "check-error", detector: "checks/overflow@1", severity: "info", confidence: 1, description: 'Check "overflow" failed to run: boom', evidence: [{ kind: "text", summary: "Error: boom\n    at /home/runner/vendor/checks.ts:1:1" }] },
                frame("http://127.0.0.1:4100/de/", "c0000000000000000000000000000002"),
                frame("http://127.0.0.1:4100/de/about", "c0000000000000000000000000000003"),
            ];
        });
        expect(o.findings).toEqual([]);
        expect(o.pages.flatMap((p) => Object.values(p.cells)).every((c) => c.status === "checked")).toBe(true);
        expect(o.notes.map(({ text, engine }) => ({ text, engine }))).toEqual([
            {
                text: 'The scan could not check everything it was asked to. Some content on 2 pages could not be read. What went wrong: checks/overflow@1 did not run on http://127.0.0.1:4100/en/: Check "overflow" failed to run: boom.',
                engine: "The frame https://video.example/embed is cross-origin, so its content was not checked.",
            },
        ]);
    });

    const longPage = (locale: string, page: string, left: number) => ({ ...clone().findings[0], fingerprint: `d${locale}${page}`.replace(/[^a-z]/g, "").padEnd(32, "0"), locale, page: `http://127.0.0.1:4100/${locale}${page}`, element: "html", category: "functional", subcategory: "not-checked", detector: "checks/coverage@1", severity: "info", confidence: 1, description: `The text-leak check ran out of its in-page time budget: ${left} text node(s) and 9 labelled element(s), field(s), heading(s) or control(s) were not checked.`, expected: "content the checks can enter", actual: "leak-budget", evidence: [], status: "detected" });

    it("pages not opened and long pages read in part are one note, in plain words; the engine's words are apart", async () => {
        const o = await oneRun("Both at once", (r) => {
            r.verdict.exitCode = 2;
            r.scan.config.locales = ["en", "de", "fr"];
            r.scan.coverage = { ...r.scan.coverage, pages: 4 };
            r.scan.errors = ["http://127.0.0.1:4100/fr/: HTTP 404", "http://127.0.0.1:4100/fr/about: HTTP 404"];
            r.findings = [longPage("en", "/", 638), longPage("de", "/", 640), longPage("de", "/about", 12)];
        });
        expect(o.notes).toHaveLength(1);
        expect(o.notes[0]!.text).toBe("Not every page could be checked in every language: 2 of 6 were not checked. 2 long pages were only read in part. What went wrong: http://127.0.0.1:4100/fr/: HTTP 404; http://127.0.0.1:4100/fr/about: HTTP 404.");
        expect(o.notes[0]!.engine).toMatch(/^The text-leak check ran out of its in-page time budget: 638 text node/);
    });

    it("a run that opened every page but read one only in part still says so", async () => {
        const o = await oneRun("Only read in part", (r) => {
            r.findings = [longPage("de", "/about", 12)];
        });
        expect(o.notes).toMatchObject([{ text: "1 long page was only read in part.", engine: expect.stringContaining("12 text node(s)") }]);
    });

    it("a finding the engine's re-check did not see again says so", async () => {
        const o = await oneRun("Not seen again", (r) => {
            r.findings = [{ ...clone().findings[0], status: "unconfirmed" }];
        });
        expect(o.findings[0]!.evidence.at(-1)).toEqual({ kind: "recheck", summary: "Checked again in a new browser window: it did not show again, so it may come and go or depend on timing." });
    });
});

describe("round 8 (lane l10n)", () => {
    it("l10n-3: an unconfirmed finding whose page could not be opened again is not called one that may come and go", async () => {
        const o = await oneRun("Re-check refused", (r) => {
            const f = clone().findings[0];
            r.findings = [{ ...f, status: "unconfirmed", verifications: [{ ...f.verifications[0], result: "not-reproduced", evidence: [{ kind: "text", summary: "re-checked in a fresh context: it did not reappear (HTTP 429)" }] }] }];
        });
        expect(o.findings[0]!.evidence.at(-1)).toEqual({ kind: "recheck", summary: "It could not be checked again in a new browser window, because the page did not open again (HTTP 429). Whether it shows again is not known." });
    });

    it("l10n-1: the pages of a hash-routed application are rows of their own, not all the home page", async () => {
        const o = await oneRun("Hash routes", (r) => {
            r.checkedScopes = ["checks/overflow|en|http://127.0.0.1:4100/en/#/basket", "checks/overflow|de|http://127.0.0.1:4100/de/#/basket", "checks/overflow|en|http://127.0.0.1:4100/en/", "checks/overflow|de|http://127.0.0.1:4100/de/#top"];
            r.findings = [{ ...clone().findings[0], page: "http://127.0.0.1:4100/de/#/basket" }];
        });
        expect(o.pages.map((p) => p.page)).toEqual(["/", "/#/basket"]);
        expect(o.pages.find((p) => p.page === "/#/basket")!.cells).toEqual({ en: { status: "checked", findings: 0 }, de: { status: "to-review", findings: 1 } });
        expect(o.findings[0]).toMatchObject({ page: "/de/#/basket", route: "/#/basket" });
    });

    it("l10n-5: a scan that wrote more than a thousand problems still shows what it found", async () => {
        const o = await oneRun("Many problems", (r) => {
            r.verdict.exitCode = 2;
            r.scan.errors = Array.from({ length: 1200 }, (_, n) => `checks/overflow@1 did not run on http://127.0.0.1:4100/de/p${n}: boom`);
        });
        expect(o.findings.length).toBe(2);
        expect(o.notes[0]!.text).toMatch(/and 1195 more\.$/);
    });
});

describe("the same problem on many pages, and the latest run's notes (owner decisions L3, L4)", () => {
    it("the same check on the same element with the same words in one language is one row with every page", async () => {
        const o = await oneRun("No lang on two pages", (r) => {
            r.findings = [r.findings[0], { ...r.findings[0], fingerprint: "e0000000000000000000000000000001", page: "http://127.0.0.1:4100/de/" }, r.findings[1]];
        });
        expect(o.findings.map((f) => f.title)).toEqual(["The <html> element has no lang attribute.", "The text of nav a.cta is wider than its box in de."]);
        expect(o.findings[0]!.where).toEqual([{ page: "/de/about", route: "/about" }, { page: "/de/", route: "/" }]);
        expect(o.findings[1]!.where).toEqual([{ page: "/de/", route: "/" }]);
        // The grid still counts each page's own finding.
        const cells = Object.fromEntries(o.pages.map((p) => [p.page, p.cells.de]));
        expect(cells).toEqual({ "/": { status: "to-review", findings: 2 }, "/about": { status: "to-review", findings: 1 } });
        expect(module.headline(o)).toBe("2 findings to review, 2 pages in 2 languages");
    });

    it("notes are the latest run's only: an older run's problems are not said once a newer run ran", async () => {
        const stopped = clone();
        stopped.verdict.exitCode = 2;
        stopped.scan.errors = ["http://127.0.0.1:4100/de/about: HTTP 500"];
        const { pid, runs } = await seedL10nReports(platform, "Stopped, then complete", [stopped, clone()]);
        expect((await outcomeOf(undefined, pid)).notes).toEqual([]);
        expect((await outcomeOf(runs[0], pid)).notes.map((n) => n.text)).toEqual(["The scan could not check everything it was asked to. What went wrong: http://127.0.0.1:4100/de/about: HTTP 500."]);
    });
});

describe("text that does not fit, as problems", () => {
    const cut = (locale: string, page: string, text: string, over: Record<string, unknown> = {}) => ({ ...clone().findings[1], detector: "checks/overflow@1", subcategory: "ellipsis-truncation", severity: "minor", confidence: 0.9, locale, page: `http://127.0.0.1:4100/${locale}${page}`, element: "#search > span", description: `Text is truncated with an ellipsis (text-overflow: ellipsis). "${text}"`, actual: "scrollWidth 200 vs clientWidth 47, scrollHeight 17 vs clientHeight 17", fingerprint: `${locale}${page}${text}`.replace(/[^a-z]/gi, "").padEnd(32, "0").slice(0, 32), ...over });

    it("one narrow button in every language is one row that leads with the source language's text and names the others", async () => {
        const o = await oneRun("Search button", (r) => {
            r.findings = [cut("de", "/", "Suchen oder fragen"), cut("en", "/", "Search or ask"), cut("de", "/about", "Suchen oder fragen"), cut("en", "/about", "Search or ask")];
        });
        expect(o.findings).toHaveLength(1);
        expect(o.findings[0]).toMatchObject({ title: "Text is cut short: “Search or ask” and 1 more", locales: ["en", "de"], sourceToo: true, quiet: false, severity: "minor" });
        expect(o.findings[0]!.examples.map((e) => [e.text, e.locale])).toEqual([["Search or ask", "en"], ["Suchen oder fragen", "de"]]);
        expect(o.findings[0]!.where.map((w) => w.route).sort()).toEqual(["/", "/about"]);
        expect(o.findings[0]!.fix).toMatch(/^Let the container grow/);
    });

    it("on a page where the source language's text fits, the cut-off translation is its own row, before what the source shows too", async () => {
        const o = await oneRun("Fits in English", (r) => {
            r.findings = [cut("de", "/", "Suchen oder fragen"), cut("en", "/", "Search or ask"), cut("de", "/about", "Jetzt suchen oder fragen")];
        });
        expect(o.findings.map((f) => [f.title, f.locales, f.sourceToo])).toEqual([
            ["Text is cut short: “Jetzt suchen oder fragen”", ["de"], false],
            ["Text is cut short: “Search or ask” and 1 more", ["en", "de"], true],
        ]);
    });

    it("a place with no room for longer text is listed last, is not counted, and leaves its page checked", async () => {
        const o = await oneRun("Only a prediction", (r) => {
            r.findings = [cut("en", "/", "x", { detector: "checks/predictive-overflow@1", subcategory: "predicted-clipping", severity: "major", description: 'With text 40% longer, "All categories" would be clipped.', actual: "new overflow 58px horizontal" })];
        });
        expect(o.findings).toMatchObject([{ title: "No room for longer text: “All categories”", quiet: true, severity: "info" }]);
        expect(module.headline(o)).toMatch(/^Nothing to review/);
        expect(o.pages.flatMap((p) => Object.values(p.cells)).every((c) => c.status === "checked")).toBe(true);
    });

    it("a report saved before hidden boxes were left out reads without them; a few pixels over is kept, apart and not counted", async () => {
        const o = await oneRun("Older report", (r) => {
            r.findings = [
                cut("de", "/", "Zum Inhalt", { subcategory: "clipped-by-ancestor", description: 'Text extends past an ancestor with overflow: hidden and is cut off. "Zum Inhalt"', actual: "text box -8..39 x 83..120 exceeds .visually-hidden clip box 15..16 x 86..118" }),
                cut("de", "/", "Hinweis", { subcategory: "text-overflow", description: 'Text spills out of its box. "Hinweis"', actual: "scrollWidth 684 vs clientWidth 684, scrollHeight 19 vs clientHeight 16" }),
            ];
        });
        expect(o.findings).toMatchObject([{ title: "Text is a few pixels taller than its box: “Hinweis”", quiet: true }]);
        expect(o.pages.find((p) => p.page === "/")!.cells.de).toEqual({ status: "checked", findings: 0 });
    });
});

describe("reading the report's own words", () => {
    it("a page address is its path and query; a scope is detector, language, page and an optional viewport", () => {
        expect(pageName("http://127.0.0.1:4100/de/about?x=1#top")).toBe("/de/about?x=1");
        expect(pageName("locales/de.json")).toBe("locales/de.json");
        expect(pageName(undefined)).toBeNull();
        expect(scopeOf("checks/overflow|de|http://127.0.0.1:4100/de/")).toEqual({ locale: "de", page: "/de/" });
        expect(scopeOf("checks/overflow|de|http://127.0.0.1:4100/de/|375x800@firefox")).toEqual({ locale: "de", page: "/de/" });
        expect(scopeOf("nonsense")).toBeNull();
        expect(scopeOf("checks/overflow|de|http://127.0.0.1:4100/de/about", { kind: "path" })).toEqual({ locale: "de", page: "/about" });
    });

    it("a page in a language is named as the configured page: the language's own part of the address taken out", () => {
        expect(routeName("http://h/de/about", "de", { kind: "path" })).toBe("/about");
        expect(routeName("http://h/de-DE", "de-de", { kind: "path" })).toBe("/");
        expect(routeName("http://h/de/", "de", undefined)).toBe("/");
        // Another language's prefix, or a segment that only starts like one, stays.
        expect(routeName("http://h/en/about", "de", { kind: "path" })).toBe("/en/about");
        expect(routeName("http://h/delivery", "de", { kind: "path" })).toBe("/delivery");
        expect(routeName("http://h/about?lang=de&x=1", "de", { kind: "query", param: "lang" })).toBe("/about?x=1");
        expect(routeName("http://h/about", "de", { kind: "cookie", name: "lang" })).toBe("/about");
    });
});
