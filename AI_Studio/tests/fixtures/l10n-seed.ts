/**
 * Localization runs seeded as the adapter leaves them: the engine's report saved as an `l10n-report` artifact (tests/fixtures/l10n-report.json,
 * a real scan of a two-page, two-language site, plus one overflow finding with a picture) and its screenshots as `screenshot` artifacts.
 *
 *   old     completed, the fixture's report plus an older finding on /de/about (de) that the newer run did not see again
 *   fresh   completed, the fixture's report with its first finding repeated (same fingerprint)
 *   none    completed, no report saved
 *   broken  completed, a report that is not JSON
 *   stopped exit code 2: the scan stopped; one finding whose text holds an e-mail address; an error line with one too
 */
import fs from "node:fs";
import { DEFAULT_JOB_OPTIONS } from "../../src/platform/repo.js";
import { putText } from "../../src/platform/storage/object-store.js";
import type { Platform } from "../../src/platform/bootstrap.js";
import { testingAgentsOf } from "../../src/platform/testing-agents/routes.js";

export const L10N_FIXTURE = JSON.parse(fs.readFileSync(new URL("./l10n-report.json", import.meta.url), "utf8")) as any;
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYGD4DwABBAEAHnOcQAAAAABJRU5ErkJggg==", "base64");

export interface L10nSeeded {
    pid: string;
    old: string;
    fresh: string;
    none: string;
    broken: string;
    stopped: string;
    shot: string;
    /** The fixture's two fingerprints: the missing lang attribute and the overflow. */
    lang: string;
    overflow: string;
}

/** A project of its own with one completed Localization run per report body given (oldest first); answers the project and the run ids. */
export async function seedL10nReports(platform: Platform, name: string, bodies: unknown[]): Promise<{ pid: string; runs: string[] }> {
    const repo = platform.repo;
    const pid = repo.createProject({ name, platforms: ["web"], testingModes: ["agent"] }).id as string;
    await testingAgentsOf(platform).set(pid, ["localization"] as never, "test");
    const appId = repo.createApplication(pid, "http://localhost:4100", { ...DEFAULT_JOB_OPTIONS });
    const runs: string[] = [];
    for (const body of bodies) {
        const jobId = (await repo.createJob(pid, appId, { ...DEFAULT_JOB_OPTIONS, agentId: "localization", localizationChecks: true, localizationSettings: { locales: ["en", "de"], baselineLocale: "en", localeStrategy: "path" } } as never)).id as string;
        const rel = `${pid}/_artifacts/${jobId}/l10n-report.json`;
        const saved = await putText(platform.store, rel, JSON.stringify(body));
        repo.addArtifact({ projectId: pid, jobId, kind: "l10n-report", path: rel, size: saved.size });
        repo.setJobStatus(jobId, "COMPLETED");
        runs.push(jobId);
    }
    return { pid, runs };
}

export async function seedLocalization(platform: Platform, name = "Garden shop"): Promise<L10nSeeded> {
    const repo = platform.repo;
    const pid = repo.createProject({ name, platforms: ["web"], testingModes: ["agent"] }).id as string;
    await testingAgentsOf(platform).set(pid, ["localization"] as never, "test");
    const appId = repo.createApplication(pid, "http://localhost:4100", { ...DEFAULT_JOB_OPTIONS });
    const job = async () => (await repo.createJob(pid, appId, { ...DEFAULT_JOB_OPTIONS, agentId: "localization", localizationChecks: true, localizationSettings: { locales: ["en", "de"], baselineLocale: "en", localeStrategy: "path" } } as never)).id as string;
    const report = async (jobId: string, body: string) => {
        const rel = `${pid}/_artifacts/${jobId}/l10n-report.json`;
        const saved = await putText(platform.store, rel, body);
        repo.addArtifact({ projectId: pid, jobId, kind: "l10n-report", path: rel, size: saved.size });
    };
    const [lang, overflow] = (L10N_FIXTURE.findings as Array<{ fingerprint: string }>).map((f) => f.fingerprint) as [string, string];
    const clone = () => JSON.parse(JSON.stringify(L10N_FIXTURE));

    const old = await job();
    const oldReport = clone();
    oldReport.findings.push({ ...clone().findings[0], fingerprint: "00000000000000000000000000000001", page: "http://127.0.0.1:4100/de/about", description: "An older finding that the next run did not see again." });
    await report(old, JSON.stringify(oldReport));
    repo.setJobStatus(old, "COMPLETED");

    const fresh = await job();
    const freshReport = clone();
    freshReport.findings.push(clone().findings[0]);
    await report(fresh, JSON.stringify(freshReport));
    const rel = `${pid}/_artifacts/${fresh}/de-home-overflow.png`;
    await platform.store.put(rel, PNG, { contentType: "image/png" });
    const shot = repo.addArtifact({ projectId: pid, jobId: fresh, kind: "screenshot", path: rel, size: PNG.length }) as string;
    repo.setJobStatus(fresh, "COMPLETED");

    const none = await job();
    repo.setJobStatus(none, "COMPLETED");

    const broken = await job();
    await report(broken, "{ this is not json");
    repo.setJobStatus(broken, "COMPLETED");

    const stopped = await job();
    const stoppedReport = clone();
    stoppedReport.verdict.exitCode = 2;
    stoppedReport.verdict.result = "error";
    stoppedReport.scan.errors = ["http://127.0.0.1:4100/de/about: navigation failed for ana.keller@example.com"];
    stoppedReport.checkedScopes = [];
    stoppedReport.findings = [{ ...clone().findings[0], fingerprint: "00000000000000000000000000000002", description: "Text from the page mentions ana.keller@example.com", page: "http://127.0.0.1:4100/fr/", locale: "fr", element: "<img src=x onerror=alert(1)>" }];
    await report(stopped, JSON.stringify(stoppedReport));
    repo.setJobStatus(stopped, "FAILED", "The scan stopped");

    return { pid, old, fresh, none, broken, stopped, shot, lang, overflow };
}
