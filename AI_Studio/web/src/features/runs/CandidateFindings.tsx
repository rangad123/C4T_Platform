import { ChevronRight, ExternalLink } from "lucide-react";
import { useMemo, useState, type FormEvent } from "react";
import { api, artifactUrl } from "../../api";
import { Modal } from "../../components/Modal";
import { Badge, Button, Callout, Disclosure } from "../../components/ui";
import { useHere } from "../auth/project-access";
import { TRACKER_LABEL, type Integration, type IssueLink } from "../integrations/types";
import { plural } from "../../lib/format";
import { refreshUnder, useFetch } from "../../lib/hooks";
import { describeApiError } from "../../lib/labels";
import { routes } from "../../lib/router";
import { externalHref } from "../../lib/url";
import { actionsOf, bucketOf, CAPTURE_WORD, CONFIDENCE_WORD, findingSections, replayText, reproductionText, SEVERITY_WORD, shotAlt, sourceText, stepText, type FindingRecord, type FindingsAnswer } from "./findings";
import { kindWord, operatorWord } from "./objectives";
import { foundBy } from "./run-text";
import "./findings.css";

const NONE = "This run has no findings to check: it found none, or the run is from before findings were recorded.";

/** What the finding checked, in words; the engine's reference to its source is under Evidence. */
function objectiveText(o: FindingRecord["finding"]["objective"]): string {
    if (!o) return "A planned test";
    // No operator: a planned test, naming the objective its source is (engine explore/finding-objective.ts).
    return o.operator ? `${kindWord(o.kind)} · ${operatorWord(o.operator)}` : `A planned test · ${kindWord(o.kind)}`;
}

const lowerFirst = (t: string) => t.charAt(0).toLowerCase() + t.slice(1);

/** Why a confirmed finding reads "Possible …, needs review" (findings/score.ts `label`): below high confidence, or a serious security issue not reproduced. */
const possibleWhy = (rv: FindingRecord["review"]): string =>
    rv.confidence !== "high"
        ? `It is confirmed, but its confidence is ${rv.confidence}, so it reads “Possible”: only a high-confidence finding is labelled Confirmed.`
        : "It is confirmed, but a critical or high security issue is labelled Confirmed only once the platform has reproduced it, so it reads “Possible”.";

const STATUS_TONE = { confirmed: "danger", review: "warning", rest: "neutral" } as const;

/** What a person may change: the actions the lifecycle allows them, a reason for Not a bug, and the issue it was filed as. */
interface Act {
    write: boolean;
    /** May run tests here: Check the fix runs the finding's test (findings/routes.ts). */
    run: boolean;
    tracker: Integration | undefined;
    onChanged: () => void;
    /** A Test Case Generation project shows no test scripts (case-agent.tsx): the finding's steps above are its test. */
    noScripts: boolean;
}

/** The issue a finding was filed as, a link to it in its tracker. */
function FiledAs({ link }: { link: IssueLink }) {
    return (
        <p className="t-meta" data-testid="finding-issue">
            Filed as{" "}
            <a href={externalHref(link.url)} target="_blank" rel="noreferrer">
                {TRACKER_LABEL[link.provider]} {link.externalId}
                <ExternalLink size={13} aria-hidden />
                <span className="sr-only"> (opens in a new tab)</span>
            </a>
        </p>
    );
}

function Actions({ rec, projectId, act }: { rec: FindingRecord; projectId: string; act: Act }) {
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState("");
    const [asking, setAsking] = useState(false);
    const [reason, setReason] = useState("");
    const [filed, setFiled] = useState<IssueLink | null>(rec.review.issue ?? null);
    const can = actionsOf(rec, act.tracker !== undefined);
    const checkFix = can.checkFix && act.run;
    if (!act.write || !(can.confirm || can.notABug || can.split || can.fileIssue || checkFix)) return filed ? <FiledAs link={filed} /> : null;

    async function run(go: () => Promise<unknown>): Promise<boolean> {
        setBusy(true);
        setError("");
        try {
            await go();
            return true;
        } catch (e) {
            setError(describeApiError(e));
            return false;
        } finally {
            setBusy(false);
        }
    }
    const move = (action: "confirm" | "not_a_bug" | "split", why?: string) =>
        run(() => api(`/projects/${projectId}/findings/${rec.id}/transition`, { method: "POST", body: { action, ...(why ? { reason: why } : {}) } })).then((ok) => {
            if (ok) act.onChanged();
            return ok;
        });
    // A person says the fix is in: the finding's test runs again on the application; only a passing check makes it Fixed (regression-service.ts).
    const askCheck = () => run(() => api(`/projects/${projectId}/findings/${rec.id}/transition`, { method: "POST", body: { action: "check_fix" } })).then((ok) => ok && act.onChanged());
    const fileIssue = () => run(async () => setFiled((await api<{ link: IssueLink }>(`/projects/${projectId}/findings/${rec.id}/issue`, { method: "POST", body: { integrationId: act.tracker!.id } })).link));
    function notABug(e: FormEvent) {
        e.preventDefault();
        if (!reason.trim()) return setError("Say why this is not a bug.");
        // A refusal keeps the dialog open with the server's sentence, so the person can try again.
        void move("not_a_bug", reason.trim()).then((ok) => ok && setAsking(false));
    }

    return (
        <div className="stack-sm">
            <div className="fnd-actions" role="group" aria-label="What to do with this finding">
                {can.confirm && (
                    <Button size="sm" variant="primary" disabled={busy} onClick={() => void move("confirm")}>
                        Confirm
                    </Button>
                )}
                {can.notABug && (
                    <Button size="sm" disabled={busy} onClick={() => { setError(""); setAsking(true); }}>
                        Not a bug
                    </Button>
                )}
                {can.split && (
                    <Button size="sm" disabled={busy} tip="Take this finding out of its group, so it is checked on its own." onClick={() => void move("split")}>
                        Split
                    </Button>
                )}
                {can.fileIssue && !filed && (
                    <Button size="sm" disabled={busy} tip={`Create an issue in ${TRACKER_LABEL[act.tracker!.kind]} (${act.tracker!.name}).`} onClick={() => void fileIssue()}>
                        File issue
                    </Button>
                )}
                {checkFix && (
                    <Button size="sm" disabled={busy} tip="Say the bug is fixed: its test runs again on the application, and the finding becomes Fixed only if every attempt passes." onClick={() => void askCheck()}>
                        Check the fix
                    </Button>
                )}
            </div>
            {filed && <FiledAs link={filed} />}
            {error && !asking && <Callout tone="danger">{error}</Callout>}
            {asking && (
                <Modal title="Not a bug" titleId={`fnd-nab-${rec.id}`} onClose={() => setAsking(false)} onSubmit={notABug} askBeforeDiscard>
                    <p className="t-secondary">{rec.finding.observed}</p>
                    <div className="field">
                        <label htmlFor={`fnd-reason-${rec.id}`}>Why is this not a bug?</label>
                        <textarea id={`fnd-reason-${rec.id}`} data-autofocus className="input" rows={3} maxLength={2000} value={reason} onChange={(e) => setReason(e.target.value)} />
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
        </div>
    );
}

function Finding({ rec, n, projectId, act }: { rec: FindingRecord; n: number; projectId: string; act: Act }) {
    const f = rec.finding;
    const ev = f.evidence;
    const rv = rec.review;
    const h = `run-finding-${n}`;
    // The source's own reference (a rule or requirement id), for someone tracing the finding back; a plan's "expected:N" says nothing more.
    const expected = rv.expected ?? f.expected;
    const ref = expected.source && !expected.source.startsWith("expected:") ? expected.source : (f.objective?.source ?? null);
    const shots = [...ev.screenshots, ...(rv.screenshots ?? [])];
    const requests = rv.requests?.length ? rv.requests : ev.requests;
    // The run's traces: the issue filed from this finding counts them and links here, and no other page lists them.
    const traces = (rv.evidence?.kept ?? []).filter((k) => k.kind === "trace");
    return (
        <li className={`fnd-item is-${f.capture}`} data-testid="finding" data-capture={f.capture} data-state={rec.state} aria-labelledby={h}>
            <div className="fnd-head">
                <h3 className="t-card fnd-title" id={h} data-testid="finding-observed">
                    {rv.headline ?? f.observed}
                </h3>
                <div className="fnd-badges">
                    <Badge tone={STATUS_TONE[bucketOf(rec)]}>
                        <span data-testid="finding-status">{rv.label}</span>
                    </Badge>
                    <Badge tone={rv.severity === "critical" || rv.severity === "high" ? "danger" : rv.severity === "medium" ? "warning" : "neutral"}>
                        <span data-testid="finding-severity">{SEVERITY_WORD[rv.severity]} severity</span>
                    </Badge>
                    {/* A kept failing check is the usual case; only a finding without one says so. */}
                    {f.capture !== "captured" && (
                        <Badge tone="neutral">
                            <span data-testid="finding-capture">{CAPTURE_WORD[f.capture]}</span>
                        </Badge>
                    )}
                </div>
            </div>
            <dl className="run-facts fnd-facts">
                <dt>What it checked</dt>
                <dd data-testid="finding-objective">{objectiveText(f.objective)}</dd>
                <dt>Steps in its test</dt>
                <dd>
                    {rv.steps.length ? (
                        <details className="disclosure">
                            <summary data-testid="finding-actions">
                                <ChevronRight size={16} className="chev" aria-hidden />
                                {plural(rv.steps.length, "step")}
                            </summary>
                            <ol className="fnd-steps" data-testid="finding-steps">
                                {rv.steps.map((s, i) => (
                                    <li key={i}>{stepText(s)}</li>
                                ))}
                            </ol>
                        </details>
                    ) : (
                        <span data-testid="finding-actions">{plural(f.actions.stepCount, "action")}</span>
                    )}
                </dd>
                {rv.account && (
                    <>
                        <dt>Signed in as</dt>
                        <dd data-testid="finding-account">{rv.account}</dd>
                    </>
                )}
                <dt>Expected</dt>
                <dd>
                    <span className="fnd-block" data-testid="finding-expected">
                        {expected.text}
                    </span>
                    <span className="t-meta fnd-block fnd-source" data-testid="finding-source">
                        {sourceText(expected.source)}
                    </span>
                </dd>
                <dt>Confidence</dt>
                <dd data-testid="finding-confidence">
                    <span className="fnd-conf">{CONFIDENCE_WORD[rv.confidence]}</span> · {lowerFirst(reproductionText(rv.reproduction, rv.fact))}
                </dd>
                {rv.cause && (
                    <>
                        <dt>Likely cause</dt>
                        <dd data-testid="finding-cause">
                            <Badge tone="neutral">
                                <span data-testid="finding-cause-label">{rv.cause.label}</span>
                            </Badge>{" "}
                            {rv.cause.text}
                        </dd>
                    </>
                )}
            </dl>
            {rv.label.startsWith("Possible ") && (
                <p className="t-secondary" data-testid="finding-possible-why">
                    {possibleWhy(rv)}
                </p>
            )}
            {shots.length > 0 && (
                <ul className="fnd-shots" data-testid="finding-screenshots">
                    {shots.map((id, i) => (
                        <li key={id}>
                            <a href={artifactUrl(id)} target="_blank" rel="noreferrer">
                                <img className="fnd-thumb" src={artifactUrl(id)} alt={shotAlt(i, shots.length)} loading="lazy" />
                                <span className="t-meta">Open larger</span>
                            </a>
                        </li>
                    ))}
                </ul>
            )}
            <details className="disclosure">
                <summary>
                    <ChevronRight size={16} className="chev" aria-hidden />
                    Evidence ({plural(shots.length, "screenshot")}, {plural(requests.length, "request")}, {plural(ev.console.length, "console line")})
                </summary>
                <div className="stack-sm fnd-evidence" data-testid="finding-evidence">
                    {ref && (
                        <p className="t-meta" data-testid="finding-reference">
                            Source reference: <span className="mono">{ref}</span>
                        </p>
                    )}
                    <ul className="fnd-replays" data-testid="finding-reasons">
                        <li>
                            {SEVERITY_WORD[rv.severity]} severity{rv.severityBasis ? `: ${rv.severityBasis}` : ""}
                        </li>
                        <li>
                            {CONFIDENCE_WORD[rv.confidence]}: {rv.confidenceBasis}
                        </li>
                    </ul>
                    {shots.length ? (
                        <p className="t-meta">Password fields and stored secrets are covered in the pictures above.</p>
                    ) : (
                        <p className="t-secondary" data-testid="finding-screenshots">
                            No screenshot was saved for this finding.
                        </p>
                    )}
                    {traces.length > 0 && (
                        <>
                            <h4 className="t-meta fnd-sub">Traces</h4>
                            <ul className="fnd-lines" data-testid="finding-traces">
                                {traces.map((t, i) => (
                                    <li key={t.id}>
                                        <a href={artifactUrl(t.id)} download>
                                            {traces.length === 1 ? "Detailed trace" : `Detailed trace ${i + 1}`}
                                        </a>
                                    </li>
                                ))}
                            </ul>
                        </>
                    )}
                    {requests.length > 0 && (
                        <>
                            <h4 className="t-meta fnd-sub">Requests</h4>
                            <ul className="fnd-lines" data-testid="finding-requests">
                                {requests.map((l, i) => (
                                    <li key={i}>{l}</li>
                                ))}
                            </ul>
                        </>
                    )}
                    {ev.console.length > 0 && (
                        <>
                            <h4 className="t-meta fnd-sub">Console</h4>
                            <ul className="fnd-lines" data-testid="finding-console">
                                {ev.console.map((l, i) => (
                                    <li key={i}>{l}</li>
                                ))}
                            </ul>
                        </>
                    )}
                    {f.replays.length > 0 && (
                        <ul className="fnd-replays">
                            {f.replays.map((r, i) => (
                                <li key={i}>{replayText(r)}</li>
                            ))}
                        </ul>
                    )}
                </div>
            </details>
            <p className="t-meta fnd-foot">
                {rec.testId && act.noScripts ? null : rec.testId ? (
                    <a href={routes.test(rec.testId)}>
                        Open the saved test <ChevronRight size={14} aria-hidden />
                    </a>
                ) : (
                    <span>Its saved test was deleted.</span>
                )}
                {rec.seenCount > 1 && <span> Seen in {plural(rec.seenCount, "run")}.</span>}
            </p>
            {/* How the latest Check the fix went: asked and running, still reproduces, or Fixed (its history line). */}
            {rv.fixCheck && (
                <p className="t-meta" role="status" data-testid="finding-fix-check">
                    {rv.fixCheck}
                    {rv.fixCheckJobId && (
                        <>
                            {" "}
                            <a href={routes.run(projectId, rv.fixCheckJobId)}>
                                Open the check <ChevronRight size={14} aria-hidden />
                            </a>
                        </>
                    )}
                </p>
            )}
            <Actions rec={rec} projectId={projectId} act={act} />
        </li>
    );
}

/**
 * On a finished exploration's page: what the AI found, in the order a person should look at it. Confirmed findings first, worst
 * severity first; then the ones that need a person's review; the rest folded by their state. Each shows its status (never "Confirmed"
 * below high confidence: the server's label), severity and confidence apart, how often it reproduced, its test's steps, thumbnails, the
 * likely cause with its label, and the actions the lifecycle allows a person who may change tests: Confirm, Not a bug (with a reason),
 * Split (out of its group) and File issue (to the first connected tracker). Anyone who can open the run can read them. An older run, or
 * one that found nothing, says so in one sentence when the project explores by objectives. A refusal from the server is shown as its
 * sentence. On an agent's page the results above say what was found: there the list is folded, under what a person can do in it.
 */
export function CandidateFindings({ projectId, jobId, agentId, byRules, explores }: { projectId: string; /** One run's findings… */ jobId?: string; /** …or one agent's (its agent page). */ agentId?: string; /** The run's (or the agent's last run's) Job.byRules, for foundBy. */ byRules?: boolean; /** The project explores by objectives. */ explores: boolean }) {
    const got = useFetch<FindingsAnswer>(`/projects/${projectId}/candidate-findings?${jobId ? `job=${encodeURIComponent(jobId)}` : `agent=${encodeURIComponent(agentId ?? "")}`}`);
    const here = useHere(projectId);
    const write = !here.why("ai_studio.tests.write");
    const mayRun = !here.why("ai_studio.tests.run");
    const trackers = useFetch<Integration[]>(write ? `/projects/${projectId}/integrations` : null);
    const codeHost = useFetch<{ connected: boolean }>(`/projects/${projectId}/code-host`);
    const noScripts = useFetch<{ caseAgent?: boolean }>(`/projects/${projectId}/testing-agents`).data?.caseAgent === true;
    const list = got.data?.findings ?? [];
    const sections = useMemo(() => findingSections(got.data?.findings ?? []), [got.data]);
    if (got.loading || (!got.data && !got.error)) return null;
    if (!got.error && list.length === 0 && !explores) return null;
    const onChanged = () => {
        void got.reload();
        // The agent's card, outcome and report above the list count this finding too.
        refreshUnder(`/projects/${projectId}/workspace`);
    };
    const act: Act = { write, run: mayRun, tracker: trackers.data?.[0], onChanged, noScripts };
    let n = 0;
    const rows = (rs: FindingRecord[]) => (
        <ul className="fnd-list">
            {rs.map((r) => (
                <Finding key={r.id} rec={r} n={n++} projectId={projectId} act={act} />
            ))}
        </ul>
    );
    // Said only where it explains something missing below: a confirmed bug without a cause, a finding that could be filed.
    const noCause = codeHost.data?.connected === false && sections.confirmed.some((r) => !r.review.cause);
    const fileable = write && list.some((r) => !r.review.issue && actionsOf(r, true).fileIssue);
    const body = (
        <>
            {got.error ? (
                <Callout tone="danger" actions={<Button size="sm" onClick={() => void got.reload()}>Try again</Button>}>
                    {describeApiError(got.error)}
                </Callout>
            ) : list.length === 0 ? (
                <p className="t-secondary" data-testid="run-findings-none">
                    {NONE}
                </p>
            ) : (
                <>
                    <p className="t-secondary">{foundBy(byRules)}</p>
                    {/* Unread, File issue is not offered: say why, or it looks as if no finding could be filed. */}
                    {fileable && trackers.error && !trackers.data && (
                        <p className="t-meta" data-testid="run-findings-trackers-unread">
                            File issue is not shown: the project’s issue trackers could not be read. <Button size="sm" variant="ghost" onClick={() => void trackers.reload()}>Try again</Button>
                        </p>
                    )}
                    {sections.confirmed.length > 0 && (
                        <div className="stack-sm" data-testid="findings-confirmed">
                            <h3 className="t-meta fnd-sub">Confirmed ({sections.confirmed.length})</h3>
                            {rows(sections.confirmed)}
                        </div>
                    )}
                    {sections.review.length > 0 && (
                        <div className="stack-sm" data-testid="findings-review">
                            <h3 className="t-meta fnd-sub">Needs manual review ({sections.review.length})</h3>
                            {rows(sections.review)}
                        </div>
                    )}
                    {sections.folded.map((g) => (
                        <details key={g.state} className="disclosure" data-testid="findings-folded" data-state={g.state}>
                            <summary>
                                <ChevronRight size={16} className="chev" aria-hidden />
                                {g.label} ({g.findings.length})
                            </summary>
                            {rows(g.findings)}
                        </details>
                    ))}
                    {fileable && trackers.data?.length === 0 && (
                        <p className="t-meta" data-testid="run-findings-no-tracker">
                            To file a finding as an issue, connect an issue tracker in <a href={routes.projectSettings(projectId, "connections")}>Settings → Connections</a>.
                        </p>
                    )}
                    {noCause && (
                        <p className="t-meta" data-testid="run-findings-no-repo">
                            To see the likely cause in the code, connect GitHub in <a href={routes.integrations}>Integrations</a>.
                        </p>
                    )}
                </>
            )}
        </>
    );
    // A list that could not be read stays open: it has Try again, and nothing above says it is missing.
    if (agentId && !got.error) {
        const label = `${write ? "Confirm, dismiss or file these problems" : "The evidence for each problem"} (${list.length})`;
        return (
            <section aria-label={label} data-testid="run-findings">
                <Disclosure label={label}>
                    <div className="stack-sm">{body}</div>
                </Disclosure>
            </section>
        );
    }
    return (
        <section className="card card-pad stack-sm" aria-labelledby="run-findings-h" data-testid="run-findings">
            <h2 className="t-section" id="run-findings-h">
                Findings to check{list.length ? ` (${list.length})` : ""}
            </h2>
            {body}
        </section>
    );
}
