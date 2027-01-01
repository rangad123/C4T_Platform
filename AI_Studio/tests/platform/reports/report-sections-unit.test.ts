/**
 * The per-agent report sections (src/platform/reports/sections/*, RQ-D): each agent's report speaks its own trade from its own outcome,
 * and cites only evidence of its own runs. Expected values come from the outcome fixtures below, not from a run of the code.
 */
import { describe, expect, it } from "vitest";
import type { AccessibilityOutcome } from "../../../src/platform/agent-outcomes/accessibility.js";
import { problemsOf } from "../../../src/platform/agent-outcomes/api-problems.js";
import { inWords, type ApiOutcome, type ApiTestRow } from "../../../src/platform/agent-outcomes/api.js";
import type { PerformanceOutcome } from "../../../src/platform/agent-outcomes/performance.js";
import type { ResponsiveOutcome } from "../../../src/platform/agent-outcomes/responsive-ui.js";
import type { SecurityOutcome } from "../../../src/platform/agent-outcomes/security.js";
import { statedExpectation } from "../../../src/platform/agent-outcomes/security.js";
import type { UxOutcome } from "../../../src/platform/agent-outcomes/ux.js";
import type { CaseOutcome } from "../../../src/platform/cases/outcome-types.js";
import type { Claim, EvidenceRef, ReportSection } from "../../../src/platform/reports/agent-report.js";
import { apiDetailHtml } from "../../../src/platform/reports/api-report.js";
import { rulesSummary } from "../../../src/platform/reports/compose.js";
import type { EvidenceIndex } from "../../../src/platform/reports/evidence.js";
import { fallbackFindings } from "../../../src/platform/reports/fallback.js";
import { REPORT_SECTIONS } from "../../../src/platform/reports/sections/index.js";
import { splitProblem } from "../../../src/platform/agent-outcomes/security-words.js";
import { addressIn, endpointIn, firstLine } from "../../../src/platform/reports/sections/util.js";
import { SIGNED_IN_401_REASON } from "../../../src/engine/evidence/failure-facts.js";

const RUN = "run-1";
const OTHER = "run-of-another-agent";

/** An index over RUN only: anything of another run answers undefined, as RQ-B's does. */
function fakeIndex(runIds = [RUN]): EvidenceIndex {
    const refs = new Map<string, EvidenceRef>();
    const put = (r: Omit<EvidenceRef, "agentId" | "jobId">, jobId: string | null) => {
        if (jobId !== null && !runIds.includes(jobId)) return undefined;
        const ref = { ...r, jobId, agentId: null } as EvidenceRef;
        refs.set(ref.id, ref);
        return ref;
    };
    return {
        projectId: "p",
        agentId: "api",
        runIds,
        refs: () => [...refs.values()],
        get: (id) => refs.get(id),
        artifact: (id, label) => put({ id: `art:${id}`, kind: "screenshot", label: label ?? id, artifactId: id }, id.startsWith("other") ? OTHER : RUN),
        artifactsOf: () => [],
        request: (x) => put({ id: `req:${x.testId}:${x.n}`, kind: "request", label: x.line }, x.jobId),
        response: (x) => put({ id: `res:${x.testId}:${x.n}`, kind: "response", label: x.line }, x.jobId),
        step: (x) => put({ id: `step:${x.testId}:${x.step}`, kind: "step", label: x.text }, x.jobId),
        metric: (x) => put({ id: `metric:${x.testId}:${x.name}`, kind: "metric", label: x.value }, x.jobId),
        check: (x) => put({ id: `check:${x.testId}:${x.key}`, kind: x.kind ?? "check", label: x.text }, x.jobId),
        test: (x) => put({ id: `test:${x.testId}`, kind: "test", label: x.label }, x.jobId),
        finding: (f, label) => put({ id: `finding:${f.id}`, kind: "finding", label }, [f.firstJobId, f.lastJobId].find((j) => j && runIds.includes(j)) ?? OTHER),
        project: (x) => put({ id: `${x.kind}:${x.key}`, kind: x.kind, label: x.label }, null)!,
        run: (jobId, label) => put({ id: `run:${jobId}`, kind: "run", label }, jobId),
    };
}

/** Every claim of the built parts, and a check that each fact or observation cites refs the index holds. */
function build<T>(agent: keyof typeof REPORT_SECTIONS, o: T, ev = fakeIndex()) {
    const b = REPORT_SECTIONS[agent]!;
    const sections: ReportSection[] = b.sections(o, ev);
    const findings = b.findings(o, ev);
    const limitations = b.limitations(o, ev);
    const claims: Claim[] = [...sections.flatMap((s) => s.claims), ...findings.flatMap((f) => [...f.claims, ...(f.impact ? [f.impact] : []), ...(f.recommendation ? [f.recommendation] : [])]), ...limitations];
    for (const c of claims) {
        if (c.kind === "fact" || c.kind === "observation") expect(c.evidence.length, c.text).toBeGreaterThan(0);
        for (const id of c.evidence) expect(ev.get(id), `${c.text} cites ${id}`).toBeDefined();
    }
    for (const r of ev.refs()) expect(r.jobId === null || ev.runIds.includes(r.jobId)).toBe(true);
    const text = claims.map((c) => c.text).join("\n");
    return { b, sections, findings, limitations, claims, text, section: (id: string) => sections.find((s) => s.id === id) };
}

describe("Test Case Generation", () => {
    const o: CaseOutcome = {
        caseAgent: true,
        runs: [{ jobId: RUN, startedAt: "2026-11-28T10:00:00Z", status: "completed", addedPages: 3, addedCases: 3 }],
        pages: [],
        tree: [
            { node: "/", parent: null, page: "/", title: "Home", cases: 1 },
            { node: "/cart", parent: "/", page: "/cart", title: "Cart", cases: 2 },
            { node: "/help", parent: "/", page: "/help", title: "Help", cases: 0 },
        ],
        cases: [
            { id: "TC-001", title: "Search", type: "automated", priority: "high", page: "/", preconditions: [], steps: [{ action: "Type", expected: "Results" }], expected: [], requirement: "R1", testData: [{ field: "q", kind: "valid", value: "mug", missing: false }] },
            { id: "TC-002", title: "Quantity 11 refused", type: "automated", priority: "critical", page: "/cart", preconditions: [], steps: [{ action: "Set 11", expected: "Refused" }], expected: [], requirement: "R2", testData: [{ field: "qty", kind: "boundary", value: "11", missing: false }, { field: "qty", kind: "invalid", value: "-1", missing: false }] },
            { id: "TC-003", title: "Coupon", type: "manual", priority: "low", page: "/cart", preconditions: [], steps: [], expected: [], requirement: "", testData: [{ field: "code", kind: "valid", value: "", missing: true }], flags: ["No execution steps", "Not linked to a requirement"] },
        ],
        notOpened: 0,
        missing: [],
        uncovered: [{ ref: "R3", title: "Refunds within 30 days" }],
    };
    it("states coverage, the uncovered page and requirement, the boundary data and the cases to complete", () => {
        const r = build("test-generation", o);
        expect(r.text).toContain("2 of 3 pages and requirement areas have at least one test case (67%)");
        expect(r.text).toContain("No test case covers /help");
        expect(r.text).toContain("1 test case uses boundary values and 1 uses invalid values");
        expect(r.text).toContain("1 active requirement has no test case: R3");
        expect(r.section("tcg-traceability")!.table!.rows[0]!.cells).toEqual({ ref: "R3", title: "Refunds within 30 days" });
        expect(r.section("tcg-case-gaps")!.table!.rows.map((x) => x.cells.id)).toEqual(["TC-003"]);
        expect(r.b.verdict(o)).toBe("problems-found");
        expect(r.findings).toEqual([]);
    });
    it("says which test cases may be the same, and counts them all; nothing when none are", () => {
        const said = (x: CaseOutcome) => build("test-generation", x).section("tcg-scenarios")!.claims.map((c) => c.text);
        const alike = said({ ...o, cases: o.cases.map((c, i) => (i < 2 ? { ...c, maybeSame: [o.cases[1 - i]!.id] } : c)) });
        expect(alike[0]).toMatch(/^3 test cases:/);
        expect(alike[1]).toMatch(/^2 of them may be the same as another one in other words: TC-001 and TC-002\. All are kept and counted/);
        expect(said(o)).toHaveLength(1);
    });
    it("asks only for what a person can add; how the AI read the pages is not a recommendation", () => {
        const dropped = "111 items were dropped: 69 quotes are not in the text at the lines cited, 39 quotes are too short.";
        const api = "No API description: 1 observed endpoint has no response schema. Add the OpenAPI document to fill them in.";
        const noReqs = "No requirements document: rules are inferred only, and none is expected behaviour until a person confirms it.";
        const broken = "The requirements document spec.pdf could not be used: it is empty.";
        const said = (x: CaseOutcome) => build("test-generation", x).limitations.map((c) => c.text);
        const bare: CaseOutcome = { ...o, cases: o.cases.map((c) => ({ ...c, requirement: "" })), uncovered: [], missing: [api, noReqs, dropped, broken] };
        expect(said(bare)).toEqual([broken, expect.stringMatching(/^Add the API description/), expect.stringMatching(/add the requirements document/)]);
        // The project has requirements: it is not told to add them.
        expect(said({ ...o, missing: [noReqs] })).toEqual([]);
    });
    it("a run that wrote nothing says why, and is incomplete", () => {
        const empty: CaseOutcome = { ...o, runs: [{ jobId: RUN, startedAt: "2026-11-28T10:00:00Z", status: "failed", reason: "Nothing to test was found at this address", addedPages: 4, addedCases: 0 }], cases: [], uncovered: [] };
        const r = build("test-generation", empty);
        expect(r.text).toContain("stopped early: Nothing to test was found at this address");
        expect(r.text).toContain("No test case was written");
        expect(r.b.verdict(empty)).toBe("incomplete");
    });
    it("counts pages of one template once: /products/2 and /products?category=books are covered by /products/1 and /products (owner 2026-11-29)", () => {
        const node = (path: string, cases: number) => ({ node: path, parent: "/", page: path, title: path, cases });
        const t: CaseOutcome = { ...o, tree: [node("/products", 1), node("/products/1", 1), node("/products/2", 0), node("/products?category=books", 0), node("/spa/#/notes/1", 1), node("/spa/#/notes/2", 0), node("/help", 0)] };
        const r = build("test-generation", t);
        expect(r.text).toContain("3 of 4 pages and requirement areas have at least one test case (75%). Pages that differ only by a number or a query");
        expect(r.text).toContain("No test case covers /help.");
        expect(r.section("tcg-coverage")!.table!.rows.filter((x) => x.tone === "warn").map((x) => x.cells.node)).toEqual(["/help"]);
    });
});

describe("API", () => {
    const row = (over: Partial<ApiTestRow>): ApiTestRow => ({ testId: "t", testKey: "API-001", title: "GET /a: succeeds", method: "GET", path: "/a", expectedStatus: "200", contract: "matches", contractNote: null, result: "pass", jobId: RUN, answered: [200], evidence: null, checks: ["happy-path"], ...over });
    const o: ApiOutcome = {
        runs: 1,
        headline: "",
        summary: { tests: 4, passed: 1, failed: 3, notRun: 0 },
        tests: [
            row({ testId: "t1" }),
            row({ testId: "t2", testKey: "API-002", title: "GET /orders: refuses a request without credentials", path: "/orders", expectedStatus: "4xx", result: "fail", answered: [200], contract: "not-checked", checks: ["auth"], evidence: { request: { method: "GET", path: "/orders", query: null, body: null }, response: { statuses: [200], reason: "Error: expect(received).toBe(expected) // Object.is equality\n\nExpected: 401\nReceived: 200 (automatic repair failed: no fix found)" } } }),
            row({ testId: "t3", testKey: "API-003", title: "GET /items/1: succeeds", path: "/items/{id}", result: "fail", contract: "differs", contractNote: "response.total: expected integer, got string", evidence: { request: { method: "GET", path: "/items/1", query: null, body: null }, response: { statuses: [200], reason: "Contract check failed" } } }),
            row({ testId: "t4", testKey: "API-004", title: "PUT /profile: rejects a long address", method: "PUT", path: "/profile", expectedStatus: "400", result: "fail", answered: [500], contract: "not-checked", checks: ["validation", "documented"], evidence: { request: { method: "PUT", path: "/profile", query: null, body: "{}" }, response: { statuses: [500], reason: "Error: Expected 400, got 500 // Object.is equality" } } }),
        ],
        findings: [{ id: "f4", testId: "t4", endpoint: "PUT /profile", title: "PUT /profile answers 500 to a long address", state: "confirmed", stateLabel: "Confirmed", severity: "high", expected: "HTTP 400", observed: "HTTP 500", reproduced: { same: 3, of: 3 }, firstJobId: RUN, lastJobId: RUN }],
    };
    it("shows endpoint behaviour, the authentication result, contract differences and server errors", () => {
        const r = build("api", o);
        expect(r.text).toContain("4 tests ran against 4 endpoints; 3 failed at least one test");
        expect(r.text).toContain("1 endpoint of 1 did not refuse a request without credentials as expected: GET /orders");
        expect(r.text).toContain("1 answer of 2 answers compared with the API document differ from it");
        expect(r.section("api-contract")!.table!.rows[0]!.cells.note).toBe("response.total: expected integer, got string");
        expect(r.text).toContain("1 endpoint answered with a server error (HTTP 5xx) at least once: PUT /profile");
        const kinds = Object.fromEntries(r.section("api-check-kinds")!.table!.rows.map((x) => [x.cells.kind, x.cells.failed]));
        expect(kinds).toEqual({ "Normal use": 1, "Authentication (no credentials)": 1, "Input validation": 1 });
    });
    it("lists the verified finding first and each other failed test once, without Playwright's matcher noise", () => {
        const r = build("api", o);
        expect(r.findings.map((f) => [f.id, f.verified])).toEqual([["f4", true], ["check:t2", false], ["check:t3", false]]);
        expect(r.findings[0]!.reproduction).toEqual({ same: 3, of: 3 });
        expect(r.text).not.toContain("Object.is");
        expect(r.text).toContain("Why API-002 failed: Expected HTTP 401, got 200");
        expect(r.text).not.toMatch(/expect\(received\)|automatic repair/);
        expect(r.b.verdict(o)).toBe("problems-found");
    });
    it("two verified findings with one cause on one call are one problem, as on the page, with the evidence and test of each", () => {
        const fail = (n: number) => row({ testId: `q${n}`, testKey: `API-03${n}`, title: `POST /items: refuses bad input ${n}`, method: "POST", path: "/items", expectedStatus: "400", result: "fail", answered: [201], got: 201, contract: "not-checked", checks: ["validation"], evidence: { request: { method: "POST", path: "/items", query: null, body: `{"n":${n}}` }, response: { statuses: [201], reason: "Expected 400, got 201" } } });
        const found = (n: number, severity: string) => ({ ...o.findings[0]!, id: `g${n}`, testId: `q${n}`, endpoint: "POST /items", title: `POST /items accepts bad input ${n}`, severity, expected: `HTTP 400 for input ${n}`, observed: "HTTP 201", reproduced: { same: n, of: 3 } });
        const tests = [fail(1), fail(2), row({ testId: "other", testKey: "API-039", method: "GET", path: "/broken", result: "fail", answered: [500], got: 500, contract: "not-checked" })];
        const findings = [found(1, "low"), found(2, "high"), { ...found(3, "medium"), testId: "other", endpoint: "GET /broken", title: "GET /broken answers 500" }];
        const two: ApiOutcome = { ...o, tests, findings, problems: problemsOf(tests, findings) };
        const r = build("api", two);
        expect(r.findings).toHaveLength(two.problems!.length);
        const f = r.findings.find((x) => x.testIds)!;
        expect(f).toMatchObject({ id: "g2", findingId: "g2", severity: "high", verified: true, title: two.problems!.find((p) => p.testIds.length === 2)!.title, affected: ["POST /items"], testIds: ["q2", "q1"], reproduction: null });
        expect(f.confidenceBasis).toBe("API-032: 2 of 3 attempts failed the same way; API-031: 1 of 3 attempts failed the same way");
        expect(f.evidence).toEqual(expect.arrayContaining(["finding:g1", "finding:g2", "test:q1", "test:q2", "res:q1:0", "res:q2:0"]));
        expect(f.claims.map((c) => c.text)).toEqual(expect.arrayContaining(["Expected: HTTP 400 for input 1", "Expected: HTTP 400 for input 2"]));
        // The floor the composer adds missed problems from finds each of them covered, and the appendix links both tests to the one finding.
        const floor = fallbackFindings("api", two, [RUN], () => 1).findings;
        expect(floor.every((x) => r.findings.some((y) => y.testId === x.testId || y.testIds?.includes(x.testId!)))).toBe(true);
        const html = apiDetailHtml(two, r);
        expect(html.match(/<a href="#f-1">Finding 1<\/a>/g)).toHaveLength(2);
        expect(html).not.toContain("Verified findings");
    });
    it("says once why the test account was not signed in and what to do, when the run kept the reason", () => {
        const signInWhy = "The sign-in page has a captcha, which a test cannot solve.";
        const t401 = (n: number, why?: string) => ({ ...row({ testId: `w${n}`, testKey: `API-04${n}`, path: `/w${n}`, result: "fail", answered: [401], got: 401, couldNotValidate: true, signIn: "never" }), ...(why ? { signInWhy: why } : {}) });
        const said = (tests: ApiTestRow[]) => build("api", { ...o, tests, findings: [] }).limitations.map((c) => c.text).filter((x) => x.startsWith("API-041 and API-042"));
        const tests = [t401(1, signInWhy), t401(2, signInWhy)];
        // The next step is the one the page gives.
        const fix = problemsOf(tests, []).find((p) => p.kind === "sign-in")!.fix;
        expect(said(tests)).toEqual([`API-041 and API-042 were answered as not signed in, so they say nothing about the application. ${signInWhy} ${fix}`]);
        // A run that kept no reason: the general advice.
        expect(said([t401(1), t401(2)])).toEqual([expect.stringContaining("Check that this sign-in works and that the API accepts its session")]);
    });
    it("names each failed check by its test, and says the signed-in-401 advice once, under limitations (RQ-G)", () => {
        const reason = SIGNED_IN_401_REASON;
        const t401 = (n: number) => row({ testId: `u${n}`, testKey: `API-01${n}`, title: `GET /notes: lists notes ${n}`, path: "/notes", result: "fail", answered: [401], evidence: { request: { method: "GET", path: "/notes", query: null, body: null }, response: { statuses: [401], reason } } });
        const silent = (n: number) => row({ testId: `s${n}`, testKey: `API-02${n}`, title: `POST /notes: rejects case ${n}`, method: "POST", path: "/notes", expectedStatus: "4xx", result: "fail", answered: [], evidence: null });
        const o401: ApiOutcome = { ...o, tests: [t401(1), t401(2), silent(1), silent(2)], findings: [] };
        const r = build("api", o401);
        const own = r.findings.flatMap((f) => f.claims.map((c) => c.text));
        expect(own).toContain("API-021 expected HTTP 4xx from POST /notes; no answer was recorded for this run.");
        expect(own).toContain("API-011 expected HTTP 200 from GET /notes; it answered HTTP 401.");
        expect(own).toContain("Why API-011 failed: The application answered 401 (not signed in) although the test signed in first with the project's account");
        // No sentence of a finding is another finding's word for word.
        expect(new Set(own).size).toBe(own.length);
        expect(r.findings.map((f) => f.confidenceBasis)).toEqual(["API-021 failed; not verified by replay; API-022 failed; not verified by replay", "API-011 failed; not verified by replay; API-012 failed; not verified by replay"]);
        // The advice is kept, once.
        const advice = "Check that this sign-in works and that the API accepts its session";
        expect(r.text.split(advice).length - 1).toBe(1);
        expect(r.limitations.find((c) => c.text.includes(advice))?.text).toMatch(/^API-011 and API-012 got 401 \(not signed in\) although each was sent with the project's sign-in/);
    });
    it("never cites another run's evidence: a claim with none left is not stated", () => {
        const r = build("api", { ...o, tests: o.tests.map((t) => ({ ...t, jobId: OTHER })), findings: [] });
        expect(r.text).not.toContain("tests ran against");
        expect(r.findings.every((f) => f.evidence.length === 0)).toBe(true);
    });
});

describe("Accessibility", () => {
    const issue = { rule: "image-alt", severity: "critical" as const, help: "Images must have alternate text", elements: 3, where: "img.hero" };
    const o: AccessibilityOutcome = {
        runs: 1,
        pages: [
            { path: "/", state: "issues", issues: [issue, { rule: "color-contrast", severity: "serious", help: "Elements must meet minimum color contrast ratio thresholds", elements: 1, where: "a.nav" }], review: [], moreRules: 0, note: null, run: 1, jobId: RUN, testId: "a1" },
            { path: "/shop", state: "issues", issues: [{ ...issue, elements: 1, where: "img.p1" }], review: [], moreRules: 0, note: null, run: 1, jobId: RUN, testId: "a2" },
            { path: "/help", state: "not-checked", issues: [], review: [], moreRules: 0, note: "Could not be checked: Timeout 30000ms exceeded", run: 1, jobId: RUN, testId: "a3" },
        ],
        rules: [
            { rule: "image-alt", severity: "critical", help: "Images must have alternate text", pages: 2, elements: 4 },
            { rule: "color-contrast", severity: "serious", help: "Elements must meet minimum color contrast ratio thresholds", pages: 1, elements: 1 },
        ],
        counts: { issues: 2, clean: 0, notChecked: 1, dismissed: 0, needsCheck: 0 },
    };
    it("one finding per rule with its pages, elements, impact and fix; what was not audited is a limitation", () => {
        const r = build("accessibility", o);
        expect(r.findings.map((f) => [f.id, f.severity, f.verified])).toEqual([["rule:image-alt", "critical", false], ["rule:color-contrast", "high", false]]);
        // The words of the agent's own page (engine/a11y/words.ts); the rule's id stays in the table and the steps.
        expect(r.findings[0]!.title).toBe("An image has no description");
        expect(r.findings[0]!.impact!.text).toMatch(/^People using a screen reader do not know what the image shows\./);
        expect(r.findings[0]!.recommendation!.text).toMatch(/^Add an alt text that says what the image shows/);
        expect(r.findings[0]!.steps.join(" ")).toContain("image-alt");
        expect(r.findings[0]!.affected).toEqual(["/", "/shop"]);
        expect(r.findings[0]!.claims.map((c) => c.text)).toEqual(["/: 3 elements, first img.hero.", "/shop: 1 element, first img.p1."]);
        expect(r.findings[0]!.impact!.text).toContain("4 elements on 2 pages break this rule");
        expect(r.findings[0]!.recommendation!.text).toContain("probably in the shared template since 2 pages break it");
        expect(r.text).toContain("/help was not audited: Timeout 30000ms exceeded");
        expect(r.text).toContain("An automated audit covers only part of WCAG");
        expect(r.b.verdict(o)).toBe("problems-found");
    });
    it("a keyboard trap or unseen focus is shown again with the Tab key, not by looking for an axe rule axe does not have", () => {
        const trap = { rule: "keyboard-trap", severity: "critical" as const, help: "Keyboard focus cannot leave this part of the page with Tab or Shift+Tab (WCAG 2.1.2)", elements: 2, where: "#chat > iframe" };
        const ring = { rule: "focus-visible", severity: "serious" as const, help: "Keyboard focus is not visible on these elements (WCAG 2.4.7)", elements: 1, where: "a.buy" };
        const k: AccessibilityOutcome = {
            ...o,
            pages: [{ path: "/", state: "issues", issues: [trap, ring, issue], review: [], moreRules: 0, note: null, run: 1, jobId: RUN, testId: "a1" }],
            rules: [{ ...trap, pages: 1 }, { ...ring, pages: 1 }, { ...issue, pages: 1 }],
            counts: { issues: 1, clean: 0, notChecked: 0, dismissed: 0, needsCheck: 0 },
        };
        const r = build("accessibility", k);
        const [t, f, axe] = r.findings;
        expect(t!.steps.join(" ")).toContain("press Tab");
        expect(t!.steps.join(" ")).toContain("#chat > iframe");
        expect(f!.steps.join(" ")).toContain("When a.buy has focus, nothing shows it");
        for (const x of [t!, f!]) {
            expect(x.steps.join(" ")).not.toContain("axe");
            expect(x.confidenceBasis).not.toContain("axe");
            expect(x.severityBasis).not.toContain("axe");
        }
        expect(axe!.steps.join(" ")).toContain('run an axe audit');
    });
});

describe("Security", () => {
    const o: SecurityOutcome = {
        runs: 1,
        checks: [
            { testId: "s1", testKey: "API-001", title: "Browser security headers are set (/)", area: "headers", layer: "web", result: "problem", reason: "", finding: null, severity: "medium", problems: [{ severity: "medium", title: "The browser is not told which scripts may run", where: ["/"], text: "Content-Security-Policy is missing, so the browser has no allow-list for scripts. Add a Content-Security-Policy header (start with default-src 'self')." }], requested: ["GET /"], problemTitle: null, where: [], notAgain: null, jobId: RUN, dismissed: null },
            { testId: "s2", testKey: "WEB-001", title: "“alice” cannot read a record of “bob”", area: "access", layer: "api", result: "passed", reason: null, finding: { id: "f2", state: "confirmed", label: "Confirmed", verified: true, firstJobId: RUN, lastJobId: RUN }, severity: null, problems: [], requested: ["GET /api/orders/ord-1001"], problemTitle: null, where: [], notAgain: null, jobId: RUN, dismissed: null },
            { testId: "s3", testKey: "API-002", title: "GET /api/profile returns no password", area: "behaviour", layer: "api", result: "problem", reason: "The answer holds a password field.", finding: null, severity: "low", problems: [], requested: ["GET /api/profile"], problemTitle: "GET /api/profile returns a password", where: ["GET /api/profile"], notAgain: null, jobId: RUN, dismissed: null },
        ],
        findings: [{ id: "f2", testId: "s2", testKey: "WEB-001", title: "“alice” cannot read a record of “bob”", area: "access", state: "confirmed", label: "Confirmed", severity: "critical", expected: "GET /api/orders/ord-1001 is refused for the “alice” account", observed: "alice got HTTP 200", steps: ["Sign in as alice"], reproduced: { same: 3, of: 3 }, firstSeenAt: "2026-11-28T10:00:00Z", firstJobId: RUN, lastJobId: RUN }],
        counts: { critical: 1, high: 0, medium: 1, low: 0, notVerified: 1 },
    };
    it("orders by risk, names the affected surfaces, keeps the stated fix, and puts unverified problems last", () => {
        const r = build("security", o);
        expect(r.findings.map((f) => [f.id, f.verified])).toEqual([["f2", true], ["check:s1", false], ["check:s3", false]]);
        expect(r.findings[1]!.recommendation!.text).toBe("Add a Content-Security-Policy header (start with default-src 'self').");
        expect(r.findings[0]!.recommendation!.text).toContain("Enforce the access rule on the server for GET /api/orders/ord-1001");
        expect(r.section("security-risks")!.table!.rows.map((x) => x.cells.where)).toEqual(["GET /api/orders/ord-1001", "/", "GET /api/profile"]);
        // A finding is named by what is wrong, never by the check's passing sentence.
        expect(r.findings.slice(1).map((f) => f.title)).toEqual(["The browser is not told which scripts may run", "GET /api/profile returns a password"]);
        expect(r.text).toContain("1 problem is not verified yet");
    });
    it("the report's count leaves out what still waits for a repeat, as the page does", () => {
        const r = build("security", o);
        const said = (findings: typeof r.findings) => rulesSummary({ agentId: "security", findings, sections: [], scope: { runs: [] }, summary: { verdict: "problems-found" } } as never, null, [RUN], { items: [] } as never).headline;
        expect(said(r.findings)).toMatch(/^2 problems need attention.*\. 1 more still to be confirmed\.$/);
        expect(said(r.findings.filter((f) => f.id === "check:s3"))).toBe("1 possible problem still to be confirmed.");
    });
    it("a page's access problem names the page, in the table and in what to do", () => {
        const base = o.checks.find((c) => c.testId === "s2")!;
        const page: SecurityOutcome = { ...o, checks: [{ ...base, title: "A visitor cannot open /admin", result: "problem", reason: "The visitor saw the page.", requested: [], where: ["/admin"] }] };
        const r = build("security", page);
        expect(r.section("security-risks")!.table!.rows.map((x) => x.cells.where)).toEqual(["/admin"]);
        expect(r.findings[0]!.recommendation!.text).toContain("Enforce the access rule on the server for /admin");
    });
    it("a verified finding is a problem even when its check passes now", () => {
        const passing: SecurityOutcome = { ...o, checks: o.checks.filter((c) => c.testId === "s2"), counts: { critical: 1, high: 0, medium: 0, low: 0, notVerified: 0 } };
        expect(REPORT_SECTIONS.security!.verdict(passing)).toBe("problems-found");
    });
    it("splits a problem into what is wrong and the fix, and drops the engine's settings from an expectation", () => {
        expect(splitProblem("X is missing, so Y. Add Z.")).toEqual({ what: "X is missing, so Y.", fix: "Add Z." });
        expect(splitProblem("No fix stated")).toEqual({ what: "No fix stated", fix: null });
        expect(statedExpectation('GET /a is refused for the “alice” account ({"api":true,"refuse":true,"as":"alice"})')).toBe("GET /a is refused for the “alice” account");
        expect(statedExpectation("No API response contains a password (requirement 8.6) (undefined)")).toBe("No API response contains a password (requirement 8.6)");
        expect(statedExpectation("HTTP 400 (Invalid input)")).toBe("HTTP 400 (Invalid input)");
        expect(inWords('Error: Relation check failed (standard rule: a refused write changes nothing): code == $recordBefore.code. Values: code = null, $recordBefore.code = "SAVE10".')).toBe(
            'Relation check failed (standard rule: a refused write changes nothing): code == code before the write. Values: code = null, code before the write = "SAVE10".',
        );
        expect(inWords('Expected "undefined", got "string"')).toBe("The answer holds a field that should not be there (a string value)");
    });
});

describe("Responsive UI", () => {
    const cell = (status: "same" | "pictured" | "failed", shot: string, reason: string | null = null) => ({ status, testKey: "WEB-001", reason, shot, diff: null, finding: null });
    const viewports = [{ id: "phone-375", label: "Phone", width: 375, height: 812 }, { id: "desktop", label: "Desktop", width: 1280, height: 800 }];
    it("says phone pictures were not compared, instead of reporting no layout issues", () => {
        const o: ResponsiveOutcome = { runs: 1, viewports, pages: [{ path: "/", cells: { desktop: cell("same", "d1"), "phone-375": cell("pictured", "p1") } }], issues: [], findings: [], notStarted: [] };
        const r = build("responsive-ui", o);
        expect(r.text).toContain("On Phone the pages were pictured but not compared: only desktop has an approved picture");
        expect(r.b.verdict(o)).toBe("incomplete");
        expect(r.section("responsive-sizes")!.table!.rows[0]!.cells).toMatchObject({ size: "Phone (375×812)", pictured: 1 });
    });
    it("a page that looks different and waits for a person is never a clean result", () => {
        const changed = { ...cell("same", "d1"), status: "changed" as const, finding: { id: "f", label: "Not verified yet", verified: false } };
        const o: ResponsiveOutcome = { runs: 1, viewports: [viewports[1]!], pages: [{ path: "/", cells: { desktop: changed } }], issues: [], findings: [], notStarted: [] };
        expect(build("responsive-ui", o).b.verdict(o)).toBe("incomplete");
        const dismissed = { ...o, pages: [{ path: "/", cells: { desktop: { ...changed, finding: { ...changed.finding, dismissed: true } } } }] };
        expect(build("responsive-ui", dismissed).b.verdict(dismissed)).toBe("no-problems-found");
    });
    it("a page that fails at one size only is a finding with its picture", () => {
        const o: ResponsiveOutcome = {
            runs: 1,
            viewports,
            pages: [{ path: "/cart", cells: { desktop: cell("same", "d1"), "phone-375": cell("failed", "p2", "Element is outside of the viewport") } }],
            issues: [{ path: "/cart", viewport: "phone-375", kind: "fails", testKey: "WEB-001", testId: null, title: null, reason: "Element is outside of the viewport", shots: ["p2", "other-run-shot"], finding: null }],
            findings: [],
            notStarted: [],
        };
        const r = build("responsive-ui", o);
        expect(r.findings).toHaveLength(1);
        expect(r.findings[0]!.affected).toEqual(["/cart"]);
        expect(r.findings[0]!.evidence).toEqual(["art:p2"]);
        expect(r.b.verdict(o)).toBe("problems-found");
    });
    it("lists a problem once, whatever number of elements or sizes it shows at, and loses none of them", () => {
        const found = (id: string, path: string, selector: string, shot: string, severity: "medium" | "high") =>
            ({ id, jobId: RUN, title: "Text is cut off", path, viewport: { id: "phone-375", width: 375, height: 812 }, alsoAt: [], alsoOn: [], kind: "clipped-text", observed: `${selector} is cut off`, expected: "all text visible", actual: "cut off", steps: [], severity, impact: "People cannot read it.", confidence: "high", remediation: "Let it wrap.", selector, shots: [{ artifactId: shot, viewport: "phone-375", step: null }], missingShots: 0, dismissed: null }) as ResponsiveOutcome["findings"][number];
        const stops = (viewport: string, shot: string) => ({ path: "/cart", viewport, kind: "fails" as const, testKey: "WEB-001", testId: "t1", title: "Add to cart", reason: `hidden at ${viewport}`, shots: [shot], finding: null });
        const o: ResponsiveOutcome = {
            runs: 1,
            viewports: [...viewports, { id: "tablet-768", label: "Tablet", width: 768, height: 1024 }],
            pages: [{ path: "/cart", cells: { desktop: cell("same", "d1"), "phone-375": cell("failed", "p2"), "tablet-768": cell("failed", "p3") } }],
            issues: [stops("phone-375", "p2"), stops("tablet-768", "p3")],
            findings: [found("a", "/cart", ".name", "p2", "medium"), found("b", "/about", ".title", "p3", "high")],
            notStarted: [],
        };
        const r = build("responsive-ui", o);
        expect(r.findings.map((f) => f.title)).toEqual(["Text is cut off", "“Add to cart” works on desktop but not on phone and tablet"]);
        const [cut, stopped] = r.findings;
        expect(cut!.severity).toBe("high");
        expect(cut!.affected).toEqual(expect.arrayContaining(["/cart", "/about", ".name", ".title"]));
        expect(cut!.claims.map((c) => c.text)).toEqual(["/cart (.name): .name is cut off.", "/about (.title): .title is cut off."]);
        expect(stopped!.claims.map((c) => c.text)).toEqual(["hidden at phone-375", "hidden at tablet-768"]);
    });
});

describe("UX", () => {
    const page = (path: string, testId: string, checks: UxOutcome["pages"][number]["checks"]): UxOutcome["pages"][number] => ({ path, state: checks.length ? "problems" : "healthy", checks, note: null, run: 1, jobId: RUN, visual: null, testId });
    const links = (n: string) => ({ check: "noBrokenLinks" as const, summary: "links broken", problems: [{ severity: "medium" as const, text: `${n} returned HTTP 404` }], advice: "Fix or remove the listed links so visitors do not land on a missing page." });
    const o: UxOutcome = {
        runs: 1,
        pages: [page("/", "u1", [links("/old"), { check: "noConsoleErrors", summary: "1 JavaScript error", problems: [{ severity: "high", text: "Uncaught TypeError: x is undefined" }], advice: "Open the console." }]), page("/about", "u2", [links("/team")]), page("/faq", "u3", [])],
        counts: { problems: 2, healthy: 1, notChecked: 0, dismissed: 0 },
        visualReview: false,
    };
    it("lists one finding per problem with its pages and the visitor's impact, and says what it did not look at", () => {
        const r = build("ux", o);
        expect(r.findings.map((f) => [f.title, f.affected]).slice(1)).toEqual([["A link leads to a page that does not exist: /old", ["/"]], ["A link leads to a page that does not exist: /team", ["/about"]]]);
        expect(r.findings[0]).toMatchObject({ severity: "high", affected: ["/"] });
        expect(r.findings[1]!.impact!.text).toContain("get an error page");
        expect(r.text).toContain("Broken links on / and /about: 2 in all");
        expect(r.text).toContain("AI screen review was off");
        expect(r.text).toContain("do not follow a journey");
        // The same link on both pages is one thing to fix, as the agent's page says.
        const twice = build("ux", { ...o, pages: [page("/", "u1", [links("/old")]), page("/about", "u2", [links("/old")])] });
        expect(twice.text).toContain("Broken links on / and /about: 2 in all, 1 different");
        expect(twice.findings.map((f) => [f.affected, f.evidence.length])).toEqual([[["/", "/about"], 2]]);
    });
});

describe("Performance", () => {
    const page = (path: string, testId: string, lcp: number, ttfb: number, verdict: "within" | "over") => ({ testId, path, title: path, signedIn: false, verdict, note: null, jobId: RUN, metrics: [{ metric: "lcp", value: lcp, unit: "ms", budget: 2500 }, { metric: "ttfb", value: ttfb, unit: "ms", budget: 800 }] });
    const o: PerformanceOutcome = { runs: 1, pages: [page("/search", "p1", 3200, 2100, "over"), page("/", "p2", 900, 40, "within")], calls: [], load: [] };
    it("names the slowest page, where its time goes, what is over budget, and the limits of the measurement", () => {
        const r = build("performance", o);
        expect(r.text).toContain("The slowest page is /search: main content shown (LCP) after 3200 ms against a budget of 2500 ms");
        expect(r.text).toContain("most of the wait (2100 ms of 3200 ms) is before the server's first byte");
        expect(r.claims.find((c) => c.text.includes("first byte"))!.kind).toBe("hypothesis");
        // One finding per kind of problem, as the agent's page counts them, each naming the test it covers.
        expect(r.findings.map((f) => [f.id, f.testIds, f.affected])).toEqual([["perf:ttfb", ["p1"], ["/search"]], ["perf:lcp", ["p1"], ["/search"]]]);
        expect(r.findings.flatMap((f) => f.claims.map((c) => c.text))).toEqual(["/search: server's first byte (TTFB) 2100 ms, budget 800 ms.", "/search: main content shown (LCP) 3200 ms, budget 2500 ms."]);
        expect(r.text).toContain("No load check ran");
        // AI-5: what a lab measurement cannot say is stated, not left to the reader.
        expect(r.limitations.map((c) => c.text)).toContainEqual(expect.stringMatching(/not from real visitors: .*Responsiveness to taps and typing \(INP\) needs real visitors, so Total Blocking Time \(TBT\) stands in for it/));
        expect(r.b.verdict(o)).toBe("problems-found");
        expect(r.findings[1]!.impact!.text).toMatch(/^Visitors wait in front of an unfinished page/);
    });
    it("a call that answered with a server error is said to have failed, never to be slow", () => {
        const call = (endpoint: string, note: string, p95: number) => ({ testId: endpoint, endpoint, verdict: "over" as const, note, jobId: RUN, metrics: [{ metric: "p95", value: p95, unit: "ms", budget: 1000 }] });
        const r = build("performance", { ...o, pages: [], calls: [call("GET /broken", "1 problem: this endpoint fails instead of answering (HTTP 500)", 20), call("GET /slow", "1 measurement is over budget for this endpoint", 1200)] } as PerformanceOutcome);
        expect(r.section("perf-calls")!.claims.map((c) => c.text)).toEqual(["1 call of 2 was over its time budget: GET /slow; 1 call of 2 answered with a server error: GET /broken."]);
        expect(r.findings.map((f) => [f.id, f.severityBasis])).toEqual([["perf:call-error", "a server error (5xx)"], ["perf:call", "how far the worst one is over its target"]]);
    });
    it("a layout shift over its budget is said as content that moves, not as a wait (MM-LIVE B15)", () => {
        const cls = { ...page("/", "p3", 900, 40, "over"), metrics: [{ metric: "cls", value: 0.123, unit: "", budget: 0.1 }] };
        const r = build("performance", { ...o, pages: [cls] } as PerformanceOutcome);
        expect(r.findings[0]!.title).toBe("Content jumps while the page loads");
        expect(r.findings[0]!.impact!.text).toMatch(/^Text and buttons move while the page fills in/);
        expect(r.findings[0]!.impact!.text).not.toContain("wait");
    });
});

describe("plain wording", () => {
    it("reads the endpoint or address a title names, and says an engine timeout in words", () => {
        expect(endpointIn("POST /api/orders/{id}/cancel: a shipped order is refused")).toBe("POST /api/orders/{id}/cancel");
        expect(endpointIn('Backend: a refused write changes nothing (POST /api/cart/discount, "code" broken)')).toBe("POST /api/cart/discount");
        expect(endpointIn("Concurrency: 3 identical creates at once make one record (POST /api/orders)")).toBe("POST /api/orders");
        expect(endpointIn("Home page loads quickly")).toBeUndefined();
        expect(addressIn("“alice” account: cannot open a record of “bob” (/orders/ord-1001)")).toBe("/orders/ord-1001");
        // bench-practice-5: a signed-in API access check names its endpoint, so the fix says "for GET /api/admin/orders", not "this page".
        expect(addressIn("“customer2” account: cannot call GET /api/admin/orders")).toBe("GET /api/admin/orders");
        expect(addressIn("“customer2” account: cannot open /admin")).toBeUndefined();
        expect(firstLine('8. Click link "Trail Mug" — TimeoutError: locator.click: Timeout 10000ms exceeded.')).toBe('step 8 (Click link "Trail Mug") did not respond within 10 s');
        expect(firstLine("Error: expect(received).toBe(expected) // Object.is equality\n at x")).toBe("expect(received).toBe(expected)");
    });
});

describe("every agent", () => {
    it("has a builder, except the chatbot that is not built", () => {
        expect(Object.entries(REPORT_SECTIONS).filter(([, b]) => !b).map(([id]) => id)).toEqual(["chatbot"]);
    });
});
