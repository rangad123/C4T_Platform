import type { CSSProperties, ReactNode } from "react";
import { Accessibility, type LucideIcon } from "lucide-react";
import { IMPACT_WORDS, ruleWords, toFixLine } from "../../../../../src/engine/a11y/words.js";
import { Callout, Disclosure, EmptyState, ErrorState, ListSkeleton } from "../../../components/ui";
import { isActive, type Tone } from "../../../lib/labels";
import { useFetch, useOnFinish } from "../../../lib/hooks";
import { routes } from "../../../lib/router";
import type { AgentInputs } from "../../requirements/AgentInputs";
import { RelTime } from "../../runs/RunTime";
import type { AgentView } from "../registry";
import { RunAgentLink } from "../Preflight";
import { plural, ResultCard, ResultList, type ResultRow } from "../Results";
import { RunProgress, RunStatus } from "../RunStatus";
import { useAgentRuns } from "../workspace";

const ID = "accessibility";

/** GET /api/projects/:id/workspace/accessibility/outcome (src/platform/agent-outcomes/accessibility.ts). */
type Severity = "critical" | "serious" | "moderate" | "minor";
interface Issue {
    rule: string;
    severity: Severity;
    help: string;
    elements: number;
    where: string;
}
interface Page {
    path: string;
    state: "issues" | "clean" | "not-checked" | "dismissed";
    issues: Issue[];
    /** What axe could not decide by itself: for a person to check, never an issue. */
    review: Issue[];
    moreRules: number;
    note: string | null;
    run: number;
    jobId: string;
}
interface Outcome {
    runs: number;
    pages: Page[];
    rules: Array<{ rule: string; severity: Severity; help: string; pages: number; elements: number; belowLevel?: true }>;
    counts: { issues: number; clean: number; notChecked: number; dismissed: number; needsCheck: number };
    /** The explored pages no audit looked at; absent when there are none. */
    notAudited?: string[];
}

const LIST: CSSProperties = { listStyle: "none", margin: 0, padding: 0 };
const WRAP: CSSProperties = { minWidth: 0, overflowWrap: "anywhere" };

/**
 * The frame both check agents' outcomes share (this file and ux.tsx): the agent's outcome, or one run's part of it (`jobId`), polled while
 * that run goes, with its progress (below the outcome once the run ended); a project not run yet offers Run. `children` draws the outcome
 * itself, `active` while the run goes.
 */
export function OutcomeFrame<T extends { runs: number }>(props: { projectId: string; agentId: string; jobId?: string; icon: LucideIcon; what: string; children: (o: T, active: boolean) => ReactNode }) {
    const { projectId, agentId, jobId } = props;
    const runs = useAgentRuns(projectId, agentId);
    const at = jobId ? (runs.data ?? []).findIndex((j) => j.jobId === jobId) : 0;
    const job = at >= 0 ? runs.data?.[at] : undefined;
    const active = isActive(job?.status);
    const outcome = useFetch<T>(`/projects/${projectId}/workspace/${agentId}/outcome${jobId ? `?run=${encodeURIComponent(jobId)}` : ""}`, () => (active ? 3000 : null));
    useOnFinish(active, () => void outcome.reload());
    if (!outcome.data && !outcome.error) return <ListSkeleton rows={4} />;
    const progress = job && <RunProgress job={job} onChanged={() => void runs.reload()} />;
    return (
        <div className="stack" data-testid={`${agentId}-outcome`}>
            {jobId && job && (
                <div className="row">
                    <h3 className="t-card" style={{ margin: 0 }}>
                        Run {runs.data!.length - at}
                    </h3>
                    <RunStatus job={job} />
                    <span className="t-meta">
                        Started <RelTime iso={job.createdAt} />
                    </span>
                    <span className="spacer" />
                    <a href={routes.projectAgent(projectId, agentId, "runs")}>All runs</a>
                </div>
            )}
            {active && progress}
            {!outcome.data ? (
                <ErrorState error={{ title: "The outcome could not be loaded", body: outcome.error?.message ?? "" }} onRetry={() => void outcome.reload()} />
            ) : outcome.data.runs === 0 ? (
                <div className="card">
                    <EmptyState
                        icon={props.icon}
                        title="Not run yet"
                        actions={
                            <RunAgentLink projectId={projectId} href={routes.newProject({ project: projectId, agent: agentId })} testId="outcome-run-blocked">
                                Run the agent
                            </RunAgentLink>
                        }
                    >
                        {props.what}
                    </EmptyState>
                </div>
            ) : (
                props.children(outcome.data, active)
            )}
            {!active && progress}
        </div>
    );
}

/** The run a page's result is from: a link, except on that run's own page. */
export function RunLink({ projectId, agentId, page, inRun }: { projectId: string; agentId: string; page: { run: number; jobId: string }; inRun: boolean }) {
    if (inRun) return null;
    return (
        <a className="t-meta" href={routes.projectAgentRun(projectId, agentId, page.jobId)}>
            Run {page.run}
        </a>
    );
}

/** This agent's inputs, and where each is kept (GET /projects/:id/agent-inputs). */
export function InputsFrame({ projectId, children }: { projectId: string; children: (d: AgentInputs) => ReactNode }) {
    const inputs = useFetch<AgentInputs>(`/projects/${projectId}/agent-inputs`);
    if (inputs.loading) return <ListSkeleton rows={3} />;
    if (!inputs.data) return <ErrorState error={{ title: "What this agent uses could not be loaded", body: inputs.error?.message ?? "" }} onRetry={() => void inputs.reload()} />;
    return (
        <section className="card card-pad stack-sm" data-testid="agent-setup">
            {children(inputs.data)}
        </section>
    );
}

const SEVERITY: Record<Severity, { label: string; tone: Tone }> = {
    critical: { label: "Critical", tone: "danger" },
    serious: { label: "Serious", tone: "warning" },
    moderate: { label: "Moderate", tone: "neutral" },
    minor: { label: "Minor", tone: "neutral" },
};
const ORDER = Object.keys(SEVERITY);

/** One rule's result on one page. */
type Hit = { page: Page; issue: Issue };
/** A page's run as a link, or nothing on that run's own page. */
type RunOf = (p: Page) => ReactNode;
const pagesLine = (paths: string[], max = 10) => paths.slice(0, max).join(", ") + (paths.length > max ? ` and ${paths.length - max} more` : "");

/** The same elements on several pages (a header, a footer) are one place, named with its pages. */
function placesOf(hits: Hit[]): Array<{ issue: Issue; paths: string[] }> {
    const places = new Map<string, { issue: Issue; paths: string[] }>();
    for (const { page, issue } of hits) {
        const key = `${issue.elements} ${issue.where}`;
        places.set(key, { issue, paths: [...(places.get(key)?.paths ?? []), page.path] });
    }
    return [...places.values()];
}

/** What an engineer needs to find it: every place, the rule, the WCAG criterion, the impact and the runs it is from. */
function Technical({ hits, severity, runOf }: { hits: Hit[]; severity: Severity; runOf: RunOf }) {
    const { rule, help } = hits[0]!.issue;
    const { wcag } = ruleWords(rule, help, severity);
    const places = placesOf(hits);
    const runs = [...new Map(hits.map((h) => [h.page.jobId, h.page])).values()].filter((p) => runOf(p));
    return (
        <dl className="ws-inputs">
            <dt>Where</dt>
            <dd>
                <ul className="stack-sm" style={LIST}>
                    {places.map(({ issue, paths }) => (
                        <li key={paths[0]} style={WRAP}>
                            <span className="mono">{pagesLine(paths)}</span>: {plural(issue.elements, "element")}
                            {paths.length > 1 ? " on each" : ""}, <span className="mono">{issue.where}</span>
                        </li>
                    ))}
                </ul>
                {places.some((p) => /\bat \d+ px: /.test(p.issue.where)) && <span className="t-meta">“at 390 px” marks an element that has this problem only on a phone-size screen.</span>}
            </dd>
            <dt>Rule</dt>
            <dd style={WRAP}>
                <span className="mono">{rule}</span>: {help}
            </dd>
            {wcag && (
                <>
                    <dt>WCAG</dt>
                    <dd>{wcag}</dd>
                </>
            )}
            <dt>Impact</dt>
            <dd>
                {SEVERITY[severity].label}: it {IMPACT_WORDS[severity]}
            </dd>
            {runs.length > 0 && (
                <>
                    <dt>Found in</dt>
                    <dd className="row" style={{ gap: 8 }}>
                        {runs.map((p) => (
                            <span key={p.jobId}>{runOf(p)}</span>
                        ))}
                    </dd>
                </>
            )}
        </dl>
    );
}

/** One problem, however many pages it is on; `unsure`: the check could not decide, so a person looks. */
function rowOf(hits: Hit[], severity: Severity, runOf: RunOf, unsure = false): ResultRow {
    const { rule, help } = hits[0]!.issue;
    const words = ruleWords(rule, help, severity);
    const paths = hits.map((h) => h.page.path);
    const shared = paths.length > 1 && placesOf(hits).length === 1 ? `It is in the same place on ${paths.length} pages, so it is probably one shared part, such as the header: fix it once.` : null;
    return {
        id: rule,
        title: unsure ? `Possible: ${words.title.replace(/^[A-Z](?![A-Z])/, (c) => c.toLowerCase())}` : words.title,
        where: paths.length === 1 ? paths[0] : `${plural(paths.length, "page")}: ${pagesLine(paths, 3)}`,
        badge: unsure ? undefined : SEVERITY[severity],
        what: unsure ? words.unsure : words.what,
        fix: unsure ? undefined : [words.fix, shared].filter(Boolean).join(" ") || undefined,
        details: <Technical hits={hits} severity={severity} runOf={runOf} />,
    };
}

/** What a person has to look at, one row per rule, worst first. */
function unsureRows(pages: Page[], runOf: RunOf): ResultRow[] {
    const rules = new Map<string, Hit[]>();
    for (const page of pages) for (const issue of page.review) rules.set(issue.rule, [...(rules.get(issue.rule) ?? []), { page, issue }]);
    return [...rules.values()].sort((a, b) => ORDER.indexOf(a[0]!.issue.severity) - ORDER.indexOf(b[0]!.issue.severity)).map((hits) => rowOf(hits, hits[0]!.issue.severity, runOf, true));
}

/** Folded, with its count in the label; nothing when it is empty. */
function Fold({ label, count, note, testId, children }: { label: string; count: number; note?: string; testId: string; children: ReactNode }) {
    if (!count) return null;
    return (
        <div data-testid={testId}>
            <Disclosure label={`${label} (${count})`}>
                <div className="stack-sm">
                    {note && (
                        <p className="t-meta" style={{ margin: 0 }}>
                            {note}
                        </p>
                    )}
                    {children}
                </div>
            </Disclosure>
        </div>
    );
}

function PageList({ pages, runOf }: { pages: Page[]; runOf: RunOf }) {
    return (
        <ul className="stack-sm" style={LIST}>
            {pages.map((p) => (
                <li key={p.path} style={WRAP}>
                    <span className="mono">{p.path}</span> {p.note && <span className="t-secondary">{p.note} </span>}
                    {runOf(p)}
                </li>
            ))}
        </ul>
    );
}

/** Sent a visitor to sign in, and the run had no sign-in details to use (a11y/specs.ts notReachedReason). */
const wantsSignIn = (p: Page) => /needs a sign-in/.test(p.note ?? "") && !/The run signed in/.test(p.note ?? "");

/** What made the result incomplete, in one line, and what to do about it. */
function NotChecked({ pages, projectId }: { pages: Page[]; projectId: string }) {
    if (!pages.length) return null;
    const signIn = pages.filter(wantsSignIn).length;
    const who = signIn < pages.length ? `${signIn} of them ${signIn === 1 ? "needs" : "need"}` : signIn === 1 ? "It needs" : "They need";
    return (
        <div data-testid="a11y-incomplete">
            <Callout tone="warning" title={`${plural(pages.length, "page")} ${pages.length === 1 ? "was" : "were"} not checked`}>
                {signIn > 0 ? (
                    <>
                        {who} a sign-in. Add it in <a href={routes.projectSettings(projectId, "signin")}>Settings → Sign-in</a>, then run the agent again.
                    </>
                ) : (
                    "The reason is below, under “Pages not checked”."
                )}
            </Callout>
        </div>
    );
}

/** From little to much (Results.tsx): what to fix, one row per problem; then, folded, what a person has to look at and what is fine. */
function Report({ o, projectId, inRun, active }: { o: Outcome; projectId: string; inRun: boolean; active: boolean }) {
    const runOf: RunOf = (p) => (inRun ? null : <RunLink projectId={projectId} agentId={ID} page={p} inRun={false} />);
    const broken = o.pages.filter((p) => p.state === "issues");
    const rows = (below: boolean) => o.rules.filter((r) => Boolean(r.belowLevel) === below).map((r) => rowOf(broken.flatMap((page) => page.issues.filter((i) => i.rule === r.rule).map((issue) => ({ page, issue }))), r.severity, runOf));
    const [fix, consider, unsure] = [rows(false), rows(true), unsureRows(o.pages, runOf)];
    const notChecked = o.pages.filter((p) => p.state === "not-checked");
    const clean = o.pages.filter((p) => p.state === "clean");
    const dismissed = o.pages.filter((p) => p.state === "dismissed");
    const checked = o.pages.length - notChecked.length;
    const unnamed = broken.reduce((n, p) => n + p.moreRules, 0);
    const others = o.notAudited ?? [];
    const found = o.pages.length + others.length;
    return (
        <>
            {!active && <NotChecked pages={notChecked} projectId={projectId} />}
            <ResultCard
                id="a11y-result"
                testId="a11y-result"
                summaryTestId="a11y-checked"
                title={checked ? `${toFixLine(o)}${active ? " so far" : ""}` : active ? "No page checked yet" : "No page was checked"}
                summary={checked ? `Checked: ${found > checked ? `${checked} of the ${found} pages found` : plural(checked, "page")}.` : active ? "The results show here as each page is checked." : "So this says nothing about the application yet."}
            >
                {fix.length > 0 && <ResultList rows={fix} testId="a11y-problem" />}
                {unnamed > 0 && (
                    <p className="t-secondary" style={{ margin: 0 }} data-testid="a11y-unnamed">
                        An older run counted {plural(unnamed, "more problem")} on these pages without naming {unnamed === 1 ? "it" : "them"}. Run the agent again to see {unnamed === 1 ? "it" : "them"}.
                    </p>
                )}
                <Fold label="Smaller things to consider" count={consider.length} note="They make a page a little harder to use for some people. No page fails because of them." testId="a11y-consider">
                    <ResultList rows={consider} testId="a11y-smaller" />
                </Fold>
                <Fold label="For a person to look at" count={unsure.length} note="The automatic check could not decide these. They may be fine, so they are not counted as things to fix." testId="a11y-review">
                    <ResultList rows={unsure} testId="a11y-unsure" />
                </Fold>
            </ResultCard>
            <section className="card card-pad stack-sm" data-testid="a11y-pages" aria-label="Pages">
                <Fold label="Pages not checked" count={notChecked.length} testId="a11y-not-checked">
                    <PageList pages={notChecked} runOf={runOf} />
                </Fold>
                <Fold label="Pages with no problems" count={clean.length} testId="a11y-clean">
                    <PageList pages={clean} runOf={runOf} />
                </Fold>
                <Fold label="Pages marked not a bug" count={dismissed.length} note="A person looked at what was found on these pages and said it is not a bug. It is not counted above." testId="a11y-dismissed">
                    <ResultList
                        rows={dismissed.map((p) => ({
                            id: p.path,
                            title: p.path,
                            where: p.issues.map((i) => ruleWords(i.rule, i.help, i.severity).title).join(", "),
                            what: p.note,
                            details: p.issues.map((issue) => <Technical key={issue.rule} hits={[{ page: p, issue }]} severity={issue.severity} runOf={runOf} />),
                        }))}
                    />
                </Fold>
                <Fold label="Other pages found, not checked" count={others.length} note="A run checks a choice of key pages, not every page. A more thorough level in this agent’s settings checks more." testId="a11y-other-pages">
                    <p className="mono" style={{ margin: 0, ...WRAP }}>
                        {pagesLine(others, 100)}
                    </p>
                </Fold>
                <div data-testid="a11y-scope">
                    <Disclosure label="How the pages were checked">
                        <p className="t-secondary" style={{ margin: 0 }}>
                            Each page is checked against the WCAG 2.1 rules, levels A and AA (with axe-core), and walked through with the Tab key to find places where keyboard users get stuck or cannot see where they are. A page behind a sign-in is checked signed in when the run can sign in; otherwise it is listed as not checked, never judged by the sign-in page it led to. The rules are fixed, not an AI’s opinion. They cover only part of accessibility: ask a person to try the main tasks with a keyboard and a screen reader.
                        </p>
                    </Disclosure>
                </div>
            </section>
        </>
    );
}

const WHAT = "It checks the key pages of the application against the accessibility rules, and lists the issues on each page.";

function Outcome({ projectId }: { projectId: string }) {
    return (
        <OutcomeFrame<Outcome> projectId={projectId} agentId={ID} icon={Accessibility} what={WHAT}>
            {(o, active) => <Report o={o} projectId={projectId} inRun={false} active={active} />}
        </OutcomeFrame>
    );
}

/** One run: what it checked, the same way (a stopped run's part too). */
function Run({ projectId, jobId }: { projectId: string; jobId: string }) {
    return (
        <OutcomeFrame<Outcome> projectId={projectId} agentId={ID} jobId={jobId} icon={Accessibility} what={WHAT}>
            {(o, active) => <Report o={o} projectId={projectId} inRun active={active} />}
        </OutcomeFrame>
    );
}

function Setup({ projectId }: { projectId: string }) {
    return (
        <InputsFrame projectId={projectId}>
            {(d) => (
                <>
                    <p className="t-secondary" style={{ margin: 0 }}>
                        It explores the application to find its key pages, then checks each one against the accessibility rules. Nothing is clicked or submitted; only Tab and Shift+Tab are pressed.
                    </p>
                    <dl className="ws-inputs">
                        <dt>Application address</dt>
                        <dd>
                            {d.application?.url || "None yet"} · <a href={routes.projectSettings(projectId, "general")}>Settings → General</a>
                        </dd>
                        <dt>AI model</dt>
                        <dd>
                            To explore and find the pages; the checks themselves are rules · <a href={routes.aiKeys}>Settings → AI keys</a>
                        </dd>
                        <dt>Pages checked</dt>
                        <dd>The key pages the exploration found: a page behind a sign-in is checked signed in when the run can sign in, else it is listed as not checked</dd>
                    </dl>
                </>
            )}
        </InputsFrame>
    );
}

/** The Accessibility Testing Agent's screens (SPEC §3); its Runs tab is the default list. */
export const view: AgentView = { Outcome, Run, Setup };
