import { ArrowLeft, ShieldCheck, ShieldOff, Sparkles } from "lucide-react";
import { Fragment, type ReactNode } from "react";
import type { Job } from "../../../api";
import { RunProgress } from "../RunStatus";
import { Callout, EmptyState, ErrorState, ListSkeleton } from "../../../components/ui";
import { isActive, SEVERITY } from "../../../lib/labels";
import { useFetch, useOnFinish } from "../../../lib/hooks";
import { routes } from "../../../lib/router";
import { useCan } from "../../auth/permissions";
import { AREA_TITLE, areaWords, checkOfFinding, isStateful, notListed, splitProblem, type SecurityArea, type SecurityCheckItem, type SecurityFindingItem, type SecurityOutcome, type Severity } from "../../../../../src/platform/agent-outcomes/security-words.js";
import { agentInputsHref, type AgentInputs } from "../../requirements/AgentInputs";
import { sec } from "../../security/security";
import type { AgentView } from "../registry";
import { RunAgentLink } from "../Preflight";
import { Fold, plural, ResultCard, ResultGroup, ResultList, type ResultRow } from "../Results";

const ID = "security";

/** GET /api/projects/:id/workspace/security/outcome (src/platform/agent-outcomes/security.ts). */
type Outcome = Pick<SecurityOutcome, "runs" | "checks" | "findings">;

/** What each area covers, in the page's order. */
const AREA_WHAT: Record<SecurityArea, string> = {
    access: "Pages and API calls meant for one account stay closed to lesser accounts and visitors.",
    headers: "Browser protection headers, session cookie flags, cross-origin access and the certificate.",
    exposure: "Secret files, backups, version banners and folder listings that should not be public.",
    behaviour: "A sign-in secret in an API answer and a stated sign-in limit: checks made from what the application did.",
};
const AREAS = Object.keys(AREA_WHAT) as SecurityArea[];
const ORDER = Object.keys(SEVERITY);
const LIST = { listStyle: "none", margin: 0, padding: 0 } as const;
const sevOf = (s: string | null) => (s && s in SEVERITY ? (s as Severity) : null);
const line = (...parts: Array<string | false | null>) => parts.filter(Boolean).join(" · ");

interface Row extends ResultRow {
    severity: Severity | null;
}
const row = (r: ResultRow, severity: Severity | null): Row => ({ ...r, severity, badge: severity ? SEVERITY[severity] : undefined });
const worstFirst = (rows: Row[]) => rows.sort((a, b) => ORDER.indexOf(a.severity ?? "low") - ORDER.indexOf(b.severity ?? "low"));

/** "- [high] Someone can open /admin…" → the sentence a run's message says it in, and the advice after it. */
function said(reason: string | null): { what: string; fix: string | null } {
    const [body = "", fix] = (reason ?? "").split(/\nHow to fix: /);
    return { what: /^- \[\w+\] (.+)$/m.exec(body)?.[1] ?? body, fix: fix ?? null };
}

const Steps = ({ steps }: { steps: string[] }) => (
    <ol className="t-secondary" style={{ margin: 0, paddingLeft: 20 }} aria-label="Steps to see it again">
        {steps.map((s, i) => (
            <li key={i} style={{ overflowWrap: "anywhere" }}>
                {s}
            </li>
        ))}
    </ol>
);

/** A check's problems, one row each. `seenIn`: the link to the run it was seen in. */
function rowsOf(c: SecurityCheckItem, seenIn: (c: SecurityCheckItem) => ReactNode, f?: SecurityFindingItem): Row[] {
    const older = c.notAgain && "from an older run";
    if (isStateful(c.area)) {
        const { what, fix } = said(c.reason);
        return [
            row(
                {
                    id: c.testId,
                    title: c.problemTitle ?? c.title,
                    where: line(AREA_TITLE[c.area], ...c.where, older),
                    what: what || f?.observed,
                    fix: fix ?? (c.area === "access" ? "Refuse it on the server for this account or visitor. If it is meant to be open, mark it not a bug." : f && `Change the application so that this is true: ${f.expected}`),
                    details: (
                        <>
                            {f ? <Verified f={f} /> : <span>{c.finding?.label ?? "Not verified yet"}</span>}
                            {!f && <Steps steps={c.steps ?? c.requested.map((r) => `Request ${r}`)} />}
                            {seenIn(c)}
                        </>
                    ),
                },
                c.severity,
            ),
        ];
    }
    return c.problems.map((p, n) => {
        const { what, fix } = splitProblem(p.text);
        return row(
            {
                id: `${c.testId}-${n}`,
                title: p.title,
                where: line(AREA_TITLE[c.area], p.where.join(", "), older),
                what,
                fix,
                details: (
                    <>
                        <span>A fixed rule read this from the server’s answer, so it needs no second look.</span>
                        {c.requested.length > 0 && (
                            <dl className="ws-inputs">
                                <dt>The check asked for</dt>
                                <dd className="mono" style={{ overflowWrap: "anywhere" }}>
                                    {c.requested.join(", ")}
                                </dd>
                            </dl>
                        )}
                        {seenIn(c)}
                    </>
                ),
            },
            p.severity,
        );
    });
}

/** What a confirmed finding should have done, what it did and how to see it again. */
const Verified = ({ f }: { f: SecurityFindingItem }) => (
    <dl className="ws-inputs" data-testid="security-finding">
        <dt>State</dt>
        <dd>
            {f.label}
            {f.reproduced.of > 0 && `: failed the same way in ${f.reproduced.same} of ${f.reproduced.of} repeats`}
        </dd>
        <dt>Expected</dt>
        <dd style={{ overflowWrap: "anywhere" }}>{f.expected}</dd>
        <dt>Found</dt>
        <dd style={{ whiteSpace: "pre-line", overflowWrap: "anywhere" }}>{f.observed}</dd>
        <dt>Steps</dt>
        <dd>
            <Steps steps={f.steps} />
        </dd>
    </dl>
);

/** What the agent checked, the problems it found and its verified findings, over all its runs or for one (`run`). */
function OutcomeBody({ projectId, run }: { projectId: string; run?: string }) {
    const can = useCan();
    const roles = useFetch<{ roles: unknown[] }>(`/projects/${projectId}/roles`);
    const runs = useFetch<Job[]>(`/projects/${projectId}/workspace/${ID}/runs`, (d) => (isActive(d?.[0]?.status) ? 2000 : null));
    const job = run ? runs.data?.find((j) => j.jobId === run) : runs.data?.[0];
    const active = isActive(job?.status);
    const outcome = useFetch<Outcome>(`/projects/${projectId}/workspace/${ID}/outcome${run ? `?run=${encodeURIComponent(run)}` : ""}`, () => (active ? 3000 : null));
    useOnFinish(active, () => void outcome.reload());
    if (!outcome.data && !outcome.error) return <ListSkeleton rows={4} />;
    if (!outcome.data) return <ErrorState error={{ title: "What the Security agent found could not be loaded", body: outcome.error?.message ?? "" }} onRetry={() => void outcome.reload()} />;
    const o = outcome.data;
    const progress = job ? <RunProgress job={job} onChanged={() => void runs.reload()} /> : null;
    const assessment = can("ai_studio.security.use") ? (
        <p className="t-meta" data-testid="security-assessment-link">
            <ShieldCheck size={14} aria-hidden style={{ verticalAlign: "-2px", marginRight: 6 }} />
            These are read-only checks. A full, authorised assessment of the application is made in the <a href={sec.overview(projectId)}>Security Assessment</a>.
        </p>
    ) : null;
    if (!o.checks.length)
        return (
            <div className="stack" data-testid="security-outcome">
                {progress}
                <div className="card">
                    <EmptyState
                        icon={ShieldOff}
                        title={o.runs ? "No security checks yet" : "Not run yet"}
                        actions={
                            !run && !active ? (
                                <RunAgentLink projectId={projectId} href={routes.newProject({ project: projectId, agent: ID })} icon={Sparkles} testId="outcome-run-blocked">
                                    Run the checks
                                </RunAgentLink>
                            ) : undefined
                        }
                    >
                        It reads the application’s security headers, cookies, exposed files and certificate, and with test accounts checks that restricted pages stay closed.
                    </EmptyState>
                </div>
                {assessment}
            </div>
        );
    // The check's own run: on a run's page it is that run, so the title is plain text.
    const name = (c: SecurityCheckItem, text: string) => (run || !c.jobId ? text : <a href={routes.projectAgentRun(projectId, ID, c.jobId)}>{text}</a>);
    const seenIn = (c: SecurityCheckItem) => !run && c.jobId && <span>{name(c, "Open the run it was seen in")}</span>;
    const findingOf = (c: SecurityCheckItem) => o.findings.find((f) => checkOfFinding(o, f) === c);
    const found = o.checks.filter((c) => c.result === "problem" && !c.dismissed);
    const toConfirm = found.filter((c) => isStateful(c.area) && !c.finding?.verified);
    // A confirmed finding whose check passes now stays open until someone marks it fixed (the headline says it too).
    const stillOpen = o.findings.filter((f) => !found.some((c) => findingOf(c) === f));
    const fix = worstFirst([
        ...found.filter((c) => !toConfirm.includes(c)).flatMap((c) => rowsOf(c, seenIn, findingOf(c))),
        ...stillOpen.map((f) =>
            row(
                {
                    id: f.id,
                    title: f.title,
                    where: line(AREA_TITLE[f.area], "not seen in the newest check"),
                    what: f.observed,
                    fix: "It was confirmed before and its check does not fail now. Mark it fixed if it is, and it leaves this list.",
                    details: <Verified f={f} />,
                },
                sevOf(f.severity),
            ),
        ),
    ]);
    const confirm = worstFirst(toConfirm.flatMap((c) => rowsOf(c, seenIn)));
    const dismissed = o.checks.filter((c) => c.dismissed).flatMap((c) => rowsOf(c, seenIn).map((r) => ({ ...r, badge: undefined, where: <span data-testid="security-dismissed">{c.dismissed}</span> })));
    const passed = o.checks.filter((c) => c.result === "passed");
    const noResult = o.checks.filter((c) => c.result === "could-not-check" || c.result === "not-run");
    const again = o.checks.filter((c) => c.notAgain);
    const more = found.reduce((n, c) => n + notListed(c), 0);
    const noAccounts = roles.data?.roles.length === 0 && !o.checks.some((c) => c.area === "access");
    const title = fix.length ? `${plural(fix.length, "thing")} to fix` : confirm.length ? "Nothing confirmed to fix" : noResult.length === o.checks.length ? "No results yet" : "Nothing to fix";
    return (
        <div className="stack" data-testid="security-outcome">
            {active && progress}
            {!active && noResult.length + again.length > 0 && (
                <Callout tone="warning" title="Not everything was checked">
                    {[noResult.length > 0 && `${plural(noResult.length, "check")} gave no result.`, again.length > 0 && `For ${plural(again.length, "check")} the newest run gave none, so an older result is shown.`].filter(Boolean).join(" ")} See why under “Not checked”, then run the agent again.
                </Callout>
            )}
            <ResultCard
                id="security-results"
                testId="security-results"
                title={title}
                summaryTestId="security-checked"
                summary={`Checked: ${AREAS.filter((a) => o.checks.some((c) => c.area === a && (c.result === "passed" || c.result === "problem"))).map(areaWords).join("; ") || "nothing yet"}. ${passed.length} of ${plural(o.checks.length, "check")} passed.`}
            >
                {fix.length > 0 && <ResultList rows={fix} testId="security-problem" />}
                {more > 0 && (
                    <p className="t-meta" style={{ margin: 0 }} data-testid="security-more">
                        {plural(more, "more problem was", "more problems were")} found than can be listed. Fix these, then run the agent again to see the rest.
                    </p>
                )}
                <ResultGroup title="Still to be confirmed" testId="security-to-confirm" rowTestId="security-unconfirmed" note="These depend on the test accounts and their data, so each counts once the same check has failed again." rows={confirm} />
                {noAccounts && (
                    <p className="t-meta" style={{ margin: 0 }} data-testid="security-no-accounts">
                        Access control was not checked: add test accounts in <a href={routes.projectSettings(projectId, "accounts")}>Settings</a>.
                    </p>
                )}
            </ResultCard>
            <section className="card card-pad stack-sm" aria-label="The other checks">
                <Fold label="What passed" count={passed.length} testId="security-passed">
                    <div className="stack">
                        {AREAS.map((a) => {
                            const list = passed.filter((c) => c.area === a);
                            if (!list.length) return null;
                            return (
                                <div key={a} className="stack-sm" data-testid={`security-area-${a}`}>
                                    <h4 className="t-card" style={{ margin: 0 }}>
                                        {AREA_TITLE[a]} ({list.length})
                                    </h4>
                                    <p className="t-meta" style={{ margin: 0 }}>
                                        {AREA_WHAT[a]}
                                    </p>
                                    {(a === "access" ? (["web", "api"] as const) : [null]).map((l) => {
                                        const part = l ? list.filter((c) => c.layer === l) : list;
                                        if (!part.length) return null;
                                        return (
                                            <Fragment key={l ?? "all"}>
                                                {l && (
                                                    <h5 className="t-meta" style={{ margin: 0, fontWeight: "var(--fw-semibold)" }} data-testid={`security-access-${l}`}>
                                                        {l === "api" ? "API calls" : "Pages"}
                                                    </h5>
                                                )}
                                                <ul style={{ margin: 0, paddingLeft: 20 }}>
                                                    {part.map((c) => (
                                                        <li key={c.testId} data-testid="security-check" style={{ overflowWrap: "anywhere" }}>
                                                            {name(c, c.title)}
                                                            {c.reason && <div className="t-meta" style={{ whiteSpace: "pre-line" }}>{c.reason}</div>}
                                                        </li>
                                                    ))}
                                                </ul>
                                            </Fragment>
                                        );
                                    })}
                                </div>
                            );
                        })}
                    </div>
                </Fold>
                <Fold label="Not checked" count={noResult.length + again.length} testId="security-not-checked">
                    <ul className="stack-sm" style={LIST}>
                        {[...noResult, ...again].map((c) => (
                            <li key={c.testId} style={{ overflowWrap: "anywhere" }}>
                                {name(c, c.title)}
                                <span className="t-meta" style={{ display: "block", whiteSpace: "pre-line" }}>
                                    {c.notAgain ? `An older result is shown. The newest run: ${c.notAgain}` : (c.reason ?? "The run ended before this check.")}
                                </span>
                            </li>
                        ))}
                    </ul>
                </Fold>
                <Fold label="Marked not a bug" count={dismissed.length} testId="security-not-a-bug">
                    <ResultList rows={dismissed} />
                </Fold>
                {assessment}
            </section>
            {/* What a finished run did is of less interest than what it found. */}
            {!active && progress}
        </div>
    );
}

function Outcome({ projectId }: { projectId: string }) {
    return <OutcomeBody projectId={projectId} />;
}

/** One run: what it checked and found, this agent's items only. */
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

/** Its inputs: the address it reads, and the test accounts its access checks use. */
function Setup({ projectId }: { projectId: string }) {
    const inputs = useFetch<AgentInputs>(`/projects/${projectId}/agent-inputs`);
    const roles = useFetch<{ roles: unknown[] }>(`/projects/${projectId}/roles`);
    if (inputs.loading) return <ListSkeleton rows={3} />;
    const d = inputs.data;
    if (!d) return <ErrorState error={{ title: "What this agent uses could not be loaded", body: inputs.error?.message ?? "" }} onRetry={() => void inputs.reload()} />;
    const n = roles.data?.roles.length ?? 0;
    return (
        <section className="card card-pad stack-sm" data-testid="agent-setup">
            <p className="t-secondary">It mostly reads what the application sends and never attacks or floods it. When your requirements state a sign-in limit and data changes are allowed in an authorised environment, it tries that limit once on a new account it makes.</p>
            <dl className="ws-inputs">
                <dt>Application address</dt>
                <dd>
                    {d.application?.url || "None yet"} · <a href={routes.projectSettings(projectId, "general")}>Settings → General</a>
                </dd>
                <dt>API calls</dt>
                <dd>
                    {d.openApiUrl ? `Its access checks also call the API described at ${d.openApiUrl}` : "Its access checks call the API calls found so far; an OpenAPI document adds the rest"} · <a href={agentInputsHref(projectId)}>Requirements</a>
                </dd>
                <dt>Test accounts</dt>
                <dd>
                    {!roles.data ? (roles.error ? "Could not be read" : "Reading…") : n === 0 ? "None: the access checks are left out; the other checks still run" : `${n === 1 ? "1 account" : `${n} accounts`}, for the access checks`} · <a href={routes.projectSettings(projectId, "accounts")}>Settings → Sign-in</a>
                </dd>
            </dl>
        </section>
    );
}

export const view: AgentView = { Outcome, Run, Setup };
