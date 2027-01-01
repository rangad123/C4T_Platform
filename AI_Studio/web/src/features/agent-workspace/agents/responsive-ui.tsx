import { ArrowLeft, MonitorSmartphone, Sparkles } from "lucide-react";
import { useState, type FormEvent } from "react";
import { api, artifactUrl, type Job } from "../../../api";
import { Modal } from "../../../components/Modal";
import { RunProgress } from "../RunStatus";
import { BadgeKey } from "../../../components/Tooltip";
import { Badge, Button, Callout, EmptyState, ErrorState, ListSkeleton } from "../../../components/ui";
import { useHere } from "../../auth/project-access";
import type { Tone } from "../../../lib/labels";
import { describeApiError, isActive } from "../../../lib/labels";
import { useFetch, useOnFinish } from "../../../lib/hooks";
import { routes } from "../../../lib/router";
import type { AgentInputs } from "../../requirements/AgentInputs";
import type { AgentView } from "../registry";
import { RunAgentLink } from "../Preflight";

const ID = "responsive-ui";

/** GET /api/projects/:id/workspace/responsive-ui/outcome (src/platform/agent-outcomes/responsive-ui.ts). */
type CellStatus = "same" | "changed" | "pictured" | "passed" | "failed" | "checked" | "problems" | "could-not-run" | "not-checked" | "not-run";
interface Viewport {
    id: string;
    label: string;
    width: number;
    height: number;
    isMobile?: boolean;
    hasTouch?: boolean;
    deviceScaleFactor?: number;
}
type Sev = "critical" | "high" | "medium" | "low";
interface LayoutFinding {
    id: string;
    jobId: string;
    title: string;
    path: string;
    viewport: { id: string; width: number; height: number };
    alsoAt: Array<{ id: string; width: number; height: number }>;
    /** Other pages where the same element shows the same problem. */
    alsoOn?: Array<{ path: string; viewports: string[] }>;
    kind: string;
    observed: string;
    expected: string;
    actual: string;
    steps: string[];
    severity: Sev;
    impact: string;
    confidence: "high" | "medium" | "low";
    remediation: string;
    selector: string | null;
    shots: Array<{ artifactId: string; viewport: string; step: number | null }>;
    missingShots: number;
    /** A person marked it not a bug (this or an earlier run): the note; null otherwise. */
    dismissed?: string | null;
}
interface NotStarted {
    jobId: string;
    reason: string;
    remediation: string | null;
    blockedBy: "user" | "platform";
}
interface Cell {
    status: CellStatus;
    testKey: string;
    reason: string | null;
    shot: string | null;
    diff: string | null;
    finding: { id: string; label: string; verified: boolean } | null;
}
interface Issue {
    path: string;
    viewport: string;
    kind: "changed" | "fails";
    testKey: string;
    reason: string | null;
    shots: string[];
    finding: { id: string; label: string } | null;
}
interface Outcome {
    runs: number;
    viewports: Viewport[];
    pages: Array<{ path: string; signedIn?: boolean; cells: Record<string, Cell> }>;
    issues: Issue[];
    findings?: LayoutFinding[];
    notStarted?: NotStarted[];
}

const STATUS: Record<CellStatus, { label: string; tone: Tone; help: string }> = {
    same: { label: "Same", tone: "success", help: "The page looks the same as its approved picture." },
    changed: { label: "Changed", tone: "warning", help: "The page looks different from its approved picture: the new picture and the difference are kept." },
    pictured: { label: "Pictured", tone: "success", help: "The page opened at this size and its picture is kept. Only desktop has an approved picture to compare with." },
    passed: { label: "Works", tone: "success", help: "The test at this page passed on this screen size." },
    failed: { label: "Fails", tone: "danger", help: "The test at this page passes on desktop but failed on this screen size." },
    checked: { label: "No problems", tone: "success", help: "The layout checks ran at this size and found nothing wrong." },
    problems: { label: "Problems", tone: "danger", help: "The layout checks found a problem at this size: it is listed under Layout problems." },
    "could-not-run": { label: "Could not run", tone: "neutral", help: "The check could not run here (for example, that browser is not installed); it says nothing about the page." },
    "not-checked": { label: "Not checked", tone: "neutral", help: "This page was not repeated on this screen size; the reason is under the grid." },
    "not-run": { label: "Not run", tone: "neutral", help: "Its check was made but has not run yet (the run was stopped first)." },
};
const size = (v: { width: number; height: number }) => `${v.width} × ${v.height}`;
/** A cell's result that says something about the page at that size (as the server's RAN). */
const RAN = new Set<CellStatus>(["same", "changed", "pictured", "passed", "failed", "checked", "problems"]);
const SEV_TONE: Record<Sev, Tone> = { critical: "danger", high: "danger", medium: "warning", low: "neutral" };
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/** Runs a check before the run stopped: a setting or the computer, never the application. */
function NotStartedNotice({ items }: { items: NotStarted[] }) {
    if (!items.length) return null;
    return (
        <div className="stack-sm" data-testid="responsive-not-started">
            {items.map((n) => (
                <Callout key={n.jobId} tone={n.blockedBy === "user" ? "warning" : "danger"} title="This run did not start">
                    <p style={{ margin: 0 }}>
                        {n.blockedBy === "user" ? "A setting or input is missing" : "The computer that runs this agent is not ready"}: {n.reason}
                    </p>
                    {n.remediation && (
                        <p style={{ margin: "6px 0 0" }}>
                            <strong>To fix it:</strong> {n.remediation}
                        </p>
                    )}
                    <p className="t-meta" style={{ margin: "6px 0 0" }}>
                        Nothing was tested and no AI was used. This is not a problem in your application.
                    </p>
                </Callout>
            ))}
        </div>
    );
}

/** "Not a bug" with a reason: kept for this page, problem and element, so later runs show it dismissed too (findings/layout-dismiss-routes.ts). */
function NotABug({ f, projectId, onDone }: { f: LayoutFinding; projectId: string; onDone: () => void }) {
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

/** One layout problem: page, exact size, what was seen against what was expected, how to see it again, its pictures and the fix. */
function FindingItem({ f, label, dismiss }: { f: LayoutFinding; label: (id: string) => string; dismiss?: { projectId: string; onDone: () => void } }) {
    const at = (v: { id: string; width: number; height: number }) => `${label(v.id)} ${size(v)}`;
    return (
        <li className="stack-sm" style={{ borderTop: "1px solid var(--border-subtle)", paddingTop: 12 }} data-testid="responsive-finding">
            <div className="row" style={{ flexWrap: "wrap", gap: 8 }}>
                <strong style={{ overflowWrap: "anywhere" }}>{f.title}</strong>
                {f.dismissed ? <Badge tone="neutral">Not a bug</Badge> : <Badge tone={SEV_TONE[f.severity]}>{cap(f.severity)}</Badge>}
                <span className="t-meta">{cap(f.confidence)} confidence</span>
            </div>
            {f.dismissed && <span className="t-meta" data-testid="finding-dismissed">{f.dismissed}</span>}
            <dl className="ws-inputs">
                <dt>Page</dt>
                <dd className="mono" style={{ overflowWrap: "anywhere" }}>
                    {f.path}
                </dd>
                {(f.alsoOn?.length ?? 0) > 0 && (
                    <>
                        <dt>Also on</dt>
                        <dd className="mono" style={{ overflowWrap: "anywhere" }} data-testid="finding-also-on">
                            {f.alsoOn!.map((o) => o.path).join(", ")}
                        </dd>
                    </>
                )}
                <dt>Screen size</dt>
                <dd data-testid="finding-size">
                    {[f.viewport, ...f.alsoAt].map(at).join(", ")}
                </dd>
                {f.selector && (
                    <>
                        <dt>Element</dt>
                        <dd className="mono" style={{ overflowWrap: "anywhere" }}>
                            {f.selector}
                        </dd>
                    </>
                )}
                <dt>Observed</dt>
                <dd>{f.observed}</dd>
                <dt>Expected</dt>
                <dd>{f.expected}</dd>
                <dt>Actual</dt>
                <dd>{f.actual}</dd>
                <dt>Impact</dt>
                <dd>{f.impact}</dd>
                <dt>To fix it</dt>
                <dd>{f.remediation}</dd>
            </dl>
            {f.steps.length > 0 && (
                <ol className="t-secondary" style={{ margin: 0, paddingLeft: 20 }} aria-label="Steps to see it again">
                    {f.steps.map((s, n) => (
                        <li key={n}>{s}</li>
                    ))}
                </ol>
            )}
            {f.shots.length > 0 && (
                <div className="row" style={{ flexWrap: "wrap", gap: 8 }}>
                    {f.shots.map((s) => {
                        const when = s.step ? `after step ${s.step}` : "after the last step";
                        return (
                            <figure key={s.artifactId} style={{ margin: 0 }}>
                                <Shot id={s.artifactId} alt={`${f.path} at ${label(s.viewport)}, ${when}`} />
                                <figcaption className="t-meta">
                                    {label(s.viewport)}, {when}
                                </figcaption>
                            </figure>
                        );
                    })}
                </div>
            )}
            {f.missingShots > 0 && <span className="t-meta">{f.missingShots === 1 ? "1 picture was" : `${f.missingShots} pictures were`} not kept.</span>}
            {dismiss && !f.dismissed && <NotABug f={f} projectId={dismiss.projectId} onDone={dismiss.onDone} />}
        </li>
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

/** The page × screen size grid and its layout issues, over all its runs or for one (`run`). */
function OutcomeBody({ projectId, run }: { projectId: string; run?: string }) {
    const runs = useFetch<Job[]>(`/projects/${projectId}/workspace/${ID}/runs`, (d) => (isActive(d?.[0]?.status) ? 2000 : null));
    const job = run ? runs.data?.find((j) => j.jobId === run) : runs.data?.[0];
    const active = isActive(job?.status);
    const outcome = useFetch<Outcome>(`/projects/${projectId}/workspace/${ID}/outcome${run ? `?run=${encodeURIComponent(run)}` : ""}`, () => (active ? 3000 : null));
    const write = !useHere(projectId).why("ai_studio.tests.write");
    useOnFinish(active, () => void outcome.reload());
    if (!outcome.data && !outcome.error) return <ListSkeleton rows={4} />;
    if (!outcome.data) return <ErrorState error={{ title: "What the Responsive UI agent found could not be loaded", body: outcome.error?.message ?? "" }} onRetry={() => void outcome.reload()} />;
    const o = outcome.data;
    const progress = job ? <RunProgress job={job} onChanged={() => void runs.reload()} /> : null;
    const notStarted = o.notStarted ?? [];
    const findings = o.findings ?? [];
    if (!o.pages.length)
        return (
            <div className="stack" data-testid="responsive-outcome">
                {progress}
                <NotStartedNotice items={notStarted} />
                {!(run && notStarted.length) && (
                <div className="card">
                    <EmptyState
                        icon={MonitorSmartphone}
                        title={o.runs ? "No pages pictured yet" : "Not run yet"}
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
    const label = (id: string) => o.viewports.find((v) => v.id === id)?.label ?? id;
    const present = new Set(o.pages.flatMap((p) => Object.values(p.cells).map((c) => c.status)));
    // Why cells were not checked or could not run, once each: the same reason repeats down a column.
    const notes = [...new Set(o.pages.flatMap((p) => Object.entries(p.cells).filter(([, c]) => (c.status === "not-checked" || c.status === "could-not-run") && c.reason).map(([v, c]) => `${label(v)}: ${c.reason}`)))];
    const ranSizes = o.viewports.filter((v) => o.pages.some((p) => p.cells[v.id] && RAN.has(p.cells[v.id]!.status)));
    const ranPages = o.pages.filter((p) => Object.values(p.cells).some((c) => RAN.has(c.status)));
    return (
        <div className="stack" data-testid="responsive-outcome">
            {progress}
            {!run && <NotStartedNotice items={notStarted.slice(0, 1)} />}
            {run && <NotStartedNotice items={notStarted} />}
            <p className="t-secondary" style={{ margin: 0 }} data-testid="responsive-tested">
                Tested: {ranPages.length === 1 ? "1 page" : `${ranPages.length} pages`} on {ranSizes.length === 1 ? "1 screen size" : `${ranSizes.length} screen sizes`}
                {ranSizes.length ? ` (${ranSizes.map((v) => `${v.label} ${size(v)}`).join(", ")})` : ""}.
                {o.pages.length > ranPages.length ? ` ${o.pages.length - ranPages.length} more ${o.pages.length - ranPages.length === 1 ? "page was" : "pages were"} found but not tested.` : ""}
                {ranPages.length === 1 || ranSizes.length === 1 ? " This is not full responsive coverage." : ""}
            </p>
            {findings.length > 0 && (
                <section className="card card-pad stack-sm" aria-labelledby="rui-findings" data-testid="responsive-findings">
                    <h3 className="t-card" id="rui-findings">
                        Layout problems ({findings.filter((f) => !f.dismissed).length})
                    </h3>
                    <ul className="stack-sm" style={{ listStyle: "none", margin: 0, padding: 0 }}>
                        {findings.map((f) => (
                            <FindingItem key={f.id} f={f} label={label} {...(write ? { dismiss: { projectId, onDone: () => void outcome.reload() } } : {})} />
                        ))}
                    </ul>
                </section>
            )}
            <section className="card card-pad stack-sm" aria-labelledby="rui-issues" data-testid="responsive-issues">
                <h3 className="t-card" id="rui-issues">
                    Layout issues ({o.issues.length})
                </h3>
                {o.issues.length === 0 ? (
                    <p className="t-meta" style={{ margin: 0 }}>
                        None. A change from the approved picture becomes an issue once it is verified: replayed and seen again.
                    </p>
                ) : (
                    <ul className="stack-sm" style={{ listStyle: "none", margin: 0, padding: 0 }}>
                        {o.issues.map((i) => (
                            <li key={`${i.path}|${i.viewport}`} className="stack-sm" style={{ borderTop: "1px solid var(--border-subtle)", paddingTop: 12 }} data-testid="responsive-issue">
                                <div className="row" style={{ flexWrap: "wrap", gap: 8 }}>
                                    <strong style={{ overflowWrap: "anywhere" }}>
                                        {i.path} on {label(i.viewport)}
                                    </strong>
                                    <Badge tone={i.kind === "fails" ? "danger" : "warning"}>{i.kind === "fails" ? "Fails on this screen size" : "Looks different"}</Badge>
                                    {i.finding && <Badge tone="danger">{i.finding.label}</Badge>}
                                </div>
                                {i.reason && (
                                    <span className="t-secondary" style={{ whiteSpace: "pre-line", overflowWrap: "anywhere" }}>
                                        {i.reason}
                                    </span>
                                )}
                                {i.shots.length > 0 && (
                                    <div className="row" style={{ flexWrap: "wrap", gap: 8 }}>
                                        {i.shots.map((s, n) => (
                                            <Shot key={s} id={s} alt={i.kind === "changed" ? (n === 0 ? `the new picture of ${i.path}` : `the difference on ${i.path}, in red`) : `${i.path} on ${label(i.viewport)} when it failed`} />
                                        ))}
                                    </div>
                                )}
                                <span className="t-meta">{i.kind === "fails" ? "It passes on desktop. The failed run on this screen size is kept with its evidence." : "Desktop, compared with the approved picture."} · {i.testKey}</span>
                            </li>
                        ))}
                    </ul>
                )}
            </section>
            <section className="card card-pad stack-sm" aria-labelledby="rui-grid" data-testid="responsive-grid">
                <div className="row" style={{ flexWrap: "wrap", gap: 8 }}>
                    <h3 className="t-card" id="rui-grid" style={{ margin: 0 }}>
                        Pages on each screen size
                    </h3>
                    <BadgeKey label="the grid’s words" entries={[...present].map((s) => ({ word: STATUS[s].label, text: STATUS[s].help }))} />
                </div>
                <p className="t-meta" style={{ margin: 0 }}>
                    {o.pages.length === 1 ? "1 page" : `${o.pages.length} pages`}
                    {run ? " in this run" : ` over ${o.runs === 1 ? "1 run" : `${o.runs} runs`}`}. The layout of each page is checked at each chosen size with its picture kept; a test repeated at another size keeps a picture only when it failed there.
                </p>
                <div style={{ overflowX: "auto" }}>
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
                                                        <div className="row" style={{ flexWrap: "wrap", gap: 6 }}>
                                                            <Badge tone={STATUS[c.status].tone}>{STATUS[c.status].label}</Badge>
                                                            {c.finding && !c.finding.verified && <span className="t-meta">{c.finding.label}</span>}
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
                            <li key={n}>{n}</li>
                        ))}
                    </ul>
                )}
            </section>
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
