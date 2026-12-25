/**
 * Round 9 (reports): the Projects list says what kind of run a project's newest job was, so an Agent Workspace project whose agent run
 * finished is not called "Plan ready" (web/src/pages/Home.tsx rowStatus reads `last_job_mode`); the sign-off page counts in words a
 * client reads ("1 test", not "1 tests").
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "../../../src/config.js";
import { bootstrap, type Platform } from "../../../src/platform/bootstrap.js";
import { DEFAULT_JOB_OPTIONS } from "../../../src/platform/repo.js";
import type { ReleaseView } from "../../../src/platform/cases/manual-releases.js";
import { renderReleaseHtml } from "../../../src/platform/reports/release-report.js";

let platform: Platform;
let dir = "";

beforeAll(() => {
    for (const k of ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GOOGLE_GENERATIVE_AI_API_KEY", "LLM_API_KEY"]) process.env[k] = "";
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "aitp-r9-reports-"));
    platform = bootstrap(loadConfig({ DATA_DIR: dir, SCHEDULER_ENABLED: "false", WORKER_EMBEDDED: "false", API_KEY: "r9-reports-key", LLM_PROVIDER: "anthropic", SECRET_KEY: "r9-reports-secret-0123456789" } as never));
});

afterAll(() => {
    platform?.db.close();
    fs.rmSync(dir, { recursive: true, force: true });
});

describe("the project list (repo.listProjects)", () => {
    it("carries the newest job's mode next to its status", async () => {
        const id = platform.repo.createProject({ name: "Workspace Shop", platforms: ["web"], testingModes: ["agent"] }).id as string;
        const appId = platform.repo.createApplication(id, "http://127.0.0.1:7751", { ...DEFAULT_JOB_OPTIONS });
        const first = await platform.repo.createJob(id, appId, { ...DEFAULT_JOB_OPTIONS, mode: "generate" });
        platform.repo.setJobStatus(first.id, "COMPLETED");
        // created_at decides which job is the newest: the agent run comes a moment later.
        await new Promise((r) => setTimeout(r, 5));
        const agentRun = await platform.repo.createJob(id, appId, { ...DEFAULT_JOB_OPTIONS, mode: "agent" });
        platform.repo.setJobStatus(agentRun.id, "COMPLETED");
        const row = platform.repo.listProjects().find((r) => r.id === id)!;
        expect(row).toMatchObject({ last_job_status: "COMPLETED", last_job_mode: "agent" });
        const none = platform.repo.createProject({ name: "Fresh Shop", platforms: ["web"], testingModes: ["agent"] }).id as string;
        expect(platform.repo.listProjects().find((r) => r.id === none)).toMatchObject({ last_job_status: null, last_job_mode: null });
    });
});

describe("the release sign-off page (reports/release-report.ts)", () => {
    it("says 1 test, 1 needs review and 1 breaking API change", () => {
        const view = {
            name: "2.5",
            createdAt: "2026-01-01T00:00:00.000Z",
            decision: null,
            signedBy: null,
            signedAt: null,
            sentence: "Release 2.5",
            notes: "",
            frozen: false,
            automated: {
                readiness: { label: "Needs attention", reasons: [] },
                tests: { total: 1, validated: 0, needsAttention: 1, couldNotValidate: 0, waiting: 0 },
                latestRun: null,
                findings: { critical: 0, high: 0, medium: 1, low: 0 },
                flaky: 0,
                apiBreakingChanges: 1,
                takenAt: "2026-01-01T00:00:00.000Z",
            },
            manual: { rollup: { total: 0 }, items: [] },
            audit: [],
            signoff: { blocking: [], warnings: [] },
        } as unknown as ReleaseView;
        const html = renderReleaseHtml("Shop", view);
        expect(html).toContain("1 test: 0 passed, 1 needs review,");
        expect(html).toContain("1 breaking API change.");
        expect(html).not.toMatch(/1 tests|1 need review|1 breaking API changes/);
    });
});
