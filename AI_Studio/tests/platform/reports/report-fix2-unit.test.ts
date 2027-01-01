/**
 * Report-quality fix 2 (.scratch/report-quality/PROD-UI.md P2–P7): what the signed-in production check found wrong in the agent reports,
 * on outcomes shaped like the production runs. Each case composes the real report (compose.ts, the real section builders, analysis and
 * traceability) over a scripted outcome; the expected words come from the PROD-UI items, not from a run of the code. The outcome case
 * at the end (a failed visual check is "failed", not "could not run") reads a throwaway database. No browser, no AI.
 *
 *   node scripts/with-lock.mjs tsc -- npx vitest run tests/platform/reports/report-fix2-unit.test.ts
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "../../../src/config.js";
import { TestSpecSchema } from "../../../src/engine/spec/schema.js";
import { AGENT_OUTCOMES } from "../../../src/platform/agent-outcomes/index.js";
import type { AccessibilityOutcome } from "../../../src/platform/agent-outcomes/accessibility.js";
import type { ResponsiveOutcome } from "../../../src/platform/agent-outcomes/responsive-ui.js";
import type { SecurityOutcome } from "../../../src/platform/agent-outcomes/security.js";
import type { AgentOutcomeCtx } from "../../../src/platform/agent-outcomes/types.js";
import type { UxOutcome } from "../../../src/platform/agent-outcomes/ux.js";
import { bootstrap, type Platform } from "../../../src/platform/bootstrap.js";
import { DEFAULT_JOB_OPTIONS, type JobRow } from "../../../src/platform/repo.js";
import type { AgentId } from "../../../src/platform/testing-agents/agents.js";
import { renderAgentReportHtml } from "../../../src/platform/reports/agent-report-html.js";
import type { AgentReport, EvidenceRef } from "../../../src/platform/reports/agent-report.js";
import { analyse } from "../../../src/platform/reports/analysis.js";
import { composeAgentReport } from "../../../src/platform/reports/compose.js";
import type { EvidenceIndex } from "../../../src/platform/reports/evidence.js";
import { assertTraceable } from "../../../src/platform/reports/evidence.js";
import { REPORT_SECTIONS } from "../../../src/platform/reports/sections/index.js";
import { firstLine } from "../../../src/platform/reports/sections/util.js";

const RUN = "run-2";
function index(): EvidenceIndex {
    const refs = new Map<string, EvidenceRef>();
    const put = (r: Pick<EvidenceRef, "id" | "kind" | "label">) => {
        const ref = { ...r, jobId: RUN, agentId: null } as EvidenceRef;
        if (!refs.has(ref.id)) refs.set(ref.id, ref);
        return refs.get(ref.id)!;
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
        check: (x) => put({ id: `check:${x.testId}:${x.key}`, kind: x.kind ?? "check", label: x.label ?? x.key }),
        test: (x) => put({ id: `test:${x.testId}`, kind: "test", label: x.label }),
        finding: (f, label) => put({ id: `finding:${f.id}`, kind: "finding", label }),
        project: (x) => ({ id: `${x.kind}:${x.key}`, kind: x.kind, label: x.label, jobId: null, agentId: null }) as EvidenceRef,
        run: (jobId, label) => put({ id: `run:${jobId}`, kind: "run", label }),
    };
}

const job = (status: JobRow["status"], error: string | null = null): JobRow =>
    ({ id: RUN, projectId: "p", applicationId: "a", status, options: {}, progress: {}, counters: {}, error, attempts: 1, cancelRequested: false, createdAt: "2026-11-27T08:00:00Z", startedAt: "2026-11-27T08:00:00Z", finishedAt: null, updatedAt: "2026-11-27T08:00:00Z" }) as unknown as JobRow;

/** The agent's report of its one run, from `outcome`, with the agent's own headline line. */
async function report(agentId: AgentId, outcome: unknown, run: JobRow): Promise<AgentReport> {
    const ctx = { p: { repo: { getProject: () => ({ name: "Project 3" }), getLatestApplicationPublic: () => ({ url: "https://shop.test/" }) } }, projectId: "p", agentId, runs: [run], appModel: async () => undefined } as unknown as AgentOutcomeCtx;
    const real = AGENT_OUTCOMES[agentId]!;
    const r = await composeAgentReport(
        ctx,
        { jobId: RUN, now: new Date("2026-11-29T08:00:00Z"), strict: true },
        { evidenceIndex: async () => index(), sections: REPORT_SECTIONS, analyse, assertTraceable, outcomes: { [agentId]: { outcome: async () => outcome, runOutcome: async () => outcome, headline: real.headline } } },
    );
    return r!;
}
const texts = (r: AgentReport) => [r.summary.headline, ...r.summary.claims, ...r.limitations, ...r.recommendations, ...r.sections.flatMap((s) => s.claims), ...r.findings.flatMap((f) => f.claims)].map((c) => (typeof c === "string" ? c : c.text));

// ── shapes of the production runs ─────────────────────────────────────────────────────────────────────────────────────────────

const secCheck = (testId: string, area: SecurityOutcome["checks"][number]["area"], result: SecurityOutcome["checks"][number]["result"], extra: Partial<SecurityOutcome["checks"][number]> = {}) =>
    ({ testId, testKey: `API-0${testId.slice(1)}`, title: `Check ${testId}`, area, layer: "api", result, reason: null, finding: null, severity: null, problems: [], problemTitle: null, where: [], notAgain: null, requested: ["GET /"], jobId: RUN, dismissed: null, ...extra }) as SecurityOutcome["checks"][number];
/** Security run d9c0f31e: 7 checks, 6 passed, the Server header check found a problem whose finding is only reproduced. */
const SERVER_HEADER = secCheck("s13", "exposure", "problem", {
    title: "The server does not reveal software versions or list folders",
    reason: "Security check failed",
    severity: "low",
    problems: [{ severity: "low", title: "The server tells visitors its software version", where: [], text: 'The Server header reveals the software version ("nginx/1.24.0 (Ubuntu)"), which helps attackers pick known exploits. Hide the version in the server settings.' }],
    requested: ["GET /", "GET /uploads/"],
    finding: { id: "f13", state: "reproduced", label: "Reproduced", verified: false, firstJobId: RUN, lastJobId: RUN },
});
const security = (extra: SecurityOutcome["checks"] = []): SecurityOutcome => ({
    runs: 1,
    checks: [...["s8", "s9", "s10", "s11", "s12", "s14"].map((t) => secCheck(t, t === "s8" || t === "s9" || t === "s10" ? "headers" : "exposure", "passed")), SERVER_HEADER, ...extra],
    findings: [],
    counts: { critical: 0, high: 0, medium: 0, low: 1, notVerified: extra.filter((c) => c.area === "access" && c.result === "problem").length },
});

const issue = (rule: string, severity: "critical" | "serious", where = "#el-0") => ({ rule, severity, help: `Rule ${rule}`, elements: 2, where });
const page = (p: string, issues: ReturnType<typeof issue>[], state: AccessibilityOutcome["pages"][number]["state"] = issues.length ? "issues" : "clean") => ({ path: p, state, issues, review: [], moreRules: 0, note: null, run: 2, jobId: RUN, testId: `a${p}` });
/** Accessibility run 8f8d61f5: 3 critical and 2 serious rules, every page audited. */
const a11y = (): AccessibilityOutcome => {
    const rules = [issue("image-alt", "critical"), issue("label", "critical"), issue("button-name", "critical"), issue("color-contrast", "serious"), issue("link-name", "serious")];
    const pages = [page("/", rules.slice(0, 3)), page("/cart", rules.slice(3)), page("/about", [])];
    return { runs: 1, pages, rules: rules.map((r) => ({ rule: r.rule, severity: r.severity, help: r.help, pages: 1, elements: 2 })), counts: { issues: 2, clean: 1, notChecked: 0, dismissed: 0, needsCheck: 0 } };
};

// ── P2: a rule-based fact needs no replay ─────────────────────────────────────────────────────────────────────────────────────

describe("P2: rule-based facts are never \"not verified\"", () => {
    it("Security: the Server header problem is a rule-based fact; the summary and the metrics agree", async () => {
        const r = await report("security", security(), job("PARTIALLY_COMPLETED"));
        const f = r.findings.find((x) => x.id === "f13")!;
        expect(f).toMatchObject({ verified: false, ruleBased: true, stateLabel: "Reproduced" });
        expect(texts(r).join(" ")).not.toMatch(/not verified yet/i);
        expect(r.summary.claims).toEqual([]);
        expect(r.metrics.notVerified).toBe(0);
        const html = renderAgentReportHtml(r);
        expect(html).not.toMatch(/Not verified|Not confirmed/);
        expect(html).toContain("<dt>How sure</dt><dd>Reproduced. A fixed rule applied to what the server answered: a fact, so it needs no replay.</dd>");
    });

    it("Accessibility: axe results are rule-based facts, not \"5 not verified yet\"", async () => {
        const r = await report("accessibility", a11y(), job("PARTIALLY_COMPLETED"));
        expect(r.findings.every((f) => f.ruleBased && !f.verified)).toBe(true);
        expect(texts(r).join(" ")).not.toMatch(/not verified/i);
        expect(r.summary.claims).toEqual([]);
    });

    it("an access problem that depends on accounts and data still waits for replay", async () => {
        const access = secCheck("s20", "access", "problem", { title: "A visitor cannot open /orders", reason: "A visitor could open /orders.", severity: "high" });
        const r = await report("security", security([access]), job("COMPLETED"));
        expect(r.findings.find((x) => x.id === "check:s20")).toMatchObject({ verified: false, ruleBased: false });
        expect(r.summary.headline).toMatch(/ 1 more still to be confirmed\.$/);
    });
});

// ── P4: a failed run that tested nothing ──────────────────────────────────────────────────────────────────────────────────────

describe("P4: a failed run that tested nothing says so", () => {
    const empty: UxOutcome = { runs: 1, pages: [], counts: { problems: 0, healthy: 0, notChecked: 0, dismissed: 0 }, visualReview: false };
    it("leads with \"Nothing was tested\" and never implies partial results", async () => {
        const r = await report("ux", empty, job("FAILED", "The application could not be reached: net::ERR_CONNECTION_REFUSED"));
        expect(r.summary.headline).toBe("Nothing was tested, so this report says nothing about the application.");
        const all = texts(r).join(" ");
        expect(all).not.toMatch(/No problems? (was )?found/i);
        expect(all).not.toContain("checked first");
        expect(r.limitations.map((c) => c.text).some((t) => t.startsWith("Run 1 failed before any page had a result. It reported: The application could not be reached"))).toBe(true);
    });

    it("the agent's report over five failed runs that checked no page (WB_UX, WB_UI, C4T Validation on production after train 1)", async () => {
        const outcomes: Array<[AgentId, unknown]> = [
            ["ux", empty],
            ["responsive-ui", { runs: 5, viewports: [], pages: [], issues: [], findings: [], notStarted: [] }],
            ["accessibility", { runs: 5, pages: [], rules: [], counts: { issues: 0, clean: 0, notChecked: 0, dismissed: 0, needsCheck: 0 } }],
        ];
        for (const [agentId, outcome] of outcomes) {
            const runs = [5, 4, 3, 2, 1].map((n) => ({ ...job("FAILED", "The application could not be reached"), id: `run-${n}` }) as JobRow);
            const ctx = { p: { repo: { getProject: () => ({ name: "WB_UX" }), getLatestApplicationPublic: () => ({ url: "https://workbench.test/" }) } }, projectId: "p", agentId, runs, appModel: async () => undefined } as unknown as AgentOutcomeCtx;
            const r = (await composeAgentReport(ctx, { now: new Date("2026-11-29T10:00:00Z") }, { evidenceIndex: async () => index(), sections: REPORT_SECTIONS, analyse, outcomes: { [agentId]: { outcome: async () => outcome, runOutcome: async () => outcome, headline: AGENT_OUTCOMES[agentId]!.headline } } }))!;
            expect(r.summary.headline, agentId).toBe("Nothing was tested, so this report says nothing about the application.");
            const all = texts(r).join(" ");
            expect(all, agentId).not.toContain("No problem was found before");
            expect(all, agentId).not.toContain("checked first");
            expect(r.limitations.map((c) => c.text), agentId).toContain("Runs 1, 2, 3, 4 and 5 failed before any page had a result. They reported: The application could not be reached.");
        }
    });

    it("a failed run that did check pages keeps \"what they checked first\"", async () => {
        const one = { runs: 1, pages: [{ path: "/", state: "healthy", checks: [], note: null, run: 1, jobId: RUN, visual: null, testId: "u1" }], counts: { problems: 0, healthy: 1, notChecked: 0, dismissed: 0 }, visualReview: false } as UxOutcome;
        const r = await report("ux", one, job("FAILED", "Interrupted"));
        expect(r.summary.headline).not.toMatch(/^Nothing was tested/);
        expect(r.limitations.map((c) => c.text).join(" ")).toContain("the results cover only what it checked first");
    });
});

// ── P5: "some planned checks have no result" only when one has none ───────────────────────────────────────────────────────────

describe("P5: a partly completed run", () => {
    const partial = (r: AgentReport) => r.limitations.map((c) => c.text).filter((t) => /partly completed/.test(t));
    it("says nothing is missing when every planned check has a result", async () => {
        expect(partial(await report("security", security(), job("PARTIALLY_COMPLETED")))).toEqual([]);
        expect(partial(await report("accessibility", a11y(), job("PARTIALLY_COMPLETED")))).toEqual([]);
    });
    it("counts the planned checks that have no result when some have none", async () => {
        const r = await report("security", security([secCheck("s15", "headers", "not-run", { title: "The HTTPS certificate is valid" })]), job("PARTIALLY_COMPLETED"));
        expect(partial(r)).toEqual(["Run 1 only partly completed, so 1 planned check has no result."]);
    });
    it("keeps what a partly completed run reported", async () => {
        const r = await report("security", security(), job("PARTIALLY_COMPLETED", "Web planning failed: no model."));
        expect(partial(r)).toEqual(["Run 1 only partly completed. It reported: Web planning failed: no model."]);
    });
});

// ── P6: Accessibility severity names ──────────────────────────────────────────────────────────────────────────────────────────

describe("P6: the Accessibility severity mix and names", () => {
    it("the headline names the real mix and the cards use axe's words", async () => {
        const r = await report("accessibility", a11y(), job("COMPLETED"));
        expect(r.summary.headline).toBe("5 problems need attention (3 critical and 2 serious).");
        expect(Object.fromEntries(r.findings.map((f) => [f.id, f.severityLabel]))).toMatchObject({ "rule:image-alt": "critical", "rule:color-contrast": "serious", "rule:link-name": "serious" });
        const html = renderAgentReportHtml(r);
        expect(html).toContain(">Serious</span>");
        expect(html).not.toContain(">High</span>");
        // The next step names the element instead of "the element named above".
        expect(r.recommendations.map((c) => c.text).join(" ")).not.toContain("named above");
        expect(r.recommendations.map((c) => c.text).join(" ")).toContain("first #el-0 on /cart");
    });
    it("another agent's mix uses its own severity names", async () => {
        const r = await report("security", security(), job("COMPLETED"));
        expect(r.summary.headline).toBe("1 problem needs attention (1 low).");
    });
});

// ── P3: Responsive UI sizes that never ran, failed checks ─────────────────────────────────────────────────────────────────────

const VIEWPORTS = [
    { id: "phone-375", label: "Phone", width: 375, height: 812 },
    { id: "tablet", label: "Tablet", width: 768, height: 1024 },
    { id: "desktop", label: "Desktop", width: 1280, height: 800 },
];
const CHROMIUM = "Chromium isn't installed on the computer that runs the platform, so this check couldn't run.";
const SIGN_IN = "Could not sign in as the default account: the sign-in form was still shown after the sign-in details were submitted. Check the account's username and password in Settings → Accounts, then run the agent again.";
/** Responsive UI run 0dac1d2f: Phone and Tablet could not start, Desktop compared 2 pages, one failed to sign in. */
function responsive(phone: "could-not-run" | "pictured" = "could-not-run"): ResponsiveOutcome {
    const cell = (status: string, reason: string | null = null, shot: string | null = null, cause?: string) => ({ status, testKey: "WEB-1", reason, shot, diff: null, finding: null, ...(cause ? { cause } : {}) });
    const row = (p: string, desktop: ReturnType<typeof cell>) => ({ path: p, cells: { "phone-375": phone === "pictured" ? cell("pictured", null, `ph${p}`) : cell("could-not-run", CHROMIUM, null, "browser"), tablet: cell("could-not-run", CHROMIUM, null, "browser"), desktop } });
    return { runs: 1, viewports: VIEWPORTS, pages: [row("/", cell("same", null, "d1")), row("/login", cell("same", null, "d2")), row("/cart", cell("failed", SIGN_IN, "d3", "sign-in"))], issues: [], findings: [], notStarted: [] } as unknown as ResponsiveOutcome;
}

describe("P3: Responsive UI says which sizes were never checked and does not count a failed check as checked", () => {
    it("a limitation names the sizes never checked; the headline counts the one size compared and leaves out the page whose sign-in failed", async () => {
        const r = await report("responsive-ui", responsive(), job("PARTIALLY_COMPLETED"));
        const lim = r.limitations.map((c) => c.text);
        expect(lim).toContain("Phone (375×812) and Tablet (768×1024) were never checked: nothing ran at those sizes (6 of 9 page and size combinations), so the result says nothing about them. Why is said below.");
        expect(lim.some((t) => t.startsWith("/, /login and /cart at Phone (375×812) could not run") && t.includes("Chromium isn't installed"))).toBe(true);
        expect(lim).toContain(`/cart at Desktop (1280×800) failed, so its layout there is not judged: ${SIGN_IN.replace(/\.$/, "")}.`);
        expect(texts(r)).toContain("Nothing looks broken on desktop, 2 of 3 pages on 1 of 3 screen sizes.");
        // Production after train 1 still read "No layout issues, 14 pages on 3 screen sizes" and showed the failed sign-in as "could not run".
        expect(texts(r).join(" ")).not.toMatch(/on 3 screen sizes/);
        expect(lim.some((t) => t.startsWith("/cart at Desktop (1280×800) could not run"))).toBe(false);
        expect(r.summary.verdict).toBe("incomplete");
        expect(r.sections.find((s) => s.id === "responsive-sizes")!.table!.rows.find((x) => x.cells.size === "Desktop (1280×800)")!.cells).toMatchObject({ same: 2, failed: 1, notRun: 0 });
    });
    it("a completed run whose only desktop check failed is never a clean result", async () => {
        const o = responsive();
        for (const p of o.pages) {
            delete p.cells["phone-375"];
            delete p.cells.tablet;
        }
        o.viewports = [VIEWPORTS[2]!];
        const r = await report("responsive-ui", o, job("COMPLETED"));
        expect(r.summary.verdict).toBe("incomplete");
        expect(r.summary.headline).not.toMatch(/^No problems found/);
    });
    it("a size whose pages were only pictured is not counted as compared", () => {
        expect(AGENT_OUTCOMES["responsive-ui"]!.headline(responsive("pictured"))).toBe("Nothing looks broken on desktop, 3 pages on 1 of 3 screen sizes (phone only pictured, 1 page only partly checked)");
    });
});

// ── P7: wording and rendering leftovers ───────────────────────────────────────────────────────────────────────────────────────

describe("P7: wording and rendering leftovers", () => {
    it("a long reason is cut where a sentence ends, never mid-word, and never ends in a doubled ellipsis", async () => {
        const live = 'Page is not visually stable between two consecutive loads (dynamic content?), so it cannot be baselined. 117 pixels differ from the approved baseline (step "2. Wait for the page to settle").';
        expect(firstLine(live, 160)).toBe("Page is not visually stable between two consecutive loads (dynamic content?), so it cannot be baselined");
        expect(firstLine("word ".repeat(60), 50)).toMatch(/^(word )+word…$/);
        const o = responsive();
        o.pages[2]!.cells.desktop!.reason = `${"x".repeat(150)} ${"y".repeat(200)}`;
        const r = await report("responsive-ui", o, job("COMPLETED"));
        expect(texts(r).join(" ")).not.toMatch(/…\./);
    });

    it("a clean run's empty table is left out; its sentence says what was checked", async () => {
        const clean = { runs: 1, pages: [{ path: "/", state: "healthy", checks: [], note: null, run: 1, jobId: RUN, visual: null, testId: "u1" }], counts: { problems: 0, healthy: 1, notChecked: 0, dismissed: 0 }, visualReview: false } as UxOutcome;
        const r = await report("ux", clean, job("COMPLETED"));
        const s = r.sections.find((x) => x.id === "ux-problems")!;
        expect(s.table).toBeUndefined();
        expect(s.claims.map((c) => c.text)).toContain("1 page checked: 0 with problems, 1 healthy.");
        expect(renderAgentReportHtml(r)).not.toMatch(/<thead><tr><th>Problem<\/th>/);
    });

    it("Security: plain severity basis, a fitting evidence name, and the fix said once", async () => {
        const r = await report("security", security(), job("COMPLETED"));
        const f = r.findings[0]!;
        expect(f.severityBasis).toBe("The level the check gives this problem");
        expect(JSON.stringify(r)).not.toMatch(/stored finding|parseAccessReason|else its message/);
        expect(r.evidence.map((e) => e.label)).toContain("Security check: The server does not reveal software versions or list folders");
        expect(r.evidence.map((e) => e.label).join(" ")).not.toMatch(/API-0\d|\|0/);
        // The safe fix is the finding's next step, once: not again as a table column.
        expect(JSON.stringify(r).match(/Hide the version in the server settings/g)).toHaveLength(1);
        expect(r.recommendations.map((c) => c.text)).toEqual(["Hide the version in the server settings."]);
        expect(r.sections.find((s) => s.id === "security-risks")!.table!.columns.map((c) => c.key)).toEqual(["severity", "what", "where", "state"]);
        expect(renderAgentReportHtml(r).match(/Hide the version in the server settings/g)).toHaveLength(1);
        // The check asked for two addresses; its message does not say which one showed the version, so none is named as affected.
        expect(f.affected).toEqual([]);
        expect(JSON.stringify(r.summary)).not.toContain("/uploads/");
    });
});

// ── P3 outcome: a failed visual check is a failed test ────────────────────────────────────────────────────────────────────────

describe("Responsive UI outcome: a visual check that failed is \"failed\", never \"could not run\"", () => {
    let platform: Platform;
    let dir = "";
    let pid = "";
    beforeAll(async () => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), "aitp-rq-fix2-"));
        platform = bootstrap(loadConfig({ DATA_DIR: dir, SCHEDULER_ENABLED: "false", WORKER_EMBEDDED: "false", SECRET_KEY: "rq-fix2-secret-0123456789abcdef" } as never));
        const repo = platform.repo;
        pid = repo.createProject({ name: "Fix shop", platforms: ["web"], testingModes: ["agent"] }).id as string;
        const appId = repo.createApplication(pid, "http://127.0.0.1:6536", { ...DEFAULT_JOB_OPTIONS });
        const suite = repo.getOrCreateSuite(pid, "General", "general");
        const run = (await repo.createJob(pid, appId, { ...DEFAULT_JOB_OPTIONS, agentId: "responsive-ui", visual: true } as never)).id as string;
        const s = TestSpecSchema.parse({ testId: "WEB-001", title: "Page looks the same (/cart)", kind: "web", type: "visual", priority: "high", steps: [{ action: "navigate", url: "/cart" }, { action: "assert", check: "screenshot", expected: 100 }], expectedResults: ["Same."] });
        const id = repo.insertTest({ projectId: pid, suiteId: suite, jobId: run, spec: s, framework: "playwright", validationStatus: "FAILED_VALIDATION", meta: { visual: true } });
        repo.updateTest(id, { reason: SIGN_IN });
        repo.setJobStatus(run, "PARTIALLY_COMPLETED");
    });
    afterAll(() => {
        platform?.db.close();
        fs.rmSync(dir, { recursive: true, force: true });
    });
    it("keeps its reason", async () => {
        const runs = platform.repo.listJobs(pid);
        const o = (await AGENT_OUTCOMES["responsive-ui"]!.outcome({ p: platform, projectId: pid, agentId: "responsive-ui", runs, appModel: async () => undefined } as never)) as ResponsiveOutcome;
        expect(o.pages.find((x) => x.path === "/cart")!.cells.desktop).toMatchObject({ status: "failed", reason: SIGN_IN });
    });
});
