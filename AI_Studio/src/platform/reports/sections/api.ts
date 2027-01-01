/**
 * API Testing report sections: how each endpoint behaved, what kind of check each test was (normal use, authentication, input validation,
 * boundary input, unknown ids, workflows), where the answers differ from the API document, and server errors. Findings: the verified API
 * findings first, then the failed tests that no verified finding covers (failed checks, not verified), one per problem as on the page.
 */
import { problemsOf, type ApiProblem } from "../../agent-outcomes/api-problems.js";
import { inWords, type ApiFinding, type ApiOutcome, type ApiTestRow } from "../../agent-outcomes/api.js";
import { claim, SEV_RANK, type Claim, type ReportFinding, type ReportSection, type Severity } from "../agent-report.js";
import { plainFailure } from "../../issues/content.js";
import { SIGNED_IN_401_REASON } from "../../../engine/evidence/failure-facts.js";
import { SEVERITIES } from "../../../engine/validation/severity.js";
import type { EvidenceIndex } from "../evidence.js";
import type { AgentSectionBuilder } from "./index.js";
import { cited, clip, counted, endpointIn, firstLine, ids, listed } from "./util.js";

/** The check kinds the API agent writes (api/test-specs.ts and workflows.ts tags), in reading order, with plain names. */
const KINDS: Array<[tag: string, label: string]> = [
    ["happy-path", "Normal use"],
    ["auth", "Authentication (no credentials)"],
    ["validation", "Input validation"],
    ["boundary", "Boundary input"],
    ["not-found", "Unknown ids"],
    ["injection", "Injection input"],
    ["workflow", "Workflows (several calls)"],
];
const kindOf = (t: ApiTestRow) => KINDS.find(([tag]) => t.checks?.includes(tag))?.[1] ?? (t.checks?.includes("documented") ? "Documented answers" : "Other");
const endpoint = (t: ApiTestRow) => `${t.method} ${t.path}`;
const testRef = (ev: EvidenceIndex, t: ApiTestRow) => ev.test({ testId: t.testId, jobId: t.jobId, label: `${t.testKey} ${clip(t.title, 120)}` });
const answered = (t: ApiTestRow) => (t.answered.length ? `HTTP ${t.answered.join(", ")}` : "no answer was recorded");
const responseRef = (ev: EvidenceIndex, t: ApiTestRow) => (t.answered.length ? ev.response({ testId: t.testId, jobId: t.jobId, n: 0, line: `${endpoint(t)} answered ${answered(t)}` }) : undefined);
const requestRef = (ev: EvidenceIndex, t: ApiTestRow) => (t.evidence ? ev.request({ testId: t.testId, jobId: t.jobId, n: 0, line: `${t.evidence.request.method} ${t.evidence.request.path}` }) : undefined);
/** A failed test the run judged a problem of the application: not one that could not be validated, nor one to review (decision 48). */
const problem = (t: ApiTestRow) => t.result === "fail" && !t.couldNotValidate && !t.toReview && !t.dismissed;
/** How to repeat a failed test: every call it sends (a multi-call check fails only after all of them), else the one judged. */
const sent = (e: NonNullable<ApiTestRow["evidence"]>): string[] =>
    e.calls?.length ? e.calls.map((c) => `${c[0]!.toUpperCase()}${c.slice(1)}`) : [`Send ${e.request.method} ${e.request.path}${e.request.query ? `?${new URLSearchParams(e.request.query)}` : ""}${e.request.body ? " with the body below" : ""}.`];
/** The fact half of the signed-in-401 reason (engine/evidence/failure-facts.ts); the rest is advice. */
const SIGNED_IN_401_FACT = SIGNED_IN_401_REASON.slice(0, SIGNED_IN_401_REASON.indexOf(". ") + 1);

function endpoints(o: ApiOutcome, ev: EvidenceIndex): ReportSection {
    const by = new Map<string, ApiTestRow[]>();
    for (const t of o.tests) by.set(endpoint(t), [...(by.get(endpoint(t)) ?? []), t]);
    const failing = [...by].filter(([, ts]) => ts.some((t) => t.result === "fail"));
    const claims: Claim[] = [
        ...cited("fact", `${counted(o.tests.length, "test")} ran against ${counted(by.size, "endpoint")}; ${failing.length ? `${failing.length} failed at least one test: ${listed(failing.map(([e]) => e))}` : "none failed a test"}.`, ids(o.tests.slice(0, 30).map((t) => testRef(ev, t)))),
    ];
    return {
        id: "api-endpoints",
        kind: "results",
        title: "Endpoint behaviour",
        claims,
        table: {
            columns: [
                { key: "endpoint", label: "Endpoint" },
                { key: "tests", label: "Tests", align: "right" },
                { key: "failed", label: "Failed", align: "right" },
                { key: "answered", label: "Answered" },
                { key: "contract", label: "Matches the document" },
            ],
            rows: [...by].map(([e, ts]) => {
                const failed = ts.filter((t) => t.result === "fail").length;
                const statuses = [...new Set(ts.flatMap((t) => t.answered))].sort((a, b) => a - b);
                const checked = ts.filter((t) => t.contract !== "not-checked");
                return {
                    cells: { endpoint: e, tests: ts.length, failed, answered: statuses.length ? statuses.join(", ") : "none recorded", contract: checked.length ? (checked.some((t) => t.contract === "differs") ? "No" : "Yes") : "Not checked" },
                    evidence: ids(ts.map((t) => testRef(ev, t))),
                    tone: failed ? ("bad" as const) : ts.every((t) => t.result === "not-run") ? ("mute" as const) : ("ok" as const),
                };
            }),
        },
    };
}

function checkKinds(o: ApiOutcome, ev: EvidenceIndex): ReportSection {
    const groups = KINDS.map(([, label]) => label).concat("Documented answers", "Other").map((label) => [label, o.tests.filter((t) => kindOf(t) === label)] as const).filter(([, ts]) => ts.length);
    // Only the tests that ran say anything, and only a problem of the application (not a test's own set-up) is a request let through.
    const auth = o.tests.filter((t) => t.checks?.includes("auth") && t.result !== "not-run");
    const authFailed = auth.filter(problem);
    const eps = (ts: ApiTestRow[]) => [...new Set(ts.map(endpoint))];
    const judged = eps(auth.filter((t) => t.result === "pass" || problem(t)));
    const claims: Claim[] = auth.length
        ? cited(
              "fact",
              authFailed.length
                  ? `${counted(eps(authFailed).length, "endpoint")} of ${eps(auth).length} did not refuse a request without credentials as expected: ${listed(eps(authFailed))}.`
                  : judged.length === eps(auth).length
                    ? `All ${counted(judged.length, "endpoint")} tested without credentials refused the request.`
                    : `${judged.length} of ${counted(eps(auth).length, "endpoint")} tested without credentials refused the request; the others could not be judged.`,
              ids(auth.map((t) => testRef(ev, t)), authFailed.map((t) => responseRef(ev, t))),
          )
        : [];
    return {
        id: "api-check-kinds",
        kind: "coverage",
        title: "What was checked",
        claims,
        table: {
            columns: [{ key: "kind", label: "Kind of check" }, { key: "tests", label: "Tests", align: "right" }, { key: "passed", label: "Passed", align: "right" }, { key: "failed", label: "Failed", align: "right" }, { key: "notRun", label: "Not run", align: "right" }],
            rows: groups.map(([label, ts]) => ({
                cells: { kind: label, tests: ts.length, passed: ts.filter((t) => t.result === "pass").length, failed: ts.filter((t) => t.result === "fail").length, notRun: ts.filter((t) => t.result === "not-run").length },
                tone: ts.some((t) => t.result === "fail") ? ("bad" as const) : undefined,
            })),
        },
    };
}

function contract(o: ApiOutcome, ev: EvidenceIndex): ReportSection | null {
    const checked = o.tests.filter((t) => t.contract !== "not-checked");
    const differs = o.tests.filter((t) => t.contract === "differs");
    if (!checked.length) return null;
    return {
        id: "api-contract",
        kind: "findings",
        title: "Answers that differ from the API document",
        claims: cited(
            "fact",
            differs.length ? `${counted(differs.length, "answer")} of ${counted(checked.length, "answer")} compared with the API document differ from it.` : `All ${counted(checked.length, "answer")} compared with the API document match it.`,
            ids(checked.map((t) => testRef(ev, t))),
        ),
        table: differs.length
            ? { columns: [{ key: "endpoint", label: "Endpoint" }, { key: "test", label: "Test" }, { key: "note", label: "What differs" }], rows: differs.map((t) => ({ cells: { endpoint: endpoint(t), test: t.testKey, note: t.contractNote ?? "" }, evidence: ids(testRef(ev, t), responseRef(ev, t)), tone: "bad" as const })) }
            : undefined,
    };
}

/** Failed tests whose finding is not an application defect, or not verified yet: listed apart, never counted as problems. */
function toReview(o: ApiOutcome, ev: EvidenceIndex): ReportSection | null {
    const list = o.tests.filter((t) => t.toReview);
    if (!list.length) return null;
    const one = list.length === 1;
    return {
        id: "api-to-review",
        kind: "findings",
        title: "To review",
        claims: cited(
            "fact",
            `${counted(list.length, "failed test")} ${one ? "is" : "are"} not counted as ${one ? "a problem" : "problems"}: verification has not shown ${one ? "it" : "them"} to be a defect of the application. Check ${one ? "it" : "each"} against the API document and the requirement.`,
            ids(list.map((t) => testRef(ev, t))),
        ),
        table: {
            columns: [{ key: "endpoint", label: "Endpoint" }, { key: "test", label: "Test" }, { key: "result", label: "Expected and answered" }, { key: "why", label: "Why it is to review" }],
            rows: list.map((t) => {
                const got = t.evidence?.response.statuses.at(-1);
                return {
                    cells: { endpoint: endpoint(t), test: t.testKey, result: `Expected ${t.expectedStatus ? `HTTP ${t.expectedStatus}` : "a documented answer"}, ${got !== undefined ? `answered HTTP ${got}` : t.answered.length ? `answered ${answered(t)}` : answered(t)}`, why: t.toReview! },
                    evidence: ids(testRef(ev, t), responseRef(ev, t)),
                    tone: "warn" as const,
                };
            }),
        },
    };
}

function serverErrors(o: ApiOutcome, ev: EvidenceIndex): ReportSection | null {
    const hit = o.tests.filter((t) => t.answered.some((s) => s >= 500));
    if (!hit.length) return null;
    const eps = [...new Set(hit.map(endpoint))];
    return {
        id: "api-server-errors",
        kind: "analysis",
        title: "Server errors",
        claims: [
            ...cited("fact", `${counted(eps.length, "endpoint")} answered with a server error (HTTP 5xx) at least once: ${listed(eps)}.`, ids(hit.map((t) => responseRef(ev, t)))),
            claim("hypothesis", "A server error means the request reached code that failed instead of answering; the server's own log for these calls says why.", ids(hit.map((t) => responseRef(ev, t))), "rules", "HTTP 5xx answers"),
        ],
    };
}

function workflows(o: ApiOutcome, ev: EvidenceIndex): ReportSection | null {
    const wf = o.tests.filter((t) => t.checks?.includes("workflow"));
    if (!wf.length) return null;
    const failed = wf.filter(problem);
    const passed = wf.filter((t) => t.result === "pass").length;
    return {
        id: "api-workflows",
        kind: "results",
        title: "Workflows",
        claims: cited(
            "fact",
            failed.length ? `${counted(failed.length, "workflow")} of ${wf.length} broke: ${listed(failed.map((t) => t.title))}.` : passed === wf.length ? `All ${counted(wf.length, "workflow")} completed.` : `${passed} of ${counted(wf.length, "workflow")} completed; the others did not run or could not be judged.`,
            ids(wf.map((t) => testRef(ev, t))),
        ),
        table: { columns: [{ key: "title", label: "Workflow" }, { key: "result", label: "Result" }], rows: wf.map((t) => ({ cells: { title: t.title, result: t.result === "pass" ? "Passed" : t.result === "fail" ? "Failed" : "Not run" }, evidence: ids(testRef(ev, t)), tone: t.result === "fail" ? ("bad" as const) : undefined })) },
    };
}

function verified(f: ApiFinding, o: ApiOutcome, ev: EvidenceIndex): ReportFinding {
    const t = o.tests.find((x) => x.testId === f.testId);
    const fr = ev.finding({ id: f.id, testId: f.testId, firstJobId: f.firstJobId ?? null, lastJobId: f.lastJobId ?? null }, `Finding: ${clip(f.title, 120)}`);
    const refs = ids(fr, t && testRef(ev, t), t && requestRef(ev, t), t && responseRef(ev, t));
    const sev = (SEVERITIES as readonly string[]).includes(f.severity ?? "") ? (f.severity as Severity) : null;
    return {
        id: f.id,
        title: f.title,
        severity: sev,
        severityBasis: sev ? "the stored finding's severity" : null,
        impact: null,
        confidence: null,
        confidenceBasis: `${f.stateLabel}: ${f.reproduced.same} of ${f.reproduced.of} attempts failed the same way`,
        verified: true,
        stateLabel: f.stateLabel,
        // Not the first call of a multi-call test: that is often only its set-up.
        affected: [f.endpoint ?? endpointIn(f.title)].filter((x): x is string => Boolean(x)),
        claims: [...cited("fact", `Expected: ${f.expected}`, refs), ...cited("observation", `Observed: ${f.observed}`, refs)],
        recommendation: claim("recommendation", `Make ${f.endpoint ?? endpointIn(f.title) ?? "the endpoint"} answer as expected: ${clip(f.expected, 200)}`, ids(fr)),
        reproduction: f.reproduced,
        steps: t?.evidence ? [...sent(t.evidence), `Expect ${t.expectedStatus ? `HTTP ${t.expectedStatus}` : "the documented answer"}.`] : [],
        evidence: refs,
        testId: f.testId,
        findingId: f.id,
        fields: { expected: [f.expected], actual: [f.observed] },
    };
}

/** Verified findings of one cause as the page's one problem: the most serious one leads, and each keeps its own facts, evidence and test. */
function oneProblem(p: ApiProblem, o: ApiOutcome, ev: EvidenceIndex): ReportFinding {
    const all = p.findingIds.map((id) => verified(o.findings.find((f) => f.id === id)!, o, ev)).sort((a, b) => (a.severity ? SEV_RANK[a.severity] : 4) - (b.severity ? SEV_RANK[b.severity] : 4));
    const evidence = [...new Set(all.flatMap((f) => f.evidence))];
    const key = (f: ReportFinding) => o.tests.find((t) => t.testId === f.testId)!.testKey;
    return {
        ...all[0]!,
        title: p.title,
        affected: p.calls,
        confidenceBasis: all.map((f) => `${key(f)}: ${f.reproduction!.same} of ${f.reproduction!.of} attempts failed the same way`).join("; "),
        // Each test was repeated on its own: the line above gives each count.
        reproduction: null,
        claims: all.flatMap((f) => f.claims),
        recommendation: claim("recommendation", p.fix, evidence),
        evidence,
        testIds: all.map((f) => f.testId!),
    };
}

function failedCheck(t: ApiTestRow, ev: EvidenceIndex): ReportFinding {
    const refs = ids(testRef(ev, t), requestRef(ev, t), responseRef(ev, t));
    // The status this test was judged on: the last answer it got (agent-outcomes/api.ts ownAnswers), not every status of its endpoint.
    const got = t.evidence?.response.statuses.at(-1);
    // The runner's own matcher text and repair notes stay in the test's evidence; the report says the failure in words.
    const said = plainFailure(t.contractNote ?? (t.evidence?.response.reason ?? "").split(/\s*\(automatic repair failed/)[0]!, t.expectedStatus ? "status" : undefined);
    // A status-class check compares hundreds digits ("expected 2, got 4"): say the class and the status that came back.
    const plain = got !== undefined && /^\dxx$/.test(t.expectedStatus ?? "") ? said.plain.replace(/\bexpected (\d), got (\d)$/i, (m, _w, g: string) => (String(got).charAt(0) === g ? `expected HTTP ${t.expectedStatus}, got ${got}` : m)) : said.plain;
    // The advice after the signed-in-401 reason is the same for every such test: the limitations say it once (signedIn401 below).
    const why = inWords(firstLine(plain.startsWith(SIGNED_IN_401_FACT) ? SIGNED_IN_401_FACT : plain, 300));
    return {
        id: `check:${t.testId}`,
        title: `${endpoint(t)}: ${t.title.startsWith(`${endpoint(t)}: `) ? t.title.slice(endpoint(t).length + 2) : t.title}`,
        severity: null,
        severityBasis: null,
        impact: null,
        confidence: null,
        confidenceBasis: `${t.testKey} failed; not verified by replay`,
        verified: false,
        stateLabel: null,
        affected: [endpoint(t)],
        claims: [
            // Named by its test: two failed checks of the same endpoint and status are still two sentences of their own.
            ...cited("fact", `${t.testKey} expected ${t.expectedStatus ? `HTTP ${t.expectedStatus}` : "a documented answer"} from ${endpoint(t)}; ${got !== undefined ? `it answered HTTP ${got}` : t.answered.length ? `the endpoint answered ${answered(t)} in this run` : "no answer was recorded for this run"}.`, refs),
            ...(why ? cited("observation", `Why ${t.testKey} failed: ${why}`, refs) : []),
        ],
        recommendation: null,
        reproduction: null,
        steps: t.evidence ? sent(t.evidence) : [],
        evidence: refs,
        testId: t.testId,
        fields: { expected: [t.expectedStatus ? `HTTP ${t.expectedStatus}` : "A documented answer"], actual: [got !== undefined ? `HTTP ${got}` : answered(t)] },
    };
}

export const apiSections: AgentSectionBuilder<ApiOutcome> = {
    objective: () => "Call the application's API endpoints as its API document or recorded calls describe them, and check each answers with the expected status and shape: normal use, requests without credentials, invalid and boundary input, unknown ids and multi-call workflows.",
    sections: (o, ev) => [endpoints(o, ev), checkKinds(o, ev), contract(o, ev), toReview(o, ev), workflows(o, ev), serverErrors(o, ev)].filter((s): s is ReportSection => s !== null),
    findings: (o, ev) => {
        const covered = new Set(o.findings.map((f) => f.testId));
        const problems = problemsOf(o.tests, o.findings).filter((p) => p.kind === "problem");
        const failed = problems.flatMap((p) => {
            const same = o.tests.filter((t) => p.testIds.includes(t.testId) && !covered.has(t.testId)).map((t) => failedCheck(t, ev));
            // A problem with a verified finding is that finding.
            if (!same.length || p.findingIds.length) return [];
            const all = (of: (f: ReportFinding) => string[]) => [...new Set(same.flatMap(of))];
            return [{ ...same[0]!, title: p.title, affected: p.calls, confidenceBasis: same.map((f) => f.confidenceBasis).join("; "), claims: same.flatMap((f) => f.claims), evidence: all((f) => f.evidence) }];
        });
        const shared = problems.filter((p) => p.findingIds.length > 1);
        const single = o.findings.filter((f) => !shared.some((p) => p.findingIds.includes(f.id)));
        return [...shared.map((p) => oneProblem(p, o, ev)), ...single.map((f) => verified(f, o, ev)), ...failed];
    },
    limitations: (o, ev) => {
        const out: Claim[] = [];
        for (const n of o.notTested ?? []) out.push(...cited("fact", n.text, ids(ev.run(n.jobId, "The run that left these calls untested"))));
        for (const t of o.tests.filter((x) => x.dismissed)) out.push(...cited("fact", `${endpoint(t)}: ${t.dismissed}`, ids(testRef(ev, t)), "person"));
        const notRun = o.tests.filter((t) => t.result === "not-run");
        const notRunEps = [...new Set(notRun.map(endpoint))];
        if (notRun.length) out.push(...cited("fact", `${counted(notRun.length, "test")} did not run, so ${listed(notRunEps)} ${notRunEps.length === 1 ? "is" : "are"} not judged.`, ids(notRun.map((t) => testRef(ev, t)))));
        const unchecked = o.tests.filter((t) => t.contract === "not-checked" && t.result !== "not-run");
        if (unchecked.length) out.push(...cited("fact", `${counted(unchecked.length, "test")} checked the status only, not the answer's shape against the API document.`, ids(unchecked.map((t) => testRef(ev, t)))));
        const silent = o.tests.filter((t) => t.result !== "not-run" && !t.answered.length);
        if (silent.length) out.push(...cited("fact", `No answer status was recorded for ${counted(silent.length, "test")}, so what came back is not shown for them.`, ids(silent.map((t) => testRef(ev, t)))));
        // A call that alone refuses the signed-in account is a problem (signIn "refused"), not one of these.
        const signedIn401 = o.tests.filter((t) => t.result === "fail" && (t.signIn ? t.signIn !== "refused" : (t.evidence?.response.reason ?? "").startsWith(SIGNED_IN_401_FACT)));
        // A test that failed for a reason of its own is not a problem of the application: said here, never counted (bench-practice-4).
        const own = o.tests.filter((t) => t.result === "fail" && t.couldNotValidate && !signedIn401.includes(t));
        if (own.length) out.push(...cited("fact", `${counted(own.length, "test")} could not be validated: ${own.length === 1 ? "it" : "each"} failed because of its own data or set-up, not an answer the application got wrong, so ${listed(own.map((t) => `${t.testKey} (${endpoint(t)})`))} ${own.length === 1 ? "is" : "are"} not judged.`, ids(own.map((t) => testRef(ev, t)))));
        if (signedIn401.length) {
            const one = signedIn401.length === 1;
            const who = listed(signedIn401.map((t) => t.testKey));
            // The page's own words for why the sign-in did not hold, and its next step; an older run kept no reason.
            const why = [...new Set(signedIn401.flatMap((t) => t.signInWhy ?? []))];
            const fix = problemsOf(o.tests, o.findings).find((p) => p.kind === "sign-in")?.fix ?? "";
            const text = why.length
                ? `${who} ${one ? "was" : "were"} answered as not signed in, so ${one ? "it says" : "they say"} nothing about the application. ${why.join(" ")} ${fix}`.trim()
                : `${who} got 401 (not signed in) although ${one ? "it was" : "each was"} sent with the project's sign-in, so ${one ? "it says" : "they say"} nothing about the application. ${SIGNED_IN_401_REASON.slice(SIGNED_IN_401_FACT.length).trim()}`;
            out.push(...cited("fact", text, ids(signedIn401.map((t) => responseRef(ev, t) ?? testRef(ev, t)))));
        }
        if (o.tests.length && !o.tests.some((t) => t.checks?.includes("auth"))) out.push(claim("recommendation", "No test checked that endpoints refuse requests without credentials; mark the endpoints that need sign-in in the API document so the agent tests them.", [], "rules"));
        return out;
    },
    verdict: (o) => (!o.runs ? "not-run" : o.findings.length || o.tests.some(problem) ? "problems-found" : !o.tests.length || o.tests.some((t) => t.result === "not-run" || (t.result === "fail" && !t.dismissed)) ? "incomplete" : "no-problems-found"),
};
