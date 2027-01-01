import { Gauge } from "lucide-react";
import type { Job } from "../../../api";
import { Callout, Disclosure, EmptyState, ErrorState, ListSkeleton } from "../../../components/ui";
import { useFetch, useOnFinish } from "../../../lib/hooks";
import { friendlyError, isActive, SEVERITY } from "../../../lib/labels";
import { routes } from "../../../lib/router";
import type { AgentInputs } from "../../requirements/AgentInputs";
import { RelTime } from "../../runs/RunTime";
import { formatValue, METRIC_LABEL, type Measured } from "../../performance/performance";
import type { AgentView } from "../registry";
import { plural, ResultCard, ResultList, type ResultRow } from "../Results";
import { useAgentRuns } from "../workspace";
import { RunAgentLink } from "../Preflight";
import { RunProgress, RunStatus } from "../RunStatus";
import "../../environments/environments.css";

const ID = "performance";

type Verdict = "within" | "over" | "not-measured";
type Endpoint = { testId: string; endpoint: string; verdict: Verdict; metrics: Measured[] };
type Page = { testId: string; path: string; signedIn: boolean; account?: string; verdict: Verdict; metrics: Measured[] };
/** One kind of problem and where it is, worst first (src/platform/agent-outcomes/performance-problems.ts). */
interface Problem {
    kind: string;
    title: string;
    what: string;
    fix: string;
    severity: "high" | "medium" | "low";
    places: Array<{ testId: string; name: string; sample: Measured | null; note: string | null }>;
}
/** What was not timed for one reason; `fix` is null when it was left out on purpose. */
interface Gap {
    cause: string;
    why: string;
    fix: string | null;
    items: Array<{ testId: string; kind: "page" | "call" | "load"; name: string; reason: string }>;
}
/** GET /api/projects/:id/workspace/performance/outcome (src/platform/agent-outcomes/performance.ts). */
export interface PerformanceOutcome {
    runs: number;
    pages: Page[];
    calls: Endpoint[];
    load: Endpoint[];
    problems: Problem[];
    notMeasured: Gap[];
}

/** The timings shown per page, in the order a visitor feels them. */
const PAGE_COLUMNS = ["ttfb", "fcp", "lcp", "load", "cls"];
const CALL_COLUMNS = ["p50", "p95"];
const LOAD_COLUMNS = ["load_users", "load_requests", "load_p95", "load_error_rate"];
const valueOf = (x: { metrics: Measured[] }, metric: string) => x.metrics.find((m) => m.metric === metric)?.value;
const measured = <T extends { verdict: Verdict }>(xs: T[]) => xs.filter((x) => x.verdict !== "not-measured");
const join = (parts: string[]) => (parts.length < 2 ? parts.join("") : `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)}`);
const users = (load: Endpoint[]) => Math.max(0, ...load.map((l) => valueOf(l, "load_users") ?? 0));
/** "within 0.3 seconds": rounded up, so every one of them is. */
const within = (values: number[]) => {
    const s = Math.ceil(Math.max(...values) / 100) / 10;
    return `within ${s} ${s === 1 ? "second" : "seconds"}`;
};

/** How fast what has no problem is, in one sentence; null when nothing was timed without one. */
export function restLine(o: PerformanceOutcome): string | null {
    const ok = <T extends { verdict: Verdict; metrics: Measured[] }>(xs: T[], metrics: string[]) => xs.filter((x) => x.verdict === "within").flatMap((x) => metrics.map((m) => valueOf(x, m)).find((v) => v !== undefined) ?? []);
    const pages = ok(o.pages, ["lcp", "load"]);
    const calls = ok(o.calls, ["p95", "max", "p50"]);
    const load = o.load.filter((l) => l.verdict === "within");
    const parts = [
        pages.length && `${plural(pages.length, "page")} ${pages.length === 1 ? "shows its" : "show their"} main content ${within(pages)}`,
        calls.length && `${plural(calls.length, "API call")} usually ${calls.length === 1 ? "answers" : "answer"} ${within(calls)}`,
        load.length && `${plural(load.length, "API call")} ${load.length === 1 ? "stays" : "stay"} fast with ${users(load)} people at once`,
    ].filter((x): x is string => Boolean(x));
    return parts.length ? `${o.problems.length ? "The rest is fine: " : ""}${join(parts)}.` : null;
}

const NAMES_SHOWN = 3;
function rowOf(p: Problem): ResultRow {
    const names = p.places.map((x) => x.name);
    const calls = ["call", "call-error", "load"].includes(p.kind);
    return {
        id: p.kind,
        title: p.title,
        where: `${plural(names.length, calls ? "API call" : "page")}${names.length > NAMES_SHOWN ? "" : `: ${names.join(", ")}`}`,
        badge: SEVERITY[p.severity],
        what: p.what,
        fix: p.fix,
        details: (
            <>
                <ul style={{ margin: 0, paddingLeft: 20 }} aria-label="What was measured">
                    {p.places.map((x) => (
                        <li key={`${x.testId}`} style={{ overflowWrap: "anywhere", whiteSpace: "pre-line" }}>
                            <span className="mono">{x.name}</span>: {x.sample ? `${METRIC_LABEL[x.sample.metric] ?? x.sample.metric} ${formatValue(x.sample, x.sample.budget)} (target: ${formatValue({ ...x.sample, value: x.sample.budget! }, x.sample.value)} or less)` : (x.note ?? "No details were kept.")}
                        </li>
                    ))}
                </ul>
                {!calls && <p className="t-meta" style={{ margin: 0 }}>The middle of three fresh loads.</p>}
            </>
        ),
    };
}

/** What was not timed and what to do about it, one line per cause. What was left out on purpose is only in the fold. */
function NotTimed({ gaps, of }: { gaps: Gap[]; of: number }) {
    const shown = gaps.filter((g) => g.fix);
    if (!shown.length) return null;
    const WORD = { page: "page", call: "API call", load: "load check" } as const;
    const what = (g: Gap) => join((["page", "call", "load"] as const).flatMap((k) => (g.items.some((i) => i.kind === k) ? [plural(g.items.filter((i) => i.kind === k).length, WORD[k])] : [])));
    return (
        <div data-testid="performance-gaps">
            <Callout tone="warning" title={`${shown.reduce((n, g) => n + g.items.length, 0)} of ${of} checks gave no timing`}>
                {shown.map((g) => (
                    <span key={g.cause} style={{ display: "block" }}>
                        {what(g)}: {g.why}. {g.fix}
                    </span>
                ))}
            </Callout>
        </div>
    );
}

function Timings({ label, note, first, columns, rows, testId }: { label: string; note: string; first: string; columns: string[]; rows: Array<{ id: string; name: string; metrics: Measured[] }>; testId: string }) {
    if (!rows.length) return null;
    return (
        <Disclosure label={`${label} (${rows.length})`}>
            <div className="stack-sm">
                <p className="t-meta" style={{ margin: 0 }}>{note}</p>
                {/* Wider than a phone: focusable, so the keyboard can scroll it. */}
                <div className="data-table-wrap" role="region" aria-label={label} tabIndex={0}>
                    <table className="data-table" data-testid={testId} style={{ minWidth: 200 + columns.length * 110 }}>
                        <thead>
                            <tr>
                                <th scope="col">{first}</th>
                                {columns.map((c) => (
                                    <th key={c} scope="col">{METRIC_LABEL[c]}</th>
                                ))}
                            </tr>
                        </thead>
                        <tbody>
                            {rows.map((r) => (
                                <tr key={r.id}>
                                    <td className="mono">{r.name}</td>
                                    {columns.map((c) => {
                                        const m = r.metrics.find((x) => x.metric === c);
                                        return <td key={c} className="tnum nowrap">{m ? formatValue(m) : "–"}</td>;
                                    })}
                                </tr>
                            ))}
                        </tbody>
                    </table>
                </div>
            </div>
        </Disclosure>
    );
}

/** What to fix, how fast the rest is, and every number folded: of every run (the newest of each page or call), or of one. */
function Body({ projectId, run, job }: { projectId: string; run?: string; job?: Job }) {
    const active = isActive(job?.status);
    const o = useFetch<PerformanceOutcome>(`/projects/${projectId}/workspace/${ID}/outcome${run ? `?run=${run}` : ""}`, () => (active ? 3000 : null));
    useOnFinish(active, () => void o.reload());
    if (!o.data && !o.error) return <ListSkeleton rows={4} />;
    if (!o.data) return <ErrorState error={friendlyError(o.error?.message)} onRetry={() => void o.reload()} />;
    const { pages, calls, load, problems, notMeasured } = o.data;
    if (!o.data.runs)
        return (
            <div className="card">
                <EmptyState icon={Gauge} title="No pages timed yet" actions={<RunAgentLink projectId={projectId} href={routes.newProject({ project: projectId, agent: ID })} testId="outcome-run-blocked">Run the agent</RunAgentLink>}>
                    Each run loads the key pages it finds three times from scratch and says which ones keep visitors waiting.
                </EmptyState>
            </div>
        );
    const timed = { pages: measured(pages), calls: measured(calls), load: measured(load) };
    const any = timed.pages.length + timed.calls.length + timed.load.length > 0;
    const gaps = notMeasured.flatMap((g) => g.items);
    const partial = job?.status === "FAILED" || notMeasured.some((g) => g.fix);
    const atOnce = users(timed.load);
    const title = problems.length ? `${plural(problems.length, "thing")} to fix` : any ? (partial || active ? "Nothing to fix in what was timed" : "Nothing to fix") : active ? "Nothing timed yet" : "Nothing was timed";
    const checked = join([timed.pages.length && plural(timed.pages.length, "page"), timed.calls.length && plural(timed.calls.length, "API call"), timed.load.length && `${plural(timed.load.length, "API call")} with ${atOnce} people at once`].filter((x): x is string => Boolean(x)));
    const rest = restLine(o.data);
    return (
        <div className="stack" data-testid="performance-outcome">
            {!active && <NotTimed gaps={notMeasured} of={pages.length + calls.length + load.length} />}
            <ResultCard
                id="performance-result"
                title={title}
                summaryTestId="performance-timed"
                summary={any && `Timed: ${checked}, from the computer that ran the agent. Visitors on a slower phone or connection wait longer.`}
            >
                {problems.length > 0 && <ResultList rows={problems.map(rowOf)} testId="performance-problem" />}
                {rest && <p style={{ margin: 0 }} data-testid="performance-rest">{rest}</p>}
            </ResultCard>
            <section className="card card-pad stack-sm">
                <Timings testId="performance-pages" label="Page speeds" first="Page" columns={PAGE_COLUMNS} note="Slowest first. Each page was loaded three times from scratch; this is the middle one." rows={timed.pages.map((p) => ({ id: p.testId, name: `${p.path}${p.signedIn ? ` (signed in${p.account ? ` as ${p.account}` : ""})` : ""}`, metrics: p.metrics }))} />
                <Timings testId="performance-calls" label="API speeds" first="Call" columns={CALL_COLUMNS} note="Each call was sent several times, one after the other." rows={timed.calls.map((c) => ({ id: c.testId, name: c.endpoint, metrics: c.metrics }))} />
                <Timings testId="performance-load" label={`With ${atOnce} users at once`} first="Call" columns={LOAD_COLUMNS} note="A small check of calls that only read data: it does not say how many users the application can take." rows={timed.load.map((l) => ({ id: l.testId, name: l.endpoint, metrics: l.metrics }))} />
                {gaps.length > 0 && !active && (
                    <Disclosure label={`Not measured (${gaps.length})`}>
                        <ul className="stack-sm" style={{ margin: 0, paddingLeft: 20 }} data-testid="performance-not-measured">
                            {gaps.map((g) => (
                                <li key={g.testId} style={{ overflowWrap: "anywhere" }}>
                                    <span className="mono">{g.name}</span>{g.kind === "load" && " with several users at once"}: {g.reason}
                                </li>
                            ))}
                        </ul>
                    </Disclosure>
                )}
                <Disclosure label="How it was checked">
                    <ul className="t-secondary" style={{ margin: 0, paddingLeft: 20 }}>
                        <li>Pages open in a fresh desktop browser with nothing stored from an earlier visit.</li>
                        <li>Only API calls that read data are timed. Live event streams are left out: they never finish answering, so they have no speed to time.</li>
                        {!load.length && <li>No load check ran. Tick Include a load check when you run the agent. It never runs on a production environment.</li>}
                    </ul>
                </Disclosure>
            </section>
        </div>
    );
}

function Outcome({ projectId }: { projectId: string }) {
    const runs = useAgentRuns(projectId, ID);
    const job = runs.data?.[0];
    const active = isActive(job?.status);
    const progress = job && <RunProgress job={job} onChanged={() => void runs.reload()} />;
    return (
        <div className="stack">
            {active && progress}
            <Body projectId={projectId} job={job} />
            {/* What a finished run did is of less interest than what it found. */}
            {!active && progress}
        </div>
    );
}

/** One run: what it timed, numbered as in the Runs list. */
function Run({ projectId, jobId }: { projectId: string; jobId: string }) {
    const runs = useAgentRuns(projectId, ID);
    const list = runs.data ?? [];
    const at = list.findIndex((j) => j.jobId === jobId);
    const job = list[at];
    if (runs.loading) return <ListSkeleton rows={4} />;
    if (!job) return <ErrorState error={friendlyError(runs.error?.message ?? "This run is not one of this agent's runs.")} onRetry={() => void runs.reload()} />;
    const active = isActive(job.status);
    const progress = <RunProgress job={job} onChanged={() => void runs.reload()} />;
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
            {active && progress}
            <Body projectId={projectId} run={jobId} job={job} />
            {!active && progress}
        </div>
    );
}

/** What it uses: the address it explores, the sign-in for pages behind one, and when a load check runs. */
function Setup({ projectId }: { projectId: string }) {
    const inputs = useFetch<AgentInputs>(`/projects/${projectId}/agent-inputs`);
    if (inputs.loading) return <ListSkeleton rows={3} />;
    const d = inputs.data;
    if (!d) return <ErrorState error={friendlyError(inputs.error?.message)} onRetry={() => void inputs.reload()} />;
    return (
        <section className="card card-pad stack-sm" data-testid="agent-setup">
            <p className="t-secondary">It times the key pages the exploration finds. Timings depend on the environment, so use a steady test environment.</p>
            <dl className="ws-inputs">
                <dt>Application address</dt>
                <dd>{d.application?.url || "None yet"} · <a href={routes.projectSettings(projectId, "general")}>Settings → General</a></dd>
                <dt>Sign in</dt>
                <dd>{d.signIn.username ? `As ${d.signIn.username}: pages behind the sign-in are timed signed in` : "None: it times the pages a visitor sees"} · <a href={routes.projectSettings(projectId, "signin")}>Settings → Sign-in</a></dd>
                <dt>Load check</dt>
                <dd>When you tick Include a load check for a run: up to ten users at once on up to three safe calls, never on a production environment</dd>
            </dl>
        </section>
    );
}

export const view: AgentView = { Outcome, Run, Setup };
