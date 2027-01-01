/**
 * Round 9 (l10nfix2), the Localization agent after the owner's live run on a public site (2026-12-25), browser-free:
 *
 *   - l10nfix2-2: a page the site sends on to another language (/fr/monitor answered with /en/monitor) has steps that open the address the
 *     scan asked for, and a line that says where the site sent the browser; the grid keeps the page it landed on as its own row.
 *   - l10nfix2-3: a run that could not check some pages ends partly completed with how many of its pages were not checked (the report's own
 *     count) and what went wrong, in one sentence.
 *   - l10nfix2-4: the report says what went wrong once, not as the run's line and again as the Outcome's note.
 *   - l10nfix2-5: a row of several pages whose re-checks differ says on how many it showed again, and where it did not.
 *
 * The engine is a stand-in that saves the report the adapter would (engine/localization/index.ts) and makes no test; the job runs through runJob.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const plan = vi.hoisted(() => ({ report: undefined as unknown }));
vi.mock("../../../src/engine/orchestrator.js", async (orig) => ({
    ...(await orig<object>()),
    runGeneration: async (_ctx: unknown, _req: unknown, sink: { saveTextArtifact(kind: string, name: string, content: string): Promise<void> }) => {
        if (plan.report !== undefined) await sink.saveTextArtifact("l10n-report", "l10n-report.json", JSON.stringify(plan.report));
        return { model: null, testsGenerated: 0, testsValidated: 0, testsFailedValidation: 0, testsNeedingReview: 0, errors: [] };
    },
}));
vi.mock("../../../src/platform/preflight/service.js", async (orig) => ({
    ...(await orig<object>()),
    preflightForJob: async () => ({ version: 1, agentId: "localization", mode: "generate", checkedAt: new Date().toISOString(), durationMs: 0, where: "server", items: [], readiness: "ready", reducedCoverage: [] }),
}));

const { loadConfig } = await import("../../../src/config.js");
const { bootstrap } = await import("../../../src/platform/bootstrap.js");
const { buildServer } = await import("../../../src/platform/server.js");
const { runJob } = await import("../../../src/platform/runs/job-runner.js");
const { DEFAULT_JOB_OPTIONS } = await import("../../../src/platform/repo.js");
const { pagesNotChecked } = await import("../../../src/platform/testing-agents/rule-based.js");
const { outcome: l10nOutcome } = await import("../../../src/platform/agent-outcomes/localization.js");
const { testingAgentsOf } = await import("../../../src/platform/testing-agents/routes.js");
const { L10N_FIXTURE } = await import("../../fixtures/l10n-seed.js");

const KEY = "r9-l10n2-key-3c9a";
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "aitp-r9-l10n2-"));
for (const k of ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GOOGLE_GENERATIVE_AI_API_KEY", "LLM_API_KEY"]) process.env[k] = "";
const platform = bootstrap(loadConfig({ DATA_DIR: dataDir, SCHEDULER_ENABLED: "false", WORKER_EMBEDDED: "false", API_KEY: KEY, SECRET_KEY: "r9-l10n2-secret-0123456789abcdefgh" } as never));
let app: Awaited<ReturnType<typeof buildServer>>;
beforeAll(async () => {
    app = await buildServer(platform);
    await app.ready();
}, 60_000);
afterAll(async () => {
    await app?.close();
    platform.db.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
});

const SITE = "http://127.0.0.1:4100";
const LOCALES = ["en", "de", "fr"];
const PAGES = ["/", "/about", "/monitor", "/help"];
const TIMEOUT = `${SITE}/de/about: page.goto: Timeout 30000ms exceeded.`;
const RECHECKED = { reproduced: "re-checked in a fresh context: the finding reappeared", unconfirmed: "re-checked in a fresh context: it did not reappear" };

/** The fixture's page-language finding, moved to `page` in `locale`, with its re-check's result. */
function langFinding(locale: string, page: string, declared: string, status: "reproduced" | "unconfirmed") {
    const f = JSON.parse(JSON.stringify(L10N_FIXTURE.findings[0]));
    return {
        ...f,
        fingerprint: `${locale}${page}`.replace(/[^a-z0-9]/gi, "").padEnd(32, "0"),
        locale,
        page,
        subcategory: "lang-mismatch",
        description: `Page declares language "${declared}" but the expected locale is "${locale}".`,
        expected: locale,
        actual: declared,
        evidence: [{ kind: "dom", summary: `declared language "${declared}" != expected "${locale}"` }],
        reproduction: [`Open a new browser context with locale ${locale}`, "Set the viewport to 1280x900", `Go to ${page}`],
        status,
        verifications: [{ evidence: [{ kind: "text", summary: RECHECKED[status] }], result: status === "reproduced" ? "reproduced" : "not-reproduced" }],
    };
}

/**
 * A scan of 4 pages in 3 languages as the live run left it: /de/about timed out (11 of 12 opened); /fr/monitor has no French version and the
 * site sends it on to /en/monitor; three German pages declare English, and the re-check saw it again on two of them.
 */
function liveLike() {
    const r = JSON.parse(JSON.stringify(L10N_FIXTURE));
    r.scan.config = { ...r.scan.config, url: `${SITE}/en/`, locales: LOCALES, baselineLocale: "en", pages: PAGES };
    r.scan.coverage = { ...r.scan.coverage, pages: 11 };
    r.scan.errors = [TIMEOUT];
    r.verdict.exitCode = 2;
    const opened = LOCALES.flatMap((l) => PAGES.map((p) => [l, l === "fr" && p === "/monitor" ? `${SITE}/en/monitor` : `${SITE}/${l}${p}`] as const)).filter(([l, u]) => !(l === "de" && u.endsWith("/de/about")));
    r.checkedScopes = opened.map(([l, u]) => `checks/page-language|${l}|${u}`);
    r.findings = [langFinding("fr", `${SITE}/en/monitor`, "en", "reproduced"), langFinding("de", `${SITE}/de/`, "en", "unconfirmed"), langFinding("de", `${SITE}/de/monitor`, "en", "reproduced"), langFinding("de", `${SITE}/de/help`, "en", "reproduced")];
    return r;
}

let n = 0;
async function runWith(report: unknown) {
    plan.report = report;
    const pid = platform.repo.createProject({ name: `L10n live-like ${++n}`, platforms: ["web"], testingModes: ["agent"] }).id as string;
    await testingAgentsOf(platform).set(pid, ["localization"] as never, "test");
    const appId = platform.repo.createApplication(pid, SITE, {});
    await platform.repo.createJob(pid, appId, { ...DEFAULT_JOB_OPTIONS, mode: "generate", startedBy: { kind: "key" }, agentId: "localization", localizationChecks: true, localizationSettings: { locales: LOCALES, baselineLocale: "en", localeStrategy: "path" } } as never);
    const job = platform.repo.claimNextJob(60_000, "w-l10n2")!;
    await runJob({ repo: platform.repo, store: platform.store, config: platform.config, llm: platform.llm }, job, "w-l10n2");
    return { pid, job: platform.repo.getJob(job.id)! };
}

const NOTE = `Not every page could be checked in every language: 1 of 12 was not checked. What went wrong: ${TIMEOUT.replace(/\.$/, "")}.`;

describe("l10nfix2-3: a run that could not check some pages", () => {
    it("ends partly completed, saying how many of its pages were not checked and what went wrong, in one sentence", async () => {
        const { job } = await runWith(liveLike());
        expect(job.status).toBe("PARTIALLY_COMPLETED");
        expect(job.error).toBe(NOTE);
        expect(pagesNotChecked(job.error)).toBe(1);
    });
    it("a run that checked every page says no count", async () => {
        const r = liveLike();
        r.scan.coverage.pages = 12;
        r.scan.errors = ["checks/overflow@1 did not run on http://127.0.0.1:4100/de/: boom"];
        const { job } = await runWith(r);
        expect(pagesNotChecked(job.error)).toBeUndefined();
        expect(job.error).toBe("The scan could not check everything it was asked to. What went wrong: checks/overflow@1 did not run on http://127.0.0.1:4100/de/: boom.");
    });
});

describe("l10nfix2-2, l10nfix2-5: the rows of a live-like run", () => {
    let o: Awaited<ReturnType<typeof l10nOutcome.outcome>>;
    beforeAll(async () => {
        const { job } = await runWith(liveLike());
        o = await l10nOutcome.outcome({ p: platform, runs: [job] } as never);
    });

    it("a page the site sent on to another language: the steps open the address asked for and say where the site sent the browser", () => {
        const fr = o.findings.find((f) => f.locales.includes("fr"))!;
        expect(fr.steps).toEqual(["Open a new browser context with locale fr", "Set the viewport to 1280x900", `Go to ${SITE}/fr/monitor (the site sends the browser on to ${SITE}/en/monitor)`]);
        expect(fr.evidence[0]).toEqual({ kind: "redirect", summary: `The scan asked for ${SITE}/fr/monitor in fr; the site sends the browser on to ${SITE}/en/monitor.` });
        // The page it landed on keeps its own row (owner decision).
        expect(o.pages.find((p) => p.page === "/en/monitor")?.cells.fr).toEqual({ status: "to-review", findings: 1 });
    });

    it("a page in its own language keeps the engine's steps", () => {
        const de = o.findings.find((f) => f.locales.includes("de"))!;
        expect(de.steps.at(-1)).toMatch(/^Go to http:\/\/127\.0\.0\.1:4100\/de\/\S*$/);
        expect(de.evidence.some((e) => e.kind === "redirect")).toBe(false);
    });

    it("one row for three pages whose re-checks differ: on how many it showed again, and where it did not", () => {
        const de = o.findings.find((f) => f.locales.includes("de"))!;
        expect(de.where).toHaveLength(3);
        expect(de.evidence.filter((e) => e.kind === "recheck")).toEqual([
            { kind: "recheck", summary: "Checked again in a new browser window: it showed again on 2 of these 3 pages. It did not show again on /de/, so there it may come and go or depend on timing." },
        ]);
    });
});

describe("review of PR #65: a site whose default language has no prefix", () => {
    it("/fr/about sent on to /about: the steps open /fr/about, not /fr/", async () => {
        const r = liveLike();
        r.scan.config = { ...r.scan.config, url: `${SITE}/`, pages: ["/", "/about"] };
        r.findings = [langFinding("fr", `${SITE}/about`, "en", "reproduced")];
        const { job } = await runWith(r);
        const o = await l10nOutcome.outcome({ p: platform, runs: [job] } as never);
        expect(o.findings.find((f) => f.locales.includes("fr"))!.steps.at(-1)).toBe(`Go to ${SITE}/fr/about (the site sends the browser on to ${SITE}/about)`);
    });
});

describe("l10nfix2-4: the report says what went wrong once", () => {
    it("the run's line and the Outcome's note are one limitation", async () => {
        const { pid, job } = await runWith(liveLike());
        const r = await app.inject({ method: "GET", url: `/api/projects/${pid}/workspace/localization/report?format=json&run=${job.id}`, headers: { "x-api-key": KEY } });
        expect(r.statusCode).toBe(200);
        const limits = (JSON.parse(r.body) as { limitations: Array<{ text: string }> }).limitations.map((c) => c.text);
        // The report puts the engine's timeout in plain words; the sentence is there once.
        const about = limits.filter((t) => t.includes("/de/about"));
        expect(about).toHaveLength(1);
        expect(about[0]).toMatch(/^Not every page could be checked in every language: 1 of 12 was not checked\. What went wrong: http:\/\/127\.0\.0\.1:4100\/de\/about: /);
    });
});
