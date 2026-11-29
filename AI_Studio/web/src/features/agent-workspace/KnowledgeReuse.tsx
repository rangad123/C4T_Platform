import { RefreshCw } from "lucide-react";
import { useState } from "react";
import { api, type ProjectDetail } from "../../api";
import { Badge, Button, Callout, Disclosure, Metric } from "../../components/ui";
import { plural } from "../../lib/format";
import type { Fetched } from "../../lib/hooks";
import { routes } from "../../lib/router";
import { useHere } from "../auth/project-access";
import { RelTime } from "../runs/RunTime";
import { knownSentence, staleBadge, statusOf, usd, type ProjectKnowledge } from "../explore/knowledge";

const tokens = (n: number) => n.toLocaleString("en-US");

/**
 * "Knowledge and reuse" on the Workspace (PHASE_3_DESIGN.md §5.1): what the project's shared knowledge holds, how fresh it is, what each
 * agent's latest run reused, and, for people who may see AI usage, the AI answers reused and the provider's prompt cache, kept apart with
 * their own estimates. People who may generate tests can ask for one page, or every page, to be looked at again on the next run; nothing
 * here deletes knowledge. Hidden until the project knows a page.
 */
export function KnowledgeReuse({ projectId, project, k }: { projectId: string; project: ProjectDetail; k: Fetched<ProjectKnowledge> }) {
    // What this person may do in this project (a project viewer may not ask for a refresh).
    const mayRefresh = useHere(projectId, { data: project }).may("ai_studio.tests.generate");
    const [confirm, setConfirm] = useState(false);
    const [busy, setBusy] = useState<string | null>(null);
    const [done, setDone] = useState<string | null>(null);
    const [error, setError] = useState<string | null>(null);
    const d = k.data;
    if (!d || d.status === "empty") return null;
    const s = d.summary;
    const status = statusOf(d);

    const refresh = async (pageKey?: string, path?: string) => {
        setBusy(pageKey ?? "all");
        setError(null);
        setDone(null);
        try {
            const r = await api<{ marked: number }>(`/projects/${projectId}/knowledge/refresh`, { method: "POST", body: pageKey ? { pageKey } : {} });
            setConfirm(false);
            setDone(path ? `${path} will be looked at again on the next run.` : `${plural(r.marked, "page")} will be looked at again on the next run.`);
            await k.reload();
        } catch (e) {
            setError(e instanceof Error ? e.message : "Something went wrong");
        } finally {
            setBusy(null);
        }
    };

    return (
        <section className="card card-pad stack-sm" aria-labelledby="ws-knowledge-h" data-testid="knowledge-reuse">
            <div className="section-head ws-kr-head">
                <h2 className="t-section" id="ws-knowledge-h">
                    Knowledge and reuse
                </h2>
                <Badge tone={status.tone}>{status.label}</Badge>
            </div>
            <p className="t-meta" data-testid="kr-updated">
                Shared by everyone on this project
                {s.updatedAt && (
                    <>
                        {" "}
                        · updated <RelTime iso={s.updatedAt} />
                        {s.updatedBy && ` by the ${s.updatedBy.agentName} run`}
                    </>
                )}
            </p>
            <p className="t-secondary" data-testid="kr-sentence">
                {knownSentence(s)}
            </p>
            <div className="metrics">
                <Metric value={s.pages} label="Pages known" />
                <Metric value={s.fresh} label="Fresh" tip="Pages whose stored knowledge later runs reuse as it is. The others are looked at again on the next run." />
                <Metric value={s.understood} label="Understood" tip="Pages the AI has described, so later runs need not ask again while they stay the same." />
                <Metric value={s.reusable} label="Reusable observations" tip="Pages whose menus, conditional fields and validation messages later runs take instead of trying them again." />
            </div>

            {d.byAgent.length > 0 && (
                <Disclosure label="Reuse by agent">
                    <ul className="ws-kr-list" data-testid="kr-by-agent">
                        {d.byAgent.map((a) => (
                            <li key={a.agentId}>
                                <a href={routes.projectAgentRun(projectId, a.agentId, a.jobId)}>{a.agentName}</a>: {a.line}
                            </li>
                        ))}
                    </ul>
                </Disclosure>
            )}

            {(d.activity.length > 0 || d.duplicatesPrevented > 0) && (
                <Disclosure label="Recent activity">
                    <ul className="ws-kr-list" data-testid="kr-activity">
                        {d.activity.map((a, i) => (
                            <li key={`${a.jobId}-${i}`}>
                                <span className="t-meta">
                                    <RelTime iso={a.at} />
                                </span>{" "}
                                {a.agentId && a.agentName ? <a href={routes.projectAgentRun(projectId, a.agentId, a.jobId)}>{a.agentName}</a> : "A run"}: {a.line}
                            </li>
                        ))}
                    </ul>
                    {d.duplicatesPrevented > 0 && (
                        <p className="t-meta" data-testid="kr-duplicates">
                            {plural(d.duplicatesPrevented, "run")} waited for another exploration of this site and reused its pages instead of exploring again (last 30 days).
                        </p>
                    )}
                </Disclosure>
            )}

            <Disclosure label={`Pages (${s.pages})`}>
                <ul className="ws-kr-pages" data-testid="kr-pages">
                    {d.pages.map((p) => (
                        <li key={p.pageKey} data-testid={`kr-page:${p.path}`}>
                            <span className="ws-kr-path">{p.path}</span>
                            {p.title && <span className="t-secondary">{p.title}</span>}
                            <span className="t-meta">
                                Updated <RelTime iso={p.updatedAt} />
                                {p.changedAt && (
                                    <>
                                        {" "}
                                        · changed <RelTime iso={p.changedAt} />
                                    </>
                                )}
                            </span>
                            <Badge tone={p.state === "fresh" ? "success" : "warning"}>{p.state === "fresh" ? "Fresh" : staleBadge(p.staleKind)}</Badge>
                            {mayRefresh && p.state === "fresh" && (
                                <Button size="sm" variant="ghost" loading={busy === p.pageKey} disabled={busy !== null} onClick={() => void refresh(p.pageKey, p.path)}>
                                    Look again next run<span className="sr-only"> at {p.path}</span>
                                </Button>
                            )}
                        </li>
                    ))}
                </ul>
                {(d.pagesMore ?? 0) > 0 && <p className="t-meta">and {d.pagesMore} more.</p>}
                {mayRefresh && (
                    <div className="ws-kr-acts">
                        {confirm ? (
                            <>
                                <span className="t-secondary">Look at every page again on the next run? What is known stays until then.</span>
                                <Button size="sm" variant="primary" loading={busy === "all"} onClick={() => void refresh()}>
                                    Yes, look again
                                </Button>
                                <Button size="sm" variant="ghost" disabled={busy !== null} onClick={() => setConfirm(false)}>
                                    Cancel
                                </Button>
                            </>
                        ) : (
                            <Button size="sm" icon={RefreshCw} disabled={busy !== null} onClick={() => setConfirm(true)}>
                                Look at every page again on the next run
                            </Button>
                        )}
                    </div>
                )}
            </Disclosure>
            {done && (
                <Callout tone="success">
                    <span data-testid="kr-refreshed">{done}</span>
                </Callout>
            )}
            {error && <Callout tone="danger">{error}</Callout>}
            {d.cacheSavings && <Savings c={d.cacheSavings} />}
        </section>
    );
}

/** The two kinds of AI saving, never added together: answers reused with no AI call, and the provider's prompt cache (still billed). */
function Savings({ c }: { c: NonNullable<ProjectKnowledge["cacheSavings"]> }) {
    const app = c.appLevel;
    const pr = c.provider;
    const e = c.estimate;
    const left = e && (e.unpricedModels > 0 || e.personalKeyRowsLeftOut) ? ` ${e.unpricedModels ? `${plural(e.unpricedModels, "model has", "models have")} no price and ${e.unpricedModels === 1 ? "is" : "are"} not counted.` : ""}${e.personalKeyRowsLeftOut ? " AI use on personal keys is left out." : ""}` : "";
    return (
        <div className="stack-sm" data-testid="kr-savings">
            <h3 className="t-card">AI reuse and savings ({c.window})</h3>
            <div className="ws-kr-savings">
                <div className="ws-kr-block" data-testid="kr-app-level">
                    <h4 className="ws-kr-eyebrow">Answers reused (no AI call)</h4>
                    <dl className="ws-inputs">
                        <dt>AI calls avoided</dt>
                        <dd>{app.callsAvoided}</dd>
                        <dt>AI calls made</dt>
                        <dd>{app.callsMade}</dd>
                        <dt>Cache misses</dt>
                        <dd>{app.misses === null ? "Not counted" : app.misses}</dd>
                        <dt>Tokens saved</dt>
                        <dd>{tokens(app.savedInputTokens + app.savedOutputTokens)}</dd>
                    </dl>
                    <p className="t-meta" data-testid="kr-app-estimate">
                        {e?.appLevelUsd != null ? `Estimated cost avoided: ${usd(e.appLevelUsd)}.` : "Not estimated: no priced model had this saving."}
                        {left}
                    </p>
                    {e && (
                        <Disclosure label="How this is estimated">
                            <p className="t-secondary">{e.method.appLevel}</p>
                        </Disclosure>
                    )}
                </div>
                <div className="ws-kr-block" data-testid="kr-provider">
                    <h4 className="ws-kr-eyebrow">Provider prompt cache</h4>
                    <dl className="ws-inputs">
                        <dt>Read from the cache</dt>
                        <dd>{tokens(pr.cacheReadTokens)} tokens</dd>
                        <dt>Written to the cache</dt>
                        <dd>{tokens(pr.cacheWriteTokens)} tokens</dd>
                        <dt>Input read from the cache</dt>
                        <dd>{pr.readPercent === null ? "Not counted" : `${pr.readPercent}%`}</dd>
                    </dl>
                    <p className="t-meta" data-testid="kr-provider-estimate">
                        {e?.providerUsd != null ? `Estimated provider-cache saving: ${usd(e.providerUsd)}.` : "Not estimated: no model with cache prices had this saving."} These calls were made and billed, the cached input at a lower price.
                    </p>
                    {e && (
                        <Disclosure label="How this is estimated">
                            <p className="t-secondary">{e.method.provider}</p>
                        </Disclosure>
                    )}
                </div>
            </div>
        </div>
    );
}
