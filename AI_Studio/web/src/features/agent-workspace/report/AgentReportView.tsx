import { Download, FileText } from "lucide-react";
import { useState } from "react";
import { artifactUrl, downloadFrom } from "../../../api";
import { Button, Callout, Disclosure, ErrorState, ListSkeleton } from "../../../components/ui";
import { useFetch } from "../../../lib/hooks";
import { friendlyError, type Tone } from "../../../lib/labels";
import { useCan } from "../../auth/permissions";
import { ResultList, type ResultRow } from "../Results";
import type { AgentReport, Claim, EvidenceRef, ReportFinding, ReportSection, ReportTable } from "./types";
import "./report.css";

/**
 * One agent's report (GET /api/projects/:id/workspace/:agentId/report, reports/compose.ts) on its Outcome tab and on each of its run
 * pages: the result in one sentence, each problem once, what was checked and what was not; then everything else, folded. The same report
 * downloads as a web page or a PDF (agent-report-html.ts keeps the same order and words).
 */
const SEV_TONE: Record<string, Tone> = { critical: "danger", high: "danger", medium: "warning", low: "neutral" };
const PICTURES = new Set<EvidenceRef["kind"]>(["screenshot", "visual-diff", "baseline"]);
/** More limits than this are behind "more". */
const LIMITS_SHOWN = 5;
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
const sentence = (s: string) => (/[.!?…)]$/.test(s) ? cap(s) : `${cap(s)}.`);
const evidenceOf = (claims: Claim[]) => claims.flatMap((c) => c.evidence);

/** A finding's next steps: its own, else the report's recommendations that list it in `findingIds` (as agent-report-html.ts). */
const findingNext = (r: AgentReport, f: ReportFinding): Claim[] => (f.recommendation ? [f.recommendation] : r.recommendations.filter((c) => c.findingIds?.includes(f.id)));
/** What the problem is and means: an impact that is only likely stands behind what was seen (as agent-report-html.ts). */
const meaning = (f: ReportFinding): Claim[] => (f.impact && f.impact.kind !== "hypothesis" ? [f.impact] : [...f.claims, ...(f.impact ? [f.impact] : [])]);
/** How sure the problem is and why (as agent-report-html.ts). */
const howSure = (f: ReportFinding) => {
    const basis = f.reproduction?.of && f.confidenceBasis?.includes(`${f.reproduction.same} of ${f.reproduction.of}`) ? null : f.confidenceBasis;
    const state = f.verified ? (f.stateLabel ?? "Confirmed") : f.stateLabel;
    return [state, !f.verified && !f.ruleBased ? "Not confirmed by a repeat yet" : null, basis ?? (f.ruleBased ? "A fixed rule’s result, so it needs no repeat" : null)].filter((x): x is string => Boolean(x)).map(sentence).join(" ");
};

export function AgentReportView({ projectId, agentId, runId }: { projectId: string; agentId: string; runId?: string }) {
    const path = `/projects/${projectId}/workspace/${agentId}/report?format=json${runId ? `&run=${encodeURIComponent(runId)}` : ""}`;
    const rep = useFetch<AgentReport>(path);
    if (rep.loading) return <ListSkeleton rows={3} />;
    if (!rep.data) return <ErrorState error={{ title: "The report could not be loaded", body: friendlyError(rep.error?.message).body ?? "" }} onRetry={() => void rep.reload()} />;
    // Before any run there is nothing to report: the outcome offers Run.
    if (rep.data.summary.verdict === "not-run" && !rep.data.scope.runs.length) return null;
    return <Report r={rep.data} projectId={projectId} runId={runId} />;
}

export function Report({ r, projectId, runId }: { r: AgentReport; projectId: string; runId?: string }) {
    const evidence: EvidenceFold = (ids) => <Evidence ids={ids} r={r} />;
    const row = (f: ReportFinding) => problemRow(f, findingNext(r, f), evidence);
    const problems = r.findings.filter((f) => !f.toConsider).map(row);
    const consider = r.findings.filter((f) => f.toConsider).map(row);
    const scope = r.sections.find((s) => s.kind === "scope");
    // With no problem of its own (Test Case Generation), a list of what needs a look is the result: shown, not folded.
    const lists = r.findings.length ? [] : r.sections.filter((s) => s.kind === "findings" && s.table);
    const rest = r.sections.filter((s) => s !== scope && !lists.includes(s) && (s.claims.length || s.table));
    const loose = r.recommendations.filter((c) => !c.findingIds?.some((id) => r.findings.some((f) => f.id === id)));
    const more = r.limitations.slice(LIMITS_SHOWN);
    return (
        <article className="card rep" data-testid="agent-report" aria-labelledby="rep-title">
            <header className="rep-head">
                <h2 id="rep-title" className="t-section">
                    {r.title}
                </h2>
                <p className="t-meta">
                    {[r.scope.application, r.scope.single && r.scope.runs[0] ? `Run ${r.scope.runs[0].number}` : `${r.scope.runs.length} run${r.scope.runs.length === 1 ? "" : "s"}`, `Generated ${new Date(r.generatedAt).toLocaleString()}`].filter(Boolean).join(" · ")}
                </p>
                <ReportDownload projectId={projectId} agentId={r.agentId} runId={runId} />
            </header>

            <section className={`rep-summary rep-v-${r.summary.verdict}`} data-testid="report-summary" aria-label="Summary">
                <p className="rep-headline">{r.summary.headline}</p>
                <Claims claims={r.summary.claims} />
            </section>

            {problems.length > 0 && (
                <Part title={`Problems (${problems.length})`} testId="report-findings">
                    <ResultList rows={problems} testId="report-finding" />
                </Part>
            )}
            {consider.length > 0 && (
                <Part title={`To consider (${consider.length})`} testId="report-consider">
                    <ResultList rows={consider} testId="report-finding" />
                </Part>
            )}
            {lists.map((s) => (
                <Part key={s.id} title={s.title} testId="report-list">
                    <SectionBody s={s} evidence={evidence} />
                </Part>
            ))}
            {loose.length > 0 && (
                <Part title="What to do next" testId="report-next">
                    <Claims claims={loose} />
                </Part>
            )}
            {scope && scope.claims.length > 0 && (
                <Part title={scope.title} testId="report-scope">
                    <Claims claims={scope.claims} />
                </Part>
            )}
            {r.limitations.length > 0 && (
                <Part title="What was not checked, and why" testId="report-limits">
                    <Claims claims={r.limitations.slice(0, LIMITS_SHOWN)} />
                    {more.length > 0 && (
                        <Disclosure label={`${more.length} more`}>
                            <Claims claims={more} />
                        </Disclosure>
                    )}
                    {evidence(evidenceOf(r.limitations))}
                </Part>
            )}

            <Part title="Details" testId="report-details">
                <div>
                    {rest.map((s) => (
                        <Disclosure key={s.id} label={s.title}>
                            <div className="stack-sm">
                                <SectionBody s={s} evidence={evidence} />
                            </div>
                        </Disclosure>
                    ))}
                    {r.missingEvidence.length > 0 && (
                        <Disclosure label={`Left out because its evidence is missing (${r.missingEvidence.length})`}>
                            <ul className="rep-plain">
                                {r.missingEvidence.map((m, i) => (
                                    <li key={i}>
                                        {m.what} <span className="t-meta">{m.why}</span>
                                    </li>
                                ))}
                            </ul>
                        </Disclosure>
                    )}
                    {r.evidence.length > 0 && (
                        <Disclosure label={`All evidence (${r.evidence.length})`}>
                            <EvidenceList refs={r.evidence} r={r} />
                        </Disclosure>
                    )}
                    {r.glossary.length > 0 && (
                        <Disclosure label="Terms used">
                            <dl className="ws-inputs">
                                {r.glossary.map((g) => (
                                    <div key={g.term} style={{ display: "contents" }}>
                                        <dt>{g.term}</dt>
                                        <dd>{g.meaning}</dd>
                                    </div>
                                ))}
                            </dl>
                        </Disclosure>
                    )}
                    <Disclosure label="About this report">
                        <div className="rep-text">
                            {scope && r.scope.objective && <p>{r.scope.objective}</p>}
                            <p>{r.summary.author === "ai" ? "The summary was written by AI and checked against the evidence it cites." : "Written from the stored results, without AI unless it says so."}</p>
                        </div>
                    </Disclosure>
                </div>
            </Part>
        </article>
    );
}

type EvidenceFold = (ids: string[]) => JSX.Element | null;

function Part({ title, testId, children }: { title: string; testId: string; children: React.ReactNode }) {
    return (
        <section className="rep-part" data-testid={testId}>
            <h3 className="t-card">{title}</h3>
            {children}
        </section>
    );
}

/** A problem as one row: what it means, what to do, how to see it again and its evidence; how sure and how serious one fold deeper. */
function problemRow(f: ReportFinding, next: Claim[], evidence: EvidenceFold): ResultRow {
    const said = meaning(f);
    const facts: Array<[string, string]> = [["How sure", howSure(f)]];
    if (f.affected.length > 3) facts.push(["Where", f.affected.join(", ")]);
    if (f.reproduction?.of) facts.push(["Repeated", `Failed the same way ${f.reproduction.same} of ${f.reproduction.of} times`]);
    if (f.confidence) facts.push(["Confidence", cap(f.confidence)]);
    if (f.impact?.kind === "hypothesis" && f.impact.basis) facts.push(["Why likely", sentence(f.impact.basis)]);
    if (f.severityBasis) facts.push(["Why this severity", sentence(f.severityBasis)]);
    const where = f.affected.filter((a) => !f.title.includes(a));
    return {
        id: f.id,
        title: f.title,
        where: where.length ? `${where.slice(0, 3).join(", ")}${where.length > 3 ? ` and ${where.length - 3} more` : ""}` : undefined,
        badge: f.severity ? { tone: SEV_TONE[f.severity]!, label: cap(f.severityLabel ?? f.severity) } : undefined,
        what: said.length ? <Claims claims={said.map((c) => ({ ...c, basis: undefined }))} /> : undefined,
        fix: next.length ? next.map((c) => <span key={c.id}>{c.text}{c.author === "ai" && <AiMark />} </span>) : undefined,
        extra: (
            <>
                {f.steps.length > 0 && (
                    <div>
                        <strong>How to see it again</strong>
                        <ol className="rep-plain">
                            {f.steps.map((s, i) => (
                                <li key={i}>{s}</li>
                            ))}
                        </ol>
                    </div>
                )}
                {evidence(f.evidence)}
            </>
        ),
        details: (
            <>
                <Claims claims={f.claims.filter((c) => !said.includes(c))} />
                <dl className="ws-inputs">
                    {facts.map(([k, v]) => (
                        <div key={k} style={{ display: "contents" }}>
                            <dt>{k}</dt>
                            <dd>{v}</dd>
                        </div>
                    ))}
                </dl>
            </>
        ),
    };
}

const AiMark = () => <span className="t-meta"> (written by AI)</span>;

/** Plain sentences, without a label in front or evidence after each: a likely explanation and an AI's sentence say so themselves. */
function Claims({ claims }: { claims: Claim[] }) {
    if (!claims.length) return null;
    return (
        <div className="rep-text">
            {claims.map((c) => (
                <p key={c.id}>
                    {c.kind === "hypothesis" && !/\blikely\b/i.test(c.text) && "Likely: "}
                    {c.text}
                    {c.author === "ai" && <AiMark />}
                    {c.basis && <span className="t-meta"> {c.basis}</span>}
                </p>
            ))}
        </div>
    );
}

/** What a problem or a part rests on, behind one fold. */
function Evidence({ ids, r }: { ids: string[]; r: AgentReport }) {
    const refs = r.evidence.filter((e) => ids.includes(e.id));
    if (!refs.length) return null;
    return (
        <Disclosure label={`Evidence (${refs.length})`}>
            <EvidenceList refs={refs} r={r} />
        </Disclosure>
    );
}

function EvidenceList({ refs, r }: { refs: EvidenceRef[]; r: AgentReport }) {
    const runNo = new Map(r.scope.runs.map((x) => [x.jobId, x.number]));
    return (
        <ul className="rep-evidence">
            {refs.map((e) => (
                <li key={e.id}>
                    <span>
                        {e.href ? <a href={e.href}>{e.label}</a> : e.label}
                        {e.kind !== "run" && e.jobId && runNo.has(e.jobId) && <span className="t-meta"> Run {runNo.get(e.jobId)}</span>}
                    </span>
                    {e.excerpt && <pre className="rep-pre">{e.excerpt}</pre>}
                    {e.artifactId && PICTURES.has(e.kind) && (
                        <a href={artifactUrl(e.artifactId)} target="_blank" rel="noreferrer" className="rep-shot">
                            <img src={artifactUrl(e.artifactId)} alt={e.label} loading="lazy" />
                        </a>
                    )}
                </li>
            ))}
        </ul>
    );
}

function SectionBody({ s, evidence }: { s: ReportSection; evidence: EvidenceFold }) {
    return (
        <>
            <Claims claims={s.claims} />
            {s.table && <Table t={s.table} label={`Report table: ${s.title}`} />}
            {evidence([...evidenceOf(s.claims), ...(s.table?.rows ?? []).flatMap((row) => row.evidence ?? [])])}
        </>
    );
}

const TONE_CLASS = { ok: "rep-row-ok", bad: "rep-row-bad", warn: "rep-row-warn", mute: "rep-row-mute" } as const;

function Table({ t, label }: { t: ReportTable; label: string }) {
    return (
        <>
            <div className="rep-table-wrap" role="region" aria-label={label} tabIndex={0}>
                <table className="rep-table">
                    <thead>
                        <tr>
                            {t.columns.map((c) => (
                                <th key={c.key} scope="col" className={c.align === "right" ? "num" : undefined}>
                                    {c.label}
                                </th>
                            ))}
                        </tr>
                    </thead>
                    <tbody>
                        {t.rows.map((row, i) => (
                            <tr key={i} className={row.tone ? TONE_CLASS[row.tone] : undefined}>
                                {t.columns.map((c) => (
                                    <td key={c.key} className={c.align === "right" ? "num" : undefined}>
                                        {row.cells[c.key] ?? "—"}
                                    </td>
                                ))}
                            </tr>
                        ))}
                    </tbody>
                </table>
            </div>
            {t.note && <p className="t-meta">{t.note}</p>}
        </>
    );
}

/** The report as a file: a web page or a PDF, of this run or of every run; for who may export reports. */
function ReportDownload({ projectId, agentId, runId }: { projectId: string; agentId: string; runId?: string }) {
    const can = useCan();
    const [error, setError] = useState<string | null>(null);
    const [busy, setBusy] = useState<"html" | "pdf" | null>(null);
    if (!can("ai_studio.reports.export")) return null;
    const get = async (format: "html" | "pdf") => {
        setError(null);
        setBusy(format);
        try {
            await downloadFrom(`/projects/${projectId}/workspace/${agentId}/report?${runId ? `run=${encodeURIComponent(runId)}&` : ""}format=${format}`, `${agentId}-report.${format}`);
        } catch (e) {
            setError(friendlyError((e as Error).message).body ?? (e as Error).message);
        } finally {
            setBusy(null);
        }
    };
    return (
        <div className="stack-sm">
            <div className="row" style={{ gap: 8 }}>
                <Button size="sm" icon={FileText} loading={busy === "html"} onClick={() => void get("html")}>
                    Download report (web page)
                </Button>
                <Button size="sm" icon={Download} loading={busy === "pdf"} onClick={() => void get("pdf")}>
                    Download report (PDF)
                </Button>
            </div>
            {error && (
                <Callout tone="danger" title="The report could not be downloaded">
                    {error}
                </Callout>
            )}
        </div>
    );
}
