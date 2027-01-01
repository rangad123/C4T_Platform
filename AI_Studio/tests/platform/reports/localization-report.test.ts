/**
 * The Localization agent's report: the pages and languages checked, each finding as something to review (severity mapped to the report's
 * scale, never verified, never a failed check), its picture as evidence, and a run with no report, an unreadable one or a stopped scan as
 * a limitation, never a clean result.
 *
 * Browser-free, no AI: node scripts/with-lock.mjs build -- npx vitest run tests/platform/reports/localization-report.test.ts
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "../../../src/config.js";
import { bootstrap, type Platform } from "../../../src/platform/bootstrap.js";
import type { AgentReport } from "../../../src/platform/reports/agent-report.js";
import { buildServer } from "../../../src/platform/server.js";
import { L10N_FIXTURE, seedL10nReports, seedLocalization, type L10nSeeded } from "../../fixtures/l10n-seed.js";

const KEY = "localization-report-key-8a41";
let platform: Platform;
let app: Awaited<ReturnType<typeof buildServer>>;
let dir = "";
let s: L10nSeeded;

const report = async (run: string, pid = s.pid): Promise<AgentReport> => {
    const r = await app.inject({ method: "GET", url: `/api/projects/${pid}/workspace/localization/report?format=json&run=${run}`, headers: { "x-api-key": KEY } });
    expect(r.statusCode).toBe(200);
    return JSON.parse(r.body);
};

beforeAll(async () => {
    for (const k of ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GOOGLE_GENERATIVE_AI_API_KEY", "LLM_API_KEY"]) process.env[k] = "";
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "aitp-l10n-report-"));
    platform = bootstrap(loadConfig({ DATA_DIR: dir, SCHEDULER_ENABLED: "false", WORKER_EMBEDDED: "false", API_KEY: KEY, SECRET_KEY: "localization-report-0123456789abcd" } as never));
    app = await buildServer(platform);
    await app.ready();
    s = await seedLocalization(platform);
}, 60_000);

afterAll(async () => {
    await app?.close();
    platform?.db.close();
    fs.rmSync(dir, { recursive: true, force: true });
});

describe("the Localization report", () => {
    it("lists each finding to review with its severity on the report's scale, its words and its picture", async () => {
        const r = await report(s.fresh);
        expect(r.summary.verdict).toBe("problems-found");
        expect(r.findings.map((f) => [f.title, f.severity, f.severityLabel, f.confidence, f.stateLabel, f.verified])).toEqual([
            ["The <html> element has no lang attribute.", "high", "Major", "high", "To review", false],
            ["The text of nav a.cta is wider than its box in de.", "medium", "Minor", "low", "To review", false],
        ]);
        const overflow = r.findings[1]!;
        expect(overflow.affected).toEqual(["/de/", "de", "nav a.cta"]);
        expect(overflow.claims.map((c) => c.text)).toContain("Actual: the text is 38 px wider than its box.");
        const labels = overflow.evidence.map((id) => r.evidence.find((e) => e.id === id)?.label);
        expect(labels).toEqual(["Screenshot of /de/ in de"]);
        expect(r.evidence.find((e) => e.id === overflow.evidence[0])?.artifactId).toBe(s.shot);
        // The overflow (confidence 0.4, under the engine's 0.5 line) is one to consider; the missing lang attribute is a problem.
        expect(r.findings.map((f) => Boolean(f.toConsider))).toEqual([false, true]);
        // A finding with no picture rests on its run's own record.
        expect(r.evidence.find((e) => e.id === r.findings[0]!.evidence[0])?.kind).toBe("run");
    });

    it("says which pages were checked in which languages, and that nothing here fails the run", async () => {
        const r = await report(s.fresh);
        const cov = r.sections.find((x) => x.id === "l10n-coverage")!;
        expect(cov.claims[0]!.text).toBe("2 pages checked in 2 languages: en and de. en is the baseline the others are compared with.");
        const rows = Object.fromEntries(cov.table!.rows.map((row) => [row.cells.page, row.cells]));
        expect(rows["/about"]).toMatchObject({ checked: "de, en", review: 1 });
        expect(r.limitations.map((c) => c.text).join(" ")).toContain("not as a failed check");
        // The key findings are the whole list: no second table of them, and no patterns among findings that are already one per problem.
        expect(r.sections.filter((x) => x.claims.length || x.table).map((x) => x.id)).toEqual(["scope", "l10n-coverage"]);
        expect(JSON.stringify([r.sections.map((x) => [x.claims, x.table]), r.findings, r.limitations])).not.toMatch(/no problems found|defect/i);
    });

    it("advises the check's own fix, once for every finding of that check, and names the check in plain words", async () => {
        const two = JSON.parse(JSON.stringify(L10N_FIXTURE));
        two.findings = [two.findings[0], { ...two.findings[0], fingerprint: "d0000000000000000000000000000001", page: "http://127.0.0.1:4100/de/" }];
        const { pid, runs } = await seedL10nReports(platform, "No lang on two pages", [two]);
        const r = await report(runs[0]!, pid);
        // The same problem on two pages is one finding with both pages.
        expect(r.findings.map((f) => f.affected)).toEqual([["/de/about", "/de/", "de", "html"]]);
        expect(r.findings[0]!.claims.map((c) => c.text)).toContain("Seen on 2 pages: /de/about and /de/.");
        expect(r.findings[0]!.severityBasis).toBe("Set by the localization check Page language");
        expect(r.recommendations.map((c) => c.text)).toEqual(["Set <html lang> to the BCP 47 tag of the locale actually rendered."]);
        expect(r.recommendations[0]!.findingIds).toHaveLength(1);
    });

    it("a scan that checked pages but not all of them says what it checked, and only the languages it really checked", async () => {
        const partial = JSON.parse(JSON.stringify(L10N_FIXTURE));
        partial.scan.config.locales = ["en", "de", "fr"];
        partial.verdict.exitCode = 2;
        partial.scan.errors = ["http://127.0.0.1:4100/fr/: HTTP 404", "http://127.0.0.1:4100/fr/about: HTTP 404"];
        // A long page read only in part: said in the same limitation, in plain words, without the engine's own.
        partial.findings = [{ ...partial.findings[0], subcategory: "not-checked", actual: "leak-budget", description: "The text-leak check ran out of its in-page time budget: 638 text node(s) were not checked." }];
        const { pid, runs } = await seedL10nReports(platform, "fr not opened", [partial]);
        const r = await report(runs[0]!, pid);
        expect(r.summary.verdict).toBe("incomplete");
        expect(r.summary.headline).toBe("No problem was found, but part of the result could not be judged.");
        expect(r.summary.claims.map((c) => c.text)).toEqual(["Nothing to review, 2 pages in 2 languages."]);
        expect(r.sections.find((x) => x.id === "scope")!.claims[0]!.text).toContain("checked 2 pages in 2 languages (en and de)");
        expect(r.sections.find((x) => x.id === "l10n-coverage")!.claims[0]!.text).toBe("2 pages checked in 2 languages: en and de. en is the baseline the others are compared with.");
        expect(r.limitations.map((c) => c.text).join("\n")).toContain("What went wrong: http://127.0.0.1:4100/fr/: HTTP 404");
        expect(r.limitations.filter((c) => c.text.includes("1 long page was only read in part."))).toHaveLength(1);
        expect(JSON.stringify(r)).not.toContain("text-leak");
    });

    it("only one language really checked: said, though two were chosen", async () => {
        const one = JSON.parse(JSON.stringify(L10N_FIXTURE));
        one.verdict.exitCode = 2;
        one.scan.errors = ["http://127.0.0.1:4100/de/: HTTP 500", "http://127.0.0.1:4100/de/about: HTTP 500"];
        one.checkedScopes = one.checkedScopes.filter((x: string) => x.includes("|en|"));
        one.findings = [];
        const { pid, runs } = await seedL10nReports(platform, "Only en opened", [one]);
        const r = await report(runs[0]!, pid);
        expect(r.limitations.map((c) => c.text)).toContain("Only one locale was checked, so nothing was compared between languages.");
    });

    it("a run whose findings the checks are all less than half sure of found no problem: they are to consider", async () => {
        const unsure = JSON.parse(JSON.stringify(L10N_FIXTURE));
        unsure.findings = [unsure.findings[1]];
        const { pid, runs } = await seedL10nReports(platform, "Only unsure findings", [unsure]);
        const r = await report(runs[0]!, pid);
        expect(r.summary.verdict).toBe("no-problems-found");
        expect(r.summary.headline).toBe("1 minor issue to consider.");
        expect(r.findings[0]!.title).toMatch(/^The text of nav a.cta/);
    });

    it("an older run's note no longer makes the report incomplete once a newer run checked everything", async () => {
        const stopped = JSON.parse(JSON.stringify(L10N_FIXTURE));
        stopped.verdict.exitCode = 2;
        stopped.scan.errors = ["http://127.0.0.1:4100/de/about: HTTP 500"];
        const clean = JSON.parse(JSON.stringify(L10N_FIXTURE));
        clean.findings = [];
        const { pid, runs } = await seedL10nReports(platform, "Stopped, then clean", [stopped, clean]);
        const all = await app.inject({ method: "GET", url: `/api/projects/${pid}/workspace/localization/report?format=json`, headers: { "x-api-key": KEY } });
        const r = JSON.parse(all.body) as AgentReport;
        expect(r.summary.verdict).toBe("no-problems-found");
        expect(r.limitations.map((c) => c.text).join("\n")).not.toContain("could not check everything");
        // The stopped run's own report still says it.
        expect((await report(runs[0]!, pid)).limitations.map((c) => c.text).join("\n")).toContain("could not check everything");
    });

    it("a run with no report, an unreadable one or a stopped scan is never a clean result", async () => {
        for (const run of [s.none, s.broken]) {
            const r = await report(run);
            expect(r.summary.verdict).not.toBe("no-problems-found");
            expect(r.findings).toEqual([]);
        }
        const stopped = await report(s.stopped);
        expect(stopped.limitations.map((c) => c.text).join("\n")).toContain("The scan could not check everything it was asked to.");
        expect(JSON.stringify(stopped)).not.toContain("ana.keller@example.com");
    });
});
