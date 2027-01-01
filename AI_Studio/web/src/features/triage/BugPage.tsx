import "./bug-page.css";
import { ArrowLeft, ChevronLeft, ChevronRight, ExternalLink, Pencil } from "lucide-react";
import { useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from "react";
import { Badge, Button, Disclosure, ErrorState, ListSkeleton } from "../../components/ui";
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
    type MatchKind,
    type Person,
    type Rec,
    type RecommendationKind,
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

const MATCH_WORDS: Record<MatchKind, string> = { exact: "Exact duplicate", likely: "Likely duplicate", related: "Related", independent: "Independent" };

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
/** What each AI suggestion is about, for the decision history; a short value is named after it, a long text is not. */
const REC_WORDS: Record<RecommendationKind, string> = { summary: "summary", classification: "category", severity: "severity", priority: "priority", root_cause: "root cause", impact: "impact", missing_info: "missing information", investigation: "next steps", assignee: "assignee" };
const SHORT_REC = new Set<RecommendationKind>(["classification", "severity", "priority", "assignee"]);

const word = (v: string | null): string | null => (v === null ? null : ((STATUS_WORDS as Record<string, string>)[v] ?? (SEVERITY_WORDS as Record<string, string>)[v] ?? (CATEGORY_WORDS as Record<string, string>)[v] ?? v));
const and = (xs: string[]) => (xs.length < 2 ? xs.join("") : `${xs.slice(0, -1).join(", ")} and ${xs[xs.length - 1]}`);
const pct = (n: number | null) => (n === null ? null : `${n}% confident`);
const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : null);
const list = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && !!x.trim()) : []);
const bugHref = (projectId: string, bugId: string) => routes.triageBug(projectId, bugId);

/** One decision as a sentence; the person id of an accepted assignee suggestion resolves from the people this page knows. */
export function decisionSentence(d: Decision, people: Map<string, string>): string {
    const verb = VERB[d.action] ?? d.action;
    if (d.action === "SET_CATEGORY" || d.action === "SET_SEVERITY" || d.action === "SET_PRIORITY") return `${verb} from ${word(d.fromValue) ?? "not set"} to ${word(d.toValue) ?? "not set"}`;
    if (d.action === "ASSIGN" || d.action === "SEND_RETEST") {
        // The server sends these two by name (store.ts detailParts), not by id.
        return d.toValue ? `${verb} to ${d.toValue}` : verb;
    }
    if (d.action === "EXTERNAL_ISSUE") return d.toValue ? `${verb} (${d.toValue})` : verb;
    if ((d.action === "ACCEPT_RECOMMENDATION" || d.action === "REJECT_RECOMMENDATION") && d.fromValue && d.fromValue in REC_WORDS) {
        const kind = d.fromValue as RecommendationKind;
        const value = !d.toValue || !SHORT_REC.has(kind) ? null : kind === "assignee" ? (people.get(d.toValue) ?? null) : word(d.toValue);
        return `${d.action === "ACCEPT_RECOMMENDATION" ? "Accepted" : "Rejected"} the AI's ${REC_WORDS[kind]}${value ? `: ${value}` : ""}`;
    }
    const isStatus = (v: string | null) => v !== null && v in STATUS_WORDS;
    return isStatus(d.fromValue) && isStatus(d.toValue) ? `${verb} (${word(d.fromValue)} to ${word(d.toValue)})` : verb;
}

/** The newest AI suggestion of a kind that still counts (the server leaves superseded ones out). */
const latest = (detail: BugDetail, kind: RecommendationKind) => detail.recommendations.find((r) => r.kind === kind);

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
                    {/* The first card says these two; with its option off a filed value shows here. */}
                    {!o.severity && detail.severity && <Badge tone={SEVERITY[detail.severity].tone}>{SEVERITY_WORDS[detail.severity]} severity</Badge>}
                    {!o.priority && detail.priority && <Badge>{detail.priority}</Badge>}
                    {detail.externalRef && <span className="t-meta">Reference {detail.externalRef}</span>}
                </div>
            </header>

            {(o.category || o.severity || o.priority) && <VerdictSection detail={detail} can={can} busy={busy} decide={decide} />}
            <Section title="Decision">
                {o.assignment && <Assignment detail={detail} team={team} loading={people.loading} can={can} busy={busy} decide={decide} />}
                <DecisionBar detail={detail} team={team} busy={busy} failure={failure} decide={decide} />
            </Section>
            <div className="card card-pad">
                {o.duplicates && <DuplicateFold detail={detail} projectId={projectId} can={can} busy={busy} decide={decide} />}
                <ReportFold detail={detail} />
                {o.description && <MissingFold detail={detail} />}
                <AiNotesFold detail={detail} can={can} busy={busy} decide={decide} />
                <HistoryFold detail={detail} projectId={projectId} names={names} />
                <JiraFold detail={detail} can={can.has("EXTERNAL_ISSUE")} busy={busy} act={act} projectId={projectId} bugId={bugId} />
            </div>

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

function Section({ title, children }: { title: string; children: ReactNode }) {
    const id = useId();
    return (
        <section className="card card-pad bug-section" aria-labelledby={id}>
            <h2 className="t-section" id={id}>
                {title}
            </h2>
            {children}
        </section>
    );
}

/** One of the page's folded parts; the title and note say what is inside. `open` counts only as the page opens, so a decision does not fold it. */
function Fold({ title, note, open = false, children }: { title: string; note?: ReactNode; open?: boolean; children: ReactNode }) {
    const id = useId();
    const [first] = useState(open);
    return (
        <section className="bug-section bug-fold" aria-labelledby={id}>
            <details className="disclosure" open={first}>
                <summary>
                    <ChevronRight size={16} className="chev" aria-hidden />
                    <span className="bug-fold-title">
                        <h2 className="t-card" id={id}>
                            {title}
                        </h2>
                        {note && <span className="t-meta">{note}</span>}
                    </span>
                </summary>
                <div className="inner stack-sm">{children}</div>
            </details>
        </section>
    );
}

interface Part {
    detail: BugDetail;
    can: Set<DecisionAction>;
    busy: boolean;
    decide: Decide;
}

/** An AI suggestion: what it says, why, how sure, the quotes behind it (collapsed), and Accept / Reject while it is open and would change something. */
function AiNote({ rec, can, busy, decide, agrees = false, set = false, children }: { rec: Rec; agrees?: boolean; /** The value is the one the run wrote: the lead already says who set it. */ set?: boolean; children: ReactNode } & Omit<Part, "detail">) {
    return (
        <div className="ai-note" data-rec={rec.kind}>
            {children}
            {rec.rationale && <p className="t-secondary">{rec.rationale}</p>}
            <div className="row">
                <span className="t-meta">{[!set && (rec.model === null ? "Suggested by the triage rules" : "Suggested by AI"), pct(rec.confidence)].filter(Boolean).join(", ")}</span>
                {rec.state === "accepted" && <Badge tone="success">Accepted</Badge>}
                {rec.state === "rejected" && <Badge>Rejected</Badge>}
                {rec.state === "proposed" && !agrees && can.has("ACCEPT_RECOMMENDATION") && (
                    <Button size="sm" variant="primary" disabled={busy} onClick={() => void decide({ action: "ACCEPT_RECOMMENDATION", recommendationId: rec.id })}>
                        Accept
                    </Button>
                )}
                {rec.state === "proposed" && !agrees && can.has("REJECT_RECOMMENDATION") && (
                    <Button size="sm" disabled={busy} onClick={() => void decide({ action: "REJECT_RECOMMENDATION", recommendationId: rec.id })}>
                        Reject
                    </Button>
                )}
            </div>
            {rec.evidence.length > 0 && (
                <Disclosure label={`Evidence (${rec.evidence.length})`}>
                    <ul className="bug-quotes">
                        {rec.evidence.map((e, i) => (
                            <li key={i}>
                                <span className="t-meta">{e.field}</span>
                                <q>{e.quote}</q>
                            </li>
                        ))}
                    </ul>
                </Disclosure>
            )}
        </div>
    );
}

/** The bug as the reporter wrote it; open before the AI has read it, when there is nothing else to go by. */
function ReportFold({ detail }: { detail: BugDetail }) {
    const facts: [string, string | null][] = [
        ["Steps", detail.steps],
        ["Expected", detail.expected],
        ["Actual", detail.actual],
        ["Environment", detail.environment],
        ["Area", detail.area],
        ["Reporter", detail.reporter],
    ];
    const absent = facts.filter(([, v]) => !v?.trim()).map(([k]) => k.toLowerCase());
    return (
        <Fold title="The bug report" open={!detail.analysed}>
            {detail.description && <p className="bug-text">{detail.description}</p>}
            <dl className="bug-facts">
                {facts
                    .filter(([, v]) => v?.trim())
                    .map(([k, v]) => (
                        <div key={k}>
                            <dt>{k}</dt>
                            <dd className="bug-text">{v}</dd>
                        </div>
                    ))}
            </dl>
            {absent.length > 0 && <p className="t-meta">Not given: {and(absent)}.</p>}
        </Fold>
    );
}

function MissingFold({ detail }: { detail: BugDetail }) {
    const items = [...new Set([...detail.plan.missingInfo, ...list(latest(detail, "missing_info")?.value.items)])];
    if (!items.length) return null;
    return (
        <Fold title={`Missing information (${items.length})`}>
            <ul className="bullets">
                {items.map((m) => (
                    <li key={m}>{m}</li>
                ))}
            </ul>
        </Fold>
    );
}

/** The rest of what the AI wrote: summary, impact, likely cause and next steps. Its title names the parts there are. */
function AiNotesFold({ detail, ...rest }: Part) {
    const o = detail.settings.options;
    const summary = o.description ? latest(detail, "summary") : undefined;
    const impact = o.description ? latest(detail, "impact") : undefined;
    const rec = o.rootCause ? latest(detail, "root_cause") : undefined;
    const cause = o.rootCause ? (detail.rootCause ?? (rec ? str(rec.value.hypothesis) : null)) : null;
    const component = rec ? str(rec.value.component) : null;
    const steps = o.rootCause ? [...new Set([...detail.plan.nextSteps, ...list(latest(detail, "investigation")?.value.steps)])] : [];
    const parts = [summary && "summary", impact && "impact", cause && "likely cause", steps.length > 0 && "next steps"].filter((x) => typeof x === "string");
    if (!parts.length) return null;
    const title = and(parts);
    return (
        <Fold title={title[0]!.toUpperCase() + title.slice(1)}>
            {summary && (
                <AiNote rec={summary} {...rest}>
                    <h3 className="bug-sub">Summary</h3>
                    <p>{str(summary.value.text)}</p>
                </AiNote>
            )}
            {impact && (
                <AiNote rec={impact} {...rest}>
                    <h3 className="bug-sub">Impact</h3>
                    <p>{str(impact.value.text)}</p>
                    {list(impact.value.areas).length > 0 && <p className="t-meta">Areas: {list(impact.value.areas).join(", ")}</p>}
                </AiNote>
            )}
            {cause && (
                <>
                    <div className="row">
                        <h3 className="bug-sub">Likely cause</h3>
                        <Badge tone="info">Assistance only</Badge>
                    </div>
                    {rec ? (
                        <AiNote rec={rec} {...rest}>
                            <p>{cause}</p>
                            {component && <p className="t-meta">Component: {component}</p>}
                        </AiNote>
                    ) : (
                        <p>{cause}</p>
                    )}
                </>
            )}
            {steps.length > 0 && (
                <>
                    <h3 className="bug-sub">Next steps</h3>
                    <ol className="bug-steps">
                        {steps.map((s) => (
                            <li key={s}>{s}</li>
                        ))}
                    </ol>
                </>
            )}
        </Fold>
    );
}

/** How a classification card opens: who gave the value, and whether it differs from the bug's, agrees with a value a person or the report gave, or is the value the run wrote. */
const LEAD = {
    ai: { suggests: "AI suggests ", agrees: "AI agrees: ", set: "Set by the AI: " },
    rules: { suggests: "The triage rules suggest ", agrees: "The triage rules agree: ", set: "Set by the triage rules: " },
} as const;

/**
 * The first card: the bug's severity, priority and category in one line, why, and any AI suggestion still to decide. The reasons for each
 * value and the controls to change one are folded.
 */
function VerdictSection({ detail, can, busy, decide }: Part) {
    const o = detail.settings.options;
    // A choice is sent only with Change: an arrow key on a closed select changes its value, and must not record a decision.
    const [picks, setPicks] = useState<Record<string, string>>({});
    const cls = latest(detail, "classification");
    const sev = latest(detail, "severity");
    const pri = latest(detail, "priority");
    const cols = [
        o.category && {
            label: "Category",
            action: "SET_CATEGORY" as const,
            value: detail.category,
            runSet: detail.runSet.category,
            options: CATEGORIES.map((c) => [c, CATEGORY_WORDS[c]] as const),
            rec: cls,
            recValue: cls?.value.category,
            recText: cls && str(cls.value.category) ? word(str(cls.value.category)) : null,
            extra: cls && str(cls.value.area) ? <p className="t-meta">Area: {str(cls.value.area)}</p> : null,
        },
        o.severity && {
            label: "Severity",
            action: "SET_SEVERITY" as const,
            value: detail.severity,
            runSet: detail.runSet.severity,
            options: SEVERITIES.map((s) => [s, SEVERITY_WORDS[s]] as const),
            rec: sev,
            recValue: sev?.value.severity,
            recText: sev ? word(str(sev.value.severity)) : null,
            extra: null,
        },
        o.priority && {
            label: "Priority",
            action: "SET_PRIORITY" as const,
            value: detail.priority,
            runSet: detail.runSet.priority,
            options: PRIORITIES.map((p) => [p, p] as const),
            rec: pri,
            recValue: pri?.value.priority,
            recText: pri ? str(pri.value.priority) : null,
            extra:
                pri && list(pri.value.factors).length ? (
                    <Disclosure label="How the priority was worked out">
                        <ul className="bullets t-meta">
                            {list(pri.value.factors).map((f) => (
                                <li key={f}>{f}</li>
                            ))}
                        </ul>
                    </Disclosure>
                ) : null,
        },
    ].filter((c) => !!c);
    type Col = (typeof cols)[number];
    const note = (c: Col) =>
        c.rec &&
        c.recText && (
            <AiNote rec={c.rec} can={can} busy={busy} decide={decide} agrees={c.recValue === c.value} set={c.recValue === c.value && c.runSet}>
                <p>
                    {/* A recommendation without a model was decided by the triage rules, not the AI. A value the run wrote itself was set, not agreed with. */}
                    {LEAD[c.rec.model === null ? "rules" : "ai"][c.recValue !== c.value ? "suggests" : c.runSet ? "set" : "agrees"]}
                    {c.recValue !== c.value && `${c.label.toLowerCase()} `}
                    <strong>{c.recText}</strong>
                </p>
                {c.extra}
            </AiNote>
        );
    // A suggestion that would change something and can still be decided stays in sight; every other note is under the value it explains.
    const open = cols.filter((c) => c.rec?.state === "proposed" && c.recText && c.recValue !== c.value && (can.has("ACCEPT_RECOMMENDATION") || can.has("REJECT_RECOMMENDATION")));
    const title = [
        o.severity && detail.severity && `${SEVERITY_WORDS[detail.severity]} severity`,
        o.priority && detail.priority && `priority ${detail.priority}`,
        o.category && detail.category && `category ${CATEGORY_WORDS[detail.category]}`,
    ]
        .filter(Boolean)
        .join(", ");
    const names = (xs: Col[]) => and(xs.map((c) => c.label.toLowerCase()));
    const byRun = cols.filter((c) => c.value && c.runSet);
    const byPeople = cols.filter((c) => c.value && !c.runSet);
    const why = [sev, pri, cls].find((r) => r?.rationale && cols.some((c) => c.rec === r && c.recValue === c.value))?.rationale;
    // Approve waits for a value nobody suggested: its control is in sight.
    const needed = cols.some((c) => can.has(c.action) && !open.includes(c) && (detail.approveMissing as string[]).includes(c.label.toLowerCase()));
    const mayChange = cols.some((c) => can.has(c.action));
    return (
        <Section title={title ? title[0]!.toUpperCase() + title.slice(1) : `No ${names(cols)} yet`}>
            {why && <p>{why}</p>}
            {!detail.analysed ? (
                <p>AI triage has not analysed this bug yet.</p>
            ) : (
                <p className="t-meta">
                    {[
                        byRun.length > 0 && `Set by AI triage: ${names(byRun)}.`,
                        byPeople.length > 0 && `From the report or a person: ${names(byPeople)}.`,
                        detail.changed && "The bug's text changed since then: run AI triage again.",
                    ]
                        .filter(Boolean)
                        .join(" ")}
                </p>
            )}
            {open.map((c) => (
                <div key={c.label} data-suggestion={c.label}>
                    {note(c)}
                </div>
            ))}
            {(mayChange || cols.some((c) => c.rec && !open.includes(c))) && (
                <Disclosure label={!mayChange ? "Reasons" : detail.analysed ? "Reasons, or change a value" : "Set a value"} defaultOpen={needed}>
                    <div className="bug-triple">
                        {cols.map((c) => (
                            <div key={c.label} className="bug-cell" data-column={c.label}>
                                <h3 className="bug-sub">{c.label}</h3>
                                <p className="bug-value">{word(c.value) ?? "Not set"}</p>
                                {!open.includes(c) && note(c)}
                                {can.has(c.action) && (
                                    <div className="field">
                                        <label className="label" htmlFor={`bug-change-${c.action}`}>
                                            Change {c.label.toLowerCase()}
                                        </label>
                                        <div className="bug-change">
                                            <select id={`bug-change-${c.action}`} className="input" value={picks[c.action] || c.value || ""} disabled={busy} onChange={(e) => setPicks((p) => ({ ...p, [c.action]: e.target.value }))}>
                                                <option value="" disabled>
                                                    Choose
                                                </option>
                                                {c.options.map(([v, w]) => (
                                                    <option key={v} value={v}>
                                                        {w}
                                                    </option>
                                                ))}
                                            </select>
                                            <Button
                                                disabled={busy || !picks[c.action] || picks[c.action] === c.value}
                                                onClick={() => void decide({ action: c.action, value: picks[c.action] }).then((ok) => ok && setPicks((p) => ({ ...p, [c.action]: "" })))}
                                            >
                                                Change
                                            </Button>
                                        </div>
                                    </div>
                                )}
                            </div>
                        ))}
                    </div>
                </Disclosure>
            )}
        </Section>
    );
}

const MATCHES_PER_PAGE = 3;

function DuplicateFold({ detail, projectId, can, busy, decide }: Part & { projectId: string }) {
    const [wanted, setPage] = useState(1);
    const pages = Math.max(1, Math.ceil(detail.matches.length / MATCHES_PER_PAGE));
    const page = Math.min(wanted, pages);
    const toDecide = detail.matches.filter((m) => m.state === "proposed" && m.kind !== "related" && m.kind !== "independent").length;
    const elsewhere = detail.seenElsewhere.length;
    // Duplicates are looked for only when AI triage analyses the bug (triage/analyse.ts).
    if (!detail.duplicateOf && !detail.matches.length && !elsewhere) return <p className="t-meta bug-none">{detail.analysed ? "No duplicates found." : "Duplicates: not checked yet. AI triage looks for them when it analyses this bug."}</p>;
    const pair = detail.matches.some((m) => (m.kind === "exact" || m.kind === "likely") && m.state !== "rejected");
    const may = can.has("ACCEPT_MATCH") || can.has("REJECT_MATCH");
    return (
        <Fold
            title={detail.duplicateOf ? `Duplicate of ${detail.duplicateOf.ref}` : detail.matches.length ? `${pair ? "Possible duplicates" : "Related bugs"} (${detail.matches.length})` : "Seen in other projects"}
            note={[toDecide > 0 && may && `${toDecide} to decide`, detail.matches.length > 0 && elsewhere > 0 && `${elsewhere} in other projects`].filter(Boolean).join(", ")}
            open={toDecide > 0 && may}
        >
            {detail.duplicateOf && (
                <p>
                    This bug is a duplicate of <a href={bugHref(projectId, detail.duplicateOf.id)}>{detail.duplicateOf.ref}</a>.
                </p>
            )}
            {detail.matches.length > 0 && (
                <ul className="list bug-items">
                    {detail.matches.slice((page - 1) * MATCHES_PER_PAGE, page * MATCHES_PER_PAGE).map((m) => (
                        <li key={m.id} className="bug-item" data-match={m.id}>
                            <div>
                                <a href={bugHref(projectId, m.candidate.id)}>{m.candidate.ref}</a> {m.candidate.title} <span className="t-meta">({STATUS_WORDS[m.candidate.status]})</span>
                            </div>
                            <div className="row">
                                <Badge tone={m.kind === "exact" || m.kind === "likely" ? "warning" : "neutral"}>{MATCH_WORDS[m.kind]}</Badge>
                                <span className="t-meta">{[m.method === "ai" ? "Found by AI" : "Found by the system", pct(m.confidence)].filter(Boolean).join(", ")}</span>
                                {m.state === "accepted" && <Badge tone="success">Accepted</Badge>}
                                {m.state === "rejected" && <Badge>Rejected</Badge>}
                            </div>
                            {m.explanation && <p className="t-secondary">{m.explanation}</p>}
                            {m.signals.length > 0 && <p className="t-meta">{m.signals.join(", ")}</p>}
                            {m.state === "proposed" && (can.has("ACCEPT_MATCH") || can.has("REJECT_MATCH")) && (
                                <div className="row">
                                    {can.has("ACCEPT_MATCH") && (m.kind === "exact" || m.kind === "likely") && (
                                        <Button size="sm" variant="primary" disabled={busy} onClick={() => void decide({ action: "ACCEPT_MATCH", matchId: m.id })}>
                                            Accept, mark as duplicate
                                        </Button>
                                    )}
                                    {can.has("REJECT_MATCH") && (
                                        <Button size="sm" disabled={busy} onClick={() => void decide({ action: "REJECT_MATCH", matchId: m.id })}>
                                            Reject
                                        </Button>
                                    )}
                                </div>
                            )}
                        </li>
                    ))}
                </ul>
            )}
            {pages > 1 && (
                <nav className="row" aria-label="Pages of matches">
                    {page > 1 && (
                        <Button size="sm" icon={ChevronLeft} onClick={() => setPage(page - 1)}>
                            Previous
                        </Button>
                    )}
                    <span className="t-meta">{`Page ${page} of ${pages}`}</span>
                    {page < pages && (
                        <Button size="sm" icon={ChevronRight} onClick={() => setPage(page + 1)}>
                            Next
                        </Button>
                    )}
                </nav>
            )}
            {detail.seenElsewhere.length > 0 && (
                <>
                    {detail.matches.length > 0 && <h3 className="bug-sub">Seen in other projects</h3>}
                    <ul className="bullets">
                        {detail.seenElsewhere.map((s) => (
                            <li key={s.bugId}>
                                {s.projectName}: <a href={bugHref(s.projectId, s.bugId)}>{s.ref}</a> {s.title} <span className="t-meta">({STATUS_WORDS[s.status]})</span>
                            </li>
                        ))}
                    </ul>
                </>
            )}
        </Fold>
    );
}

/** Who fixes it: the person, the AI's suggestion while nobody is chosen, and the control to choose. */
function Assignment({ detail, team, loading, can, busy, decide }: Part & { team: Person[]; loading: boolean }) {
    const id = useId();
    const [pick, setPick] = useState(detail.assignee?.id ?? "");
    useEffect(() => setPick(detail.assignee?.id ?? ""), [detail.assignee?.id]);
    const s = detail.suggestedAssignee;
    const choose = (
        <div className="bug-assign">
            <div className="field">
                <label htmlFor={id}>Assign to</label>
                <PersonSelect id={id} team={team} value={pick} disabled={busy} onChange={setPick} />
            </div>
            <Button disabled={busy || !pick || pick === detail.assignee?.id} onClick={() => void decide({ action: "ASSIGN", assigneeId: pick })}>
                Assign
            </Button>
        </div>
    );
    return (
        <div className="stack-sm">
            <p>{detail.assignee ? `Assigned to ${detail.assignee.name}` : "Nobody is assigned yet."}</p>
            {can.has("ASSIGN") && s && s.id !== detail.assignee?.id && (
                <div className="ai-note">
                    <p>
                        AI suggests <strong>{s.name}</strong>
                    </p>
                    <p className="t-secondary">{s.reason}</p>
                    <div className="row">
                        <Button size="sm" disabled={busy} onClick={() => void decide({ action: "ASSIGN", assigneeId: s.id })}>
                            Assign suggested
                        </Button>
                    </div>
                </div>
            )}
            {can.has("ASSIGN") && !loading && team.length === 0 ? <p className="t-secondary">{NO_MEMBERS}</p> : can.has("ASSIGN") && (detail.assignee ? <Disclosure label="Assign someone else">{choose}</Disclosure> : choose)}
        </div>
    );
}

/** A long list shows its first few items, with Show more / Show less for the rest, so the page does not keep growing. */
function Folded<T>({ items, children }: { items: T[]; children: (shown: T[]) => ReactNode }) {
    const [open, setOpen] = useState(false);
    const FIRST = 5;
    return (
        <>
            {children(open ? items : items.slice(0, FIRST))}
            {items.length > FIRST && (
                <div className="row">
                    <Button size="sm" aria-expanded={open} onClick={() => setOpen(!open)}>
                        {open ? "Show less" : "Show more"}
                    </Button>
                </div>
            )}
        </>
    );
}

function HistoryFold({ detail, projectId, names }: { detail: BugDetail; projectId: string; names: Map<string, string> }) {
    const { signals } = detail.history;
    const last = detail.decisions[0];
    if (!signals.length && !detail.retestRounds.length && !last) return <p className="t-meta bug-none">No history yet.</p>;
    return (
        <Fold
            title="History"
            note={[signals.length > 0 && `${signals.length === 1 ? "1 earlier sign" : `${signals.length} earlier signs`} of this problem`, last && `Last: ${decisionSentence(last, names)}${last.actor ? `, ${last.actor.name}` : ""}, ${relativeTime(last.createdAt)}`].filter(Boolean).join(". ")}
        >
            {signals.length > 0 && (
                <Folded items={signals}>
                    {(shown) => (
                        <ul className="bullets">
                            {shown.map((s, i) => (
                                <li key={i}>
                                    {s.text}
                                    {s.refs.map((r) => (
                                        <span key={r.id}>
                                            {" "}
                                            <a href={bugHref(projectId, r.id)}>{r.ref}</a>
                                        </span>
                                    ))}
                                </li>
                            ))}
                        </ul>
                    )}
                </Folded>
            )}
            {detail.retestRounds.length > 0 && (
                <>
                    <h3 className="bug-sub">Retest rounds</h3>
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
                </>
            )}
            {last && (
                <>
                    <h3 className="bug-sub">Decision history</h3>
                    <Folded items={detail.decisions}>
                        {(shown) => (
                            <ol className="list bug-log">
                                {shown.map((d) => (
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
                        )}
                    </Folded>
                </>
            )}
        </Fold>
    );
}

const JIRA_KEY = /^[A-Z][A-Z0-9_]+-\d+$/;

function JiraFold({ detail, can, busy, act, projectId, bugId }: { detail: BugDetail; can: boolean; busy: boolean; act: (call: () => Promise<BugDetail>, report: (m: string | null) => void) => Promise<void>; projectId: string; bugId: string }) {
    const id = useId();
    const [key, setKey] = useState("");
    const [bad, setBad] = useState(false);
    // Jira's refusals stay in this part, where a phone reader is looking.
    const [problem, setProblem] = useState<string | null>(null);
    const j = detail.jira;
    const link = (e: FormEvent) => {
        e.preventDefault();
        const k = key.trim().toUpperCase();
        if (!JIRA_KEY.test(k)) return setBad(true);
        setBad(false);
        act(() => triageApi.jiraLink(projectId, bugId, k), setProblem).then(() => setKey(""), () => undefined);
    };
    if (!j && !can) return <p className="t-meta bug-none">Not linked to Jira.</p>;
    return (
        <Fold title="Jira" note={j ? `${j.key}, ${j.error ? "could not be checked" : (j.status ?? "status not checked yet")}` : "Not linked"}>
            {j && (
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
        </Fold>
    );
}

function DecisionBar({ detail, team, busy, failure, decide }: { detail: BugDetail; team: Person[]; busy: boolean; failure: string | null; decide: Decide }) {
    const [ask, setAsk] = useState<DecisionAction | null>(null);
    const actions = BAR.filter(([a]) => detail.allowedActions.includes(a));
    const missing = detail.approveMissing;
    // A refusal of a control further down the page would sit unseen up here: bring it into view.
    const failureRef = useRef<HTMLParagraphElement>(null);
    useEffect(() => {
        if (failure) failureRef.current?.scrollIntoView({ block: "nearest" });
    }, [failure]);
    return (
        <div className="bug-bar" data-testid="decision-bar">
            {failure && (
                <p ref={failureRef} className="error-text bug-failure" role="alert">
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
            askBeforeDiscard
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
