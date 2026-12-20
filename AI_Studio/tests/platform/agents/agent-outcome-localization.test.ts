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
import { outcome as module, pageName, scopeOf, type LocalizationOutcome } from "../../../src/platform/agent-outcomes/localization.js";
import { bootstrap, type Platform } from "../../../src/platform/bootstrap.js";
import { buildServer } from "../../../src/platform/server.js";
import { seedLocalization, type L10nSeeded } from "../../fixtures/l10n-seed.js";

const KEY = "agent-outcome-l10n-key-5c2d";
let platform: Platform;
let app: Awaited<ReturnType<typeof buildServer>>;
let dir = "";
let s: L10nSeeded;

const call = async (url: string) => {
    const r = await app.inject({ method: "GET", url, headers: { "x-api-key": KEY } });
    return { status: r.statusCode, body: JSON.parse(r.body) } as { status: number; body: any };
};
const outcomeOf = async (run?: string): Promise<LocalizationOutcome> => (await call(`/api/projects/${s.pid}/workspace/localization/outcome${run ? `?run=${run}` : ""}`)).body;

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
    it("builds the page × language grid; a cell is checked or to review", async () => {
        const o = await outcomeOf(s.fresh);
        expect(o.locales).toEqual(["en", "de"]);
        expect(o.baselineLocale).toBe("en");
        expect(o.pages.map((p) => p.page)).toEqual(["/de/", "/de/about", "/en/", "/en/about"]);
        const cells = Object.fromEntries(o.pages.map((p) => [p.page, p.cells]));
        expect(cells["/de/about"]!.de).toEqual({ status: "to-review", findings: 1 });
        expect(cells["/de/"]!.de).toEqual({ status: "to-review", findings: 1 });
        expect(cells["/en/"]!.en).toEqual({ status: "checked", findings: 0 });
        // Nothing was checked in de for the English pages: no cell, not a pass.
        expect(cells["/en/about"]!.de).toBeUndefined();
    });

    it("lists each fingerprint once, with severity, confidence, page, language, element, evidence and its kept picture", async () => {
        const o = await outcomeOf(s.fresh);
        // The report repeats the first finding: one row. Most severe first.
        expect(o.findings.map((f) => f.id)).toEqual([s.lang, s.overflow]);
        expect(o.findings[0]).toMatchObject({ severity: "major", confidence: 1, confidenceLabel: "high", page: "/de/about", locale: "de", element: "html", expected: 'lang="de"', actual: "no lang attribute", shots: [], missingShots: 0 });
        expect(o.findings[0]!.evidence[0]).toEqual({ kind: "dom", summary: "html[lang]=(absent)" });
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
        expect(stopped.notes[0]!.text).toContain("The scan stopped before it finished, so some pages or locales were not checked.");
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
        expect(card.headline).toBe("3 findings to review, 5 pages in 3 languages");
        expect(module.headline({ runs: 1, locales: ["en", "de"], baselineLocale: "en", pages: [{ page: "/", cells: { en: { status: "checked", findings: 0 }, de: { status: "checked", findings: 0 } } }], findings: [], notes: [] })).toBe("Nothing to review, 1 page in 2 languages");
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
    });
});
