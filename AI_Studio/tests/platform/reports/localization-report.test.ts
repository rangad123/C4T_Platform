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
import { seedLocalization, type L10nSeeded } from "../../fixtures/l10n-seed.js";

const KEY = "localization-report-key-8a41";
let platform: Platform;
let app: Awaited<ReturnType<typeof buildServer>>;
let dir = "";
let s: L10nSeeded;

const report = async (run: string): Promise<AgentReport> => {
    const r = await app.inject({ method: "GET", url: `/api/projects/${s.pid}/workspace/localization/report?format=json&run=${run}`, headers: { "x-api-key": KEY } });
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
        // A finding with no picture rests on its run's own record.
        expect(r.evidence.find((e) => e.id === r.findings[0]!.evidence[0])?.kind).toBe("run");
    });

    it("says which pages were checked in which languages, and that nothing here fails the run", async () => {
        const r = await report(s.fresh);
        const cov = r.sections.find((x) => x.id === "l10n-coverage")!;
        expect(cov.claims[0]!.text).toBe("4 pages checked in 2 languages: en and de. en is the baseline the others are compared with.");
        const rows = Object.fromEntries(cov.table!.rows.map((row) => [row.cells.page, row.cells]));
        expect(rows["/de/about"]).toMatchObject({ checked: "de", review: 1 });
        const list = r.sections.find((x) => x.id === "l10n-findings")!;
        expect(list.claims[0]!.text).toContain("none of them fails the run");
        expect(JSON.stringify([r.sections.map((x) => [x.claims, x.table]), r.findings, r.limitations])).not.toMatch(/no problems found|defect/i);
    });

    it("a run with no report, an unreadable one or a stopped scan is never a clean result", async () => {
        for (const run of [s.none, s.broken]) {
            const r = await report(run);
            expect(r.summary.verdict).not.toBe("no-problems-found");
            expect(r.findings).toEqual([]);
        }
        const stopped = await report(s.stopped);
        expect(stopped.limitations.map((c) => c.text).join("\n")).toContain("The scan stopped before it finished");
        expect(JSON.stringify(stopped)).not.toContain("ana.keller@example.com");
    });
});
