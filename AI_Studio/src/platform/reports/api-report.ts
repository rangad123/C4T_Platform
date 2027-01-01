/**
 * The API Testing Agent's full test list for its report (reports/agent-report-html.ts puts it in the appendix): one compact row per API
 * test of one run or of all its runs (agent-outcomes/api.ts), with what it expected, what came back and a link to the report's finding.
 * Every text that came from the tested application, the AI or a person is HTML-escaped.
 */
import type { ApiOutcome, ApiTestRow } from "../agent-outcomes/api.js";
import type { AgentReport } from "./agent-report.js";
import { esc } from "./writing.js";

const RESULT = { pass: "PASS", fail: "FAIL", "not-run": "Not run" } as const;
const CONTRACT = { matches: "Matches", differs: "Differs", "not-checked": "Not checked" } as const;

/** What a test checks, without the endpoint its title starts with (as the run page shows it). */
const what = (t: ApiTestRow) => (t.title.startsWith(`${t.method} ${t.path}: `) ? t.title.slice(t.method.length + t.path.length + 3) : t.title);
export const answeredText = (statuses: number[]) => (statuses.length ? `HTTP ${statuses.join(", ")}` : "No answer recorded");

/**
 * The API tests in full, as trusted HTML for the agent report's appendix (agent-report-html.ts): one row per test (endpoint, check,
 * expected, answered, the API document, result) and, given the report `r`, a link to the key finding that states the failure. The
 * appendix repeats no sentence the findings already say: a failure with a finding links to it; a failure without one keeps its reason
 * in its row; a difference from the API document is the report's own "Answers that differ" table when `r` is given. Each request body a
 * failed test sent is listed once, with the tests that sent it. Every value is escaped here.
 */
export function apiDetailHtml(o: ApiOutcome, r?: Pick<AgentReport, "findings">): string {
    // Finding anchors are the key findings' numbers (agent-report-html.ts `f-<n>`).
    const no = (pick: (f: AgentReport["findings"][number]) => boolean) => {
        const i = r?.findings.findIndex(pick) ?? -1;
        return i < 0 ? undefined : i + 1;
    };
    const findingOf = (t: ApiTestRow) => {
        const verified = o.findings.find((f) => f.testId === t.testId);
        // The failures of one cause are one key finding (sections/api.ts), named by the first of its tests.
        const same = o.problems?.find((p) => p.testIds.includes(t.testId))?.testIds ?? [];
        return no((f) => f.testId === t.testId) ?? no((f) => !!f.testId && same.includes(f.testId)) ?? (verified ? no((f) => f.findingId === verified.id || f.id === verified.id) : undefined);
    };
    const linked = new Set<number>();
    const rows = o.tests
        .map((t) => {
            const n = findingOf(t);
            if (n) linked.add(n);
            const sent = t.evidence ? `${t.evidence.request.method} ${t.evidence.request.path}${t.evidence.request.query && Object.keys(t.evidence.request.query).length ? `?${new URLSearchParams(t.evidence.request.query).toString()}` : ""}` : "";
            const notes = [
                sent && sent !== `${t.method} ${t.path}` ? `Sent ${sent}` : "",
                t.contractNote && !(r && t.contract === "differs") ? t.contractNote : "",
                t.evidence && !n ? `Why it failed: ${t.evidence.response.reason || "no reason was recorded."}` : "",
            ].filter(Boolean);
            return `<tr><td class="mono">${esc(t.testKey)}</td><td class="mono">${esc(t.method)} ${esc(t.path)}</td><td>${esc(what(t))}${notes.map((x) => `<br><span class="mute pre">${esc(x)}</span>`).join("")}</td><td>${t.expectedStatus ? `HTTP ${esc(t.expectedStatus)}` : "Any answer"}</td><td>${esc(answeredText(t.evidence?.response.statuses ?? t.answered))}</td><td>${esc(CONTRACT[t.contract])}</td><td class="res res-${t.result}">${RESULT[t.result]}</td>${r ? `<td>${n ? `<a href="#f-${n}">Finding ${n}</a>` : "—"}</td>` : ""}</tr>`;
        })
        .join("\n");
    // A request body is long and often shared (the same sign-up body): said once, with every failed test that sent it.
    const bodies = new Map<string, string[]>();
    for (const t of o.tests) if (t.evidence && t.evidence.request.body !== null) bodies.set(String(t.evidence.request.body), [...(bodies.get(String(t.evidence.request.body)) ?? []), t.testKey]);
    const bodyList = [...bodies].map(([b, keys]) => `<li><span class="mono">${keys.map(esc).join(", ")}</span><pre class="mono">${esc(b)}</pre></li>`).join("");
    // A verified finding is a key finding of the report; without the report, it is named here with its state.
    const unlinked = o.findings.filter((f) => !r || !no((x) => x.findingId === f.id || x.id === f.id || x.testId === f.testId || !!x.testIds?.includes(f.testId)));
    const findings = unlinked.map((f) => `<li>${esc(f.title)} <span class="mute">${esc(f.stateLabel)}${f.severity ? `, ${esc(f.severity)} severity` : ""}${f.reproduced.of ? `, failed the same way ${f.reproduced.same} of ${f.reproduced.of} times` : ""}</span><br><span class="mute">Expected: ${esc(f.expected)}</span><br><span class="mute">What happened: ${esc(f.observed)}</span></li>`).join("");
    return `<p><strong>${esc(o.headline)}</strong></p>
${o.tests.length ? `<div class="tw"><table><thead><tr><th>Test</th><th>Endpoint</th><th>Check</th><th>Expected</th><th>Answered</th><th>API document</th><th>Result</th>${r ? "<th>Finding</th>" : ""}</tr></thead><tbody>\n${rows}\n</tbody></table></div>` : `<p>No API test was made in ${o.run ? "this run" : "its runs"}.</p>`}
${bodyList ? `<p class="h4">Request bodies the failed tests sent</p><ul>${bodyList}</ul>` : ""}
${findings ? `<p class="h4">Verified findings</p><ul>${findings}</ul>` : !o.findings.length ? `<p class="mute">No verified finding: a failing API test becomes one once repeating it confirms the problem.</p>` : ""}
`;
}
