/**
 * The agent report composer and its writing rules (report-quality RQ-C: reports/compose.ts, reports/writing.ts). Pure: scripted outcome
 * module, section builder and evidence index; no database, no browser, no AI.
 *
 *   node scripts/with-lock.mjs tsc -- npx vitest run tests/platform/reports/report-compose-unit.test.ts
 */
import { describe, expect, it } from "vitest";
import type { AgentOutcomeCtx, AgentOutcomeModule } from "../../../src/platform/agent-outcomes/types.js";
import { Db } from "../../../src/platform/db/db.js";
import { DEFAULT_JOB_OPTIONS, Repo, type JobRow } from "../../../src/platform/repo.js";
import { RepoSink } from "../../../src/platform/runs/repo-sink.js";
import { SecretBox } from "../../../src/platform/secrets/secrets.js";
import { claim, type AgentReport, type EvidenceRef, type ReportFinding } from "../../../src/platform/reports/agent-report.js";
import { composeAgentReport, type ComposeParts, type EvidenceSource, type SectionBuilder } from "../../../src/platform/reports/compose.js";
import { dedupeClaims, dedupeFindings, fillerProblems, glossaryFor, plainWords } from "../../../src/platform/reports/writing.js";

// ── writing rules ───────────────────────────────────────────────────────────────────────────────────────────────────────────────

describe("writing rules", () => {
    it("says a claim once and keeps the evidence of each copy", () => {
        const out = dedupeClaims([claim("fact", "GET /api/orders answered 500.", ["a"]), claim("fact", "get /api/orders answered 500", ["b"]), claim("fact", "Another fact.", ["c"])]);
        expect(out.map((c) => c.text)).toEqual(["GET /api/orders answered 500.", "Another fact."]);
        expect(out[0]!.evidence).toEqual(["a", "b"]);
    });

    it("lists one finding per defect, the verified copy leading, with the evidence and places of both", () => {
        const failedCheck = finding({ id: "check:t1", title: "Order total ignores the discount", affected: ["/cart"], evidence: ["e1"], verified: false });
        const verified = finding({ id: "f-9", title: "Order total ignores the discount", affected: ["/cart"], evidence: ["e2"], verified: true, findingId: "f-9" });
        const other = finding({ id: "check:t2", title: "Login button has no name", affected: ["/login"], evidence: ["e3"] });
        const { findings, mergedInto } = dedupeFindings([failedCheck, other, verified]);
        expect(findings.map((f) => f.id)).toEqual(["f-9", "check:t2"]);
        expect(findings[0]!.evidence.sort()).toEqual(["e1", "e2"]);
        expect(mergedInto).toEqual({ "check:t1": "f-9" });
    });

    it("finds stock filler, and only whole phrases", () => {
        expect(fillerProblems("It is important to note that the checkout is robust.")).toEqual(["it is important to note", "robust"]);
        expect(fillerProblems("The robustness check of GET /api/cart answered 200.")).toEqual([]);
    });

    it("explains only the terms the report uses, once each", () => {
        const g = glossaryFor(["The CORS header lets any site read /api/me.", "CORS again", "Contrast is fine."]);
        expect(g.map((x) => x.term)).toEqual(["CORS"]);
    });

    it("turns test-runner messages into plain words and keeps the facts", () => {
        expect(plainWords('8. Click link "Trail Mug" — TimeoutError: locator.click: Timeout 10000ms exceeded.\nCall log:\n  - waiting for locator')).toBe('8. Click link "Trail Mug" — the click did not finish within 10 seconds.');
        expect(plainWords("Error: expect(received).toBe(expected) // Object.is equality\nExpected: 400\nReceived: 201")).toBe("the value differs from what was expected Expected: 400 Received: 201");
        expect(plainWords("The total is 15.00, expected 13.50.")).toBe("The total is 15.00, expected 13.50.");
        expect(plainWords("13. The write is accepted — Error: expect(received).toBe(expected) (automatic repair failed: The AI's answer could not be used (it was not valid JSON))")).toBe("13. The write is accepted — the value differs from what was expected");
    });
});

// ── the composer ────────────────────────────────────────────────────────────────────────────────────────────────────────────────

const job = (id: string, status: JobRow["status"], startedAt: string, extra: Partial<JobRow> = {}): JobRow =>
    ({ id, projectId: "p1", applicationId: "a1", status, options: {}, progress: {}, counters: {}, error: null, attempts: 1, cancelRequested: false, createdAt: startedAt, startedAt, finishedAt: null, updatedAt: startedAt, ...extra }) as unknown as JobRow;

/** Newest first, as the Workspace lists them: run 2 (stopped early) then run 1. */
const RUNS = [job("j2", "PARTIALLY_COMPLETED", "2026-11-27T10:00:00Z", { cancelRequested: true }), job("j1", "COMPLETED", "2026-11-26T09:00:00Z")];

const ctx = (runs = RUNS): AgentOutcomeCtx =>
    ({
        p: { repo: { getProject: () => ({ name: "Shop" }), getLatestApplicationPublic: () => ({ url: "http://localhost:7801" }) } },
        projectId: "p1",
        agentId: "api",
        runs,
        appModel: async () => undefined,
    }) as unknown as AgentOutcomeCtx;

/** The API outcome's shape (agent-outcomes/api.ts), the parts the report reads: a verified finding on run 2, a failed test on run 1. */
interface Out {
    jobs: string[];
    tests: Array<Record<string, unknown>>;
    findings: Array<Record<string, unknown>>;
}
const apiRow = (testId: string, jobId: string, method: string, path: string, result: string, answered: number[], reason: string | null) => ({
    testId, testKey: testId.toUpperCase(), title: `${method} ${path} answers as documented`, method, path, expectedStatus: "200", contract: "not-checked", contractNote: null, result, jobId, answered,
    evidence: reason ? { request: { method, path, query: null, body: null }, response: { statuses: answered, reason } } : null,
});
const outOf = (jobs: string[]): Out => ({
    jobs,
    tests: [apiRow("t1", "j2", "POST", "/api/orders", "fail", [500], "Error: expect(received).toBe(expected) // Object.is equality"), apiRow("t2", "j1", "GET", "/api/profile", "fail", [200], "The answer has a password field"), apiRow("t3", "j1", "GET", "/api/cart", "pass", [200], null)].filter((t) => jobs.includes(t.jobId)),
    findings: jobs.includes("j2") ? [{ id: "f-1", testId: "t1", endpoint: "POST /api/orders", title: "Placing an order answers 500", state: "confirmed", stateLabel: "Confirmed", severity: "high", expected: "201 Created", observed: "500 Internal Server Error", reproduced: { same: 3, of: 3 } }] : [],
});
const outcomeModule: AgentOutcomeModule<Out> = {
    outcome: async (c) => outOf(c.runs.map((r) => r.id)),
    runOutcome: async (c, jobId) => (c.runs.some((r) => r.id === jobId) ? outOf([jobId]) : undefined),
    headline: (o) => (o.jobs.length ? "12 API tests: 10 passed, 2 failed" : null),
};

const ref = (id: string, jobId: string | null, label: string, agentId: EvidenceRef["agentId"] = "api"): EvidenceRef => ({ id, kind: "request", jobId, agentId, label });
/** An index over the scripted evidence, limited to the runs asked for, as RQ-B's is. */
function index(all: EvidenceRef[], runs: readonly string[]): EvidenceSource {
    const mine = all.filter((r) => r.jobId === null || runs.includes(r.jobId));
    return { refs: () => [...mine], get: (id) => mine.find((r) => r.id === id) };
}
const EVIDENCE = [ref("req:t1:1", "j2", "POST /api/orders → 500, run 2"), ref("req:t2:1", "j1", "GET /api/profile → 200 with a password field, run 1"), ref("req:t3:1", "j1", "GET /api/cart → 200, run 1")];

function finding(f: Partial<ReportFinding> & Pick<ReportFinding, "id" | "title">): ReportFinding {
    return { severity: null, severityBasis: null, impact: null, confidence: null, confidenceBasis: null, verified: false, stateLabel: null, affected: [], claims: [], recommendation: null, reproduction: null, steps: [], evidence: [], ...f };
}

/** A builder that, like a careless one, also cites evidence of a run outside the report and repeats a finding. */
const builder: SectionBuilder<Out> = {
    objective: () => "Check that each API call the shop makes answers as its API document says.",
    metrics: () => ({ tests: 12, passed: 10, failed: 2 }),
    verdict: () => "problems-found",
    findings: (o) => [
        finding({ id: "f-1", title: "Placing an order answers 500", severity: "high", verified: true, confidence: "high", affected: ["POST /api/orders"], evidence: ["req:t1:1"], recommendation: claim("recommendation", "Look at the order service's error log for POST /api/orders.", [], "rules") }),
        finding({ id: "check:t2", title: "The profile answer holds a password field", severity: "critical", affected: ["GET /api/profile"], evidence: o.jobs.includes("j1") ? ["req:t2:1"] : [] }),
        finding({ id: "check:t2-again", title: "The profile answer holds a password field", severity: "critical", affected: ["GET /api/profile"], evidence: o.jobs.includes("j1") ? ["req:t2:1"] : [] }),
    ],
    sections: (o) => [
        { id: "api-endpoints", kind: "results", title: "Endpoints", claims: [claim("fact", "GET /api/cart answered 200 as documented.", ["req:t3:1"])], findings: ["f-1", "check:t2"] },
        { id: "own-limits", kind: "limitations", title: "Limitations", claims: [claim("fact", "Calls that change data were not sent.", o.jobs.includes("j1") ? ["req:t3:1"] : ["req:t1:1"])] },
    ],
    limitations: () => [],
};

const parts = (extra: Partial<ComposeParts> = {}): ComposeParts => ({
    evidenceIndex: async (_p, _pid, _a, runs) => index(EVIDENCE, runs),
    sections: { api: builder },
    outcomes: { api: outcomeModule },
    ...extra,
});
const NOW = new Date("2026-11-28T12:00:00Z");

describe("composeAgentReport", () => {
    it("gives the agent's report a meaningful title, scope, ordered and de-duplicated findings, and the rules' summary", async () => {
        const r = (await composeAgentReport(ctx(), { now: NOW }, parts()))!;
        expect(r.title).toBe("Shop: API testing report, 2 runs");
        expect(r.scope.objective).toMatch(/API document/);
        expect(r.findings.map((f) => f.id)).toEqual(["check:t2", "f-1"]); // critical before high; the repeat merged
        expect(r.summary.author).toBe("rules");
        expect(r.summary.headline).toBe("2 problems need attention (1 critical and 1 high); start with “The profile answer holds a password field”.");
        expect(r.sections[0]!.id).toBe("scope");
        expect(r.sections.map((s) => s.kind)).not.toContain("limitations");
        expect(r.limitations.map((l) => l.text)).toEqual(["Run 2 was stopped before it finished; what it had not reached is not checked.", "Calls that change data were not sent."]);
        expect(r.recommendations.map((c) => c.text)).toEqual(["Look at the order service's error log for POST /api/orders (for “Placing an order answers 500”)."]);
        expect(r.sections[0]!.claims.map((c) => c.text)).toEqual(["Runs 1 to 2 (2026-11-26 to 2026-11-27; each item shows its newest result) checked 3 API calls on http://localhost:7801: POST /api/orders, GET /api/profile and GET /api/cart."]);
        expect(r.glossary.map((g) => g.term)).toEqual(expect.arrayContaining(["API", "Endpoint", "Verified finding"]));
        expect(r.glossary.map((g) => g.term)).not.toContain("CORS");
    });

    it("says when a run could not sign in, so a clean result is not read as covering the signed-in pages", async () => {
        const runs = [job("j1", "COMPLETED", "2026-11-26T09:00:00Z", { progress: { signInFailed: "Login did not succeed (still on /login)" } as never })];
        const r = (await composeAgentReport(ctx(runs), { now: NOW }, parts()))!;
        expect(r.limitations.map((l) => l.text)).toContain("Run 1 could not sign in (Login did not succeed (still on /login)), so only pages a visitor sees were checked.");
        expect(r.limitations.find((l) => l.text.startsWith("Run 1 could not sign in"))!.evidence).toEqual(["run:j1"]);
    });

    it("keeps a failed sign-in on the job that explored, masked, when its model is saved", async () => {
        const repo = new Repo(new Db(":memory:"), new SecretBox("", "a-test-secret-key-of-enough-length"));
        const projectId = String(repo.createProject({ name: "P" }).id);
        const appId = repo.createApplication(projectId, "http://localhost:7801/", {});
        const run = await repo.createJob(projectId, appId, { ...DEFAULT_JOB_OPTIONS });
        const sink = new RepoSink(repo, {} as never, { id: run.id, projectId, applicationId: appId });
        sink.addSecrets(["hunter2-secret"]);
        await sink.saveModel({ pages: [], authentication: { required: true, mechanisms: ["form"], loggedIn: false, loginError: "Login as hunter2-secret did not succeed" } } as never);
        await sink.writes.flush();
        expect((repo.getJob(run.id)!.progress as unknown as { signInFailed?: string }).signInFailed).toMatch(/^Login as (?!hunter2-secret).* did not succeed$/);
        repo.db.close();
    });

    it("keeps a run's report to that run: another run's evidence is dropped and said missing, never shown", async () => {
        const r = (await composeAgentReport(ctx(), { jobId: "j2", now: NOW }, parts()))!;
        expect(r.title).toBe("Shop: API testing report, run 2");
        expect(r.evidence.every((e) => e.jobId === null || e.jobId === "j2")).toBe(true);
        // The cart claim cites run 1's request: not in run 2's index, so it is dropped and listed.
        expect(r.sections.flatMap((s) => s.claims).map((c) => c.text)).not.toContain("GET /api/cart answered 200 as documented.");
        expect(r.missingEvidence.map((m) => m.what)).toContain("GET /api/cart answered 200 as documented.");
        expect(r.limitations.map((l) => l.text)).toContain("This is one run of 2; items checked only in other runs are not in this report.");
    });

    it("with nothing found, never says the checks found problems; a run still going is said as still running (MM-LIVE B10)", async () => {
        const nothing: SectionBuilder<Out> = { ...builder, findings: () => [], sections: () => [] };
        const clean: AgentOutcomeModule<Out> = { ...outcomeModule, outcome: async (c) => ({ jobs: c.runs.map((r) => r.id), tests: [], findings: [] }) };
        const r = (await composeAgentReport(ctx(), { now: NOW }, parts({ sections: { api: nothing }, outcomes: { api: clean } })))!;
        expect(r.summary.headline).toBe("Part of the result needs a look (12 API tests: 10 passed, 2 failed): see the sections below.");
        const going = (await composeAgentReport(ctx([job("j3", "VALIDATING", "2026-11-28T11:00:00Z")]), { now: NOW }, parts({ sections: { api: { ...nothing, verdict: () => "incomplete" } }, outcomes: { api: clean } })))!;
        expect(going.summary.headline).toBe("Run 1 is still running: this report shows what has been saved so far.");
        expect(going.summary.headline).not.toMatch(/did not finish/);
    });

    it("refuses an untraceable report in strict mode", async () => {
        await expect(composeAgentReport(ctx(), { jobId: "j2", now: NOW, strict: true }, parts())).rejects.toThrow(/cites req:t3:1/);
    });

    it("drops evidence of another agent even when the index hands it over", async () => {
        const leaky = [...EVIDENCE, ref("req:x:1", "j1", "a security check's request", "security")];
        const b: SectionBuilder<Out> = { ...builder, sections: () => [{ id: "x", kind: "results", title: "X", claims: [claim("fact", "The security check saw a 200.", ["req:x:1"])] }] };
        const r = (await composeAgentReport(ctx(), { now: NOW }, parts({ evidenceIndex: async () => index(leaky, ["j1", "j2"]), sections: { api: b } })))!;
        expect(r.evidence.map((e) => e.id)).not.toContain("req:x:1");
        expect(r.missingEvidence.map((m) => m.what)).toContain("The security check saw a 200.");
    });

    it("says what is not done when the agent has not run, and answers undefined for a run that is not its own", async () => {
        const none: SectionBuilder<Out> = { ...builder, findings: () => [] };
        const r = (await composeAgentReport(ctx([]), { now: NOW }, parts({ sections: { api: none } })))!;
        expect(r.summary.verdict).toBe("not-run");
        expect(r.summary.headline).toBe("The API testing agent has not run yet, so there are no results to act on.");
        expect(await composeAgentReport(ctx(), { jobId: "other", now: NOW }, parts())).toBeUndefined();
    });

    it("never calls a stopped run clean, whatever the builder says", async () => {
        const clean: SectionBuilder<Out> = { ...builder, verdict: () => "no-problems-found", findings: () => [] };
        const quiet: AgentOutcomeModule<Out> = { ...outcomeModule, outcome: async (c) => ({ jobs: c.runs.map((x) => x.id), tests: [], findings: [] }) };
        const r = (await composeAgentReport(ctx(), { now: NOW }, parts({ sections: { api: clean }, outcomes: { api: quiet } })))!;
        expect(r.summary.verdict).toBe("incomplete");
        // RQ-FIX1: a run that did not finish never leads with "No problems found"; the limitations say why. RQ-FIX2 (P4): the outcome holds
        // no API call with a result, so it says nothing was tested.
        expect(r.summary.headline).toBe("Nothing was tested: run 2 ended before any API call had a result. See the limitations for what it reported.");
    });

    it("a failed run with nothing found leads with the failure, never with \"No problems found\", and its limitation says what it reported (RQ-FIX1)", async () => {
        const clean: SectionBuilder<Out> = { ...builder, verdict: () => "no-problems-found", findings: () => [], sections: () => [] };
        const quiet: AgentOutcomeModule<Out> = { ...outcomeModule, outcome: async (c) => ({ jobs: c.runs.map((x) => x.id), tests: [], findings: [] }) };
        const failed = [job("j1", "FAILED", "2026-11-26T09:00:00Z", { error: "The application could not be reached" })];
        const r = (await composeAgentReport(ctx(failed), { now: NOW }, parts({ sections: { api: clean }, outcomes: { api: quiet } })))!;
        expect(r.summary.verdict).toBe("incomplete");
        expect(r.summary.headline).not.toMatch(/^No problems/);
        // RQ-FIX2 (P4): nothing has a result, so never "the results cover only what it checked first".
        expect(r.summary.headline).toMatch(/^Nothing was tested: run 1 ended before any API call had a result/);
        expect(r.limitations.map((l) => l.text)).toEqual(["Run 1 failed before any API call had a result, so nothing was tested. It reported: The application could not be reached."]);
    });

    it("an empty finished run's headline points to a limitation that names the run (RQ-FIX1, VERIFY.md D1)", async () => {
        const empty: SectionBuilder<Out> = { ...builder, verdict: () => "incomplete", findings: () => [], sections: () => [], limitations: () => [] };
        const quiet: AgentOutcomeModule<Out> = { ...outcomeModule, outcome: async (c) => ({ jobs: c.runs.map((x) => x.id), tests: [], findings: [] }), headline: () => null };
        const r = (await composeAgentReport(ctx([job("j1", "COMPLETED", "2026-11-26T09:00:00Z")]), { now: NOW, strict: true }, parts({ sections: { api: empty }, outcomes: { api: quiet } })))!;
        expect(r.summary.verdict).toBe("incomplete");
        expect(r.summary.headline).toMatch(/see the limitations\.$/);
        expect(r.limitations.map((l) => l.text)).toEqual([
            "Run 1 finished but stored no results for this agent, so nothing was tested and the report says nothing either way. Check the application's address and the run's log, then run the agent again.",
        ]);
        expect(r.limitations[0]!.evidence).toEqual(["run:j1"]);
        // A report that already has a limitation gets no extra one.
        const limited: SectionBuilder<Out> = { ...empty, limitations: () => [claim("fact", "Calls that change data were not sent.", ["req:t3:1"])] };
        const r2 = (await composeAgentReport(ctx([job("j1", "COMPLETED", "2026-11-26T09:00:00Z")]), { now: NOW }, parts({ sections: { api: limited }, outcomes: { api: quiet } })))!;
        expect(r2.limitations.map((l) => l.text)).toEqual(["Calls that change data were not sent."]);
    });

    it("lists every problem the outcome holds when the agent has no section builder, verified only as stored", async () => {
        const r = (await composeAgentReport(ctx(), { now: NOW }, parts({ sections: {} })))!;
        expect(r.findings.map((f) => [f.id, f.verified])).toEqual([
            ["f-1", true],
            ["check:t2", false],
        ]);
        expect(r.summary.verdict).toBe("problems-found");
        // Each finding cites its own run's evidence, built from the outcome itself.
        expect(r.evidence.find((e) => e.id === "test:t2:j1")?.label).toBe("GET /api/profile answered 200, run 1");
        expect(r.findings[1]!.claims.map((c) => c.text)).toContain("Why the test failed: The answer has a password field.");
        // The raw test-runner text is said in plain words.
        expect(JSON.stringify(r)).not.toMatch(/expect\(received\)/);
    });

    it("never says no problems when the outcome holds one, whatever the builder says", async () => {
        const blind: SectionBuilder<Out> = { ...builder, verdict: () => "no-problems-found", findings: () => [] };
        const done = [job("j1", "COMPLETED", "2026-11-26T09:00:00Z")];
        const r = (await composeAgentReport(ctx(done), { now: NOW }, parts({ sections: { api: blind } })))!;
        expect(r.summary.verdict).toBe("problems-found");
        expect(r.findings.map((f) => f.id)).toEqual(["check:t2"]);
        expect(r.summary.headline).not.toMatch(/No problems/);
    });

    it("says each sentence once in the whole report: a count in the summary is not repeated under results, shared advice is one step", async () => {
        const advice = claim("recommendation", "Fix the server error the listed addresses answer.", [], "rules");
        const repeating: SectionBuilder<Out> = {
            ...builder,
            findings: () => [
                finding({ id: "a", title: "POST /api/orders answers 500", severity: "high", evidence: ["req:t1:1"], recommendation: advice }),
                finding({ id: "b", title: "GET /api/cart answers 500", severity: "high", evidence: ["req:t3:1"], recommendation: { ...advice } }),
            ],
            sections: () => [{ id: "results", kind: "results", title: "Results", claims: [claim("fact", "12 API tests: 10 passed, 2 failed.", ["req:t3:1"]), claim("fact", "GET /api/cart answered 200 as documented.", ["req:t3:1"])] }],
        };
        const r = (await composeAgentReport(ctx(), { now: NOW }, parts({ sections: { api: repeating } })))!;
        const all = [r.summary.headline, ...r.summary.claims, ...r.sections.flatMap((x) => x.claims), ...r.findings.flatMap((f) => [...f.claims, ...(f.recommendation ? [f.recommendation] : [])]), ...r.limitations, ...r.recommendations].map((c) => (typeof c === "string" ? c : c.text).toLowerCase());
        expect(all.filter((t) => t.includes("12 api tests: 10 passed, 2 failed"))).toHaveLength(1);
        expect(r.summary.claims.map((c) => c.text)).toContain("12 API tests: 10 passed, 2 failed.");
        expect(r.sections.find((x) => x.id === "results")!.claims.map((c) => c.text)).toEqual(["GET /api/cart answered 200 as documented."]);
        expect(all.filter((t) => t.includes("fix the server error"))).toEqual(["fix the server error the listed addresses answer (for “get /api/cart answers 500” and “post /api/orders answers 500”)."]);
        expect([...r.recommendations[0]!.evidence].sort()).toEqual(["req:t1:1", "req:t3:1"]);
        expect(r.recommendations[0]!.findingIds).toEqual(["b", "a"]);
    });

    it("keeps each finding's own facts, even when two findings rest on the same words", async () => {
        const same = (id: string, ev: string) => finding({ id, title: `Rule ${id} broken`, severity: "high", affected: ["/basics"], evidence: [ev], claims: [claim("fact", "/basics: 1 element, first html.", [ev])] });
        const twin: SectionBuilder<Out> = { ...builder, findings: () => [same("a", "req:t1:1"), same("b", "req:t3:1")] };
        const r = (await composeAgentReport(ctx(), { now: NOW }, parts({ sections: { api: twin } })))!;
        // The outcome's own findings (f-1, check:t2), which this builder leaves out, join from the floor; this case is about a and b.
        expect(r.findings.filter((f) => f.id === "a" || f.id === "b").map((f) => [f.id, f.claims.map((c) => c.evidence)])).toEqual([
            ["a", [["req:t1:1"]]],
            ["b", [["req:t3:1"]]],
        ]);
    });

    it("says runs that failed the same way in one sentence", async () => {
        const failed = [job("j2", "FAILED", "2026-11-27T10:00:00Z", { error: "Nothing to test was found at this address" }), job("j1", "FAILED", "2026-11-26T09:00:00Z", { error: "Nothing to test was found at this address" })];
        const r = (await composeAgentReport(ctx(failed), { now: NOW }, parts()))!;
        expect(r.limitations.map((l) => l.text)).toEqual(["Runs 1 and 2 failed before they finished; the results cover only what they checked first. They reported: Nothing to test was found at this address.", "Calls that change data were not sent."]);
        expect(r.limitations[0]!.evidence).toEqual(["run:j2", "run:j1"]);
    });

    it("never says an agent that ran has not run, and puts runner text in a builder's sentence into plain words", async () => {
        const odd: SectionBuilder<Out> = {
            ...builder,
            verdict: () => "not-run",
            findings: () => [],
            sections: () => [{ id: "r", kind: "results", title: "R", claims: [claim("observation", "The write is accepted — Error: expect(received).toBe(expected)", ["req:t3:1"])] }],
        };
        const quiet: AgentOutcomeModule<Out> = { ...outcomeModule, outcome: async (c) => ({ jobs: c.runs.map((x) => x.id), tests: [], findings: [] }) };
        const r = (await composeAgentReport(ctx([job("j1", "COMPLETED", "2026-11-26T09:00:00Z")]), { now: NOW }, parts({ sections: { api: odd }, outcomes: { api: quiet } })))!;
        expect(r.summary.verdict).toBe("incomplete");
        expect(r.summary.headline).toBe("The run finished but left nothing to report, so this is not a clean result: see the limitations.");
        expect(r.sections.find((x) => x.id === "r")!.claims[0]!.text).toBe("The write is accepted — the value differs from what was expected");
    });

    it("writes no stock filler of its own", async () => {
        await expect(composeAgentReport(ctx(), { now: NOW, strict: true }, parts())).resolves.toBeDefined();
    });
});
