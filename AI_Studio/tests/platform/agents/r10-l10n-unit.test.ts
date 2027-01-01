/**
 * Round 10 (lane localization), the Localization agent, browser-free:
 *
 *   - localization-1: a crawled page whose address holds another spelling of a chosen language (/en-US/about with en chosen) is given to
 *     the engine without it, so the engine opens /de/about, not /de/en-US/about.
 *   - localization-2: the run log counts the findings to review as the Outcome lists them: the same problem in three languages is one.
 *   - localization-3: a newer run decides an older run's row for the same page in the same language, also when one of the two runs was
 *     sent on to another language's page (/de/about answered with /en/about).
 *   - localization-4 (owner 2026-12-25, round 9 question 29): a problem the source language shows too is one to consider, not a problem found.
 *   - round 12 item 28: a scheduled run tells the channels about the problems the runs before it did not have, once.
 */
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "../../../src/config.js";
import { doneEvent, localizationConfig } from "../../../src/engine/localization/index.js";
import type { LocalizationOutcome } from "../../../src/platform/agent-outcomes/localization.js";
import { getScheduleServices } from "../../../src/platform/automation/schedule-services.js";
import { bootstrap, type Platform } from "../../../src/platform/bootstrap.js";
import type { AgentReport } from "../../../src/platform/reports/agent-report.js";
import { buildServer } from "../../../src/platform/server.js";
import { L10N_FIXTURE, seedL10nReports } from "../../fixtures/l10n-seed.js";

const KEY = "r10-l10n-key-7d21";
const SITE = "http://127.0.0.1:4100";
let platform: Platform;
let app: Awaited<ReturnType<typeof buildServer>>;
let dir = "";

beforeAll(async () => {
    for (const k of ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GOOGLE_GENERATIVE_AI_API_KEY", "LLM_API_KEY"]) process.env[k] = "";
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "aitp-r10-l10n-"));
    platform = bootstrap(loadConfig({ DATA_DIR: dir, SCHEDULER_ENABLED: "false", WORKER_EMBEDDED: "false", API_KEY: KEY, SECRET_KEY: "r10-l10n-secret-0123456789abcdefgh" } as never));
    app = await buildServer(platform);
    await app.ready();
}, 60_000);

afterAll(async () => {
    await app?.close();
    platform?.db.close();
    fs.rmSync(dir, { recursive: true, force: true });
});

const get = async <T>(url: string): Promise<T> => {
    const r = await app.inject({ method: "GET", url, headers: { "x-api-key": KEY } });
    expect(r.statusCode).toBe(200);
    return JSON.parse(r.body) as T;
};
const clone = () => JSON.parse(JSON.stringify(L10N_FIXTURE));
const LANG = L10N_FIXTURE.findings[0];

describe("localization-1: the pages given to the engine", () => {
    it("leave out a language part written in another spelling of a chosen language, and keep everything else", async () => {
        // The crawl of www.mozilla.org lands on /en-US/; the picker's default is en and de.
        const c = await localizationConfig("https://shop.example.test/", ["/en-US/", "/en-US/about/", "/de-CH/kontakt", "/de/impressum", "/en-route/map", "/english", "/es-AR/", "/delivery"], { locales: ["en", "de"], baselineLocale: "en", localeStrategy: "path" });
        expect(c.pages).toEqual(["/", "/about/", "/kontakt", "/impressum", "/en-route/map", "/english", "/es-AR/", "/delivery"]);
    });
});

describe("localization-2: the run log's count", () => {
    const finding = (over: Record<string, unknown>) => ({
        id: "f", fingerprint: "a".repeat(32), application: "x", category: "layout", subcategory: "text-clipped", method: "deterministic", detector: "checks/overflow@1", locale: "de", page: "https://x.test/de/",
        element: "a.bluesky", severity: "major", confidence: 0.9, description: 'Text is cut off by overflow: hidden with no truncation indicator. "Bluesky (@firefox.com)"', expected: "e", actual: "a",
        evidence: [], artifacts: [], reproduction: [], sourceRefs: [], firstDetected: "t", lastDetected: "t", status: "reproduced", verifications: [], triage: { review: false }, ...over,
    });
    it("counts one cut-off link seen in three languages on two pages as one finding to review", () => {
        const findings = [
            finding({}),
            finding({ fingerprint: "b".repeat(32), locale: "fr", page: "https://x.test/fr/" }),
            finding({ fingerprint: "c".repeat(32), locale: "en", page: "https://x.test/en/about" }),
            finding({ fingerprint: "d".repeat(32), detector: "checks/page-language@1", category: "language", subcategory: "lang-mismatch", element: "html", description: 'Page declares language "en" but the expected locale is "de".' }),
        ];
        const report = { schemaVersion: 1, tool: { name: "l10n-scan", version: "0" }, scan: { target: "x", startedAt: "", endedAt: "", config: {}, environment: {}, coverage: {}, errors: [] }, verdict: { counts: {} }, checkedScopes: [], findings } as never;
        const e = doneEvent(report, 0);
        expect(e.message).toBe("Localization checks: 2 finding(s) to review.");
        expect(e.data).toMatchObject({ findings: 2 });
    });
});

describe("localization-3: a newer run decides the same page in the same language", () => {
    // de /about answered with the English page: the engine records the page it landed on.
    const redirected = () => {
        const r = clone();
        r.checkedScopes = r.checkedScopes.map((s: string) => s.replace(`|de|${SITE}/de/about`, `|de|${SITE}/en/about`));
        r.findings = [{ ...LANG, fingerprint: "e0000000000000000000000000000001", subcategory: "lang-mismatch", page: `${SITE}/en/about`, description: 'Page declares language "en" but the expected locale is "de".', actual: "en" }];
        return r;
    };
    const clean = () => ({ ...clone(), findings: [] });

    it("the site now serves the German page: the older run's English page for de is no longer shown", async () => {
        const { pid } = await seedL10nReports(platform, "Translated since", [redirected(), clean()]);
        const o = await get<LocalizationOutcome>(`/api/projects/${pid}/workspace/localization/outcome`);
        expect(o.findings).toEqual([]);
        expect(o.pages.map((p) => p.page)).toEqual(["/", "/about"]);
        expect(o.pages.find((p) => p.page === "/about")!.cells.de).toEqual({ status: "checked", findings: 0 });
    });

    it("the site now sends de /about on to the English page: the older run's German finding there is no longer shown", async () => {
        const { pid } = await seedL10nReports(platform, "Untranslated since", [clone(), redirected()]);
        const o = await get<LocalizationOutcome>(`/api/projects/${pid}/workspace/localization/outcome`);
        // The older missing lang attribute on /de/about is gone; its overflow on /de/ too (the newer run checked de / and did not see it).
        expect(o.findings.map((f) => f.title)).toEqual(['Page declares language "en" but the expected locale is "de".']);
        expect(o.pages.find((p) => p.page === "/about")!.cells.de).toBeUndefined();
        expect(o.pages.find((p) => p.page === "/en/about")!.cells.de).toEqual({ status: "to-review", findings: 1 });
    });

    it("a newer run that did not check de /about at all leaves the older run's row as it was", async () => {
        const notOpened = { ...clone(), findings: [], checkedScopes: clone().checkedScopes.filter((s: string) => !s.includes(`|de|${SITE}/de/about`)) };
        const { pid } = await seedL10nReports(platform, "Not opened since", [redirected(), notOpened]);
        const o = await get<LocalizationOutcome>(`/api/projects/${pid}/workspace/localization/outcome`);
        expect(o.findings.map((f) => f.route)).toEqual(["/en/about"]);
    });
});

describe("localization-4: a problem the source language shows too", () => {
    it("is one to consider: the report finds no problem, and says it is to consider", async () => {
        const both = clone();
        both.findings = [LANG, { ...LANG, fingerprint: "e0000000000000000000000000000002", locale: "en", page: `${SITE}/en/about` }];
        const { pid, runs } = await seedL10nReports(platform, "No lang in en and de", [both]);
        const r = await get<AgentReport>(`/api/projects/${pid}/workspace/localization/report?format=json&run=${runs[0]}`);
        expect(r.findings.map((f) => [f.title, Boolean(f.toConsider)])).toEqual([["The <html> element has no lang attribute.", true]]);
        expect(r.summary.verdict).toBe("no-problems-found");
        expect(r.summary.headline).toBe("1 major issue to consider.");
    });

    it("a problem only the translation has is still a problem found", async () => {
        const de = clone();
        de.findings = [LANG];
        const { pid, runs } = await seedL10nReports(platform, "No lang in de only", [de]);
        const r = await get<AgentReport>(`/api/projects/${pid}/workspace/localization/report?format=json&run=${runs[0]}`);
        expect(r.findings.map((f) => Boolean(f.toConsider))).toEqual([false]);
        expect(r.summary.verdict).toBe("problems-found");
    });
});

describe("the alert of a scheduled run with new findings", () => {
    it("names only what the runs before it did not have, once per run, to the channels that hear about runs with problems", async () => {
        const at = (fingerprint: string, page: string, description: string, over = {}) => ({ ...LANG, fingerprint, page: `${SITE}/de${page}`, description, element: `#${fingerprint}`, ...over });
        const about = at("a1", "/about", "About is not translated.");
        const home = at("a2", "/", "Home is not translated.");
        const minor = at("a3", "/", "A small thing.", { severity: "minor" });
        const unsure = at("a4", "/", "Maybe a thing.", { confidence: 0.4 });
        /** A run that checked these pages and found these. */
        const ran = (pages: string[], findings: unknown[]) => {
            const r = clone();
            r.checkedScopes = pages.map((pg) => `html-lang@1|de|${SITE}/de${pg}`);
            r.findings = findings;
            return r;
        };
        const { pid, runs } = await seedL10nReports(platform, "Nightly", [
            ran(["/", "/about"], [about]),
            ran(["/"], [home, minor, unsure]), // /about was not checked: its finding is not new later
            ran(["/", "/about"], [about, home]),
            ran(["/", "/about"], []),
            ran(["/", "/about"], [home]), // fixed and back
        ]);
        const got: Array<{ to: string; body: any }> = [];
        const rx = http.createServer((req, res) => {
            let b = "";
            req.on("data", (d) => (b += d));
            req.on("end", () => {
                got.push({ to: req.url!, body: JSON.parse(b) });
                res.end("ok");
            });
        });
        await new Promise<void>((r) => rx.listen(0, "127.0.0.1", r));
        const services = getScheduleServices(platform);
        const channel = (name: string, over: object) => services.alertStore.create({ projectId: pid, kind: "webhook", name, url: `http://127.0.0.1:${(rx.address() as { port: number }).port}/${name}`, events: ["run_failed"], ...over });
        channel("all", {});
        channel("high", { minSeverity: "high" });
        channel("other", { events: ["recovered"] });
        channel("off", { enabled: false });
        const finished = async (i: number, over: object = {}, trigger = "schedule") => {
            const job = platform.repo.getJob(runs[i]!)!;
            await services.onJobFinished({ ...job, ...over, options: { ...job.options, trigger } } as never);
            await services.flush();
            return Object.fromEntries(got.splice(0).map((m) => [m.to.slice(1), [m.body.event, ...m.body.findings.map((f: { title: string; severity: string }) => `${f.title} ${f.severity}`)]]));
        };
        try {
            expect(await finished(0)).toEqual({ all: ["new_findings", "About is not translated. high"], high: ["new_findings", "About is not translated. high"] });
            expect(await finished(1)).toEqual({ all: ["new_findings", "Home is not translated. high", "A small thing. medium"], high: ["new_findings", "Home is not translated. high"] });
            expect(await finished(2)).toEqual({});
            expect(await finished(3)).toEqual({});
            expect(await finished(4, {}, "manual")).toEqual({});
            // A run that failed sends its failure alert, and only that.
            expect(Object.fromEntries(Object.entries(await finished(4, { status: "FAILED", error: "The scan stopped" })).map(([k, v]) => [k, v[0]]))).toEqual({ all: "run_failed", high: "run_failed" });
            expect(await finished(4)).toEqual({ all: ["new_findings", "Home is not translated. high"], high: ["new_findings", "Home is not translated. high"] });
            expect(services.alertStore.listLog(pid, 1)[0]).toMatchObject({ event: "new_findings", jobId: runs[4], status: "sent", summary: "Nightly: the scheduled localization run has 1 new finding to review." });
        } finally {
            rx.close();
        }
    });
});
