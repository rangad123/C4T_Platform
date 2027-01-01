/**
 * Round 9, Localization agent (live run against a public site, 2026-12-25), browser-free:
 *
 *   - l10nfix-1: a Localization run makes no test. It ends by what its saved report says: completed with problems when it found something
 *     to review, completed when it found nothing, partly completed when part could not be checked, failed with a plain reason when no page
 *     could be checked or the checks never ran. Never "No tests could be generated". A runbook step and a deploy trigger say the same.
 *   - l10nfix-5: the project's setup list asks for an AI key only when one of its agents needs one.
 *   - l10nfix-7: the same problem on the same element in several languages is one row listing its languages; one the source language
 *     shows too says so and comes after the others.
 *
 * The engine is a stand-in that saves the report the adapter would (engine/localization/index.ts) and makes no test; the job runs through runJob.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const plan = vi.hoisted(() => ({ report: undefined as unknown, errors: [] as string[] }));
vi.mock("../../../src/engine/orchestrator.js", async (orig) => ({
    ...(await orig<object>()),
    runGeneration: async (_ctx: unknown, _req: unknown, sink: { saveTextArtifact(kind: string, name: string, content: string): Promise<void> }) => {
        if (plan.report !== undefined) await sink.saveTextArtifact("l10n-report", "l10n-report.json", JSON.stringify(plan.report));
        return { model: null, testsGenerated: 0, testsValidated: 0, testsFailedValidation: 0, testsNeedingReview: 0, errors: plan.errors };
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
const { completedWithProblems } = await import("../../../src/platform/testing-agents/rule-based.js");
const { outcomeOfJob } = await import("../../../src/platform/automation/runbook-runner.js");
const { outcome: l10nOutcome } = await import("../../../src/platform/agent-outcomes/localization.js");
const { testingAgentsOf } = await import("../../../src/platform/testing-agents/routes.js");
const { L10N_FIXTURE, seedL10nReports } = await import("../../fixtures/l10n-seed.js");

const KEY = "r9-l10n-fixes-key-7d1e";
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "aitp-r9-l10n-"));
for (const k of ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GOOGLE_GENERATIVE_AI_API_KEY", "LLM_API_KEY"]) process.env[k] = "";
const platform = bootstrap(loadConfig({ DATA_DIR: dataDir, SCHEDULER_ENABLED: "false", WORKER_EMBEDDED: "false", API_KEY: KEY, SECRET_KEY: "r9-l10n-fixes-secret-0123456789abcd" } as never));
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

const clone = () => JSON.parse(JSON.stringify(L10N_FIXTURE));
const SETTINGS = { locales: ["en", "de"], baselineLocale: "en", localeStrategy: "path" };

let n = 0;
/** One run of the agent (or of no agent) whose engine saved `report` (none when undefined). */
async function runWith(report: unknown, opts: { errors?: string[]; agent?: boolean } = {}) {
    plan.report = report;
    plan.errors = opts.errors ?? [];
    const pid = platform.repo.createProject({ name: `L10n run ${++n}`, platforms: ["web"], testingModes: ["agent"] }).id as string;
    const appId = platform.repo.createApplication(pid, "http://127.0.0.1:4100", {});
    const agent = opts.agent === false ? {} : { agentId: "localization", localizationChecks: true, localizationSettings: SETTINGS };
    await platform.repo.createJob(pid, appId, { ...DEFAULT_JOB_OPTIONS, mode: "generate", startedBy: { kind: "key" }, ...agent } as never);
    const job = platform.repo.claimNextJob(60_000, "w-l10n")!;
    await runJob({ repo: platform.repo, store: platform.store, config: platform.config, llm: platform.llm }, job, "w-l10n");
    return platform.repo.getJob(job.id)!;
}

describe("l10nfix-1: how a Localization run ends", () => {
    it("found something to review: completed with problems, never 'No tests could be generated'", async () => {
        const job = await runWith(clone());
        expect(job.status).toBe("PARTIALLY_COMPLETED");
        expect(job.error).toBe("Every page was checked in every language: 2 findings to review.");
        expect(completedWithProblems(job)).toBe(true);
        // A runbook step that started it, and its words.
        expect(outcomeOfJob(platform.repo, { type: "analyze" }, job)).toMatchObject({ status: "failed", reason: "The localization checks finished: Every page was checked in every language: 2 findings to review." });
    });

    it("found nothing: completed", async () => {
        const r = clone();
        r.findings = [];
        const job = await runWith(r);
        expect(job.status).toBe("COMPLETED");
        expect(job.error ?? null).toBeNull();
        expect(outcomeOfJob(platform.repo, { type: "analyze" }, job)).toMatchObject({ status: "passed", reason: "The localization checks finished and found no problem." });
    });

    it("found only what is to consider: completed, as its report says 'no problems found'", async () => {
        const r = clone();
        r.findings = [{ ...r.findings[0], confidence: 0.4 }];
        const job = await runWith(r);
        expect([job.status, job.error ?? null]).toEqual(["COMPLETED", null]);
        r.findings.push({ ...r.findings[0], confidence: 0.9, fingerprint: "00000000000000000000000000000009", description: "Another problem.", element: "main > p" });
        expect((await runWith(r)).error).toBe("Every page was checked in every language: 2 findings to review.");
    });

    it("part of it could not be checked: partly completed, with what went wrong", async () => {
        const r = clone();
        r.scan.errors = ["http://127.0.0.1:4100/de/about: HTTP 500."];
        r.scan.coverage.pages = 3;
        const job = await runWith(r);
        expect(job.status).toBe("PARTIALLY_COMPLETED");
        // One sentence, the Outcome's note too (l10nfix2-3, -4): how many of its pages were not checked, then what went wrong.
        expect(job.error).toBe("Not every page could be checked in every language: 1 of 4 was not checked. What went wrong: http://127.0.0.1:4100/de/about: HTTP 500.");
        expect(completedWithProblems(job)).toBe(false);
    });

    it("no page could be checked in any language: failed, saying why", async () => {
        const r = clone();
        r.checkedScopes = [];
        r.findings = [];
        r.verdict.exitCode = 2;
        r.scan.errors = ["http://127.0.0.1:4100/en/: HTTP 503", "http://127.0.0.1:4100/de/: HTTP 503"];
        const job = await runWith(r);
        expect(job.status).toBe("FAILED");
        expect(job.error).toBe("No page could be checked in any language. What went wrong: http://127.0.0.1:4100/en/: HTTP 503; http://127.0.0.1:4100/de/: HTTP 503.");
    });

    it("the checks never ran (the exploration found no page): failed, saying so", async () => {
        const job = await runWith(undefined);
        expect(job.status).toBe("FAILED");
        expect(job.error).toBe("The localization checks did not run: the exploration found no page to check.");
        // What went wrong earlier in the run is the reason when there is one.
        expect((await runWith(undefined, { errors: ["The address could not be opened: HTTP 502"] })).error).toBe("The address could not be opened: HTTP 502");
    });

    it("a run of another kind that made no test still fails as before", async () => {
        const job = await runWith(undefined, { agent: false });
        expect(job.status).toBe("FAILED");
        expect(job.error).toBe("No tests could be generated for this application");
    });
});

describe("l10nfix-5: the setup list asks for an AI key only when an agent needs one", () => {
    const itemsOf = async (agents: string[]) => {
        const pid = platform.repo.createProject({ name: `Setup ${agents.join("+")}`, platforms: ["web"], testingModes: ["agent"] }).id as string;
        await testingAgentsOf(platform).set(pid, agents as never, "test");
        const r = await app.inject({ method: "GET", url: `/api/projects/${pid}/setup-check`, headers: { "x-api-key": KEY } });
        expect(r.statusCode).toBe(200);
        return (JSON.parse(r.body) as { items: Array<{ key: string }> }).items.map((i) => i.key);
    };
    it("a project whose only agent is rule-based (Localization) is not asked for one, with no key set up", async () => {
        expect(await itemsOf(["localization"])).not.toContain("ai-model");
    });
    it("a project with an agent that uses the AI still is", async () => {
        expect(await itemsOf(["localization", "test-generation"])).toContain("ai-model");
        expect(await itemsOf(["ux"])).toContain("ai-model");
    });
});

describe("l10nfix-7: one row per problem across languages", () => {
    /** A finding of the fixture's overflow check on `element` of `page` in `locale`, with its own fingerprint. */
    const overflow = (locale: string, page: string, element: string, description: string) => ({ ...clone().findings[1], fingerprint: `${locale}-${page}-${element}-${description}`.replace(/[^a-z0-9]/gi, "").padEnd(32, "0").slice(0, 32), locale, page: `http://127.0.0.1:4100/${locale}${page}`, element, description });

    it("the same element with the same text in de, fr and the source is one row with its languages, said to be in the source too, after the rest", async () => {
        const r = clone();
        r.scan.config.locales = ["en", "de", "fr"];
        const lang = r.findings[0];
        r.findings = [
            lang,
            // The same social link, its text not translated, cut off in every language (the live run's "Bluesky (@firefox.com)").
            overflow("de", "/", ".bluesky", 'Text is cut off. "Bluesky (@firefox.com)"'),
            overflow("fr", "/", ".bluesky", 'Text is cut off. "Bluesky (@firefox.com)"'),
            overflow("en", "/", ".bluesky", 'Text is cut off. "Bluesky (@firefox.com)"'),
            overflow("de", "/about", ".bluesky", 'Text is cut off. "Bluesky (@firefox.com)"'),
            // A translated heading that spills where the source heading spills too: one row with both texts, led by the source's, in the source too.
            overflow("de", "/", "h1", 'Text spills out of its box. "Willkommen bei uns"'),
            overflow("en", "/", "h1", 'Text spills out of its box. "Welcome to us"'),
            // Only German: a localization problem.
            overflow("de", "/about", "h2", 'Text spills out of its box. "Gemeinsam schaffen wir das"'),
        ];
        const { runs } = await seedL10nReports(platform, "Across languages", [r]);
        const o = await l10nOutcome.outcome({ p: platform, runs: [platform.repo.getJob(runs[0]!)!] } as never);
        // One row for the cut-off link, not one per language.
        expect(o.findings.filter((f) => f.title.includes("Bluesky"))).toHaveLength(1);
        const rows = o.findings.map((f) => ({ title: f.title, locales: [...f.locales].sort(), pages: f.where.map((w) => w.route).sort(), sourceToo: f.sourceToo }));
        // Most severe first (the missing lang is major, the overflows minor); the rows the source shows too after the others.
        expect(rows).toEqual([
            { title: lang.description, locales: ["de"], pages: ["/about"], sourceToo: false },
            { title: "Text spills out of its box: “Gemeinsam schaffen wir das”", locales: ["de"], pages: ["/about"], sourceToo: false },
            { title: "Text spills out of its box: “Bluesky (@firefox.com)”", locales: ["de", "en", "fr"], pages: ["/", "/about"], sourceToo: true },
            { title: "Text spills out of its box: “Welcome to us” and 1 more", locales: ["de", "en"], pages: ["/"], sourceToo: true },
        ]);
        // The grid still counts each page's own finding in each language.
        expect(o.pages.find((p) => p.page === "/")!.cells).toMatchObject({ de: { findings: 2 }, fr: { findings: 1 }, en: { findings: 2 } });
    });
});
