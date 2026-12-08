import "./bug-page.css";
import { ArrowLeft, ExternalLink, Pencil } from "lucide-react";
import { useEffect, useId, useState, type FormEvent, type ReactNode } from "react";
import { Badge, Button, ErrorState, ListSkeleton } from "../../components/ui";
import { Modal } from "../../components/Modal";
import { friendlyError, SEVERITY } from "../../lib/labels";
import { relativeTime } from "../../lib/format";
import { useFetch } from "../../lib/hooks";
import { routes, useRoute } from "../../lib/router";
import { bugPath, triageApi, triagePath } from "./api";
import { BugForm } from "./BugForm";
import {
    CATEGORIES,
    CATEGORY_WORDS,
    PRIORITIES,
    SEVERITIES,
    SEVERITY_WORDS,
    STATUS_TONE,
    STATUS_WORDS,
    type BugDetail,
    type DecisionAction,
    type DecisionInput,
    type Decision,
    type Person,
} from "./types";

const NO_MEMBERS = "Add people to this project in Settings, Members.";

function PersonSelect({ id, team, value, onChange, disabled, invalid }: { id: string; team: Person[]; value: string; onChange: (id: string) => void; disabled?: boolean; invalid?: boolean }) {
    return (
        <select id={id} className="input" value={value} disabled={disabled} onChange={(e) => onChange(e.target.value)} aria-invalid={invalid || undefined}>
            <option value="">Choose a person</option>
            {team.map((p) => (
                <option key={p.id} value={p.id}>
                    {p.name}
                </option>
            ))}
        </select>
    );
}

/** Sends one decision; true when the server took it. */
type Decide = (input: DecisionInput) => Promise<boolean>;

/** The decision bar, in the order a bug moves; the plain words people see. */
const BAR: [DecisionAction, string][] = [
    ["APPROVE", "Approve triage"],
    ["START", "Start work"],
    ["MARK_FIXED", "Mark fixed"],
    ["SEND_RETEST", "Send for retest"],
    ["VERIFY", "Passed retest"],
    ["CLOSE", "Close bug"],
    ["RESUME", "Back to review"],
    ["UNDO", "Undo"],
    ["REOPEN", "Reopen"],
    ["REQUEST_INFO", "Ask for information"],
    ["NOT_A_BUG", "Not a bug"],
];
const NOTE_ASK: Partial<Record<DecisionAction, string>> = {
    REOPEN: "Why is it being reopened?",
    REQUEST_INFO: "What information is needed?",
    NOT_A_BUG: "Why is it not a bug?",
};

const VERB: Record<DecisionAction, string> = {
    EDIT: "Edited the bug",
    SET_CATEGORY: "Changed the category",
    SET_SEVERITY: "Changed the severity",
    SET_PRIORITY: "Changed the priority",
    ACCEPT_RECOMMENDATION: "Accepted an AI suggestion",
    REJECT_RECOMMENDATION: "Rejected an AI suggestion",
    ACCEPT_MATCH: "Marked it a duplicate",
    REJECT_MATCH: "Rejected a suggested duplicate",
    APPROVE: "Approved triage",
    ASSIGN: "Assigned it",
    START: "Started work",
    MARK_FIXED: "Marked it fixed",
    SEND_RETEST: "Sent it for retest",
    VERIFY: "Passed the retest",
    REOPEN: "Reopened it",
    CLOSE: "Closed it",
    REQUEST_INFO: "Asked for information",
    RESUME: "Moved it back to review",
    NOT_A_BUG: "Marked it not a bug",
    UNDO: "Undid the outcome",
    EXTERNAL_ISSUE: "Updated the Jira issue",
};
const word = (v: string | null): string | null => (v === null ? null : ((STATUS_WORDS as Record<string, string>)[v] ?? (SEVERITY_WORDS as Record<string, string>)[v] ?? (CATEGORY_WORDS as Record<string, string>)[v] ?? v));
const and = (xs: string[]) => (xs.length < 2 ? xs.join("") : `${xs.slice(0, -1).join(", ")} and ${xs[xs.length - 1]}`);
const bugHref = (projectId: string, bugId: string) => routes.triageBug(projectId, bugId);

/** One decision as a sentence; person ids resolve from the people this page knows. */
export function decisionSentence(d: Decision, people: Map<string, string>): string {
    const verb = VERB[d.action] ?? d.action;
    if (d.action === "SET_CATEGORY" || d.action === "SET_SEVERITY" || d.action === "SET_PRIORITY") return `${verb} from ${word(d.fromValue) ?? "not set"} to ${word(d.toValue) ?? "not set"}`;
    if (d.action === "ASSIGN" || d.action === "SEND_RETEST") {
        const who = d.toValue ? people.get(d.toValue) : undefined;
        return who ? `${verb} to ${who}` : verb;
    }
    if (d.action === "EXTERNAL_ISSUE") return d.toValue ? `${verb} (${d.toValue})` : verb;
    const isStatus = (v: string | null) => v !== null && v in STATUS_WORDS;
    return isStatus(d.fromValue) && isStatus(d.toValue) ? `${verb} (${word(d.fromValue)} to ${word(d.toValue)})` : verb;
}

export function BugPage({ projectId, bugId }: { projectId: string; bugId: string }) {
    const route = useRoute();
    const fetched = useFetch<BugDetail>(bugPath(projectId, bugId));
    const people = useFetch<{ people: Person[] }>(`${triagePath(projectId)}/assignees`);
    const [own, setOwn] = useState<BugDetail>();
    const [busy, setBusy] = useState(false);
    const [failure, setFailure] = useState<string | null>(null);
    const [editing, setEditing] = useState(false);
    useEffect(() => {
        setOwn(undefined);
        setFailure(null);
    }, [bugId]);

    const detail = own ?? fetched.data;
    if (fetched.error && !detail) return <ErrorState error={friendlyError(fetched.error.message)} onRetry={() => void fetched.reload()} />;
    if (!detail) return <ListSkeleton rows={6} />;

    /** Every change goes through here: the page re-renders from the server's answer, and a refusal is shown as the server gave it. */
    const act = async (call: () => Promise<BugDetail>, report: (m: string | null) => void = setFailure) => {
        setBusy(true);
        report(null);
        try {
            setOwn(await call());
        } catch (e) {
            report((e as Error).message);
            throw e;
        } finally {
            setBusy(false);
        }
    };
    const decide: Decide = (input) => act(() => triageApi.decide(projectId, bugId, input)).then(
        () => true,
        () => false,
    );
    const can = new Set(detail.allowedActions);
    const o = detail.settings.options;
    const team = people.data?.people ?? [];
    const names = new Map<string, string>(team.map((p) => [p.id, p.name]));
    for (const p of [detail.assignee, detail.retester, ...detail.decisions.map((d) => d.actor)]) if (p) names.set(p.id, p.name);
    const back = routes.triage(projectId, route.query.toString());

    return (
        <div className="bug-page stack">
            <header className="bug-head">
                <a className="bug-back" href={back}>
                    <ArrowLeft size={16} aria-hidden />
                    Back to bug triage
                </a>
                <div className="bug-title-row">
                    <h1 className="t-page">
                        <span className="mono bug-ref">{detail.ref}</span> {detail.title}
                    </h1>
                    {can.has("EDIT") && (
                        <Button icon={Pencil} onClick={() => setEditing(true)}>
                            Edit
                        </Button>
                    )}
                </div>
                <div className="row">
                    <Badge tone={STATUS_TONE[detail.status]}>{STATUS_WORDS[detail.status]}</Badge>
                    {detail.severity && <Badge tone={SEVERITY[detail.severity].tone}>{SEVERITY_WORDS[detail.severity]} severity</Badge>}
                    {detail.priority && <Badge>{detail.priority}</Badge>}
                    {detail.externalRef && <span className="t-meta">Reference {detail.externalRef}</span>}
                </div>
            </header>

            <ReportSection detail={detail} />
            <TriageSection detail={detail} projectId={projectId} can={can} busy={busy} decide={decide} />
            {o.assignment && <AssignmentSection detail={detail} team={team} loading={people.loading} can={can} busy={busy} decide={decide} />}
            <HistorySection detail={detail} names={names} />
            <JiraSection detail={detail} can={can.has("EXTERNAL_ISSUE")} busy={busy} act={act} projectId={projectId} bugId={bugId} />
            <DecisionBar detail={detail} team={team} busy={busy} failure={failure} decide={decide} />

            {editing && (
                <BugForm
                    projectId={projectId}
                    bug={detail}
                    onClose={() => setEditing(false)}
                    onSaved={(saved: BugDetail) => {
                        setOwn(saved);
                        setEditing(false);
                    }}
                />
            )}
        </div>
    );
}

function Section({ title, extra, children }: { title: string; extra?: ReactNode; children: ReactNode }) {
    const id = useId();
    return (
        <section className="card card-pad bug-section" aria-labelledby={id}>
            <div className="bug-section-head">
                <h2 className="t-section" id={id}>
                    {title}
                </h2>
                {extra}
            </div>
            {children}
        </section>
    );
}

interface Part {
    detail: BugDetail;
    can: Set<DecisionAction>;
    busy: boolean;
    decide: Decide;
}

const NOT_GIVEN = "Not given";

function ReportSection({ detail }: { detail: BugDetail }) {
    const facts: [string, string | null][] = [
        ["Steps", detail.steps],
        ["Expected", detail.expected],
        ["Actual", detail.actual],
        ["Environment", detail.environment],
        ["Area", detail.area],
        ["Reporter", detail.reporter],
    ];
    return (
        <Section title="Bug report">
            <div className="stack-sm">
                {detail.description && <p className="bug-text">{detail.description}</p>}
                <dl className="bug-facts">
                    {facts.map(([k, v]) => (
                        <div key={k}>
                            <dt>{k}</dt>
                            <dd className="bug-text">{v?.trim() || NOT_GIVEN}</dd>
                        </div>
                    ))}
                </dl>
            </div>
        </Section>
    );
}

/** The values as filed beside the values after AI triage, each AI value with the AI's reason; a person may still change category, severity and priority. */
function TriageSection({ detail, projectId, can, busy, decide }: Part & { projectId: string }) {
    const o = detail.settings.options;
    const pick = (action: "SET_CATEGORY" | "SET_SEVERITY" | "SET_PRIORITY", label: string, value: string | null, options: readonly (readonly [string, string])[]) =>
        can.has(action) ? (
            <select className="input" aria-label={`Change ${label.toLowerCase()}`} value={value ?? ""} disabled={busy} onChange={(e) => e.target.value && void decide({ action, value: e.target.value })}>
                <option value="" disabled>
                    Choose
                </option>
                {options.map(([v, w]) => (
                    <option key={v} value={v}>
                        {w}
                    </option>
                ))}
            </select>
        ) : (
            <span className="bug-value">{word(value) ?? "Not set"}</span>
        );
    const rows: Array<{ key: keyof BugDetail["why"]; label: string; filed: string | null; after: ReactNode } | false> = [
        o.category && { key: "category", label: "Category", filed: word(detail.filed.category), after: pick("SET_CATEGORY", "Category", detail.category, CATEGORIES.map((c) => [c, CATEGORY_WORDS[c]] as const)) },
        o.severity && { key: "severity", label: "Severity", filed: word(detail.filed.severity), after: pick("SET_SEVERITY", "Severity", detail.severity, SEVERITIES.map((v) => [v, SEVERITY_WORDS[v]] as const)) },
        o.priority && { key: "priority", label: "Priority", filed: detail.filed.priority, after: pick("SET_PRIORITY", "Priority", detail.priority, PRIORITIES.map((p) => [p, p] as const)) },
        o.rootCause && { key: "rootCause", label: "Root cause", filed: null, after: <span className="bug-text">{detail.rootCause ?? "Not set"}</span> },
        o.duplicates && {
            key: "duplicateOf",
            label: "Duplicate of",
            filed: null,
            after: detail.duplicateOf ? <a href={bugHref(projectId, detail.duplicateOf.id)}>{detail.duplicateOf.ref}</a> : <span>None</span>,
        },
    ];
    const shown = rows.filter((r) => r !== false);
    if (!shown.length) return null;
    return (
        <Section title="Triage">
            <div className="stack-sm">
                {!detail.analysed && <p className="t-secondary">Not analysed by the AI yet. Run AI triage on the Bug triage page.</p>}
                <div className="bug-table-wrap">
                    <table className="bug-table bug-triage" data-testid="triage-result">
                        <thead>
                            <tr>
                                <td />
                                <th scope="col">As filed</th>
                                <th scope="col">After AI triage</th>
                            </tr>
                        </thead>
                        <tbody>
                            {shown.map((r) => (
                                <tr key={r.key} data-field={r.key}>
                                    <th scope="row">{r.label}</th>
                                    {/* A report is filed without a root cause or a duplicate. */}
                                    <td>{r.key === "rootCause" || r.key === "duplicateOf" ? "—" : (r.filed ?? "Not set")}</td>
                                    <td>
                                        <div className="bug-after">
                                            {r.after}
                                            {detail.why[r.key] && <span className="t-secondary">{detail.why[r.key]}</span>}
                                        </div>
                                    </td>
                                </tr>
                            ))}
                        </tbody>
                    </table>
                </div>
            </div>
        </Section>
    );
}

function AssignmentSection({ detail, team, loading, can, busy, decide }: Part & { team: Person[]; loading: boolean }) {
    const id = useId();
    const [pick, setPick] = useState(detail.assignee?.id ?? "");
    useEffect(() => setPick(detail.assignee?.id ?? ""), [detail.assignee?.id]);
    const mayAssign = can.has("ASSIGN");
    return (
        <Section title="Developer assignment">
            <div className="stack-sm">
                <p className="bug-value">{detail.assignee ? detail.assignee.name : "Not assigned yet."}</p>
                {!loading && team.length === 0 ? (
                    <p className="t-secondary">{NO_MEMBERS}</p>
                ) : (
                    mayAssign && (
                        <div className="bug-assign">
                            <div className="field">
                                <label htmlFor={id}>Assign to</label>
                                <PersonSelect id={id} team={team} value={pick} disabled={busy} onChange={setPick} />
                            </div>
                            <Button disabled={busy || !pick || pick === detail.assignee?.id} onClick={() => void decide({ action: "ASSIGN", assigneeId: pick })}>
                                Assign
                            </Button>
                        </div>
                    )
                )}
            </div>
        </Section>
    );
}

function HistorySection({ detail, names }: { detail: BugDetail; names: Map<string, string> }) {
    return (
        <Section title="History">
            <div className="stack-sm">
                <h3 className="bug-sub">Retest rounds</h3>
                {detail.retestRounds.length ? (
                    <div className="bug-table-wrap">
                        <table className="bug-table">
                            <thead>
                                <tr>
                                    <th scope="col">Round</th>
                                    <th scope="col">Retester</th>
                                    <th scope="col">Sent by</th>
                                    <th scope="col">Sent</th>
                                    <th scope="col">Result</th>
                                    <th scope="col">Note</th>
                                </tr>
                            </thead>
                            <tbody>
                                {detail.retestRounds.map((r) => (
                                    <tr key={r.round}>
                                        <td>{r.round}</td>
                                        <td>{r.retester?.name ?? "Not known"}</td>
                                        <td>{r.sentBy?.name ?? "Not known"}</td>
                                        <td>{relativeTime(r.sentAt)}</td>
                                        <td>{r.result === "verified" ? "Passed" : r.result === "reopened" ? "Reopened" : "Waiting"}</td>
                                        <td>{r.note ?? ""}</td>
                                    </tr>
                                ))}
                            </tbody>
                        </table>
                    </div>
                ) : (
                    <p className="t-secondary">Not sent for retest yet.</p>
                )}
                <h3 className="bug-sub">Decision history</h3>
                {detail.decisions.length ? (
                    <ol className="list bug-log">
                        {detail.decisions.map((d) => (
                            <li key={d.id}>
                                <span>{decisionSentence(d, names)}.</span>
                                <span className="t-meta">
                                    {d.actor ? `${d.actor.name}, ` : ""}
                                    {relativeTime(d.createdAt)}
                                </span>
                                {d.note && <span className="t-secondary bug-text">{d.note}</span>}
                            </li>
                        ))}
                    </ol>
                ) : (
                    <p className="t-secondary">No decisions yet.</p>
                )}
            </div>
        </Section>
    );
}

const JIRA_KEY = /^[A-Z][A-Z0-9_]+-\d+$/;

function JiraSection({ detail, can, busy, act, projectId, bugId }: { detail: BugDetail; can: boolean; busy: boolean; act: (call: () => Promise<BugDetail>, report: (m: string | null) => void) => Promise<void>; projectId: string; bugId: string }) {
    const id = useId();
    const [key, setKey] = useState("");
    const [bad, setBad] = useState(false);
    // Jira's refusals stay in this section, where a phone reader is looking.
    const [problem, setProblem] = useState<string | null>(null);
    const j = detail.jira;
    const link = (e: FormEvent) => {
        e.preventDefault();
        const k = key.trim().toUpperCase();
        if (!JIRA_KEY.test(k)) return setBad(true);
        setBad(false);
        act(() => triageApi.jiraLink(projectId, bugId, k), setProblem).then(() => setKey(""), () => undefined);
    };
    return (
        <Section title="Jira">
            <div className="stack-sm">
                {j ? (
                    <dl className="bug-facts">
                        <div>
                            <dt>Issue</dt>
                            <dd>
                                {j.url ? (
                                    <a href={j.url} target="_blank" rel="noreferrer">
                                        {j.key} <ExternalLink size={14} aria-label="opens in a new tab" />
                                    </a>
                                ) : (
                                    j.key
                                )}
                            </dd>
                        </div>
                        <div>
                            <dt>Status</dt>
                            <dd>{j.status ?? "Not checked yet"}</dd>
                        </div>
                        {j.checkedAt && (
                            <div>
                                <dt>Checked</dt>
                                <dd>{relativeTime(j.checkedAt)}</dd>
                            </div>
                        )}
                        {j.error && (
                            <div>
                                <dt>Problem</dt>
                                <dd className="error-text">{j.error}</dd>
                            </div>
                        )}
                    </dl>
                ) : (
                    <p className="t-secondary">Not linked to Jira.</p>
                )}
                {problem && (
                    <p className="error-text" role="alert">
                        {problem}
                    </p>
                )}
                {can && (
                    <div className="row bug-jira-actions">
                        {j ? (
                            <Button disabled={busy} onClick={() => void act(() => triageApi.jiraRefresh(projectId, bugId), setProblem).catch(() => undefined)}>
                                Check status
                            </Button>
                        ) : (
                            <>
                                <Button disabled={busy} onClick={() => void act(() => triageApi.jiraCreate(projectId, bugId), setProblem).catch(() => undefined)}>
                                    Create Jira issue
                                </Button>
                                <form className="bug-jira-link" onSubmit={link} noValidate>
                                    <div className="field">
                                        <label htmlFor={id}>Jira key</label>
                                        <input id={id} className="input" value={key} placeholder="ABC-123" aria-invalid={bad || undefined} aria-describedby={bad ? `${id}-err` : undefined} onChange={(e) => setKey(e.target.value)} />
                                    </div>
                                    <Button type="submit" disabled={busy}>
                                        Link existing
                                    </Button>
                                    {/* After the button, so the message wraps below the row instead of moving the input. */}
                                    {bad && (
                                        <span id={`${id}-err`} className="error-text bug-jira-error" role="alert">
                                            Enter a Jira key like ABC-123.
                                        </span>
                                    )}
                                </form>
                            </>
                        )}
                    </div>
                )}
            </div>
        </Section>
    );
}

function DecisionBar({ detail, team, busy, failure, decide }: { detail: BugDetail; team: Person[]; busy: boolean; failure: string | null; decide: Decide }) {
    const [ask, setAsk] = useState<DecisionAction | null>(null);
    const actions = BAR.filter(([a]) => detail.allowedActions.includes(a));
    const missing = detail.approveMissing;
    return (
        <div className="bug-bar" data-testid="decision-bar">
            {failure && (
                <p className="error-text bug-failure" role="alert">
                    {failure}
                </p>
            )}
            <div className="row">
                {actions.length === 0 && <span className="t-secondary">Nothing to decide on this bug now.</span>}
                {actions.map(([a, label], i) => (
                    <Button
                        key={a}
                        variant={i === 0 ? "primary" : "secondary"}
                        disabled={busy || (a === "APPROVE" && missing.length > 0)}
                        tip={a === "APPROVE" && missing.length > 0 ? `Set the ${and(missing)} first.` : undefined}
                        onClick={() => (NOTE_ASK[a] || a === "SEND_RETEST" ? setAsk(a) : void decide({ action: a }))}
                    >
                        {label}
                    </Button>
                ))}
            </div>
            {ask && <AskDialog action={ask} team={team} busy={busy} failure={failure} onClose={() => setAsk(null)} decide={decide} />}
        </div>
    );
}

/** The note (Reopen, Ask for information, Not a bug) or the retester (Send for retest) a decision needs. */
function AskDialog({ action, team, busy, failure, onClose, decide }: { action: DecisionAction; team: Person[]; busy: boolean; failure: string | null; onClose: () => void; decide: Decide }) {
    const id = useId();
    const [value, setValue] = useState("");
    const [bad, setBad] = useState(false);
    const [sent, setSent] = useState(false);
    const retest = action === "SEND_RETEST";
    const label = BAR.find(([a]) => a === action)?.[1] ?? action;
    const submit = (e: FormEvent) => {
        e.preventDefault();
        if (!value.trim()) return setBad(true);
        setSent(true);
        void decide(retest ? { action, retesterId: value } : { action, note: value.trim() }).then((ok) => ok && onClose());
    };
    return (
        <Modal
            title={label}
            titleId={`${id}-title`}
            onClose={onClose}
            onSubmit={submit}
            foot={
                <>
                    <Button type="button" onClick={onClose}>
                        Cancel
                    </Button>
                    <Button type="submit" variant="primary" loading={busy} disabled={retest && team.length === 0}>
                        {label}
                    </Button>
                </>
            }
        >
            <div className="field">
                <label htmlFor={id}>{retest ? "Retester" : NOTE_ASK[action]}</label>
                {retest ? (
                    team.length ? (
                        <PersonSelect id={id} team={team} value={value} invalid={bad} onChange={setValue} />
                    ) : (
                        <p id={id} className="t-secondary">
                            {NO_MEMBERS}
                        </p>
                    )
                ) : (
                    <textarea id={id} className="input" rows={4} value={value} onChange={(e) => setValue(e.target.value)} aria-invalid={bad || undefined} />
                )}
                {bad && (
                    <span className="error-text" role="alert">
                        {retest ? "Choose who will retest it." : "Write a note first."}
                    </span>
                )}
            </div>
            {sent && failure && (
                <p className="error-text" role="alert">
                    {failure}
                </p>
            )}
        </Modal>
    );
}
