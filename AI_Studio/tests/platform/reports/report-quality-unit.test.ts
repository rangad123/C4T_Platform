/**
 * The report-quality scorer (src/eval/report-quality): each detector fires on the defect it names and stays quiet on a sound report.
 * The sound report is the shared AgentReport fixture (real rows of the frozen bench-shop-1 run); each case breaks one thing in a copy.
 */
import { describe, expect, it } from "vitest";
import { fromAgentReport, fromFindingReport, fromHtml, fromOutcome, type AgentReportLike } from "../../../src/eval/report-quality/docs.js";
import { knownRequest, regressions, requestKey, scoreDoc, table, templateSentences, type ReportDoc, type Truth } from "../../../src/eval/report-quality/score.js";
import { apiReport, PROJECT, RUN } from "../../fixtures/report-quality/agent-report.js";

const F1 = "76843a16-adcb-4474-a02f-32dbccfd771f";
const F2 = "23174724-2b3a-4a8b-aa2e-68a3f31c51a6";
const T1 = "db4b0121-957a-4fa6-8265-06d3606e8659";
const T2 = "836fdc1b-18f5-4082-9e8b-73661ca11fd4";
const ART = "595ac8b1-dce7-44d3-b3cc-63cdd8d6e5da";
const OTHER_RUN = "e0127351-0527-464e-af14-89fa23bc13cc";

const truth = (over: Partial<Truth> = {}): Truth => ({
    artifacts: new Map([
        [ART, { jobId: RUN, testId: T1, kind: "trace" }],
        ["a0000000-0000-4000-8000-000000000000", { jobId: OTHER_RUN, testId: T1, kind: "screenshot" }],
    ]),
    ownJobs: new Set([RUN]),
    projectJobs: new Set([RUN, OTHER_RUN]),
    tests: new Map([
        [T1, { jobId: RUN, testKey: "API-012" }],
        [T2, { jobId: RUN, testKey: "API-034" }],
    ]),
    findings: new Map([
        [F1, { state: "confirmed", testId: T1 }],
        [F2, { state: "confirmed", testId: T2 }],
    ]),
    requests: new Set(["POST /api/register", "POST /api/cart/items", "GET /api/orders/{}"]),
    expected: [
        { what: "API-012", anyOf: [F1, T1] },
        { what: "API-034", anyOf: [F2, T2] },
    ],
    hasDefect: true,
    ...over,
});
const meta = { id: "d", dataset: "fixture", projectId: PROJECT, agent: "api", kind: "report" as const };
const label = (id: string) => (id === F1 || id === F2 ? "Confirmed" : undefined);
const copy = (): AgentReportLike => structuredClone(apiReport);
const score = (d: ReportDoc, t = truth()) => scoreDoc(d, t, templateSentences([d]));

describe("report-quality scorer", () => {
    it("scores the sound fixture report clean on every defect count", () => {
        const s = score(fromAgentReport(apiReport, meta, label));
        expect(s).toMatchObject({ unresolved: 0, foreign: 0, fabricatedClaims: 0, mismatches: 0, missing: 0, rawLeaks: 0, misleadingClean: false, failureUnexplained: false });
        expect(s.refs).toBeGreaterThan(5);
    });

    it("catches a cited evidence id the report does not hold, and an artifact that does not exist", () => {
        const r = copy();
        r.findings[0]!.claims[0]!.evidence.push("art:missing");
        r.evidence.push({ id: "art:x", kind: "screenshot", jobId: RUN, agentId: "api", label: "x", artifactId: "ffffffff-0000-4000-8000-000000000000" } as never);
        const s = score(fromAgentReport(r, meta, label));
        expect(s.unresolved).toBe(2);
        expect(s.examples.map((e) => e.check)).toEqual(expect.arrayContaining(["cites evidence the report does not hold", "unresolved artifact"]));
    });

    it("catches evidence from another run and from another agent", () => {
        const r = copy();
        r.evidence.push({ id: "art:o", kind: "screenshot", jobId: null, agentId: "ux", label: "o", artifactId: "a0000000-0000-4000-8000-000000000000" } as never);
        expect(score(fromAgentReport(r, meta, label)).foreign).toBe(2);
    });

    it("counts a fact citing nothing as fabricated, but not a recommendation citing nothing", () => {
        const r = copy();
        r.summary.claims.push({ id: "c:x", kind: "fact", text: "Every endpoint is slow.", evidence: [], author: "rules" });
        expect(score(fromAgentReport(r, meta, label)).fabricatedClaims).toBe(1);
        expect(score(fromAgentReport(apiReport, meta, label)).fabricatedClaims).toBe(0);
    });

    it("catches a dropped finding, and a clean verdict while a defect is stored", () => {
        const r = copy();
        r.findings = [];
        r.summary.verdict = "no-problems-found" as never;
        const s = score(fromAgentReport(r, meta, label));
        expect(s.missing).toBe(2);
        expect(s.misleadingClean).toBe(true);
        expect(score(fromAgentReport(r, meta, label), truth({ expected: [], hasDefect: false })).misleadingClean).toBe(false);
    });

    it("catches a finding label that differs from the stored state", () => {
        const r = copy();
        r.findings[0]!.stateLabel = "Reproduced";
        expect(score(fromAgentReport(r, meta, label)).mismatches).toBe(1);
    });

    it("catches an outcome giving a finding a state the store does not hold", () => {
        const o = { findings: [{ id: F1, state: "reproduced", title: "x" }] };
        expect(score(fromOutcome(o, null, { ...meta, kind: "outcome" })).mismatches).toBe(1);
        expect(score(fromOutcome({ findings: [{ id: F1, state: "confirmed" }] }, null, { ...meta, kind: "outcome" })).mismatches).toBe(0);
    });

    it("catches a stated count that disagrees with the items listed", () => {
        const o = { summary: { tests: 2, passed: 2, failed: 0, notRun: 0 }, tests: [{ result: "pass" }, { result: "fail" }], findings: [] };
        const s = score(fromOutcome(o, "2 API tests: 2 passed", { ...meta, kind: "outcome" }), truth({ expected: [], hasDefect: false }));
        expect(s.mismatches).toBe(2);
    });

    it("catches engine text reaching the reader: matcher output, a settings object, an enum", () => {
        const o = {
            findings: [
                { id: F1, state: "confirmed", observed: "expect(received).toBe(expected) // Object.is equality Expected: 400 Received: 201" },
                { id: F2, state: "confirmed", expected: 'GET /api/orders/ord-1 is refused for the “alice” account ({"api":true,"refuse":true})' },
            ],
            note: "The test is in state FAILED_VALIDATION after the run.",
        };
        expect(score(fromOutcome(o, null, { ...meta, kind: "outcome" })).rawLeaks).toBe(3);
        // A response body quoted as evidence is evidence, not a leak.
        expect(score(fromOutcome({ evidence: ['Answer to GET /api/profile → 200: {"name":"Alice","code":null}', "Test runner output: expect(received).toBe(expected) Expected: 400 Received: 201"] }, null, { ...meta, kind: "outcome" })).rawLeaks).toBe(0);
    });

    it("catches a request the stored run never made, and matches templated paths", () => {
        const o = { checks: [{ requested: ["GET /api/admin/users"] }, { requested: ["GET /api/orders/ord-1001"] }] };
        const s = score(fromOutcome(o, null, { ...meta, kind: "outcome" }));
        expect(s.unresolved).toBe(1);
        expect(requestKey("POST /api/cart/items?x=1 → 201")).toBe("POST /api/cart/items");
        // End-of-sentence punctuation is not part of the path; a shortened path matches only a stored request it is the start of.
        expect(requestKey("Check POST /api/register.")).toBe("POST /api/register");
        expect(requestKey("“Paid twice on POST /api/o…”")).toBe("POST /api/o…");
        expect(knownRequest(new Set(["POST /api/orders"]), "POST /api/o…")).toBe(true);
        expect(knownRequest(new Set(["POST /api/orders"]), "POST /api/x…")).toBe(false);
        expect(knownRequest(new Set(["POST /api/orders"]), "GET /api/o…")).toBe(false);
    });

    it("catches a screenshot or trace claim when the run kept none", () => {
        const rep = { title: ["T"], evidence: ["POST /api/register → 201", "Screenshots, traces and the full request list are kept in AI Studio."] };
        const d = fromFindingReport(rep, F1, "confirmed", { ...meta, kind: "finding" });
        expect(score(d, truth({ expected: [], kept: new Set() })).fabricatedClaims).toBe(2);
        expect(score(d, truth({ expected: [], kept: new Set(["trace"]) })).fabricatedClaims).toBe(1);
        expect(score(d, truth({ expected: [], kept: new Set(["trace", "screenshot"]) })).fabricatedClaims).toBe(0);
        // Saying a file is absent claims nothing; naming kept files by count is a claim.
        const absent = fromFindingReport({ title: ["T"], evidence: ["Kept in AI Studio for run 1: 4 traces. No screenshot was kept. Screenshots are never attached to a report."] }, F1, "confirmed", { ...meta, kind: "finding" });
        expect(score(absent, truth({ expected: [], kept: new Set(["trace"]) })).fabricatedClaims).toBe(0);
        expect(score(absent, truth({ expected: [], kept: new Set() })).fabricatedClaims).toBe(1);
    });

    it("catches repeated sentences and duplicate items, but not sentences that differ only in a path", () => {
        const o = {
            items: [{ title: "Cart total is wrong" }, { title: "Cart total is wrong" }],
            a: "The page did not load its main content in time.",
            b: "The page did not load its main content in time.",
            c: "GET /api/cart succeeds with a valid request and nothing else.",
            d: "GET /api/orders succeeds with a valid request and nothing else.",
        };
        const s = score(fromOutcome(o, null, { ...meta, kind: "outcome" }));
        expect(s.duplicateItems).toBe(1);
        expect(s.duplicateSentences).toBe(1);
    });

    it("flags a corpus template sentence and rewards a sentence naming something concrete", () => {
        const own = ["The cart at /cart answered 500 after adding two mugs.", "Sign-in kept the old password working after the change.", "The orders page lists another customer's order."];
        const docs = own.map((b, n) => fromOutcome({ a: "Follow the steps on the application and compare the answer.", b }, null, { ...meta, id: `d${n}`, kind: "outcome" }));
        const tpl = templateSentences(docs);
        const s = scoreDoc(docs[0]!, truth({ expected: [] }), tpl);
        expect(s.boilerplate).toBe(1);
        expect(s.anchored).toBe(1);
    });

    it("says when a failed run's report does not give its reason", () => {
        const d = fromOutcome({ pages: [] }, "0 pages", { ...meta, kind: "run", run: { id: RUN, status: "FAILED", error: "The browser could not start" } });
        expect(score(d, truth({ expected: [] })).failureUnexplained).toBe(true);
        const told = fromOutcome({ pages: [], reason: "The browser could not start" }, "0 pages", { ...meta, kind: "run", run: { id: RUN, status: "FAILED", error: "The browser could not start" } });
        expect(score(told, truth({ expected: [] })).failureUnexplained).toBe(false);
    });

    it("reads an HTML export's text and requests, unescaped", () => {
        const d = fromHtml('<html><head><title>x</title></head><body><h1>API report</h1><p class="lead">2 failed &amp; 1 finding</p><td>POST /api/register</td></body></html>', { ...meta, kind: "api-export" });
        expect(d.headline).toBe("2 failed & 1 finding");
        expect(d.refs).toEqual([{ kind: "request", value: "POST /api/register", at: expect.any(String) }]);
    });

    it("reports a regression only when a defect count rises, and a report that disappears", () => {
        const good = score(fromAgentReport(apiReport, meta, label));
        const r = copy();
        r.findings = [];
        const bad = score(fromAgentReport(r, meta, label));
        expect(regressions([good], [good])).toEqual([]);
        expect(regressions([good], [bad]).map((x) => x.what)).toEqual(["known items missing: 0 → 2"]);
        const wrong = copy();
        wrong.findings[0]!.stateLabel = "Reproduced";
        expect(regressions([good], [score(fromAgentReport(wrong, meta, label))]).map((x) => x.what)).toEqual(["figures or states that disagree with the store: 0 → 1"]);
        expect(regressions([good], [])).toEqual([{ doc: "d", what: "report no longer produced" }]);
        expect(regressions([bad], [good])).toEqual([]);
        expect(table([good, bad])[0]).toMatchObject({ agent: "api", kind: "report", docs: 2, complete: 0.5, missing: 2 });
    });
});
