import { ChevronRight, History, ImageOff, TriangleAlert } from "lucide-react";
import { useId, useRef, useState, type KeyboardEvent } from "react";
import { artifactUrl } from "../../api";
import { Callout, Metric } from "../../components/ui";
import { duration, plural } from "../../lib/format";
import { useFetch } from "../../lib/hooks";
import { describeApiError } from "../../lib/labels";
import { routes } from "../../lib/router";
import { hasKnowledge, reusedWord, runLines, type Knowledge, type KnowledgePage } from "./knowledge";
import "./explore-tree.css";
import "./knowledge.css";

const TABS = ["map", "reused"] as const;
/** A reason as a sentence of its own: a capital first letter and a full stop. */
const sentence = (s: string) => `${s.charAt(0).toUpperCase()}${s.slice(1)}${/[.!?]$/.test(s) ? "" : "."}`;
type Tab = (typeof TABS)[number];
const TAB_LABEL: Record<Tab, string> = { map: "Site map", reused: "Reused and why" };

/** A page's small picture; one whose file expired (or failed to load) says so instead. */
function Thumb({ id, path }: { id?: string; path: string }) {
    const [broken, setBroken] = useState(false);
    if (!id || broken) {
        return (
            <span className="xk-thumb is-none" aria-hidden>
                <ImageOff size={16} />
            </span>
        );
    }
    return <img className="xk-thumb" src={artifactUrl(id)} alt={`Picture of ${path}`} loading="lazy" width={160} height={100} onError={() => setBroken(true)} data-testid="xk-thumb" />;
}

function TestedPage({ page, changed }: { page: KnowledgePage; changed: boolean }) {
    return (
        <li className="xk-row" data-testid={`xk-page:${page.path}`}>
            <Thumb id={page.thumbnail} path={page.path} />
            <div className="xk-what">
                <span className="xk-path">{page.path}</span>
                {page.title && <span className="xk-title">{page.title}</span>}
                {page.reusedFrom && <ReusedBadge since={page.reusedFrom} />}
                {changed && <ChangedBadge />}
                <span className="xk-tests">
                    Tested by{" "}
                    {page.tests.map((t, i) => (
                        <span key={t.id}>
                            {i > 0 && ", "}
                            <a href={routes.test(t.id)}>
                                {t.testKey} {t.title}
                            </a>
                        </span>
                    ))}
                </span>
            </div>
        </li>
    );
}

const ReusedBadge = ({ since }: { since: string }) => (
    <span className="xt-badge is-info" data-testid="xk-reused">
        <History size={12} aria-hidden />
        {reusedWord(since)}
    </span>
);

/** A page the run looked at again because its structure changed (N3 changedPaths). */
const ChangedBadge = () => (
    <span className="xt-badge is-warning" data-testid="xk-changed">
        Changed
    </span>
);

/** The pages that tests start on, with their pictures; the other pages as one folded list of addresses. */
function SiteMap({ k }: { k: Knowledge }) {
    const pages = [...k.siteMap.pages].sort((a, b) => a.path.localeCompare(b.path));
    if (!pages.length) return <p className="t-secondary">No pages were found yet.</p>;
    const tested = pages.filter((p) => p.tests.length);
    const rest = pages.filter((p) => !p.tests.length);
    const changed = new Set(k.run?.changedPaths ?? []);
    return (
        <div className="stack-sm">
            <p className="t-secondary" data-testid="xk-map-counts">
                {tested.length ? `Tests start on ${tested.length} of the ${plural(pages.length, "page")}.` : "No test starts on these pages yet."}
                {!k.thumbnails.count && !k.thumbnails.keep && " Page pictures are switched off in Settings → General."}
            </p>
            {tested.length > 0 && (
                <ul className="xk-list" aria-label="Pages tests start on">
                    {tested.map((p) => (
                        <TestedPage key={p.path} page={p} changed={changed.has(p.path)} />
                    ))}
                </ul>
            )}
            {rest.length > 0 && (
                <details className="disclosure" data-testid="xk-other-pages">
                    <summary>
                        <ChevronRight size={16} className="chev" aria-hidden />
                        {tested.length ? `${plural(rest.length, "other page")}` : `The ${plural(rest.length, "page")} found`}
                    </summary>
                    <ul className="xk-paths" aria-label="Other pages found">
                        {rest.map((p) => (
                            <li key={p.path} data-testid={`xk-page:${p.path}`}>
                                <span className="xk-path">{p.path}</span>
                                {p.title && <span className="xk-title"> {p.title}</span>} {p.reusedFrom && <ReusedBadge since={p.reusedFrom} />} {changed.has(p.path) && <ChangedBadge />}
                            </li>
                        ))}
                    </ul>
                </details>
            )}
        </div>
    );
}

/** This run's reuse in a few figures; a figure an older run did not record says "Not counted", never 0. */
function ThisRun({ k }: { k: Knowledge }) {
    const run = k.run;
    if (!run) return null;
    const r = k.reused;
    const seen = k.siteMap.pages.length;
    const counted = (n: number | null) => (n === null ? "Not counted" : String(n));
    const cached = [r.understanding?.pages ? `understanding of ${plural(r.understanding.pages, "page")}` : "", r.signIn ? "the sign-in page" : "", run.casesReused?.reused ? `test cases of ${plural(run.casesReused.reused, "requirement")}` : ""].filter(Boolean);
    return (
        <dl className="xk-run" data-testid="xk-this-run">
            {seen > 0 && (
                <>
                    <dt>Pages reused</dt>
                    <dd>
                        {r.total || r.pages.length} of {seen}
                    </dd>
                </>
            )}
            <dt>New pages</dt>
            <dd>{counted(run.newPages)}</dd>
            {cached.length > 0 && (
                <>
                    <dt>Cached results</dt>
                    <dd>{cached.join(", ")}</dd>
                </>
            )}
            {run.actionsSkipped !== null && run.actionsSkipped > 0 && (
                <>
                    <dt>Browser actions avoided</dt>
                    <dd>About {run.actionsSkipped} (estimated from the reused results)</dd>
                </>
            )}
            {run.discoveryMs !== null && (
                <>
                    <dt>Discovery took</dt>
                    <dd>{duration(run.discoveryMs)}</dd>
                </>
            )}
        </dl>
    );
}

function Reused({ k }: { k: Knowledge }) {
    const r = k.reused;
    const s = k.cacheSavings;
    const lines = runLines(k);
    const nothing = !r.pages.length && !lines.length && !k.reuseOff.length;
    return (
        <div className="stack-sm">
            <ThisRun k={k} />
            {k.reuseOff.map((o, i) => (
                <Callout key={i} tone="warning" title="Reuse was switched off">
                    {sentence(o.reason)} Every page was tried again from then on.
                </Callout>
            ))}
            {nothing && <p className="t-secondary">Nothing was reused: every page was explored and tried in this run.</p>}
            {r.pages.length > 0 && (
                <div className="stack-sm">
                    <h3 className="t-card">Pages not tried again ({r.total || r.pages.length})</h3>
                    <p className="t-secondary">
                        These pages had not changed, so their menus, conditional fields and validation messages were taken from the exploration named. Tests, checks and validations are never taken from an earlier exploration. {plural(r.spotChecked, "page was", "pages were")} tried anyway as a spot check and matched.
                    </p>
                    <ul className="xk-reused" data-testid="xk-reused-list">
                        {r.pages.map((p) => (
                            <li key={p.path}>
                                <span className="xk-path">{p.path}</span>{" "}
                                <span className="xt-badge is-info">
                                    <History size={12} aria-hidden />
                                    {reusedWord(p.since)}
                                </span>
                            </li>
                        ))}
                    </ul>
                    {r.total > r.pages.length && <p className="t-meta">and {r.total - r.pages.length} more.</p>}
                </div>
            )}
            {lines.length > 0 && (
                <ul className="xk-lines" data-testid="xk-reuse-lines">
                    {lines.map((l) => (
                        <li key={l}>{l}</li>
                    ))}
                </ul>
            )}
            {s && (
                <div className="stack-sm" data-testid="xk-savings">
                    <h3 className="t-card">AI use and cache savings</h3>
                    <div className="metrics">
                        <Metric value={s.aiCalls} label="AI calls made" />
                        <Metric value={`${s.cacheReadPercent}%`} label="Input read from the prompt cache" tip="The share of the AI input the provider read from its prompt cache instead of processing again." />
                        <Metric value={s.cacheReadTokens.toLocaleString("en-US")} label="Cache read tokens" />
                        <Metric value={s.cacheWriteTokens.toLocaleString("en-US")} label="Cache write tokens" />
                        <Metric value={s.aiCallsSaved} label="AI calls avoided" tip="Answers reused from the response cache, so no AI call was made for them. Not the provider's prompt cache above: those calls were made." />
                        <Metric value={typeof s.misses === "number" ? s.misses : "Not counted"} label="Cache misses" tip="Questions asked of the response cache that no kept answer matched, so the AI was asked." />
                        <Metric value={((s.savedInputTokens ?? 0) + (s.savedOutputTokens ?? 0)).toLocaleString("en-US")} label="Tokens saved" tip="The input and output tokens the answers reused from the response cache would have used." />
                    </div>
                </div>
            )}
        </div>
    );
}

/**
 * "What the explorer knows" for one exploration: its site map (the pages tests start on, with their covered pictures and tests; the other
 * pages as a folded list of addresses) and what it reused from the last exploration and why, with the AI cache figures for people who
 * may see AI usage. One tab shows at a time. Read while the exploration runs, every few seconds.
 */
export function ExplorerKnowledge({ projectId, jobId, active }: { projectId: string; jobId: string; active?: boolean }) {
    const k = useFetch<Knowledge>(`/projects/${projectId}/jobs/${jobId}/knowledge`, (d) => (active || d?.run?.running ? 5000 : null));
    const [picked, setTab] = useState<Tab | null>(null);
    const buttons = useRef<Partial<Record<Tab, HTMLButtonElement | null>>>({});
    const base = useId();
    if (k.error) {
        return (
            <section className="card card-pad stack-sm" aria-labelledby={`${base}-h`} data-testid="explorer-knowledge">
                <h2 className="t-section" id={`${base}-h`}>
                    What the explorer knows
                </h2>
                <Callout tone="danger">{describeApiError(k.error)}</Callout>
            </section>
        );
    }
    const d = k.data;
    if (!d || !hasKnowledge(d)) return null;
    // A run with no pages (Test Case Generation from requirements only) opens on what it reused.
    const tab: Tab = picked ?? (d.siteMap.pages.length ? "map" : "reused");
    const onKeys = (e: KeyboardEvent) => {
        const i = TABS.indexOf(tab);
        const next = e.key === "ArrowRight" ? TABS[(i + 1) % TABS.length] : e.key === "ArrowLeft" ? TABS[(i + TABS.length - 1) % TABS.length] : undefined;
        if (!next) return;
        e.preventDefault();
        setTab(next);
        buttons.current[next]?.focus();
    };
    const reusedCount = d.reused.total || d.reused.pages.length;
    return (
        <section className="card card-pad stack-sm" aria-labelledby={`${base}-h`} data-testid="explorer-knowledge">
            <h2 className="t-section" id={`${base}-h`}>
                What the explorer knows
            </h2>
            <p className="t-secondary" data-testid="xk-summary">
                {plural(d.siteMap.pages.length, "page")} found
                {reusedCount ? `, ${plural(reusedCount, "page")} reused from the last exploration` : ""}
                {d.reuseOff.length ? "; reuse was switched off" : ""}.
            </p>
            <div className="xk-tabs" role="tablist" aria-label="What the explorer knows" onKeyDown={onKeys}>
                {TABS.map((t) => (
                    <button
                        key={t}
                        ref={(el) => {
                            buttons.current[t] = el;
                        }}
                        type="button"
                        role="tab"
                        id={`${base}-tab-${t}`}
                        className="xk-tab"
                        aria-selected={tab === t}
                        aria-controls={`${base}-panel-${t}`}
                        tabIndex={tab === t ? 0 : -1}
                        onClick={() => setTab(t)}
                        data-testid={`xk-tab-${t}`}
                    >
                        {TAB_LABEL[t]}
                        {t === "reused" && d.reuseOff.length > 0 && <TriangleAlert size={14} aria-label="with a warning" />}
                    </button>
                ))}
            </div>
            <div role="tabpanel" id={`${base}-panel-${tab}`} aria-labelledby={`${base}-tab-${tab}`} data-testid={`xk-panel-${tab}`}>
                {tab === "map" ? <SiteMap k={d} /> : <Reused k={d} />}
            </div>
        </section>
    );
}
