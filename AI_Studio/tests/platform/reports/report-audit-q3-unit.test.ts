/**
 * Reports audit, quality round 3 (c4t-scratch/quality-2026-12-18/audit-reports.md, reports-1 to 6 and 9 to 11): what a developer reads
 * after a problem is confirmed must let them repeat it. The issue cases file recorded L4 trial findings (tests/fixtures/
 * l4-confirmed-findings.json) as fileFinding does; the rest read a throwaway database. Expected values come from the audit's cases.
 * No browser, no AI.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import fixture from "../../fixtures/l4-confirmed-findings.json" with { type: "json" };
import { loadConfig } from "../../../src/config.js";
import { storedInjectionSpec, rateLimitSpec } from "../../../src/engine/security/functional.js";
import { describeStepWithData, TestSpecSchema, type Step } from "../../../src/engine/spec/schema.js";
import { AGENT_OUTCOMES } from "../../../src/platform/agent-outcomes/index.js";
import type { ApiOutcome } from "../../../src/platform/agent-outcomes/api.js";
import type { SecurityOutcome } from "../../../src/platform/agent-outcomes/security.js";
import type { AgentOutcomeCtx } from "../../../src/platform/agent-outcomes/types.js";
import { bootstrap, type Platform } from "../../../src/platform/bootstrap.js";
import { fromCandidate } from "../../../src/platform/findings/adapters.js";
import type { CandidateFindingRecord } from "../../../src/platform/findings/candidate-finding-store.js";
import { verifyDepsOf } from "../../../src/platform/findings/verify-service.js";
import { buildFindingReport, buildIssueDraft, maskForTracker, testWrittenValues } from "../../../src/platform/issues/content.js";
import { AppIntelStore } from "../../../src/platform/knowledge/app-intel-store.js";
import { DEFAULT_JOB_OPTIONS } from "../../../src/platform/repo.js";
import type { EvidenceRef } from "../../../src/platform/reports/agent-report.js";
import type { EvidenceIndex } from "../../../src/platform/reports/evidence.js";
import { gatherReport, renderReportHtml } from "../../../src/platform/reports/project-report.js";
import { apiSections } from "../../../src/platform/reports/sections/api.js";
import { securitySections } from "../../../src/platform/reports/sections/security.js";

// ── filed issues from the recorded L4 findings ───────────────────────────────────────────────────────────────────────────────────

type Case = (typeof fixture.cases)[number];
const caseOf = (key: string, label?: string) => fixture.cases.find((c) => c.testKey === key && (!label || c.label === label))!;
/** As issues/routes.ts fileFinding: the stored finding read with its test, then the report. */
function reportOf(c: Case) {
    const spec = TestSpecSchema.parse(c.test.spec);
    const r = { ...c.finding, projectId: "p1", state: "confirmed", attempts: c.attempts, lastSeenAt: c.finding.firstSeenAt, firstJobId: "j1", lastJobId: "j2", groupId: null } as unknown as CandidateFindingRecord;
    const view = fromCandidate(r, { id: c.test.id, title: c.test.title, spec, meta: c.test.meta });
    return buildFindingReport({ members: [view], spec, environment: {} });
}

describe("reports-1: a step says the value it typed and the field it typed it into", () => {
    it("BS-04 (WEB-023): the invalid email step names \"not-an-email\" and the Email field", () => {
        const step = reportOf(caseOf("WEB-023")).steps[2]!;
        expect(step).toContain("not-an-email");
        expect(step).toContain('label "Email"');
        expect(step).toMatch(/^Enter the invalid email/);
    });
});

describe("review: a value typed into a password field is never in a step's text", () => {
    it("BS-04 (WEB-023): the password step names the field, not \"Passw0rd1\", in the finding report and the issue draft", () => {
        const c = caseOf("WEB-023");
        const spec = TestSpecSchema.parse(c.test.spec);
        const step = reportOf(c).steps[3]!;
        expect(step).toMatch(/^Enter the password/);
        expect(step).toContain('label "Password"');
        expect(step).toContain("[hidden]");
        const draft = buildIssueDraft({ testKey: "WEB-023", title: c.test.title, suite: "s", spec, validationStatus: "NEEDS_REVIEW", reason: null, stepResults: [], testUrl: "https://studio.test/t" });
        expect(JSON.stringify(draft)).not.toContain("Passw0rd1");
        expect(JSON.stringify(draft)).toContain("not-an-email");
    });

    it("hides it in the step's own description too, keeps a placeholder, and keeps what an ordinary field got", () => {
        const fill = (label: string, value: string, description: string) => describeStepWithData({ action: "fill", locator: { by: "label", value: label }, value, description } as Step);
        expect(fill("Password", "Hunter22", 'Type "Hunter22" as the password')).toBe('Type "[hidden]" as the password');
        expect(fill("PIN", "4711", "Enter the PIN")).not.toContain("4711");
        expect(fill("Password", "{{credentials.password}}", "Enter the password")).toContain("{{credentials.password}}");
        expect(fill("Email", "a@b.test", "Enter the email")).toContain("a@b.test");
    });
});

describe("reports-7: data the test made up reads as written; what the app sent back stays masked", () => {
    it("BS-06 (WEB-032): the address the test typed and checks is in the steps and the actual result, in the report and the issue draft", () => {
        const c = caseOf("WEB-032");
        const r = reportOf(c);
        expect(r.steps[6]).toContain("726 Oak Lane");
        expect(r.steps[10]).toContain("726 Oak Lane");
        expect(r.actual.join("\n")).toContain('Expected "726 Oak Lane", got ""');
        const spec = TestSpecSchema.parse(c.test.spec);
        const draft = buildIssueDraft({ testKey: "WEB-032", title: c.test.title, suite: "s", spec, validationStatus: "NEEDS_REVIEW", reason: null, stepResults: [], testUrl: "https://studio.test/t", evidenceSummary: "The page showed 726 Oak Lane." });
        const steps = draft.blocks.find((b) => b.t === "list" && b.ordered) as { items: string[] };
        expect(steps.items[6]).toContain("726 Oak Lane");
        // What the page did is the app's text: the test's own value is not shown there.
        expect(draft.blocks).toContainEqual({ t: "paragraph", text: "The page showed [hidden]" });
    });

    it("an address only the app sent back, an answer's body, and a key-shaped value the test typed stay hidden", () => {
        const c = caseOf("WEB-032");
        const spec = TestSpecSchema.parse({ ...c.test.spec, steps: [...c.test.spec.steps, { action: "fill", locator: { by: "label", value: "Notes" }, value: "sk_live_abcdefgh12345678 at 9 Elm Street", description: "Add a note" }] });
        const r = { ...c.finding, finding: { ...c.finding.finding, observed: "After the reload the field showed 12 Elm Street." }, projectId: "p1", state: "confirmed", attempts: c.attempts, lastSeenAt: c.finding.firstSeenAt, firstJobId: "j1", lastJobId: "j2", groupId: null } as unknown as CandidateFindingRecord;
        const view = fromCandidate(r, { id: c.test.id, title: c.test.title, spec, meta: c.test.meta });
        const report = buildFindingReport({ members: [view], spec, environment: {}, answers: [{ request: "GET /api/account -> 200", body: '{"address":"726 Oak Lane"}' }] });
        const all = JSON.stringify(report);
        expect(all).not.toContain("12 Elm Street");
        expect(all).not.toContain("9 Elm Street");
        expect(all).not.toContain("sk_live_abcdefgh12345678");
        expect(report.evidence.join("\n")).not.toContain("726 Oak Lane");
        expect(report.steps[6]).toContain("726 Oak Lane");
    });

    it("a personal value only an assert expects (it may be copied from the app's real data) stays hidden, there and in Expected … got …", () => {
        const c = caseOf("WEB-032");
        // The failing assert expects an address no step of the test typed.
        const steps = c.test.spec.steps.map((s, i) => (i === 10 ? { ...s, expected: "55 Pine Road", description: "Verify the saved address = 55 Pine Road" } : s));
        const spec = TestSpecSchema.parse({ ...c.test.spec, steps });
        const r = { ...c.finding, projectId: "p1", state: "confirmed", attempts: c.attempts, lastSeenAt: c.finding.firstSeenAt, firstJobId: "j1", lastJobId: "j2", groupId: null } as unknown as CandidateFindingRecord;
        const report = buildFindingReport({ members: [fromCandidate(r, { id: c.test.id, title: c.test.title, spec, meta: c.test.meta })], spec, environment: {} });
        expect(JSON.stringify(report)).not.toContain("55 Pine Road");
        expect(report.steps[10]).toContain("[hidden]");
        expect(report.steps[6]).toContain("726 Oak Lane");
    });

    it("app text that merely contains a typed value, and a selected option (the app offered it), stay hidden", () => {
        const c = caseOf("WEB-032");
        const spec = TestSpecSchema.parse({
            ...c.test.spec,
            steps: [
                { action: "fill", locator: { by: "label", value: "Email" }, value: "user@example.com" },
                { action: "fill", locator: { by: "label", value: "Address" }, value: "12 Oak Lane" },
                { action: "select", locator: { by: "label", value: "Ship to" }, value: "4 Real Street, Springfield" },
            ],
        });
        const keep = testWrittenValues(spec);
        expect(keep).not.toContain("4 Real Street, Springfield");
        const out = maskForTracker('Expected "user@example.com", got "poweruser@example.com"; the list shows 112 Oak Lane and 4 Real Street, Springfield. Saved 12 Oak Lane.', keep);
        expect(out).toBe('Expected "user@example.com", got "[email hidden]"; the list shows [hidden] and [hidden]. Saved 12 Oak Lane.');
    });
});

describe("reports-4: a confirmed bug's title says what is wrong, not the assertion", () => {
    it("BR-09 (WEB-035) is titled by the expectation of requirement 2.14", () => {
        const title = reportOf(caseOf("WEB-035")).title[0]!;
        expect(title).not.toMatch(/^Failed: Verify/);
        expect(title).toContain("2.14");
        expect(title).toContain("Too many failed sign-ins");
    });
});

describe("reports-5: Expected is the failing check's own expected result, without engine ids", () => {
    it("WEB-027 says only the first expected result, the one that failed", () => {
        expect(reportOf(caseOf("WEB-027")).expected).toEqual(["The URL becomes /notes (requirement 3.13.b)"]);
    });
    it("WEB-026 drops the page outline pasted after it", () => {
        expect(reportOf(caseOf("WEB-026")).expected[0]).toBe("The account page at /account shows the default delivery address field empty (requirement 1.10.b)");
    });
    it("BR-07 (WEB-059) names no rule id and no expected:N", () => {
        const [e] = reportOf(caseOf("WEB-059")).expected;
        expect(e).not.toMatch(/R-[0-9a-f]{8}|expected:\d/);
    });
});

describe("reports-6: preconditions say how to start, once, without the test writer's instructions", () => {
    it("BS-06 (WEB-032): a newly registered account, never the shared test account, and no cart instruction", () => {
        const pre = reportOf(caseOf("WEB-032")).preconditions.join("\n");
        expect(pre).not.toContain("build every cart line");
        expect(pre).not.toContain("project's test account");
        expect(pre).toContain("Start with a newly registered account");
    });
    it("a signed-out test says it starts signed out", () => {
        expect(reportOf(caseOf("WEB-023")).preconditions).toContain("Starts signed out.");
    });
});

describe("reports-2: a stored-markup check's steps quote the marker it types", () => {
    const workflow: Step[] = [
        { action: "navigate", url: "/notes/new", description: "Open a new note" },
        { action: "fill", locator: { by: "label", value: "Title" }, value: "Groceries", description: 'Enter "Groceries" into label "Title"' },
        { action: "fill", locator: { by: "label", value: "Text" }, value: "Milk and bread", description: "Fill the text" },
        { action: "click", locator: { by: "role", role: "button", value: "Save note" }, description: "Save the note" },
    ] as Step[];
    it("every marked step's description holds the marker markup, not the recorded value", () => {
        const spec = storedInjectionSpec({ title: "New note", steps: workflow, calls: [{ step: 3, method: "POST", path: "/api/notes", status: 201 }] as never, dataChanges: true })!;
        const marked = spec.steps.filter((s) => s.action === "fill" && /data-c4t-probe/.test(s.value));
        expect(marked).toHaveLength(2);
        for (const s of marked) {
            expect(s.description).toContain("data-c4t-probe");
            expect(s.description).not.toContain("Groceries");
        }
    });
});

// ── stored data ──────────────────────────────────────────────────────────────────────────────────────────────────────────────

let platform: Platform;
let dir = "";
let n = 0;
beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "aitp-report-q3-"));
    platform = bootstrap(loadConfig({ DATA_DIR: dir, SCHEDULER_ENABLED: "false", WORKER_EMBEDDED: "false", SECRET_KEY: "report-q3-secret-0123456789abcdefgh" } as never));
});
afterAll(() => {
    platform?.db.close();
    fs.rmSync(dir, { recursive: true, force: true });
});

function project() {
    const repo = platform.repo;
    const pid = repo.createProject({ name: `Shop ${++n}` }).id as string;
    const appId = repo.createApplication(pid, "http://127.0.0.1:6536", { ...DEFAULT_JOB_OPTIONS });
    const suite = repo.getOrCreateSuite(pid, "General", "general");
    const job = async (app = appId) => (await repo.createJob(pid, app, { ...DEFAULT_JOB_OPTIONS, mode: "validate" } as never)).id as string;
    return { repo, pid, appId, suite, job };
}
const finding = (id: string) =>
    JSON.stringify({ objective: null, actions: { stepCount: 2 }, expected: { text: "The total adds up.", source: null }, observed: "The total is 40.00 for two lines of 15.00.", evidence: { screenshots: [], requests: [], console: [] }, capture: "captured", independence: "independent", confidence: "high", fingerprint: `fp-${id}`, modelVersion: null, replays: [] });
function confirmedFinding(pid: string, testId: string, jobId: string, id = `bug-${++n}`) {
    const at = new Date().toISOString();
    platform.db.run(
        "INSERT INTO candidate_findings (id, project_id, test_id, first_job_id, last_job_id, fingerprint, status, confidence, capture, finding_json, confidence_json, first_seen_at, last_seen_at, created_at, updated_at, state) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
        id, pid, testId, jobId, jobId, `fp-${id}`, "candidate", "high", "captured", finding(id), JSON.stringify({ confidence: "high" }), at, at, at, at, "confirmed",
    );
    return id;
}
const lead = (html: string) => /<p class="lead">([^<]*)<\/p>/.exec(html)![1];

describe("reports-3, reports-10, reports-11: the project report lists a confirmed bug once, where it was found", () => {
    it("a confirmed bug's test is not listed again under What needs attention, and its card names the test and links its run", async () => {
        const { repo, pid, suite, job } = project();
        const spec = TestSpecSchema.parse({ testId: "WEB-035", title: "Cart total adds up", kind: "web", priority: "high", steps: [{ action: "navigate", url: "/cart" }, { action: "assert", check: "text", locator: { by: "css", value: "#total" }, expected: "30.00" }] });
        const t = repo.insertTest({ projectId: pid, suiteId: suite, jobId: null, spec, framework: "playwright", validationStatus: "PENDING" });
        repo.updateTest(t, { validationStatus: "NEEDS_REVIEW", reason: "The total is wrong." });
        const j = await job();
        // A later run against another address (a CI preview per pull request): the bug was seen on the first one.
        repo.createApplication(pid, "https://pr-42.preview.example", { ...DEFAULT_JOB_OPTIONS });
        confirmedFinding(pid, t, j);
        const d = (await gatherReport(repo, platform.store, pid, new Date(), undefined, undefined, "https://studio.example.test"))!;
        expect(d.confirmed).toHaveLength(1);
        expect(d.findings).toHaveLength(0);
        expect(Object.values(d.bySeverity).reduce((a, b) => a + b, 0)).toBe(0);
        expect(lead(renderReportHtml(d))).toBe("1 confirmed bug is open; no other finding needs attention.");
        expect(d.confirmed[0]!.testKey).toBe(repo.getTest(t)!.testKey);
        expect(d.confirmed[0]!.evidenceUrl).toBe(`https://studio.example.test/#/projects/${pid}/runs/${j}`);
        expect(renderReportHtml(d)).toContain(`href="https://studio.example.test/#/projects/${pid}/runs/${j}"`);
        expect(d.confirmed[0]!.environment).toContain("Application: http://127.0.0.1:6536");
        expect(d.confirmed[0]!.environment).toContain("Browser: Chromium");
    });

    it("a stated rule's test is titled by the rule's words, not its id", async () => {
        const { repo, pid, suite } = project();
        const spec = TestSpecSchema.parse({ testId: "WEB-060", title: 'As stated: rule "R-593b2784ca4a"', kind: "web", priority: "high", expectedResults: ['"A quantity over 10 is refused." (source: R-593b2784ca4a)'], steps: [{ action: "navigate", url: "/cart" }] });
        const t = repo.insertTest({ projectId: pid, suiteId: suite, jobId: null, spec, framework: "playwright", validationStatus: "PENDING" });
        repo.updateTest(t, { validationStatus: "NEEDS_REVIEW", reason: "Quantity 11 was accepted." });
        const d = (await gatherReport(repo, platform.store, pid))!;
        expect(d.findings.map((f) => f.title)).toEqual(['"A quantity over 10 is refused."']);
    });
});

describe("reports-10: verification records which build showed the bug", () => {
    it("the version the application's latest analysis recorded", async () => {
        const { repo, pid, appId, job } = project();
        await new AppIntelStore(platform.sql).addVersion({ projectId: pid, applicationId: appId, model: { workflows: [{ id: "wf-cart", name: "Check the cart", steps: [{ order: 1, action: "Open the cart" }], sourceType: "requirement" }] }, appVersion: { source: "repository", label: "abc123", analysedAt: new Date().toISOString() } });
        const deps = verifyDepsOf(platform, repo.getJob(await job())!);
        expect(await deps.appVersion!()).toBe("abc123");
        const view = fromCandidate({ id: "f", projectId: pid, testId: null, state: "confirmed", attempts: [], finding: JSON.parse(finding("f")), firstSeenAt: "2026-12-18T00:00:00Z" } as unknown as CandidateFindingRecord);
        expect(buildFindingReport({ members: [view], environment: { appUrl: "http://127.0.0.1:6536", appVersion: "abc123" } }).environment.join(" ")).not.toContain("not recorded");
    });
});

// ── the agent reports ────────────────────────────────────────────────────────────────────────────────────────────────────────

function evidenceIndex(): EvidenceIndex {
    const ref = (id: string, kind: string, label: string) => ({ id, kind, label, jobId: null, agentId: null }) as unknown as EvidenceRef;
    return {
        projectId: "p",
        agentId: "api",
        runIds: [],
        refs: () => [],
        get: () => undefined,
        artifact: (id, label) => ref(`art:${id}`, "screenshot", label ?? id),
        artifactsOf: () => [],
        request: (x) => ref(`req:${x.testId}:${x.n}`, "request", x.line),
        response: (x) => ref(`res:${x.testId}:${x.n}`, "response", x.line),
        step: (x) => ref(`step:${x.testId}:${x.step}`, "step", x.text),
        metric: (x) => ref(`metric:${x.testId}:${x.name}`, "metric", x.value),
        check: (x) => ref(`check:${x.testId}:${x.key}`, x.kind ?? "check", x.label ?? x.key),
        test: (x) => ref(`test:${x.testId}`, "test", x.label),
        finding: (f, label) => ref(`finding:${f.id}`, "finding", label),
        project: (x) => ref(`${x.kind}:${x.key}`, x.kind, x.label),
        run: (jobId, label) => ref(`run:${jobId}`, "run", label),
    } as EvidenceIndex;
}
const ctxOf = (pid: string, jobId: string, agentId: "api" | "security") => ({ p: platform, projectId: pid, agentId, runs: [platform.repo.getJob(jobId)!], appModel: async () => undefined }) as unknown as AgentOutcomeCtx;

describe("reports-9: the API report judges a multi-call check by the call that failed", () => {
    it("the sign-in limit check failing at its last step names /api/login, HTTP 429 and every sign-in", async () => {
        const { repo, pid, suite, job } = project();
        const apis = [
            { method: "POST", path: "/api/register", statuses: [201, 400], requestSchema: { type: "object", required: ["email", "password"], properties: { email: { type: "string", format: "email" }, password: { type: "string" } } } },
            { method: "POST", path: "/api/login", statuses: [200, 401, 429] },
        ];
        const R_214 = { id: "2.14", text: "After 5 failed sign-ins for the same email address, every sign-in for it is refused (API: 429), even with the right password." };
        const draft = rateLimitSpec({ apis: apis as never, requirements: [R_214], gate: true }).spec!;
        const spec = TestSpecSchema.parse({ ...draft, testId: "API-031" });
        const j = await job();
        const t = repo.insertTest({ projectId: pid, suiteId: suite, jobId: j, spec, framework: "playwright", validationStatus: "PENDING" });
        repo.updateTest(t, { validationStatus: "NEEDS_REVIEW", reason: "Expected 429, got 200" });
        const last = spec.steps.length - 1;
        repo.addExecution({ testId: t, scriptId: null, jobId: j, attempt: 1, status: "failed", durationMs: 10, startedAt: new Date().toISOString(), steps: spec.steps.map((s, i) => ({ index: i, title: `${i + 1}`, status: i === last ? "failed" : "passed", ...(i === last ? { error: "Expected 429, got 200" } : {}) })) });
        const o = (await AGENT_OUTCOMES.api!.outcome(ctxOf(pid, j, "api"))) as ApiOutcome;
        const row = o.tests.find((x) => x.testId === t)!;
        expect(row.path).toBe("/api/login");
        expect(row.expectedStatus).toBe("429");
        const f = apiSections.findings(o, evidenceIndex()).find((x) => x.testId === t)!;
        expect(f.title).toBe("The call POST /api/login is not stopped after too many tries");
        expect(f.fields?.expected).toEqual(["HTTP 429"]);
        // The control sign-in with the right password (security-6), the 5 failed ones and the last one.
        expect(f.steps.filter((s) => /send POST \/api\/login/.test(s))).toHaveLength(7);
        // A secret-named value is hidden; a placeholder-free password never reaches the report.
        expect(f.steps.join(" ")).not.toContain("Pw1!");
    });
});

describe("reports-2: an unverified stored-markup page check has its steps in the Security report", () => {
    it("its steps are the test's own, with the marker typed", async () => {
        const { repo, pid, suite, job } = project();
        const spec = TestSpecSchema.parse({
            ...storedInjectionSpec({ title: "New note", steps: [{ action: "fill", locator: { by: "label", value: "Title" }, value: "Groceries", description: "Enter the title" }, { action: "click", locator: { by: "role", role: "button", value: "Save note" }, description: "Save the note" }] as Step[], calls: [{ step: 1, method: "POST", path: "/api/notes", status: 201 }] as never, dataChanges: true })!,
            testId: "WEB-019",
        });
        const j = await job();
        const t = repo.insertTest({ projectId: pid, suiteId: suite, jobId: j, spec, framework: "playwright", validationStatus: "PENDING", meta: { security: "functional" } });
        repo.updateTest(t, { validationStatus: "NEEDS_REVIEW", reason: "The marker became an element." });
        const o = (await AGENT_OUTCOMES.security!.outcome(ctxOf(pid, j, "security"))) as SecurityOutcome;
        const f = securitySections.findings(o, evidenceIndex()).find((x) => x.testId === t)!;
        expect(f.verified).toBe(false);
        expect(f.steps.length).toBe(spec.steps.length);
        expect(f.steps[0]).toContain("data-c4t-probe");
    });
});
