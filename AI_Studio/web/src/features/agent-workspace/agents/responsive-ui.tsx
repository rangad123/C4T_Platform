import { ArrowLeft, MonitorSmartphone, Sparkles, ThumbsUp } from "lucide-react";
import { useState, type FormEvent, type ReactNode } from "react";
import { api, artifactUrl, type Job } from "../../../api";
import { Modal } from "../../../components/Modal";
import { RunProgress } from "../RunStatus";
import { BadgeKey } from "../../../components/Tooltip";
import { Badge, Button, Callout, Disclosure, EmptyState, ErrorState, ListSkeleton } from "../../../components/ui";
import { useHere } from "../../auth/project-access";
import type { Tone } from "../../../lib/labels";
import { describeApiError, isActive } from "../../../lib/labels";
import { useFetch, useOnFinish } from "../../../lib/hooks";
import { routes } from "../../../lib/router";
import type { AgentInputs } from "../../requirements/AgentInputs";
import {
    changedPages,
    checkedLine,
    devicesOf,
    inWords,
    problemsOf,
    judgedSizes,
    titleOf,
    uncheckedOf,
    type CellStatus,
    type GridCell,
    type LayoutIssue,
    type LayoutProblem,
    type NotStarted,
    type ResponsiveFindingRow,
    type ResponsiveOutcome,
    type Sev,
    type Unchecked,
    type UncheckedCause,
} from "../../../../../src/platform/agent-outcomes/responsive-ui-words.js";
import type { AgentView } from "../registry";
import { RunAgentLink } from "../Preflight";
import { plural, ResultCard, ResultGroup, ResultList, type ResultRow } from "../Results";

const ID = "responsive-ui";

const STATUS: Record<CellStatus, { label: string; tone: Tone; help: string }> = {
    same: { label: "Same", tone: "success", help: "The page looks the same as its approved picture." },
    changed: { label: "Changed", tone: "warning", help: "The page looks different from its approved picture: it is listed above." },
    pictured: { label: "Pictured", tone: "success", help: "The page opened at this size and its picture is kept. Only desktop has an approved picture to compare with." },
    passed: { label: "Works", tone: "success", help: "The test at this page passed on this screen size." },
    failed: { label: "Fails here", tone: "danger", help: "The test at this page passes on desktop and stops on this screen size: it is listed above." },
    checked: { label: "No problems", tone: "success", help: "The layout checks ran at this size and found nothing wrong." },
    problems: { label: "Problems", tone: "danger", help: "The layout checks found a problem at this size: it is listed above." },
    "could-not-run": { label: "Could not run", tone: "neutral", help: "The check could not run here; it says nothing about the page." },
    "not-checked": { label: "Not repeated", tone: "neutral", help: "The test of this page was not repeated on this screen size; the reason is under the grid." },
    "not-run": { label: "Not run", tone: "neutral", help: "The run ended before this page was checked." },
};
/** Why a page was not checked: its word in the grid, the row's title, and what to do. */
const CAUSE: Record<UncheckedCause, { label: string; title: (pages: string, n: number) => string; short: string; fix: string }> = {
    "sign-in": {
        label: "Not signed in",
        title: (p, n) => `${p} ${n === 1 ? "needs" : "need"} a sign-in that was missing or did not work`,
        short: "the sign-in was missing or did not work",
        fix: "Check the test account in Settings → Sign-in, or add one, then run the agent again.",
    },
    elsewhere: {
        label: "Opened another page",
        title: (p) => `${p} opened another page instead`,
        short: "the pages opened another page instead",
        fix: "Look where the address leads. It may need a sign-in (Settings → Sign-in), or something done first, such as putting an item in the cart.",
    },
    unstable: {
        label: "Keeps changing",
        title: (p, n) => `${p} ${n === 1 ? "looks" : "look"} different each time, so there is no picture to compare with`,
        short: "the pages look different each time they open",
        fix: "Live content, such as a clock, an advert or a moving banner, does this. Look at the page yourself on each screen size.",
    },
    browser: {
        label: "Could not run",
        title: (p) => `The browser did not run for ${p}`,
        short: "the browser could not run on the computer that runs this agent",
        fix: "Run the agent again: it checks the browser before it starts and says what to do when it is not ready.",
    },
    page: {
        label: "Did not open",
        title: (p) => `${p} did not open`,
        short: "the pages did not open",
        fix: "Open the page yourself. If it opens, run the agent again.",
    },
    test: {
        label: "Test stopped",
        title: (p) => `The test of ${p} stopped before the end`,
        short: "the tests stopped before the end",
        fix: "Open the test to see the step where it stopped: either the page does not work there, or the test needs a change.",
    },
    stopped: {
        label: "Not run",
        title: (p, n) => `The run ended before ${p} ${n === 1 ? "was" : "were"} checked`,
        short: "the run ended first",
        fix: "Run the agent again and let it finish.",
    },
};
const size = (v: { width: number; height: number }) => `${v.width} × ${v.height}`;
const SEV_TONE: Record<Sev, Tone> = { critical: "danger", high: "danger", medium: "warning", low: "neutral" };
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
const word = (c: GridCell) => (c.cause && !c.measured ? { label: CAUSE[c.cause].label, tone: "neutral" as Tone, help: `Not checked: ${CAUSE[c.cause].short}.` } : c.cause ? STATUS.checked : STATUS[c.status]);

/** Over all runs, when the newest did not start: the page says that and why above, so here only what to do and what the results are from. */
function BeforeNextRun({ item, results }: { item: NotStarted | undefined; results: boolean }) {
    if (!item || !(results || item.remediation)) return null;
    return (
        <div data-testid="responsive-not-started">
            <Callout tone="warning" title={results ? "These results are from an earlier run" : "Before you run it again"}>
                {item.remediation && (
                    <>
                        <strong>What to do before the next run:</strong> {item.remediation}
                    </>
                )}
            </Callout>
        </div>
    );
}

/** "Not a bug" with a reason: kept for this page, problem and element, so later runs show it dismissed too (findings/layout-dismiss-routes.ts). */
function NotABug({ f, projectId, onDone }: { f: ResponsiveFindingRow; projectId: string; onDone: () => void }) {
    const [asking, setAsking] = useState(false);
    const [reason, setReason] = useState("");
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState("");
    async function submit(e: FormEvent) {
        e.preventDefault();
        if (!reason.trim()) return setError("Say why this is not a bug.");
        setBusy(true);
        setError("");
        try {
            await api(`/projects/${projectId}/layout-findings/${encodeURIComponent(f.id)}/not-a-bug`, { method: "POST", body: { reason: reason.trim() } });
            setAsking(false);
            onDone();
        } catch (err) {
            setError(describeApiError(err));
        } finally {
            setBusy(false);
        }
    }
    return (
        <>
            <div>
                <Button size="sm" onClick={() => { setError(""); setAsking(true); }}>
                    Not a bug
                </Button>
            </div>
            {asking && (
                <Modal title="Not a bug" titleId={`rui-nab-${f.id}`} onClose={() => setAsking(false)} onSubmit={submit} askBeforeDiscard>
                    <p className="t-secondary">
                        {f.title} on {f.path}. Later runs that find the same problem on this page show it as not a bug.
                    </p>
                    <div className="field">
                        <label htmlFor={`rui-reason-${f.id}`}>Why is this not a bug?</label>
                        <textarea id={`rui-reason-${f.id}`} data-autofocus className="input" rows={3} maxLength={2000} value={reason} onChange={(e) => setReason(e.target.value)} />
                    </div>
                    {error && <Callout tone="danger">{error}</Callout>}
                    <div className="foot">
                        <Button type="button" onClick={() => setAsking(false)}>
                            Cancel
                        </Button>
                        <Button type="submit" variant="primary" loading={busy}>
                            Not a bug
                        </Button>
                    </div>
                </Modal>
            )}
        </>
    );
}

/** The new picture becomes the approved one, and the test runs again against it (POST /api/tests/:id/baseline). */
function ApprovePicture({ testId, onDone }: { testId: string; onDone: () => void }) {
    const [state, setState] = useState<"" | "busy" | "done">("");
    const [error, setError] = useState("");
    async function approve() {
        setState("busy");
        setError("");
        try {
            await api(`/tests/${testId}/baseline`, { method: "POST" });
            setState("done");
            onDone();
        } catch (err) {
            setState("");
            setError(describeApiError(err));
        }
    }
    if (state === "done") return <p role="status" style={{ margin: 0 }}>Approved. The page is being checked against the new picture.</p>;
    return (
        <>
            <div>
                <Button size="sm" icon={ThumbsUp} loading={state === "busy"} onClick={() => void approve()}>
                    Approve the new picture
                </Button>
            </div>
            {error && <Callout tone="danger">{error}</Callout>}
        </>
    );
}

const thumb = { display: "block", width: 160, maxWidth: "100%", height: 100, objectFit: "cover", objectPosition: "top", border: "1px solid var(--border-subtle)", borderRadius: "var(--radius-sm)" } as const;

function Shot({ id, alt }: { id: string; alt: string }) {
    return (
        <a href={artifactUrl(id)} target="_blank" rel="noreferrer" aria-label={`Open ${alt}`}>
            <img src={artifactUrl(id)} alt={alt} loading="lazy" width={160} height={100} style={thumb} />
        </a>
    );
}
/** Pictures side by side, each with what it shows under it. */
function Shots({ items }: { items: Array<{ id: string; caption: string; alt: string }> }) {
    if (!items.length) return null;
    return (
        <div className="row" style={{ flexWrap: "wrap", gap: 12, alignItems: "flex-start" }}>
            {items.map((s) => (
                <figure key={s.id} style={{ margin: 0, maxWidth: 160 }}>
                    <Shot id={s.id} alt={s.alt} />
                    <figcaption className="t-meta">{s.caption}</figcaption>
                </figure>
            ))}
        </div>
    );
}

const mono = { overflowWrap: "anywhere" } as const;
const TestLink = ({ id, name }: { id: string | null | undefined; name: string }) => (id ? <a href={routes.test(id)} style={{ textDecoration: "underline" }}>Open the test {name}</a> : <>{name}</>);

/** Where one finding was measured and what an engineer needs to see it again. */
function FindingDetails({ f, label, shots }: { f: ResponsiveFindingRow; label: (id: string) => string; shots: ResponsiveFindingRow["shots"] }) {
    return (
        <div className="stack-sm" data-testid="finding-details">
            <dl className="ws-inputs">
                <dt>Page</dt>
                <dd className="mono" style={mono}>{f.path}</dd>
                {f.alsoOn.length > 0 && (
                    <>
                        <dt>Also on</dt>
                        <dd className="mono" style={mono} data-testid="finding-also-on">{f.alsoOn.map((x) => x.path).join(", ")}</dd>
                    </>
                )}
                <dt>Screen size</dt>
                <dd data-testid="finding-size">{[f.viewport, ...f.alsoAt].map((v) => `${label(v.id)} ${size(v)}`).join(", ")}</dd>
                {f.selector && (
                    <>
                        <dt>Element</dt>
                        <dd className="mono" style={mono}>{f.selector}</dd>
                    </>
                )}
                <dt>Found</dt>
                <dd>{f.observed}</dd>
                {!f.observed.includes(f.actual) && (
                    <>
                        <dt>Effect</dt>
                        <dd>{f.actual}</dd>
                    </>
                )}
                <dt>Expected</dt>
                <dd>{f.expected}</dd>
                <dt>Confidence</dt>
                <dd>{cap(f.confidence)}</dd>
            </dl>
            {f.steps.length > 0 && (
                <ol className="t-secondary" style={{ margin: 0, paddingLeft: 20, ...mono }} aria-label="Steps to see it again">
                    {f.steps.map((s, n) => (
                        <li key={n}>{s}</li>
                    ))}
                </ol>
            )}
            <Shots items={shots.map((s) => shotOf(f, s, label))} />
            {f.missingShots > 0 && <span className="t-meta">{f.missingShots === 1 ? "1 picture was" : `${f.missingShots} pictures were`} not kept.</span>}
        </div>
    );
}
const shotOf = (f: ResponsiveFindingRow, s: ResponsiveFindingRow["shots"][number], label: (id: string) => string) => {
    const caption = `${label(s.viewport)}, ${s.step ? `after step ${s.step}` : "after the last step"}`;
    return { id: s.artifactId, caption, alt: `${f.path} at ${caption}` };
};

const PAGES_SHOWN = 3;
/** The page itself, a few pages by name, or how many there are. */
const pagesLine = (pages: string[]) => (pages.length <= PAGES_SHOWN ? inWords(pages) : plural(pages.length, "page"));

/** One layout problem: closed, what and where; open, what it means, what to do, the picture beside desktop's; under that, each place. */
function problemRow(p: LayoutProblem, o: ResponsiveOutcome, label: (id: string) => string, dismiss?: { projectId: string; onDone: () => void }): ResultRow {
    const devices = inWords(devicesOf(p.sizes));
    const where = `${cap(devices)} · ${pagesLine(p.pages)}${p.findings.length > 1 ? ` · ${p.findings.length} places` : ""}`;
    const desktop = (path: string) => {
        const shot = o.pages.find((x) => x.path === path)?.cells.desktop?.shot;
        return shot && !p.sizes.some((s) => s.id === "desktop") ? [{ id: shot, caption: "Desktop, to compare", alt: `${path} on desktop` }] : [];
    };
    const f = p.findings[0];
    if (!f) {
        const i = p.issues[0]!;
        return {
            id: p.id,
            title: p.title,
            where: `${cap(devices)} · ${i.path}`,
            what: `People on a ${devices.replace(" and ", " or a ")} may not be able to do this: the same test gets to its end on desktop and stops here.`,
            fix: "Open the page at this size and look for what hides, covers or moves the part the test uses.",
            extra: <Shots items={[...p.issues.flatMap((x) => x.shots.map((id) => ({ id, caption: `${label(x.viewport)}, where it stopped`, alt: `${x.path} on ${label(x.viewport)} where it stopped` }))), ...desktop(i.path)]} />,
            details: (
                <ul style={{ margin: 0, paddingLeft: 20 }}>
                    {p.issues.map((x: LayoutIssue) => (
                        <li key={x.viewport} style={{ whiteSpace: "pre-line", ...mono }}>
                            {label(x.viewport)}: {x.reason ?? "no reason kept"}. <TestLink id={x.testId} name={x.testKey} />
                        </li>
                    ))}
                </ul>
            ),
        };
    }
    const first = f.shots.slice(0, 1);
    return {
        id: p.id,
        title: p.title,
        where,
        badge: f.dismissed ? undefined : { tone: SEV_TONE[p.severity ?? "medium"], label: cap(p.severity ?? "medium") },
        what: f.dismissed ?? f.impact,
        fix: f.dismissed ? undefined : f.remediation,
        extra: (
            <>
                <Shots items={[...first.map((s) => shotOf(f, s, label)), ...(first.length ? desktop(f.path) : [])]} />
                {dismiss && p.findings.length === 1 && <NotABug f={f} {...dismiss} />}
            </>
        ),
        details: p.findings.map((x) => (
            <div key={x.id} className="stack-sm">
                <FindingDetails f={x} label={label} shots={x === f ? x.shots.slice(1) : x.shots} />
                {dismiss && p.findings.length > 1 && <NotABug f={x} {...dismiss} />}
            </div>
        )),
    };
}

/** One page that no longer looks like its approved picture. */
function changedRow({ path, viewport, cell }: ReturnType<typeof changedPages>[number], label: (id: string) => string, approve?: () => void): ResultRow {
    const pictures: Array<[string | null | undefined, string]> = [
        [cell.approved, "Approved"],
        [cell.shot, "New"],
        [cell.diff, "What changed, in red"],
    ];
    return {
        id: `${path}|${viewport}`,
        title: path,
        where: `${label(viewport)}${cell.finding && !cell.finding.verified && !cell.finding.dismissed ? " · Not confirmed yet" : ""}`,
        what: cell.finding?.dismissed ? "A person marked this change as not a bug." : "The page does not look like the picture that was approved for it.",
        fix: "If the change is intended, approve the new picture. If it is not, fix the page.",
        extra: (
            <>
                <Shots items={pictures.flatMap(([id, caption]) => (id ? [{ id, caption, alt: `${caption}: ${path}` }] : []))} />
                {approve && cell.approvable && cell.testId && <ApprovePicture testId={cell.testId} onDone={approve} />}
            </>
        ),
        details: (
            <>
                {cell.reason && <p style={{ margin: 0, whiteSpace: "pre-line", ...mono }}>{cell.reason}</p>}
                {cell.finding && <p style={{ margin: 0 }}>Finding: {cell.finding.label}</p>}
                <p style={{ margin: 0 }}>
                    <TestLink id={cell.testId} name={cell.testKey} />
                </p>
            </>
        ),
    };
}

const pagesOf = (u: Unchecked) => [...new Set(u.at.map((x) => x.path))];
/** What each run said, once per page, size and reason. */
function Reasons({ u }: { u: Unchecked }) {
    return (
        <ul className="t-secondary" style={{ margin: 0, paddingLeft: 20 }}>
            {u.at.map(({ path, viewport, cell }) => (
                <li key={`${path}|${viewport.id}`} style={mono}>
                    {path} at {viewport.label} {size(viewport)}: {cell.reason ?? "no reason kept"} {cell.testId && <TestLink id={cell.testId} name={cell.testKey} />}
                </li>
            ))}
        </ul>
    );
}
/** Pages that were not checked for one reason. */
function uncheckedRow(u: Unchecked): ResultRow {
    const pages = pagesOf(u);
    const measured = u.at.filter((x) => x.cell.measured).length;
    return {
        id: u.cause,
        title: cap(CAUSE[u.cause].title(pages.length === 1 ? pages[0]! : plural(pages.length, "page"), pages.length)),
        where: `${cap(inWords(devicesOf(u.at.map((x) => x.viewport))))}${pages.length > 1 ? ` · ${pagesLine(pages)}` : ""}`,
        what: `This is not a layout problem. ${measured === u.at.length ? "The layout was still measured there; only this check is missing." : measured ? "The layout was still measured on some of these; nothing is known about the others." : "Nothing is known about the layout there."}`,
        fix: CAUSE[u.cause].fix,
        extra: <Shots items={u.at.flatMap(({ path, viewport, cell }) => (cell.shot ? [{ id: cell.shot, caption: `${path}, ${viewport.label}`, alt: `${path} at ${viewport.label} where it stopped` }] : [])).slice(0, 2)} />,
        details: <Reasons u={u} />,
    };
}

/** A chosen size where nothing ran: the run did not do what it was for, so this is said before the result. */
function UntestedSizes({ u }: { u: ReturnType<typeof uncheckedOf>["sizes"][number] }) {
    const names = inWords(u.viewports.map((v) => `${v.label} ${size(v)}`));
    return (
        <Callout tone="warning" title={`Not tested: ${names}`}>
            <p style={{ margin: 0 }}>
                {cap(CAUSE[u.cause].short)}, so nothing is known about the layout there. <strong>What to do:</strong> {CAUSE[u.cause].fix}
            </p>
            <Disclosure label="What the run said">
                <ul style={{ margin: 0, paddingLeft: 20 }}>
                    {[...new Set(u.at.map((x) => x.cell.reason ?? "No reason was kept."))].map((r) => (
                        <li key={r} style={mono}>{r}</li>
                    ))}
                </ul>
            </Disclosure>
        </Callout>
    );
}

/** What it found, over all its runs or for one (`run`). */
function OutcomeBody({ projectId, run }: { projectId: string; run?: string }) {
    const runs = useFetch<Job[]>(`/projects/${projectId}/workspace/${ID}/runs`, (d) => (isActive(d?.[0]?.status) ? 2000 : null));
    const job = run ? runs.data?.find((j) => j.jobId === run) : runs.data?.[0];
    const active = isActive(job?.status);
    const outcome = useFetch<ResponsiveOutcome>(`/projects/${projectId}/workspace/${ID}/outcome${run ? `?run=${encodeURIComponent(run)}` : ""}`, () => (active ? 3000 : null));
    const write = !useHere(projectId).why("ai_studio.tests.write");
    const reload = () => void outcome.reload();
    useOnFinish(active, reload);
    if (!outcome.data && !outcome.error) return <ListSkeleton rows={4} />;
    if (!outcome.data) return <ErrorState error={{ title: "What the Responsive UI agent found could not be loaded", body: outcome.error?.message ?? "" }} onRetry={reload} />;
    const o = outcome.data;
    const progress = job ? <RunProgress job={job} onChanged={() => void runs.reload()} /> : null;
    // Over all runs, only the newest one's: an earlier run that did not start says nothing once another ran.
    const notStarted = o.notStarted.filter((n) => n.jobId === (run ?? job?.jobId));
    // On one run's page the shared page says it (RunResults).
    const notice = run ? null : <BeforeNextRun item={notStarted[0]} results={o.pages.length > 0} />;
    if (!o.pages.length)
        return (
            <div className="stack" data-testid="responsive-outcome">
                {progress}
                {notice}
                {!(run && notStarted.length) && (
                    <div className="card">
                        <EmptyState
                            icon={MonitorSmartphone}
                            title={o.runs ? "No pages checked yet" : "Not run yet"}
                            actions={
                                !run && !active ? (
                                    <RunAgentLink projectId={projectId} href={routes.newProject({ project: projectId, agent: ID })} icon={Sparkles} testId="outcome-run-blocked">
                                        Take the pictures
                                    </RunAgentLink>
                                ) : undefined
                            }
                        >
                            It opens each key page at each screen size, checks the layout there and keeps a picture, so a layout that breaks shows up.
                        </EmptyState>
                    </div>
                )}
            </div>
        );
    const label = (id: string) => o.viewports.find((v) => v.id === id)?.label ?? "Between two sizes";
    const unchecked = uncheckedOf(o);
    const sizes = judgedSizes(o);
    const dismissed = [...problemsOf(o, true).map((p) => problemRow(p, o, label)), ...changedPages(o, true).map((c) => changedRow(c, label))];
    return (
        <div className="stack" data-testid="responsive-outcome">
            {active && progress}
            {notice}
            {!active && unchecked.sizes.length > 0 && (
                <div className="stack-sm" data-testid="responsive-untested">
                    {unchecked.sizes.map((u) => (
                        <UntestedSizes key={u.cause} u={u} />
                    ))}
                </div>
            )}
            <ResultCard
                id="rui-result"
                testId="responsive-result"
                title={titleOf(o)}
                summaryTestId="responsive-tested"
                summary={`Checked ${checkedLine(o)}${!sizes.length ? "" : sizes.length <= 3 ? `: ${inWords(sizes.map((v) => `${v.label} ${size(v)}`))}` : `, from ${sizes[0]!.width} to ${sizes.at(-1)!.width} pixels wide`}.`}
            >
                <ResultGroup
                    title="Layout problems"
                    testId="responsive-problems"
                    rowTestId="responsive-problem"
                    rows={problemsOf(o).map((p) => problemRow(p, o, label, write ? { projectId, onDone: reload } : undefined))}
                />
                <ResultGroup
                    title="Looks different from the approved picture"
                    testId="responsive-changed"
                    rowTestId="responsive-change"
                    note="Only desktop has approved pictures to compare with."
                    rows={changedPages(o).map((c) => changedRow(c, label, write ? reload : undefined))}
                />
                <ResultGroup title="Not fully checked" testId="responsive-unchecked" rowTestId="responsive-unchecked-row" rows={unchecked.pages.map(uncheckedRow)} />
                {dismissed.length > 0 && (
                    <div data-testid="responsive-dismissed">
                        <Disclosure label={`Marked not a bug (${dismissed.length})`}>
                            <ResultList rows={dismissed} testId="responsive-dismissed-row" />
                        </Disclosure>
                    </div>
                )}
            </ResultCard>
            <section className="card card-pad" data-testid="responsive-grid">
                <Disclosure label={`Pages at each size (${o.pages.length})`}>
                    <Grid o={o} label={label} />
                </Disclosure>
            </section>
            {!active && progress}
        </div>
    );
}

/** Every page × screen size with its result and its picture, and what the newest run said it left out. */
function Grid({ o, label }: { o: ResponsiveOutcome; label: (id: string) => string }) {
    const words = new Map(o.pages.flatMap((p) => Object.values(p.cells).map((c) => [word(c).label, word(c).help] as const)));
    // Once each: the same reason repeats down a column. Why a page was not checked is said above.
    const notes: ReactNode[] = [
        ...new Set([
            ...o.pages.flatMap((p) => Object.entries(p.cells).flatMap(([v, c]) => (c.status === "not-checked" && c.reason ? [`${label(v)}: ${c.reason}`] : []))),
            ...(o.coverageNotes ?? []).filter((n) => n.jobId === o.coverageNotes![0]!.jobId).map((n) => n.text),
        ]),
    ];
    return (
        <div className="stack-sm">
            <BadgeKey label="the grid’s words" entries={[...words].map(([w, text]) => ({ word: w, text }))} />
            {/* Wider than a phone: focusable, so the keyboard can scroll it. */}
            <div style={{ overflowX: "auto" }} role="region" aria-label="Pages at each size" tabIndex={0}>
                <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "var(--type-body-sm-size)" }}>
                    <thead>
                        <tr>
                            <th scope="col" style={{ textAlign: "left", padding: 8 }}>
                                Page
                            </th>
                            {o.viewports.map((v) => (
                                <th key={v.id} scope="col" style={{ textAlign: "left", padding: 8, whiteSpace: "nowrap" }}>
                                    {v.label} <span className="t-meta">{size(v)}</span>
                                </th>
                            ))}
                        </tr>
                    </thead>
                    <tbody>
                        {o.pages.map((p) => (
                            <tr key={p.path} style={{ borderTop: "1px solid var(--border-subtle)" }}>
                                <th scope="row" style={{ textAlign: "left", padding: 8, verticalAlign: "top", minWidth: 112, overflowWrap: "anywhere", fontWeight: "var(--fw-medium)" }}>
                                    {p.path}
                                    {p.signedIn && <span className="t-meta"> · signed in</span>}
                                </th>
                                {o.viewports.map((v) => {
                                    const c = p.cells[v.id];
                                    return (
                                        <td key={v.id} style={{ padding: 8, verticalAlign: "top", minWidth: 176 }} data-testid={`cell-${v.id}`}>
                                            {!c ? (
                                                <span className="t-meta">Not tried</span>
                                            ) : (
                                                <div className="stack-sm">
                                                    {c.shot && <Shot id={c.shot} alt={`${p.path} on ${v.label}`} />}
                                                    <div>
                                                        <Badge tone={word(c).tone}>{word(c).label}</Badge>
                                                    </div>
                                                </div>
                                            )}
                                        </td>
                                    );
                                })}
                            </tr>
                        ))}
                    </tbody>
                </table>
            </div>
            {notes.length > 0 && (
                <ul className="t-meta" style={{ margin: 0, paddingLeft: 20 }} data-testid="responsive-notes">
                    {notes.map((n) => (
                        <li key={String(n)}>{n}</li>
                    ))}
                </ul>
            )}
        </div>
    );
}

function Outcome({ projectId }: { projectId: string }) {
    return <OutcomeBody projectId={projectId} />;
}

/** One run: its pages and screen sizes, this agent's items only. */
function Run({ projectId, jobId }: { projectId: string; jobId: string }) {
    return (
        <div className="stack">
            <a href={routes.projectAgent(projectId, ID, "runs")} className="t-meta">
                <ArrowLeft size={14} aria-hidden style={{ verticalAlign: "-2px", marginRight: 4 }} />
                All runs
            </a>
            <OutcomeBody projectId={projectId} run={jobId} />
        </div>
    );
}

/** Its inputs: the address, the sign-in for pages behind it, and the screen sizes. */
function Setup({ projectId }: { projectId: string }) {
    const inputs = useFetch<AgentInputs>(`/projects/${projectId}/agent-inputs`);
    if (inputs.loading) return <ListSkeleton rows={3} />;
    const d = inputs.data;
    if (!d) return <ErrorState error={{ title: "What this agent uses could not be loaded", body: inputs.error?.message ?? "" }} onRetry={() => void inputs.reload()} />;
    return (
        <section className="card card-pad stack-sm" data-testid="agent-setup">
            <p className="t-secondary">The first run takes the approved picture of each key page; later runs compare with it.</p>
            <dl className="ws-inputs">
                <dt>Application address</dt>
                <dd>
                    {d.application?.url || "None yet"} · <a href={routes.projectSettings(projectId, "general")}>Settings → General</a>
                </dd>
                <dt>Sign in</dt>
                <dd>
                    {d.signIn.username ? `As ${d.signIn.username}: pages behind the sign-in are pictured too` : "None: only pages a visitor can open are pictured"} · <a href={routes.projectSettings(projectId, "signin")}>Settings → Sign-in</a>
                </dd>
                <dt>Screen sizes</dt>
                <dd>{SIZES.filter((x) => !x.legacy).map((x) => x.label).join("; ")}. All of them on every run, unless How this agent runs above leaves some out. Change them for one run when you start it.</dd>
            </dl>
        </section>
    );
}

/** The Responsive UI agent's screen sizes (src/engine/validation/variants.ts SIZE_VARIANT_IDS): the 8 representative sizes, all on by default. */
const SIZES: Array<{ id: string; label: string; hint: string; legacy?: boolean }> = [
    { id: "mobile-s", label: "Small mobile, 320×568", hint: "A small phone, with touch." },
    { id: "mobile-m", label: "Standard mobile, 390×844", hint: "A common phone, with touch. Its tests are also repeated here." },
    { id: "mobile-l", label: "Large mobile, 430×932", hint: "A large phone, with touch." },
    { id: "tablet-p", label: "Tablet portrait, 768×1024", hint: "A tablet held upright, with touch. Its tests are also repeated here." },
    { id: "tablet-l", label: "Tablet landscape, 1024×768", hint: "A tablet on its side, with touch." },
    { id: "laptop", label: "Laptop, 1280×800", hint: "A laptop screen." },
    { id: "desktop-1440", label: "Large desktop, 1440×900", hint: "A desktop monitor." },
    { id: "wide", label: "Wide desktop, 1920×1080", hint: "A wide monitor." },
    // Older settings: shown only while a saved choice still holds them, so they can be turned off.
    { id: "phone-375", label: "Phone, 375 wide (older setting)", hint: "Each page is pictured on a phone-sized screen with touch.", legacy: true },
    { id: "tablet-768", label: "Tablet, 768 wide (older setting)", hint: "Each page is pictured on a tablet-sized screen with touch.", legacy: true },
];
export const SIZE_DEFAULT = SIZES.filter((s) => !s.legacy).map((s) => s.id);

/** The run form's choice of screen sizes for a Responsive UI run (#/new?agent=responsive-ui): sent as the run's `variants`. */
export function SizePicker({ value, onChange }: { value: string[]; onChange: (v: string[]) => void }) {
    return (
        <fieldset className="stack-sm" style={{ border: 0, margin: 0, padding: 0 }} data-testid="size-picker">
            <legend className="t-card" style={{ marginBottom: 8 }}>
                Screen sizes <span className="t-meta">({value.filter((id) => SIZE_DEFAULT.includes(id)).length} of {SIZE_DEFAULT.length} chosen)</span>
            </legend>
            <p className="hint" style={{ margin: 0 }} data-testid="size-picker-help">
                All {SIZE_DEFAULT.length} are ticked to start with. Untick a size to leave it out; tick it again to bring it back. With none ticked, only Laptop 1280×800 is checked.
            </p>
            {SIZES.filter((s) => !s.legacy || value.includes(s.id)).map((s) => (
                <label key={s.id} className="check">
                    <input type="checkbox" checked={value.includes(s.id)} onChange={(e) => onChange(e.target.checked ? [...value, s.id] : value.filter((x) => x !== s.id))} />
                    <span>
                        <span className="title">{s.label}</span>
                        <span className="hint">{s.hint}</span>
                    </span>
                </label>
            ))}
        </fieldset>
    );
}

export const view: AgentView = { Outcome, Run, Setup };
