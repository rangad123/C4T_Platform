import { ChevronRight } from "lucide-react";
import type { ReactNode } from "react";
import { artifactUrl } from "../../api";
import { Badge, Disclosure } from "../../components/ui";
import type { Tone } from "../../lib/labels";

/**
 * How every agent shows what it found, from little to much: one sentence, the problems one line each, and everything else folded. A row
 * opens to what it means and what to do; what only an engineer needs is one fold deeper.
 */
export interface ResultRow {
    id: string;
    /** The problem in plain words, once: never the check's id. */
    title: string;
    /** Where it is, in a few words: "2 pages", "GET /api/orders". */
    where?: ReactNode;
    /** How bad, when it is a problem. */
    badge?: { tone: Tone; label: string };
    /** What it means to a user of the application. */
    what?: ReactNode;
    /** What to do about it. */
    fix?: ReactNode;
    /** Pictures, or the actions a person can take on it. */
    extra?: ReactNode;
    /** Selectors, requests, measurements, steps. */
    details?: ReactNode;
}

export { plural } from "../../lib/format";

/** The first pages by name, then how many more. */
export const pagesLine = (pages: string[], max = 10) => pages.slice(0, max).join(", ") + (pages.length > max ? ` and ${pages.length - max} more` : "");

export function ResultList({ rows, testId }: { rows: ResultRow[]; testId?: string }) {
    return (
        <ul style={{ listStyle: "none", margin: 0, padding: 0 }}>
            {rows.map((r) => (
                <li key={r.id} style={{ borderTop: "1px solid var(--border-subtle)" }} data-testid={testId}>
                    <details className="disclosure">
                        <summary>
                            <ChevronRight size={16} className="chev" aria-hidden style={{ flexShrink: 0 }} />
                            <span style={{ flex: 1, minWidth: 0 }}>
                                <span style={{ display: "block", color: "var(--text-primary)", overflowWrap: "anywhere" }}>{r.title}</span>
                                {r.where && <span className="t-meta">{r.where}</span>}
                            </span>
                            {r.badge && <Badge tone={r.badge.tone}>{r.badge.label}</Badge>}
                        </summary>
                        <div className="inner stack-sm">
                            {r.what && <div style={{ overflowWrap: "anywhere" }}>{r.what}</div>}
                            {r.fix && (
                                <p style={{ margin: 0, overflowWrap: "anywhere" }}>
                                    <strong>What to do:</strong> {r.fix}
                                </p>
                            )}
                            {r.extra}
                            {r.details && (
                                <Disclosure label="Technical details">
                                    <div className="stack-sm">{r.details}</div>
                                </Disclosure>
                            )}
                        </div>
                    </details>
                </li>
            ))}
        </ul>
    );
}

/** Problems that belong together, with one line saying why they do. Nothing when there are none. */
export function ResultGroup({ title, note, rows, testId, rowTestId }: { title: string; note?: ReactNode; rows: ResultRow[]; testId?: string; rowTestId?: string }) {
    if (!rows.length) return null;
    return (
        <div className="stack-sm" data-testid={testId}>
            <h4 className="t-card" style={{ margin: 0 }}>
                {title} ({rows.length})
            </h4>
            {note && (
                <p className="t-meta" style={{ margin: 0 }}>
                    {note}
                </p>
            )}
            <ResultList rows={rows} testId={rowTestId} />
        </div>
    );
}

/** Folded, with its count in the label; nothing when it is empty. */
export function Fold({ label, count, note, testId, children }: { label: string; count: number; note?: string; testId?: string; children: ReactNode }) {
    if (!count) return null;
    return (
        <div data-testid={testId}>
            <Disclosure label={`${label} (${count})`}>
                {note ? (
                    <div className="stack-sm">
                        <p className="t-meta" style={{ margin: 0 }}>
                            {note}
                        </p>
                        {children}
                    </div>
                ) : (
                    children
                )}
            </Disclosure>
        </div>
    );
}

const thumb = { display: "block", width: 160, maxWidth: "100%", height: 100, objectFit: "cover", objectPosition: "top", border: "1px solid var(--border-subtle)", borderRadius: "var(--radius-sm)" } as const;

/** A kept picture, small; it opens in full. */
export function Shot({ id, alt }: { id: string; alt: string }) {
    return (
        <a href={artifactUrl(id)} target="_blank" rel="noreferrer" aria-label={`Open ${alt}`}>
            <img src={artifactUrl(id)} alt={alt} loading="lazy" width={160} height={100} style={thumb} />
        </a>
    );
}

/** The first card of an agent's Outcome: its one sentence, what was checked, then its groups (children). */
export function ResultCard({ id, title, summary, testId, summaryTestId, children }: { id: string; title: string; summary?: ReactNode; testId?: string; summaryTestId?: string; children?: ReactNode }) {
    return (
        <section className="card card-pad stack" aria-labelledby={id} data-testid={testId}>
            <div className="stack-sm">
                <h3 className="t-section" id={id} style={{ margin: 0 }}>
                    {title}
                </h3>
                {summary && (
                    <p className="t-secondary" style={{ margin: 0 }} data-testid={summaryTestId}>
                        {summary}
                    </p>
                )}
            </div>
            {children}
        </section>
    );
}
