import { Check, LoaderCircle, Minus, Network, X } from "lucide-react";
import { type Job, type PhaseKey } from "../../../api";
import { Callout, Disclosure, EmptyState, ErrorState, ListSkeleton } from "../../../components/ui";
import { useFetch, useOnFinish } from "../../../lib/hooks";
import { friendlyError, isActive, progressPercent, type Tone } from "../../../lib/labels";
import { routes } from "../../../lib/router";
import { StopRun } from "../../runs/StopDialog";
import { agentInputsHref, type AgentInputs } from "../../requirements/AgentInputs";
import { RelTime } from "../../runs/RunTime";
import type { AgentView } from "../registry";
import { useAgentRuns } from "../workspace";
import { RunAgentLink } from "../Preflight";
import { plural, ResultCard, ResultGroup, ResultList, type ResultRow } from "../Results";
import { RunStatus } from "../RunStatus";
import "../../environments/environments.css";

const ID = "api";

type Contract = "matches" | "differs" | "not-checked";
interface ApiTestRow {
    testId: string;
    testKey: string;
    title: string;
    method: string;
    path: string;
    expectedStatus: string | null;
    contract: Contract;
    contractNote: string | null;
    result: "pass" | "fail" | "not-run";
    evidence: { request: { method: string; path: string; query: Record<string, string> | null; body: string | null }; response: { statuses: number[]; reason: string } } | null;
}
interface ApiFinding {
    id: string;
    stateLabel: string;
    expected: string;
    observed: string;
    reproduced: { same: number; of: number };
}
/** The failed tests of one cause (src/platform/agent-outcomes/api-problems.ts). */
interface ApiProblem {
    id: string;
    kind: "problem" | "review" | "sign-in" | "unclear" | "dismissed";
    title: string;
    calls: string[];
    what: string;
    fix: string;
    severity: string | null;
    testIds: string[];
    findingIds: string[];
}

/** GET /api/projects/:id/workspace/api/outcome (src/platform/agent-outcomes/api.ts). */
interface ApiOutcome {
    runs: number;
    /** One run's report (?run=): which run, numbered as in the Runs list. */
    run?: { jobId: string; number: number; status: string; createdAt: string };
    title: string;
    headline: string;
    summary: { tests: number; passed: number; failed: number; notRun: number };
    tests: ApiTestRow[];
    findings: ApiFinding[];
    problems: ApiProblem[];
    /** What the newest run did not test, and why. */
    notTested?: Array<{ jobId: string; text: string; count?: number; changesData?: boolean }>;
}

const SEVERITY_TONE: Record<string, Tone> = { critical: "danger", high: "danger", medium: "warning", low: "neutral" };

/** A failed test's evidence: what it sent and what came back. */
function Evidence({ e }: { e: NonNullable<ApiTestRow["evidence"]> }) {
    const query = e.request.query && Object.keys(e.request.query).length ? `?${new URLSearchParams(e.request.query).toString()}` : "";
    return (
        <dl className="ws-inputs" data-testid="api-evidence">
            <dt>Request</dt>
            <dd className="mono">
                {e.request.method} {e.request.path}
                {query}
            </dd>
            {e.request.body !== null && (
                <>
                    <dt>Request body</dt>
                    <dd>
                        <pre className="mono" style={{ margin: 0, whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{e.request.body}</pre>
                    </dd>
                </>
            )}
            <dt>Response</dt>
            <dd className="mono tnum">{e.response.statuses.length ? `HTTP ${e.response.statuses.join(", ")}` : "No answer recorded"}</dd>
            <dt>Why it failed</dt>
            <dd style={{ whiteSpace: "pre-wrap" }}>{e.response.reason || "No reason was recorded."}</dd>
        </dl>
    );
}

/** What the test checks, without the endpoint its title starts with ("GET /x: succeeds with a valid request"). */
const what = (t: ApiTestRow) => (t.title.startsWith(`${t.method} ${t.path}: `) ? t.title.slice(t.method.length + t.path.length + 3) : t.title);

/** One failed test of a problem: what it checked, what it sent and what came back. */
function TestDetails({ t }: { t: ApiTestRow }) {
    return (
        <div className="stack-sm">
            <p style={{ margin: 0, overflowWrap: "anywhere" }}>
                <a href={routes.test(t.testId)}>{t.testKey}</a>: {t.title}
                {t.expectedStatus && ` (expected HTTP ${t.expectedStatus})`}
            </p>
            {t.evidence && <Evidence e={t.evidence} />}
            {t.contractNote && <p style={{ margin: 0, overflowWrap: "anywhere" }}>Differs from the API document: {t.contractNote}</p>}
        </div>
    );
}

function rowOf(p: ApiProblem, o: ApiOutcome, projectId: string): ResultRow {
    const tests = o.tests.filter((t) => p.testIds.includes(t.testId));
    const findings = o.findings.filter((f) => p.findingIds.includes(f.id));
    const repeated = findings.find((f) => f.reproduced.of > 0)?.reproduced;
    return {
        id: p.id,
        title: p.title,
        where: p.calls.length > 1 ? plural(p.calls.length, "API call") : p.calls[0],
        badge: p.severity && SEVERITY_TONE[p.severity] ? { tone: SEVERITY_TONE[p.severity]!, label: `${p.severity[0]!.toUpperCase()}${p.severity.slice(1)}` } : p.kind === "sign-in" ? { tone: "warning", label: "Not tested" } : undefined,
        what: (
            <>
                <p style={{ margin: 0 }}>{p.what}</p>
                {p.calls.length > 1 && (
                    <ul className="mono" style={{ margin: "8px 0 0", paddingLeft: 20 }}>
                        {p.calls.map((c) => (
                            <li key={c}>{c}</li>
                        ))}
                    </ul>
                )}
                {tests.length > 1 && p.kind !== "sign-in" && <p style={{ margin: "8px 0 0" }}>{tests.length} checks failed this way.</p>}
                {repeated && <p style={{ margin: "8px 0 0" }}>Tried again: failed the same way {repeated.same} of {repeated.of} times.</p>}
            </>
        ),
        fix:
            p.kind === "sign-in" ? (
                <>
                    Check the test account in <a href={routes.projectSettings(projectId, "signin")}>Settings → Sign-in</a>, or save a new API token in <a href={agentInputsHref(projectId)}>What the agents need</a>, then run the agent again.
                </>
            ) : p.kind === "dismissed" ? undefined : (
                p.fix
            ),
        details: (
            <>
                {findings.map((f) => (
                    <dl key={f.id} className="ws-inputs" data-testid="api-finding">
                        <dt>Expected</dt>
                        <dd>{f.expected}</dd>
                        <dt>What happened</dt>
                        <dd>{f.observed}</dd>
                        <dt>State</dt>
                        <dd>{f.stateLabel}</dd>
                    </dl>
                ))}
                {tests.map((t) => (
                    <TestDetails key={t.testId} t={t} />
                ))}
            </>
        ),
    };
}

/** The passed checks, by the address they called. */
function Passed({ tests }: { tests: ApiTestRow[] }) {
    return (
        <ul className="stack-sm" style={{ listStyle: "none", margin: 0, padding: 0 }}>
            {[...new Set(tests.map((t) => t.path))].map((path) => (
                <li key={path}>
                    <span className="mono" style={{ overflowWrap: "anywhere" }}>{path}</span>
                    <ul className="t-meta" style={{ margin: 0, paddingLeft: 20 }}>
                        {tests
                            .filter((t) => t.path === path)
                            .map((t) => (
                                <li key={t.testId}>
                                    {t.method} {what(t)}
                                    {t.contract === "matches" && "; the answer matches the API document"}
                                </li>
                            ))}
                    </ul>
                </li>
            ))}
        </ul>
    );
}

/** The problems, then what passed and what was not tested, of every run or of one. */
function Body({ projectId, run, active }: { projectId: string; run?: string; active: boolean }) {
    const res = useFetch<ApiOutcome>(`/projects/${projectId}/workspace/${ID}/outcome${run ? `?run=${run}` : ""}`, () => (active ? 3000 : null));
    useOnFinish(active, () => void res.reload());
    if (!res.data && !res.error) return <ListSkeleton rows={4} />;
    if (!res.data) return <ErrorState error={friendlyError(res.error?.message)} onRetry={() => void res.reload()} />;
    const o = res.data;
    if (!o.runs)
        return (
            <div className="card">
                <EmptyState icon={Network} title="No API tests yet" actions={<RunAgentLink projectId={projectId} href={routes.newProject({ project: projectId, agent: ID })} testId="outcome-run-blocked">Run the agent</RunAgentLink>}>
                    Each run tests the API from its OpenAPI document and the calls found earlier, and lists what does not work.
                </EmptyState>
            </div>
        );
    const rows = (kind: ApiProblem["kind"]) => o.problems.filter((p) => p.kind === kind).map((p) => rowOf(p, o, projectId));
    const unclear = rows("unclear");
    const signIn = rows("sign-in");
    const dismissed = rows("dismissed");
    const passed = o.tests.filter((t) => t.result === "pass");
    const ran = o.tests.filter((t) => t.result !== "not-run");
    // While it runs, what has no result yet is still to come, not left out.
    const notRun = active ? [] : o.tests.filter((t) => t.result === "not-run");
    const skipped = o.notTested ?? [];
    const untested = notRun.length + skipped.reduce((sum, x) => sum + (x.count ?? 1), 0);
    return (
        <div className="stack" data-testid="api-outcome">
            <ResultCard
                id="api-result"
                title={active && o.title === "Nothing to fix" ? "Nothing to fix so far" : o.title}
                summaryTestId="api-headline"
                summary={ran.length ? `Checked ${plural(new Set(ran.map((t) => `${t.method} ${t.path}`)).size, "API call")}: ${passed.length} of ${plural(ran.length, "check")} passed.` : `No API test was made in ${run ? "this run" : "its runs"}.`}
            >
                {signIn.length > 0 && <ResultList rows={signIn} testId="api-sign-in" />}
                <ResultGroup title="To fix" rows={rows("problem")} testId="api-problems" rowTestId="api-problem" />
                <ResultGroup title="To check" note="These failed, but it is not sure yet that the application is wrong." rows={rows("review")} testId="api-review" rowTestId="api-problem" />
            </ResultCard>
            {(unclear.length > 0 || dismissed.length > 0 || passed.length > 0 || untested > 0) && (
                <section className="card card-pad stack-sm" aria-label="Everything else">
                    {unclear.length > 0 && (
                        <div data-testid="api-unclear">
                            <Disclosure label={`No clear answer (${unclear.length})`}>
                                <p className="t-meta" style={{ margin: "0 0 12px" }}>These checks failed in a way that may be the check’s own data or set-up, so they are not counted as problems.</p>
                                <ResultList rows={unclear} testId="api-problem" />
                            </Disclosure>
                        </div>
                    )}
                    {dismissed.length > 0 && (
                        <div data-testid="api-dismissed">
                            <Disclosure label={`Marked not a bug (${dismissed.length})`}>
                                <ResultList rows={dismissed} testId="api-problem" />
                            </Disclosure>
                        </div>
                    )}
                    {passed.length > 0 && (
                        <div data-testid="api-passed">
                            <Disclosure label={`What passed (${passed.length})`}>
                                <Passed tests={passed} />
                            </Disclosure>
                        </div>
                    )}
                    {untested > 0 && (
                        <div data-testid="api-not-tested">
                            <Disclosure label={`Not tested (${untested})`}>
                                <ul className="stack-sm" style={{ margin: 0, paddingLeft: 20 }}>
                                    {skipped.map((x) => (
                                        <li key={x.text} style={{ overflowWrap: "anywhere" }}>
                                            {x.text}
                                            {x.changesData && (
                                                <span>
                                                    {" "}
                                                    <a href={agentInputsHref(projectId)}>Change this setting</a>. Turn it on only for a test environment.
                                                </span>
                                            )}
                                        </li>
                                    ))}
                                    {notRun.map((t) => (
                                        <li key={t.testId} style={{ overflowWrap: "anywhere" }}>
                                            {t.method} {t.path}: {what(t)} (did not run)
                                        </li>
                                    ))}
                                </ul>
                            </Disclosure>
                        </div>
                    )}
                </section>
            )}
        </div>
    );
}

/** The API run's own steps; the exploration's other stages (pages, journeys, test ideas) are not part of it. */
const STEPS: Array<{ phase: PhaseKey; title: string; detail: (c: Job["counters"]) => string | undefined }> = [
    { phase: "discovery", title: "Finding the app's API calls", detail: (c) => (c.apisDiscovered ? `${plural(c.apisDiscovered, "API endpoint")} found` : undefined) },
    { phase: "generation", title: "Writing the API tests", detail: (c) => (c.testsGenerated ? plural(c.testsGenerated, "API test") : undefined) },
    { phase: "validation", title: "Running the API tests", detail: (c) => (c.testsGenerated && c.testsValidated ? `${c.testsValidated} of ${c.testsGenerated} passed` : undefined) },
];

/** A going API run: its API steps only, one bar, and Stop (no page list, browser view or test ideas). */
function ApiProgress({ job, onChanged }: { job: Job; onChanged: () => void }) {
    const pct = progressPercent(job);
    return (
        <section className="card card-pad stack" data-testid="api-progress">
            <h2 className="t-section">Testing the API</h2>
            <div className="bar" role="progressbar" aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100} aria-label="API run progress">
                <span style={{ width: `${pct}%` }} />
            </div>
            <ol className="steps">
                {STEPS.map((s) => {
                    const state = job.progress[s.phase];
                    const detail = state === "skipped" ? undefined : s.detail(job.counters);
                    return (
                        <li key={s.phase} className={`step ${state}`}>
                            <span className="mark" aria-hidden>
                                {state === "done" ? <Check size={14} /> : state === "running" ? <LoaderCircle size={14} className="spin" /> : state === "failed" ? <X size={14} /> : state === "skipped" ? <Minus size={14} /> : null}
                            </span>
                            <span className="what">
                                <span className="name">{s.title}</span>
                                {detail && <span className="t-meta" style={{ display: "block" }}>{detail}</span>}
                                <span className="sr-only">{state}</span>
                            </span>
                        </li>
                    );
                })}
            </ol>
            <div>
                <StopRun job={job} onRequested={onChanged} />
            </div>
        </section>
    );
}

function Outcome({ projectId }: { projectId: string }) {
    const runs = useAgentRuns(projectId, ID);
    const job = runs.data?.[0];
    const active = isActive(job?.status);
    return (
        <div className="stack">
            {job && active && <ApiProgress job={job} onChanged={() => void runs.reload()} />}
            <Body projectId={projectId} active={active} />
        </div>
    );
}

/** One run: what it tested and found, numbered as in the Runs list. */
function Run({ projectId, jobId }: { projectId: string; jobId: string }) {
    const runs = useAgentRuns(projectId, ID);
    const list = runs.data ?? [];
    const at = list.findIndex((j) => j.jobId === jobId);
    const job = list[at];
    if (runs.loading) return <ListSkeleton rows={4} />;
    if (!job) return <ErrorState error={friendlyError(runs.error?.message ?? "This run is not one of this agent's runs.")} onRetry={() => void runs.reload()} />;
    return (
        <div className="stack" data-testid="agent-run">
            <div className="row" style={{ gap: 10, flexWrap: "wrap" }}>
                <h3 className="t-card">Run {list.length - at}</h3>
                <RunStatus job={job} />
                <span className="t-meta">
                    Started <RelTime iso={job.createdAt} />
                </span>
                <span className="spacer" />
                <a href={routes.projectAgent(projectId, ID, "runs")}>All runs</a>
            </div>
            {isActive(job.status) && <ApiProgress job={job} onChanged={() => void runs.reload()} />}
            <Body projectId={projectId} run={jobId} active={isActive(job.status)} />
        </div>
    );
}

/** What it uses: the OpenAPI document (it cannot run without it), the API access, data-changing calls, and the address it explores. */
function Setup({ projectId }: { projectId: string }) {
    const inputs = useFetch<AgentInputs>(`/projects/${projectId}/agent-inputs`);
    if (inputs.loading) return <ListSkeleton rows={3} />;
    const d = inputs.data;
    if (!d) return <ErrorState error={friendlyError(inputs.error?.message)} onRetry={() => void inputs.reload()} />;
    const missing = d.missing.filter((m) => m.agent === ID);
    const here = agentInputsHref(projectId);
    return (
        <section className="card card-pad stack-sm" data-testid="agent-setup">
            {missing.length > 0 && (
                <Callout tone="warning" title="Needs input">
                    {missing.map((m) => m.text).join(" ")}
                </Callout>
            )}
            <p className="t-secondary">It notes the API calls the application makes while exploring, tests each safe one, and checks every answer against the OpenAPI document.</p>
            <dl className="ws-inputs">
                <dt>OpenAPI document</dt>
                <dd>{d.openApiUrl || "None yet: it cannot run without it"} · <a href={here}>Requirements</a></dd>
                <dt>API access</dt>
                <dd>{d.apiAccess.hasToken ? "An API token is saved" : d.apiAccess.oauth2 ? "OAuth2 client credentials are saved" : "None: it calls the API without a token"} · <a href={here}>Requirements</a></dd>
                <dt>Calls that change data</dt>
                <dd>{d.allowMutatingApiTests ? "Tested" : "Left out"} · <a href={here}>Requirements</a></dd>
                <dt>Application address</dt>
                <dd>{d.application?.url || "None yet"} · <a href={routes.projectSettings(projectId, "general")}>Settings → General</a></dd>
            </dl>
        </section>
    );
}

export const view: AgentView = { Outcome, Run, Setup };
