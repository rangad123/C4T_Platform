/**
 * Report-quality fix 1 (.scratch/report-quality/VERIFY.md D2 and the Responsive UI severity): the report keeps what the stored finding
 * says. A rule-based Security check whose finding a person confirmed is verified (VERIFIED_STATES), as the outcome says; a Responsive UI
 * desktop change shows its stored finding's severity, and a size-only failure (no finding) has none. Expected values come from the
 * outcome fixtures below. Pure: no database, no browser.
 *
 *   node scripts/with-lock.mjs tsc -- npx vitest run tests/platform/reports/report-fix1-unit.test.ts
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "../../../src/config.js";
import { TestSpecSchema } from "../../../src/engine/spec/schema.js";
import { AGENT_OUTCOMES } from "../../../src/platform/agent-outcomes/index.js";
import { bootstrap, type Platform } from "../../../src/platform/bootstrap.js";
import { CandidateFindingStore } from "../../../src/platform/findings/candidate-finding-store.js";
import { executionFinding } from "../../../src/platform/findings/adapters.js";
import { DEFAULT_JOB_OPTIONS } from "../../../src/platform/repo.js";
import type { ResponsiveOutcome } from "../../../src/platform/agent-outcomes/responsive-ui.js";
import type { SecurityOutcome } from "../../../src/platform/agent-outcomes/security.js";
import type { EvidenceRef } from "../../../src/platform/reports/agent-report.js";
import type { EvidenceIndex } from "../../../src/platform/reports/evidence.js";
import { REPORT_SECTIONS } from "../../../src/platform/reports/sections/index.js";

const RUN = "run-1";
function index(): EvidenceIndex {
    const refs = new Map<string, EvidenceRef>();
    const put = (r: Pick<EvidenceRef, "id" | "kind" | "label">) => {
        const ref = { ...r, jobId: RUN, agentId: null } as EvidenceRef;
        refs.set(ref.id, ref);
        return ref;
    };
    return {
        projectId: "p",
        agentId: "security",
        runIds: [RUN],
        refs: () => [...refs.values()],
        get: (id) => refs.get(id),
        artifact: (id, label) => put({ id: `art:${id}`, kind: "screenshot", label: label ?? id }),
        artifactsOf: () => [],
        request: (x) => put({ id: `req:${x.testId}:${x.n}`, kind: "request", label: x.line }),
        response: (x) => put({ id: `res:${x.testId}:${x.n}`, kind: "response", label: x.line }),
        step: (x) => put({ id: `step:${x.testId}:${x.step}`, kind: "step", label: x.text }),
        metric: (x) => put({ id: `metric:${x.testId}:${x.name}`, kind: "metric", label: x.value }),
        check: (x) => put({ id: `check:${x.testId}:${x.key}`, kind: x.kind ?? "check", label: x.text }),
        test: (x) => put({ id: `test:${x.testId}`, kind: "test", label: x.label }),
        finding: (f, label) => put({ id: `finding:${f.id}`, kind: "finding", label }),
        project: (x) => ({ id: `${x.kind}:${x.key}`, kind: x.kind, label: x.label, jobId: null, agentId: null }) as EvidenceRef,
        run: (jobId, label) => put({ id: `run:${jobId}`, kind: "run", label }),
    };
}

describe("Security: a rule-based check keeps its stored finding's verification", () => {
    const check = (testId: string, finding: SecurityOutcome["checks"][number]["finding"]) =>
        ({ testId, testKey: testId.toUpperCase(), title: `Check ${testId}`, area: "exposure", layer: "api", result: "problem", reason: "Security check failed", finding, severity: "critical", problems: [{ severity: "critical", title: "Anyone can download /.env", where: ["/.env"], text: "/.env can be downloaded by anyone." }], problemTitle: null, where: [], notAgain: null, requested: ["GET /.env"], jobId: RUN, dismissed: null }) as SecurityOutcome["checks"][number];
    const o: SecurityOutcome = {
        runs: 1,
        checks: [
            check("s1", { id: "f1", state: "confirmed", label: "Confirmed", verified: true, firstJobId: RUN, lastJobId: RUN } as never),
            check("s2", { id: "f2", state: "reproduced", label: "Reproduced", verified: false, firstJobId: RUN, lastJobId: RUN } as never),
            check("s3", null),
        ],
        findings: [],
        counts: { critical: 3, high: 0, medium: 0, low: 0, notVerified: 0 },
    };
    it("is verified when a person confirmed it, not verified when only reproduced or when it has no finding", () => {
        const found = REPORT_SECTIONS.security!.findings(o, index());
        expect(Object.fromEntries(found.map((f) => [f.id, [f.stateLabel, f.verified]]))).toEqual({ f1: ["Confirmed", true], f2: ["Reproduced", false], "check:s3": [null, false] });
    });
});

describe("Responsive UI: a layout issue shows the stored severity", () => {
    const viewports = [{ id: "phone-375", label: "Phone", width: 375, height: 812 }, { id: "desktop", label: "Desktop", width: 1280, height: 800 }];
    const o = {
        runs: 1,
        viewports,
        pages: [
            { path: "/cart", cells: { desktop: { status: "changed", testKey: "WEB-1", severity: "high", reason: "840 pixels differ", shot: "a1", diff: "d1", finding: { id: "f9", label: "Confirmed", verified: true } } } },
            { path: "/checkout", cells: { desktop: { status: "passed", testKey: "WEB-2", reason: null, shot: null, diff: null, finding: null }, "phone-375": { status: "failed", testKey: "WEB-2", reason: "Pay is covered", shot: "p1", diff: null, finding: null } } },
        ],
        issues: [
            { path: "/cart", viewport: "desktop", kind: "changed", testKey: "WEB-1", reason: "840 pixels differ", shots: ["a1", "d1"], finding: { id: "f9", label: "Confirmed" } },
            { path: "/checkout", viewport: "phone-375", kind: "fails", testKey: "WEB-2", reason: "Pay is covered", shots: ["p1"], finding: null },
        ],
        // Fields a later outcome version adds (preflight-responsive); absent at 3bbd691e, harmless there.
        findings: [],
        notStarted: [],
    } as unknown as ResponsiveOutcome;
    it("the desktop change has its finding's severity; the size-only failure, with no finding, has none", () => {
        const found = REPORT_SECTIONS["responsive-ui"]!.findings(o, index());
        expect(Object.fromEntries(found.map((f) => [f.id, f.severity]))).toEqual({ f9: "high", "layout:WEB-2": null });
        expect(found.find((f) => f.id === "f9")!.severityBasis).toBe("the stored finding's severity");
    });
});

// ── the outcome carries the stored severity of a desktop change (agent-outcomes/responsive-ui.ts) ─────────────────────────────────

describe("Responsive UI outcome: a changed page's cell holds its stored finding's severity", () => {
    let platform: Platform;
    let dir = "";
    let pid = "";
    let run = "";
    beforeAll(async () => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), "aitp-rq-fix1-"));
        platform = bootstrap(loadConfig({ DATA_DIR: dir, SCHEDULER_ENABLED: "false", WORKER_EMBEDDED: "false", SECRET_KEY: "rq-fix1-secret-0123456789abcdef" } as never));
        const repo = platform.repo;
        pid = repo.createProject({ name: "Fix shop", platforms: ["web"], testingModes: ["agent"] }).id as string;
        const appId = repo.createApplication(pid, "http://127.0.0.1:6535", { ...DEFAULT_JOB_OPTIONS });
        const suite = repo.getOrCreateSuite(pid, "General", "general");
        run = (await repo.createJob(pid, appId, { ...DEFAULT_JOB_OPTIONS, agentId: "responsive-ui", visual: true } as never)).id as string;
        const visual = (testId: string, page: string) => TestSpecSchema.parse({ testId, title: `Page looks the same (${page})`, kind: "web", type: "visual", priority: "high", steps: [{ action: "navigate", url: page }, { action: "assert", check: "screenshot", expected: 100 }], expectedResults: ["Same."] });
        const store = new CandidateFindingStore(platform.sql);
        const changed = async (key: string, page: string, severity: string | null) => {
            const s = visual(key, page);
            const id = repo.insertTest({ projectId: pid, suiteId: suite, jobId: run, spec: s, framework: "playwright", validationStatus: "NEEDS_REVIEW", meta: { visual: true } });
            repo.updateTest(id, { reason: "The page no longer matches its approved baseline." });
            repo.addExecution({ testId: id, scriptId: null, jobId: run, attempt: 1, status: "failed", durationMs: 9, startedAt: new Date().toISOString(), steps: [] });
            const failed = { testId: "x", status: "failed", durationMs: 1, failedStepIndex: 1, steps: [{ index: 1, title: "screenshot", status: "failed", error: "pixels differ" }], artifacts: [], responses: [] } as never;
            const f = (await store.upsert({ projectId: pid, jobId: run, testId: id, finding: executionFinding({ id, title: s.title, spec: s }, failed) })).finding;
            await store.transition(pid, f.id, { to: "verification_pending", by: "engine" });
            await store.transition(pid, f.id, { to: "reproduced", by: "engine", set: { ...(severity ? { severity } : {}), attempts: [] } });
            await store.transition(pid, f.id, { to: "confirmed", by: "person", reason: "Seen it." });
        };
        await changed("WEB-001", "/cart", "high");
        await changed("WEB-002", "/about", null);
        repo.setJobStatus(run, "COMPLETED");
    });
    afterAll(() => {
        platform?.db.close();
        fs.rmSync(dir, { recursive: true, force: true });
    });
    it("names the stored severity, and none when the finding has none", async () => {
        const runs = platform.repo.listJobs(pid);
        const o = (await AGENT_OUTCOMES["responsive-ui"]!.outcome({ p: platform, projectId: pid, agentId: "responsive-ui", runs, appModel: async () => undefined } as never)) as ResponsiveOutcome;
        const cell = (page: string) => o.pages.find((x) => x.path === page)!.cells.desktop!;
        expect(cell("/cart")).toMatchObject({ status: "changed", severity: "high" });
        expect(cell("/about").status).toBe("changed");
        expect(cell("/about").severity).toBeUndefined();
    });
});
