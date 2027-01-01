import { HeartPulse } from "lucide-react";
import type { ReactNode } from "react";
import { artifactUrl } from "../../../api";
import { Badge, Disclosure } from "../../../components/ui";
import type { Tone } from "../../../lib/labels";
import { isActive } from "../../../lib/labels";
import { routes } from "../../../lib/router";
import { aiReadyOf, useMyAi } from "../../aiconfig/aiconfig";
import type { AgentView } from "../registry";
import { plural, ResultCard, ResultGroup, type ResultRow } from "../Results";
import { runStatusOf, useAgentRuns } from "../workspace";
import { InputsFrame, OutcomeFrame, RunLink } from "./accessibility";

const ID = "ux";

/** GET /api/projects/:id/workspace/ux/outcome (src/platform/agent-outcomes/ux.ts). */
type Severity = "critical" | "high" | "medium" | "low";
interface Problem {
    severity: Severity | null;
    text: string;
}
interface Visual {
    state: "looks-right" | "please-look" | "could-not-run" | "not-checked" | "dismissed";
    notes: Problem[];
    note: string | null;
    screenshot: string | null;
    run: number;
    jobId: string;
}
interface Page {
    path: string;
    state: "problems" | "healthy" | "not-checked" | "dismissed";
    checks: Array<{ summary: string; problems: Problem[] }>;
    note: string | null;
    run: number;
    jobId: string;
    visual: Visual | null;
}
/** One thing to fix, whatever number of pages it is on (agent-outcomes/ux-issues.ts). */
interface Issue {
    id: string;
    title: string;
    what: string | null;
    fix: string;
    severity: Severity | null;
    pages: Array<{ path: string; run: number; jobId: string }>;
    seen: string[];
}
interface Outcome {
    runs: number;
    pages: Page[];
    counts: { problems: number; healthy: number; notChecked: number; dismissed: number };
    visualReview: boolean;
    /** The pages exploring found that no run opened; absent when there are none. */
    notAudited?: string[];
    issues: Issue[];
    /** Problems the check counted but did not name, and their pages. */
    unlisted: { count: number; pages: string[] };
    /** A higher level would open more of the pages found. */
    canOpenMore: boolean;
}

const SEVERITY: Record<Severity, { label: string; tone: Tone }> = {
    critical: { label: "Critical", tone: "danger" },
    high: { label: "High", tone: "danger" },
    medium: { label: "Medium", tone: "warning" },
    low: { label: "Low", tone: "neutral" },
};
const LOOK: Record<Visual["state"], string> = {
    "looks-right": "AI screen review: looks right",
    "please-look": "AI screen review: has a suggestion",
    "could-not-run": "AI screen review: could not run",
    "not-checked": "AI screen review: not done",
    dismissed: "AI screen review: marked not a bug",
};

const Meta = ({ children }: { children: ReactNode }) => (
    <p className="t-meta" style={{ margin: 0, overflowWrap: "anywhere" }}>
        {children}
    </p>
);

/** What the browser reported, as the check wrote it. */
function Texts({ list, label }: { list: string[]; label: string }) {
    return (
        <ul className="mono" style={{ margin: 0, paddingLeft: 20 }} aria-label={label}>
            {list.map((t) => (
                <li key={t} style={{ overflowWrap: "anywhere" }}>
                    {t}
                </li>
            ))}
        </ul>
    );
}

function issueRow(i: Issue, projectId: string, inRun: boolean): ResultRow {
    const runs = [...new Map(i.pages.map((p) => [p.jobId, p])).values()];
    return {
        id: i.id,
        title: i.title,
        where: i.pages.length === 1 ? i.pages[0]!.path : plural(i.pages.length, "page"),
        badge: i.severity ? SEVERITY[i.severity] : undefined,
        what: i.what,
        fix: i.fix,
        details: (
            <>
                <dl className="ws-inputs">
                    <dt>{i.pages.length === 1 ? "Page" : `Pages (${i.pages.length})`}</dt>
                    <dd className="mono">{i.pages.map((p) => p.path).join(", ")}</dd>
                </dl>
                <Texts list={i.seen} label="What the browser reported" />
                {!inRun && (
                    <div className="row" style={{ gap: 8 }}>
                        {runs.map((p) => (
                            <RunLink key={p.jobId} projectId={projectId} agentId={ID} page={p} inRun={inRun} />
                        ))}
                    </div>
                )}
            </>
        ),
    };
}

/** What the AI screen review noticed: a model's judgement of a picture, so never counted as something to fix. */
function suggestionRows(pages: Page[]): ResultRow[] {
    return pages.flatMap((p) => {
        const v = p.visual;
        if (v?.state !== "please-look") return [];
        const notes = v.notes.length ? v.notes : [{ severity: null, text: "The page may not look right" }];
        return notes.map((n, k) => ({
            id: `${p.path} ${k}`,
            // "Step 2 (high confidence): " is the check's own numbering.
            title: n.text.replace(/^Step \d+ \(\w+ confidence\): /, ""),
            where: p.path,
            what: "An AI model saw this in a picture of the page. It can be wrong: open the picture and decide.",
            extra: v.screenshot && (
                <a href={artifactUrl(v.screenshot)} target="_blank" rel="noopener noreferrer">
                    Open the screenshot
                </a>
            ),
            details: <Texts list={[n.text]} label="What the AI wrote" />,
        }));
    });
}

/** One checked page: what it came to, and everything said of it that is no row above (what a person marked not a bug, the AI's unsure notes). */
function PageLine({ p, problems, projectId, inRun }: { p: Page; problems: number; projectId: string; inRun: boolean }) {
    const v = p.visual;
    const dismissed = p.state === "dismissed" ? p.checks.flatMap((c) => (c.problems.length ? c.problems.map((x) => x.text) : [c.summary])) : [];
    return (
        <li className="stack-sm" style={{ borderTop: "1px solid var(--border-subtle)", padding: "8px 0", gap: 4 }} data-testid="ux-page">
            <div className="row" style={{ gap: 8 }}>
                <span className="mono" style={{ minWidth: 0, overflowWrap: "anywhere" }}>
                    {p.path}
                </span>
                {p.state === "dismissed" ? <Badge tone="neutral">Not a bug</Badge> : p.state === "problems" && <Badge tone="warning">{plural(problems, "problem")}</Badge>}
                <span className="spacer" />
                <RunLink projectId={projectId} agentId={ID} page={p} inRun={inRun} />
            </div>
            {p.note && <Meta>{p.note}</Meta>}
            {dismissed.length > 0 && <Texts list={dismissed} label="What was found" />}
            {v && (
                <Meta>
                    {LOOK[v.state]}
                    {v.note ? `. ${v.note}` : ""}
                </Meta>
            )}
            {v?.state === "dismissed" && v.notes.length > 0 && <Texts list={v.notes.map((n) => n.text)} label="What the AI noticed" />}
        </li>
    );
}

function PageList({ pages, o, projectId, inRun }: { pages: Page[]; o: Outcome; projectId: string; inRun: boolean }) {
    return (
        <ul style={{ listStyle: "none", margin: 0, padding: 0 }}>
            {pages.map((p) => (
                <PageLine key={p.path} p={p} problems={o.issues.filter((i) => i.pages.some((q) => q.path === p.path)).length} projectId={projectId} inRun={inRun} />
            ))}
        </ul>
    );
}

/** What to fix, one row per problem; what the AI suggests after it; the pages and how they were checked folded below. */
function Report({ o, projectId, jobId }: { o: Outcome; projectId: string; jobId?: string }) {
    const inRun = Boolean(jobId);
    const runs = useAgentRuns(projectId, ID).data ?? [];
    const aiReady = aiReadyOf(useMyAi().data) === true;
    const job = jobId ? runs.find((j) => j.jobId === jobId) : runs[0];
    const active = isActive(job?.status);
    const status = job && runStatusOf(job);

    const checked = o.pages.filter((p) => p.state !== "not-checked");
    const unchecked = o.pages.filter((p) => p.state === "not-checked");
    const notOpened = o.notAudited ?? [];
    const suggestions = suggestionRows(o.pages);
    const blind = o.pages.filter((p) => p.visual?.state === "could-not-run");
    // A failed run, or one that did not start, has its own notice saying what stopped it.
    if (!o.pages.length && (status === "failed" || status === "not-started")) return null;

    const total = o.pages.length + notOpened.length;
    const opened = `${total > checked.length ? `${checked.length} of ${plural(total, "page")}` : plural(checked.length, "page")} checked`;
    const title = o.issues.length ? `${plural(o.issues.length, "thing")} to fix` : active ? "Checking the pages" : checked.length ? "Nothing to fix" : "No pages checked";
    const said = o.issues.length
        ? `${opened}, ${o.counts.problems} with a problem.`
        : !checked.length
          ? active
              ? "Nothing to show yet."
              : status === "stopped"
                ? "The run was stopped before it checked a page."
                : "So nothing is known about broken links, script errors or failed requests."
          : o.counts.dismissed
            ? `${opened}. What was found on ${plural(o.counts.dismissed, "page")}, a person marked not a bug.`
            : `${opened}: no broken links, script errors or failed requests.`;
    return (
        <>
            <ResultCard
                id="ux-findings"
                testId="ux-findings"
                title={title}
                summaryTestId="ux-summary"
                summary={
                    <>
                        {said}
                        {!active && checked.length > 0 && notOpened.length > 0 && o.canOpenMore && (
                            <>
                                {" "}
                                To check more, choose Deep or Everything in <a href={routes.projectAgent(projectId, ID, "settings")}>this agent’s settings</a>.
                            </>
                        )}
                    </>
                }
            >
                {!inRun && !active && checked.length > 0 && o.pages.every((p) => p.run < o.runs) && <Meta>The newest run checked no page, so these results are from an earlier run.</Meta>}
                {!active && unchecked.length > 0 && <Meta>{plural(unchecked.length, "page")} could not be checked: the reasons are below.</Meta>}
                {blind.length > 0 && (
                    <Meta>
                        The AI screen review could not run on {plural(blind.length, "page")}: {(blind[0]!.visual!.note ?? "no reason was kept").replace(/^AI judgement could not run: /, "")}
                    </Meta>
                )}
                <ResultGroup title="To fix" rowTestId="ux-problem" rows={o.issues.map((i) => issueRow(i, projectId, inRun))} />
                {o.unlisted.count > 0 && (
                    <Meta>
                        Up to {o.unlisted.count} more on {o.unlisted.pages.length > 3 ? plural(o.unlisted.pages.length, "page") : o.unlisted.pages.join(", ")}: a check names only the first few of each kind. Fix the ones above, then run the agent again to see the rest.
                    </Meta>
                )}
                <ResultGroup title="Suggestions from the AI screen review" note="An AI’s opinion of a picture of the page, for a person to judge." rowTestId="ux-suggestion" rows={suggestions} />
                {!inRun && !active && !o.visualReview && checked.length > 0 && aiReady && (
                    <p className="t-secondary" style={{ margin: 0 }} data-testid="ux-offer-review">
                        An AI can also look at a picture of each page for overlaps and cut-off text. Turn on AI screen review when you <a href={routes.newProject({ project: projectId, agent: ID })}>start a run</a>.
                    </p>
                )}
            </ResultCard>
            {total > 0 && (
                <section className="card card-pad" data-testid="ux-pages">
                    {unchecked.length > 0 && (
                        <Disclosure label={`Could not be checked (${unchecked.length})`}>
                            <PageList pages={unchecked} o={o} projectId={projectId} inRun={inRun} />
                        </Disclosure>
                    )}
                    {checked.length > 0 && (
                        <Disclosure label={`Pages checked (${checked.length})`}>
                            <PageList pages={checked} o={o} projectId={projectId} inRun={inRun} />
                        </Disclosure>
                    )}
                    {notOpened.length > 0 && (
                        <Disclosure label={`Pages not opened (${notOpened.length})`}>
                            <div className="stack-sm">
                                <p style={{ margin: 0 }}>Exploring found these pages, but a run opens a choice: first pages whose scripts already failed, then a few of each kind (one product page stands for the others). A problem that is only on one of these is not known.</p>
                                <p className="mono" style={{ margin: 0, overflowWrap: "anywhere" }}>
                                    {notOpened.join(", ")}
                                </p>
                            </div>
                        </Disclosure>
                    )}
                    <Disclosure label="How it was checked">
                        <p style={{ margin: 0 }} data-testid="ux-scope">
                            Each page is opened in a browser like a visitor would, and nothing is clicked or submitted. The browser reports links and pictures that do not load, script errors, failed requests to the site, insecure content, and whether the page has a title, a language, a phone setting and one main heading.{" "}
                            {o.visualReview ? "An AI model also looked at a picture of some pages; what it noticed is listed apart as suggestions." : "AI screen review was not part of this, so overlaps and cut-off text were not looked for."}
                        </p>
                    </Disclosure>
                </section>
            )}
        </>
    );
}

const WHAT = "It opens the key pages of the application like a visitor and lists what spoils the visit: broken links, script errors, failed requests.";

function Outcome({ projectId }: { projectId: string }) {
    return (
        <OutcomeFrame<Outcome> projectId={projectId} agentId={ID} icon={HeartPulse} what={WHAT}>
            {(o) => <Report o={o} projectId={projectId} />}
        </OutcomeFrame>
    );
}

/** One run: what it checked, the same way (a stopped run's part too). */
function Run({ projectId, jobId }: { projectId: string; jobId: string }) {
    return (
        <OutcomeFrame<Outcome> projectId={projectId} agentId={ID} jobId={jobId} icon={HeartPulse} what={WHAT}>
            {(o) => <Report o={o} projectId={projectId} jobId={jobId} />}
        </OutcomeFrame>
    );
}

function Setup({ projectId }: { projectId: string }) {
    return (
        <InputsFrame projectId={projectId}>
            {(d) => (
                <>
                    <p className="t-secondary" style={{ margin: 0 }}>
                        It explores the application to find its key pages, then opens each one like a visitor and watches what goes wrong. Nothing is clicked or submitted.
                    </p>
                    <dl className="ws-inputs">
                        <dt>Application address</dt>
                        <dd>
                            {d.application?.url || "None yet"} · <a href={routes.projectSettings(projectId, "general")}>Settings → General</a>
                        </dd>
                        <dt>AI model</dt>
                        <dd>
                            To explore and find the pages · <a href={routes.aiKeys}>Settings → AI keys</a>
                        </dd>
                        <dt>AI screen review</dt>
                        <dd>Needs a model that can read images, and each picture is a paid AI call. It is on at Deep and Everything when your model can read images, unless How this agent runs above says otherwise; turn it on or off for one run when you start it.</dd>
                    </dl>
                </>
            )}
        </InputsFrame>
    );
}

/** The UX Testing Agent's screens (SPEC §3); its Runs tab is the default list. */
export const view: AgentView = { Outcome, Run, Setup };
