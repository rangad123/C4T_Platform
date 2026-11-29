import { ChevronRight, Download, FileText } from "lucide-react";
import { useState } from "react";
import { artifactUrl, downloadFrom } from "../../../api";
import { Badge, Button, Callout, ErrorState, ListSkeleton, Metric } from "../../../components/ui";
import { useFetch } from "../../../lib/hooks";
import { friendlyError, type Tone } from "../../../lib/labels";
import { useCan } from "../../auth/permissions";
import type { AgentReport, Claim, EvidenceRef, ReportFinding, ReportSection, ReportTable } from "./types";
import "./report.css";

/**
 * One agent's report (GET /api/projects/:id/workspace/:agentId/report, reports/compose.ts), at the top of its Outcome tab and of each of
 * its run pages: the verdict and summary first, the key findings, what to do next, then the agent's own sections, the limitations and the
 * evidence each sentence cites, with a list of the parts to jump to. The same report downloads as a web page or a PDF.
 */
const VERDICT: Record<AgentReport["summary"]["verdict"], { label: string; tone: Tone }> = {
    "problems-found": { label: "Problems found", tone: "danger" },
    "no-problems-found": { label: "No problems found", tone: "success" },
    incomplete: { label: "Incomplete", tone: "warning" },
    "not-run": { label: "Not run", tone: "neutral" },
};
const KIND: Record<Claim["kind"], string> = { fact: "Fact", observation: "Observed", hypothesis: "Likely", recommendation: "Next step" };
const SEV_TONE: Record<string, Tone> = { critical: "danger", high: "danger", medium: "warning", low: "neutral" };
const PICTURES = new Set<EvidenceRef["kind"]>(["screenshot", "visual-diff", "baseline"]);
/** A finding's next steps: its own, else the report's recommendations that list it in `findingIds` (as agent-report-html.ts). */
const findingNext = (r: AgentReport, f: ReportFinding): Claim[] => (f.recommendation ? [f.recommendation] : r.recommendations.filter((c) => c.findingIds?.includes(f.id)));
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
/** A rule-based fact needs no replay: it is never "Not verified" (as agent-report-html.ts). */
const verifiedWord = (f: ReportFinding) => (f.verified ? "Verified" : f.ruleBased ? "Rule-based fact, needs no replay" : "Not verified");
const metricLabel = (k: string) => cap(k.replace(/[_-]+/g, " ").replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase());
const anchorOf = (id: string) => `rep-${id.replace(/[^a-zA-Z0-9-]+/g, "-")}`;
/** The app routes by hash, so a part of the report is reached by scrolling to it, never by a "#id" link. */
const jump = (id: string) => {
    const el = document.getElementById(id);
    if (!el) return;
    if (el instanceof HTMLDetailsElement) el.open = true;
    el.scrollIntoView({ behavior: "smooth", block: "start" });
    el.focus({ preventScroll: true });
};

export function AgentReportView({ projectId, agentId, runId }: { projectId: string; agentId: string; runId?: string }) {
    const path = `/projects/${projectId}/workspace/${agentId}/report?format=json${runId ? `&run=${encodeURIComponent(runId)}` : ""}`;
    const rep = useFetch<AgentReport>(path);
    if (rep.loading) return <ListSkeleton rows={3} />;
    if (!rep.data) return <ErrorState error={{ title: "The report could not be loaded", body: friendlyError(rep.error?.message).body ?? "" }} onRetry={() => void rep.reload()} />;
    // Before any run there is nothing to report: the outcome below offers Run.
    if (rep.data.summary.verdict === "not-run" && !rep.data.scope.runs.length) return null;
    return <Report r={rep.data} projectId={projectId} runId={runId} />;
}

function Report({ r, projectId, runId }: { r: AgentReport; projectId: string; runId?: string }) {
    const evNo = new Map(r.evidence.map((e, i) => [e.id, i + 1]));
    const runNo = new Map(r.scope.runs.map((x) => [x.jobId, x.number]));
    const byId = new Map(r.findings.map((f) => [f.id, f]));
    const shown = r.sections.filter((s) => !(s.kind === "findings" && !s.claims.length && !s.table));
    const parts: Array<[string, string]> = [];
    if (r.findings.length) parts.push(["rep-findings", `Key findings (${r.findings.length})`]);
    if (r.recommendations.length) parts.push(["rep-next", "What to do next"]);
    for (const s of shown) parts.push([anchorOf(s.id), s.title]);
    if (r.limitations.length || r.missingEvidence.length) parts.push(["rep-limits", "Limitations"]);
    if (r.evidence.length) parts.push(["rep-evidence", `Evidence (${r.evidence.length})`]);
    if (r.glossary.length) parts.push(["rep-glossary", "Terms used"]);
    const cite = (ids: string[]) => <Cites ids={ids} evNo={evNo} evidence={r.evidence} />;
    const v = VERDICT[r.summary.verdict];
    const metrics = Object.entries(r.metrics);
    return (
        <article className="card rep" data-testid="agent-report" aria-labelledby="rep-title">
            <header className="rep-head">
                <p className="rep-eyebrow">{r.scope.projectName}</p>
                <div className="rep-title-row">
                    <h2 id="rep-title" className="t-section">
                        {r.title}
                    </h2>
                    <Badge tone={v.tone}>{v.label}</Badge>
                </div>
                <p className="t-meta">
                    {[r.scope.application, r.scope.single && r.scope.runs[0] ? `Run ${r.scope.runs[0].number}` : `${r.scope.runs.length} run${r.scope.runs.length === 1 ? "" : "s"}`, `Generated ${new Date(r.generatedAt).toLocaleString()}`].filter(Boolean).join(" · ")}
                </p>
                <ReportDownload projectId={projectId} agentId={r.agentId} runId={runId} />
            </header>

            <section className="rep-summary" data-testid="report-summary" aria-label="Summary">
                <p className="rep-headline">{r.summary.headline}</p>
                <Claims claims={r.summary.claims} cite={cite} />
                <p className="t-meta">{r.summary.author === "ai" ? "The summary was written by AI and checked against the evidence it cites." : "Written from the stored results, without AI."}</p>
            </section>

            {metrics.length > 0 && (
                <div className="metrics rep-metrics" data-testid="report-metrics">
                    {metrics.map(([k, n]) => (
                        <Metric key={k} value={n} label={metricLabel(k)} />
                    ))}
                </div>
            )}

            {parts.length > 2 && (
                <nav className="rep-nav" aria-label="Parts of this report" data-testid="report-nav">
                    <span className="t-meta">In this report</span>
                    <ul>
                        {parts.map(([id, t]) => (
                            <li key={id}>
                                <button type="button" className="rep-link" onClick={() => jump(id)}>
                                    {t}
                                </button>
                            </li>
                        ))}
                    </ul>
                </nav>
            )}

            {r.findings.length > 0 && (
                <section id="rep-findings" tabIndex={-1} className="rep-part" data-testid="report-findings">
                    <h3 className="t-card">Key findings</h3>
                    <ol className="rep-findings">
                        {r.findings.map((f, i) => (
                            <FindingItem key={f.id} f={f} next={findingNext(r, f)} nextNo={(c) => r.recommendations.indexOf(c) + 1} open={i < 3} cite={cite} />
                        ))}
                    </ol>
                </section>
            )}

            {r.recommendations.length > 0 && (
                <section id="rep-next" tabIndex={-1} className="rep-part" data-testid="report-next">
                    <h3 className="t-card">What to do next</h3>
                    <ol className="rep-next">
                        {r.recommendations.map((c, i) => (
                            <li key={c.id} id={`rep-next-${i + 1}`} tabIndex={-1}>
                                {c.text}
                                {c.author === "ai" && <span className="rep-by"> AI</span>}
                                {cite(c.evidence)}
                            </li>
                        ))}
                    </ol>
                </section>
            )}

            {shown.map((s) => (
                <SectionPart key={s.id} s={s} r={r} byId={byId} cite={cite} />
            ))}

            {(r.limitations.length > 0 || r.missingEvidence.length > 0) && (
                <section id="rep-limits" tabIndex={-1} className="rep-part" data-testid="report-limits">
                    <h3 className="t-card">Limitations</h3>
                    <Claims claims={r.limitations} cite={cite} />
                    {r.missingEvidence.length > 0 && (
                        <>
                            <p className="t-meta">Left out for lack of evidence:</p>
                            <ul className="rep-plain">
                                {r.missingEvidence.map((m, i) => (
                                    <li key={i}>
                                        {m.what} <span className="t-meta">{m.why}</span>
                                    </li>
                                ))}
                            </ul>
                        </>
                    )}
                </section>
            )}

            {r.evidence.length > 0 && (
                <details id="rep-evidence" className="rep-part rep-fold" data-testid="report-evidence">
                    <summary>
                        <ChevronRight size={16} aria-hidden className="rep-chev" />
                        <span className="t-card">Evidence ({r.evidence.length})</span>
                    </summary>
                    <ol className="rep-evidence">
                        {r.evidence.map((e, i) => (
                            <li key={e.id} id={`rep-ev-${i + 1}`} tabIndex={-1}>
                                <span className="mono rep-evno">E{i + 1}</span>
                                <span className="rep-evbody">
                                    {e.href ? <a href={e.href}>{e.label}</a> : e.label}
                                    <span className="t-meta">
                                        {" "}
                                        {e.kind}
                                        {e.jobId && runNo.has(e.jobId) ? ` · Run ${runNo.get(e.jobId)}` : ""}
                                    </span>
                                    {e.excerpt && <pre className="rep-pre">{e.excerpt}</pre>}
                                    {e.artifactId && PICTURES.has(e.kind) && (
                                        <a href={artifactUrl(e.artifactId)} target="_blank" rel="noreferrer" className="rep-shot">
                                            <img src={artifactUrl(e.artifactId)} alt={e.label} loading="lazy" />
                                        </a>
                                    )}
                                </span>
                            </li>
                        ))}
                    </ol>
                </details>
            )}

            {r.glossary.length > 0 && (
                <details id="rep-glossary" className="rep-part rep-fold">
                    <summary>
                        <ChevronRight size={16} aria-hidden className="rep-chev" />
                        <span className="t-card">Terms used</span>
                    </summary>
                    <dl className="ws-inputs">
                        {r.glossary.map((g) => (
                            <div key={g.term} style={{ display: "contents" }}>
                                <dt>{g.term}</dt>
                                <dd>{g.meaning}</dd>
                            </div>
                        ))}
                    </dl>
                </details>
            )}
        </article>
    );
}

type Cite = (ids: string[]) => JSX.Element | null;

/** The evidence a sentence cites, as E1, E2: each opens the Evidence list at that item. */
function Cites({ ids, evNo, evidence }: { ids: string[]; evNo: Map<string, number>; evidence: EvidenceRef[] }) {
    const known = ids.filter((id) => evNo.has(id));
    if (!known.length) return null;
    return (
        <span className="rep-cites">
            {known.map((id) => {
                const n = evNo.get(id)!;
                return (
                    <button
                        key={id}
                        type="button"
                        className="rep-cite"
                        aria-label={`Evidence ${n}: ${evidence[n - 1]!.label}`}
                        title={evidence[n - 1]!.label}
                        onClick={() => {
                            const list = document.getElementById("rep-evidence");
                            if (list instanceof HTMLDetailsElement) list.open = true;
                            jump(`rep-ev-${n}`);
                        }}
                    >
                        E{n}
                    </button>
                );
            })}
        </span>
    );
}

function Claims({ claims, cite }: { claims: Claim[]; cite: Cite }) {
    if (!claims.length) return null;
    return (
        <ul className="rep-claims">
            {claims.map((c) => (
                <li key={c.id}>
                    <span className={`rep-kind rep-kind-${c.kind}`}>{KIND[c.kind]}</span>
                    <span>
                        {c.text}
                        {c.author === "ai" && <span className="rep-by"> AI</span>}
                        {cite(c.evidence)}
                        {c.basis && <span className="t-meta rep-basis">{c.basis}</span>}
                    </span>
                </li>
            ))}
        </ul>
    );
}

/** `nextNo`: a next step's number under What to do next (0 when it is not listed there). */
function FindingItem({ f, next, nextNo, open, cite }: { f: ReportFinding; next: Claim[]; nextNo: (c: Claim) => number; open: boolean; cite: Cite }) {
    const meta = [f.stateLabel, verifiedWord(f), f.confidence ? `${cap(f.confidence)} confidence` : null].filter(Boolean).join(" · ");
    return (
        <li id={`rep-f-${f.id.replace(/[^a-zA-Z0-9-]+/g, "-")}`} tabIndex={-1}>
            <details className="rep-finding" open={open}>
                <summary>
                    <ChevronRight size={16} aria-hidden className="rep-chev" />
                    <Badge tone={f.severity ? SEV_TONE[f.severity]! : "neutral"}>{f.severity ? cap(f.severityLabel ?? f.severity) : "No severity"}</Badge>
                    <span className="rep-ftitle">{f.title}</span>
                    <span className="t-meta">{meta}</span>
                </summary>
                <div className="rep-fbody">
                    <dl className="ws-inputs">
                        {f.affected.length > 0 && (
                            <>
                                <dt>Affected</dt>
                                <dd className="mono">{f.affected.join(", ")}</dd>
                            </>
                        )}
                        {f.impact && (
                            <>
                                <dt>Impact</dt>
                                <dd>
                                    {f.impact.text}
                                    {cite(f.impact.evidence)}
                                </dd>
                            </>
                        )}
                        {f.severityBasis && (
                            <>
                                <dt>Severity basis</dt>
                                <dd>{f.severityBasis}</dd>
                            </>
                        )}
                        {f.confidenceBasis && (
                            <>
                                <dt>Confidence basis</dt>
                                <dd>{f.confidenceBasis}</dd>
                            </>
                        )}
                        {f.reproduction && f.reproduction.of > 0 && (
                            <>
                                <dt>Repeated</dt>
                                <dd className="tnum">
                                    Failed the same way {f.reproduction.same} of {f.reproduction.of} times
                                </dd>
                            </>
                        )}
                    </dl>
                    <Claims claims={f.claims} cite={cite} />
                    {f.steps.length > 0 && (
                        <>
                            <p className="t-meta">Steps to reproduce</p>
                            <ol className="rep-steps">
                                {f.steps.map((s, i) => (
                                    <li key={i}>{s}</li>
                                ))}
                            </ol>
                        </>
                    )}
                    {/* A step listed under What to do next is said there once; the finding links to it by number. */}
                    {next.map((c) =>
                        nextNo(c) ? (
                            <p key={c.id} className="rep-do">
                                <strong>What to do:</strong>{" "}
                                <button type="button" className="rep-link" onClick={() => jump(`rep-next-${nextNo(c)}`)}>
                                    Next step {nextNo(c)}
                                </button>
                            </p>
                        ) : (
                            <p key={c.id} className="rep-do">
                                <strong>What to do:</strong> {c.text}
                                {cite(c.evidence)}
                            </p>
                        ),
                    )}
                    {f.evidence.length > 0 && <p className="t-meta">Evidence {cite(f.evidence)}</p>}
                </div>
            </details>
        </li>
    );
}

function SectionPart({ s, r, byId, cite }: { s: ReportSection; r: AgentReport; byId: Map<string, ReportFinding>; cite: Cite }) {
    const refs = (s.findings ?? []).map((id) => byId.get(id)).filter((f): f is ReportFinding => Boolean(f));
    const body = (
        <>
            {s.id === "scope" && r.scope.objective && (
                <p className="rep-objective">
                    <strong>Objective:</strong> {r.scope.objective}
                </p>
            )}
            <Claims claims={s.claims} cite={cite} />
            {s.table && <Table t={s.table} label={`Report table: ${s.title}`} cite={cite} />}
            {refs.length > 0 && (
                <ul className="rep-plain">
                    {refs.map((f) => (
                        <li key={f.id}>
                            <button type="button" className="rep-link" onClick={() => jump(`rep-f-${f.id.replace(/[^a-zA-Z0-9-]+/g, "-")}`)}>
                                {f.title}
                            </button>
                        </li>
                    ))}
                </ul>
            )}
        </>
    );
    if (s.collapsed)
        return (
            <details id={anchorOf(s.id)} className="rep-part rep-fold" data-testid="report-section">
                <summary>
                    <ChevronRight size={16} aria-hidden className="rep-chev" />
                    <span className="t-card">{s.title}</span>
                </summary>
                {body}
            </details>
        );
    return (
        <section id={anchorOf(s.id)} tabIndex={-1} className="rep-part" data-testid="report-section">
            <h3 className="t-card">{s.title}</h3>
            {body}
        </section>
    );
}

const TONE_CLASS = { ok: "rep-row-ok", bad: "rep-row-bad", warn: "rep-row-warn", mute: "rep-row-mute" } as const;

function Table({ t, label, cite }: { t: ReportTable; label: string; cite: Cite }) {
    const last = t.columns.length - 1;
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
                                {t.columns.map((c, j) => (
                                    <td key={c.key} className={c.align === "right" ? "num" : undefined}>
                                        {row.cells[c.key] ?? "—"}
                                        {j === last && row.evidence && cite(row.evidence)}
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
