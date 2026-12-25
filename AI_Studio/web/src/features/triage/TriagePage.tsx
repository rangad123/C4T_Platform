import {
    Bug,
    ChevronLeft,
    ChevronRight,
    CircleCheck,
    CircleDot,
    ClipboardCheck,
    Copy,
    FileSpreadsheet,
    Flag,
    PencilLine,
    RefreshCw,
    Search,
    Sparkles,
    TriangleAlert,
    Upload,
    UserCheck,
    Users,
    XCircle,
    Clock,
    type LucideIcon,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { ProjectDetail } from "../../api";
import { bringIntoView, ProjectPlace } from "../../components/ProjectHub";
import { Badge, Button, EmptyState, ErrorState, LinkButton, ListSkeleton, Metric, Skeleton } from "../../components/ui";
import { plural } from "../../lib/format";
import { useFetch, type Fetched } from "../../lib/hooks";
import { SEVERITY, friendlyError, type Tone } from "../../lib/labels";
import { routes, useRoute } from "../../lib/router";
import { queryString, triageApi, triagePath } from "./api";
import { BugForm } from "./BugForm";
import { ImportModal } from "./ImportModal";
import { RunButton } from "./RunButton";
import { BUG_STATUSES, CATEGORIES, CATEGORY_WORDS, PRIORITIES, SEVERITIES, SEVERITY_WORDS, STATUS_TONE, STATUS_WORDS, type BugRow, type Priority, type TriageSummary, type TriageTab } from "./types";
import "./triage.css";

const PAGE_SIZE = 25;
/** The list's filters, kept in the hash query so links, Back and Refresh keep them. */
const FILTER_KEYS = ["tab", "q", "severity", "priority", "category", "status", "assignee"] as const;
const INVALID = "not_a_bug,needs_info";

const PRIORITY_TONE: Record<Priority, Tone> = { P0: "danger", P1: "warning", P2: "info", P3: "neutral" };

const TABS: Array<{ key: TriageTab; label: string; note?: string }> = [
    { key: "all", label: "Bugs", note: "Every bug, with its category, severity and priority as filed." },
    { key: "triaged", label: "Triaged bugs", note: "The bugs the AI has analysed, with their current category, severity and priority." },
    { key: "needsReview", label: "Needs review" },
    { key: "duplicates", label: "Duplicates" },
    { key: "critical", label: "Critical" },
    { key: "defer", label: "Defer (next release)" },
];

/** The list's tabs: no Duplicates tab when Duplicate detection is off, so no duplicate count shows. */
export const tabsShown = (s: TriageSummary) => TABS.filter((t) => t.key !== "duplicates" || s.settings.options.duplicates);

const initials = (name: string) =>
    name
        .split(/\s+/)
        .filter(Boolean)
        .slice(0, 2)
        .map((w) => w[0]!.toUpperCase())
        .join("");

/** A Bug Triage project's dashboard: the counts, the list with its filters, what the AI noticed, and the quick actions. */
export function TriagePage({ id, project }: { id: string; /** The project, when the page that opened this already read it. */ project?: Fetched<ProjectDetail> }) {
    const { query } = useRoute();
    const tab = (TABS.some((t) => t.key === query.get("tab")) ? query.get("tab") : "all") as TriageTab;
    const page = Math.max(1, Number(query.get("page")) || 1);
    const filters = Object.fromEntries(FILTER_KEYS.map((k) => [k, query.get(k) ?? undefined]));
    const summary = useFetch<TriageSummary>(`${triagePath(id)}/summary`);
    // Bugs and Triaged bugs are the server's "all" tab in its filed or triaged view.
    const view = tab === "all" ? "filed" : tab === "triaged" ? "triaged" : undefined;
    const list = useFetch<{ items: BugRow[]; total: number }>(`${triagePath(id)}/bugs${queryString({ ...filters, tab: view ? "all" : tab, view, limit: PAGE_SIZE, offset: (page - 1) * PAGE_SIZE })}`);
    const note = TABS.find((t) => t.key === tab)?.note;
    const [dialog, setDialog] = useState<"import" | "add" | null>(null);
    const [reportError, setReportError] = useState<string | null>(null);
    const [search, setSearch] = useState(query.get("q") ?? "");

    /** The dashboard's address with `changes` applied; any change but the page goes back to page 1. */
    const hrefWith = (changes: Record<string, string | null>) => {
        const q = new URLSearchParams(query);
        if (!("page" in changes)) q.delete("page");
        for (const [k, v] of Object.entries(changes)) v ? q.set(k, v) : q.delete(k);
        if (q.get("tab") === "all") q.delete("tab");
        if (q.get("page") === "1") q.delete("page");
        return routes.triage(id, q.toString());
    };
    const replace = (changes: Record<string, string | null>) => location.replace(`${location.pathname}${location.search}${hrefWith(changes)}`);
    // The timer below runs after later renders; it must use the address as it is then, or it undoes a filter picked meanwhile.
    const latestReplace = useRef(replace);
    latestReplace.current = replace;
    // Typing waits a moment before it filters, and replaces the address so Back does not step through each key.
    useEffect(() => {
        if (search === (query.get("q") ?? "")) return;
        const t = setTimeout(() => latestReplace.current({ q: search.trim() || null }), 300);
        return () => clearTimeout(t);
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [search]);

    const reload = () => void Promise.all([summary.reload(), list.reload()]);
    const s = summary.data;
    const sources = s?.settings.sources ?? [];
    const can = s?.can;
    const writeWhy = can && !can.write ? "You may not add bugs in this project." : undefined;
    const lastAnalysis = s?.lastAnalysisAt ? new Date(s.lastAnalysisAt).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" }) : null;
    const qs = query.toString();
    const tabs = useRef<HTMLElement>(null);
    useEffect(() => {
        if (listWanted && list.data && summary.data) (listWanted = false), showList();
    }, [list.data, summary.data]);
    // On a narrow screen the tab row scrolls sideways: bring the open tab into view without moving the page.
    useEffect(() => {
        const nav = tabs.current;
        const el = nav?.querySelector<HTMLElement>('[aria-current="page"]');
        if (nav && el) nav.scrollLeft = el.offsetLeft - (nav.clientWidth - el.offsetWidth) / 2;
    }, [tab, s?.tabs.all]);

    const importButton = sources.includes("import") && (
        <Button icon={Upload} disabled={!can?.write} tip={writeWhy} onClick={() => setDialog("import")}>
            Import bugs (CSV / XLSX)
        </Button>
    );
    const addButton = sources.includes("manual") && (
        <Button icon={PencilLine} disabled={!can?.write} tip={writeWhy} onClick={() => setDialog("add")}>
            Add bug
        </Button>
    );

    return (
        <ProjectPlace
            id={id}
            place="overview"
            project={project}
            title="Bug Triage Dashboard"
            subtitle="AI-powered analysis, prioritisation and assignment of reported bugs."
            actions={
                <div className="tri-head-actions">
                    <span className="t-meta" data-testid="last-analysis">
                        {s ? (lastAnalysis ? `Last analysis: ${lastAnalysis}` : "No analysis yet") : ""}
                    </span>
                    <Button variant="ghost" icon={RefreshCw} onClick={reload}>
                        Refresh
                    </Button>
                </div>
            }
        >
            {summary.error && !s ? (
                <ErrorState error={friendlyError(summary.error.message)} onRetry={summary.reload} />
            ) : !s ? (
                <Skeleton h={120} />
            ) : (
                <>
                    <Tiles s={s} />
                    <div className="tri-layout">
                        {/* The summary and actions come before the list. */}
                        {/* Every link here opens a list, which is below: show it, even when the link is the one already open. */}
                        <aside className="tri-side stack" aria-label="Insights and actions" onClick={(e) => showListAfter((e.target as Element).closest("a[href]"))}>
                            <Insights s={s} hrefWith={hrefWith} />
                            <section className="card card-pad stack-sm" aria-labelledby="tri-actions-title" data-testid="quick-actions">
                                <h2 className="t-card" id="tri-actions-title">
                                    Quick actions
                                </h2>
                                <RunButton projectId={id} summary={s} onFinished={reload} />
                                {importButton}
                                {addButton}
                                <LinkButton icon={UserCheck} href={hrefWith({ tab: "needsReview", assignee: null })}>
                                    {`Triage approvals (${s.tabs.needsReview})`}
                                </LinkButton>
                                <LinkButton icon={Users} href={hrefWith({ tab: "all", assignee: "none" })}>
                                    Assign developers
                                </LinkButton>
                                {can?.export && (
                                    <Button
                                        icon={FileSpreadsheet}
                                        onClick={() => {
                                            setReportError(null);
                                            triageApi.report(id).catch((e: Error) => setReportError(e.message));
                                        }}
                                    >
                                        Generate triage report
                                    </Button>
                                )}
                                {reportError && (
                                    <p className="error-text" role="alert">
                                        {reportError}
                                    </p>
                                )}
                            </section>
                        </aside>
                        <div className="tri-main stack">
                            {s.tabs.all === 0 && !qs ? (
                                <div className="card">
                                    <EmptyState
                                        icon={Bug}
                                        title="No bugs yet"
                                        actions={
                                            <>
                                                {importButton}
                                                {addButton}
                                            </>
                                        }
                                    >
                                        Bring in your bug reports from a file, or add them one by one. Then run AI triage on them.
                                    </EmptyState>
                                </div>
                            ) : (
                                <section className="card tri-list" id="tri-bugs" tabIndex={-1} aria-label="Bugs">
                                    <nav className="tri-tabs" aria-label="Bug lists" ref={tabs}>
                                        {tabsShown(s).map((t) => (
                                            <a key={t.key} className="tab" href={hrefWith({ tab: t.key })} aria-current={tab === t.key ? "page" : undefined}>
                                                {t.label}
                                                <span className="count">{s.tabs[t.key]}</span>
                                            </a>
                                        ))}
                                    </nav>
                                    <div className="tri-filters" role="search">
                                        <div className="tri-search">
                                            <Search size={16} aria-hidden />
                                            <label htmlFor="tri-q" className="sr-only">
                                                Search bugs
                                            </label>
                                            <input id="tri-q" className="input" type="search" placeholder="Search bugs by ID, title or keyword" value={search} onChange={(e) => setSearch(e.target.value)} />
                                        </div>
                                        <FilterSelect name="severity" label="Severity" value={query.get("severity")} options={SEVERITIES.map((v) => [v, SEVERITY_WORDS[v]])} onPick={replace} />
                                        <FilterSelect name="priority" label="Priority" value={query.get("priority")} options={PRIORITIES.map((v) => [v, v])} onPick={replace} />
                                        <FilterSelect name="category" label="Category" value={query.get("category")} options={CATEGORIES.map((v) => [v, CATEGORY_WORDS[v]])} onPick={replace} />
                                        <FilterSelect name="status" label="Status" value={query.get("status")} options={[...BUG_STATUSES.map((v) => [v, STATUS_WORDS[v]] as [string, string]), [INVALID, "Not a bug or needs info"]]} onPick={replace} />
                                    </div>
                                    {note && <p className="t-meta tri-note" data-testid="tab-note">{note}</p>}
                                    {query.get("assignee") === "none" && (
                                        <p className="t-meta tri-note">
                                            Showing bugs with nobody assigned. <a href={hrefWith({ assignee: null })}>Show everyone’s</a>
                                        </p>
                                    )}
                                    <BugTable id={id} list={list} page={page} qs={qs} hrefWith={hrefWith} />
                                </section>
                            )}
                        </div>
                    </div>
                </>
            )}
            {dialog === "import" && <ImportModal projectId={id} onClose={() => setDialog(null)} onImported={reload} />}
            {dialog === "add" && (
                <BugForm
                    projectId={id}
                    onClose={() => setDialog(null)}
                    onSaved={() => {
                        setDialog(null);
                        reload();
                    }}
                />
            )}
        </ProjectPlace>
    );
}

/**
 * Set when a link to another list is followed: the list is shown once it has loaded. The project's front page and `…/triage` are different
 * pages, so following a link from the front page draws the dashboard again, and a scroll made at the click would be lost.
 */
let listWanted = false;
const showListAfter = (link: Element | null) => {
    if (link?.getAttribute("href") === location.hash) showList();
    else if (link) listWanted = true;
};

/** Scrolls the bug list to the top of the screen and moves focus to it, so a screen reader follows. */
function showList() {
    const el = document.getElementById("tri-bugs");
    if (el) bringIntoView(el);
}

export function Tiles({ s }: { s: TriageSummary }) {
    const t = s.tiles;
    const dup = s.settings.options.duplicates;
    const tiles: Array<{ icon: LucideIcon; tone: string; value: number; label: string }> = [
        { icon: Bug, tone: "brand", value: t.total, label: "Total bugs" },
        { icon: TriangleAlert, tone: "danger", value: t.critical, label: "Critical (fix immediately)" },
        { icon: Flag, tone: "warning", value: t.high, label: "High priority" },
        { icon: CircleDot, tone: "warning", value: t.medium, label: "Medium priority" },
        { icon: CircleCheck, tone: "success", value: t.low, label: "Low priority" },
        ...(dup ? [{ icon: Copy, tone: "neutral", value: t.duplicates, label: "Possible duplicates" }] : []),
        { icon: UserCheck, tone: "info", value: t.awaitingApproval, label: "Awaiting approval" },
    ];
    return (
        <div className="tri-tiles" data-testid="triage-tiles">
            {tiles.map((x) => (
                <div key={x.label} className={`card tri-tile tri-${x.tone}`}>
                    <x.icon size={20} aria-hidden className="tri-tile-icon" />
                    <Metric value={x.value} label={x.label} />
                </div>
            ))}
        </div>
    );
}

export function Insights({ s, hrefWith }: { s: TriageSummary; hrefWith: (c: Record<string, string | null>) => string }) {
    const i = s.insights;
    const dup = s.settings.options.duplicates;
    const lines: Array<{ icon: LucideIcon; tone: string; text: string; href: string }> = [
        { icon: TriangleAlert, tone: "danger", text: `${plural(i.fixNow, "bug")} should be fixed immediately (critical or P0)`, href: hrefWith({ tab: "critical" }) },
        ...(dup ? [{ icon: Copy, tone: "neutral", text: `${plural(i.duplicates, "possible duplicate")} found`, href: hrefWith({ tab: "duplicates" }) }] : []),
        { icon: XCircle, tone: "neutral", text: `${plural(i.invalid, "bug")} not a bug or waiting for more information`, href: hrefWith({ tab: "all", status: INVALID }) },
        { icon: Clock, tone: "info", text: `${plural(i.deferred, "bug")} can wait for the next release (P3)`, href: hrefWith({ tab: "defer" }) },
        { icon: ClipboardCheck, tone: "success", text: `${plural(i.awaiting, "bug")} waiting for approval`, href: hrefWith({ tab: "needsReview" }) },
    ];
    return (
        <section className="card card-pad stack-sm" aria-labelledby="tri-insights-title" data-testid="triage-insights">
            <h2 className="t-card row" id="tri-insights-title">
                <Sparkles size={18} aria-hidden /> AI triage insights
            </h2>
            <ul className="tri-insights">
                {lines.map((l) => (
                    <li key={l.text}>
                        <span className={`tri-insight-icon tri-${l.tone}`}>
                            <l.icon size={16} aria-hidden />
                        </span>
                        <a href={l.href}>{l.text}</a>
                    </li>
                ))}
            </ul>
        </section>
    );
}

function FilterSelect({ name, label, value, options, onPick }: { name: string; label: string; value: string | null; options: Array<[string, string]>; onPick: (c: Record<string, string | null>) => void }) {
    return (
        <>
            <label htmlFor={`tri-${name}`} className="sr-only">
                {label}
            </label>
            <select id={`tri-${name}`} className="input" value={value ?? ""} onChange={(e) => onPick({ [name]: e.target.value || null })}>
                <option value="">{`${label}: all`}</option>
                {options.map(([v, w]) => (
                    <option key={v} value={v}>
                        {w}
                    </option>
                ))}
            </select>
        </>
    );
}

function BugTable({ id, list, page, qs, hrefWith }: { id: string; list: Fetched<{ items: BugRow[]; total: number }>; page: number; qs: string; hrefWith: (c: Record<string, string | null>) => string }) {
    if (list.error && !list.data) return <ErrorState error={friendlyError(list.error.message)} onRetry={list.reload} />;
    if (!list.data) return <ListSkeleton rows={5} />;
    const { items, total } = list.data;
    const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
    // A page past the end (a bug just left this list, or an old link) points back instead of claiming nothing matches.
    if (items.length === 0 && total > 0)
        return (
            <p className="t-meta tri-note">
                This page is empty. <a href={hrefWith({ page: String(pages) })}>Go to the last page</a>
            </p>
        );
    if (items.length === 0) return <p className="t-meta tri-note">No bugs match these filters.</p>;
    const from = (page - 1) * PAGE_SIZE + 1;
    return (
        <>
            <div className="tri-scroll">
                <table className="tri-table" data-testid="bug-table">
                    <thead>
                        <tr>
                            <th scope="col">Bug ID</th>
                            <th scope="col">Title</th>
                            <th scope="col">Category</th>
                            <th scope="col">Severity</th>
                            <th scope="col">Priority</th>
                            <th scope="col">Assigned to</th>
                            <th scope="col">Status</th>
                            <th scope="col">Confidence</th>
                        </tr>
                    </thead>
                    <tbody>
                        {items.map((b) => (
                            <tr key={b.id}>
                                <td className="mono">{b.ref}</td>
                                <td className="tri-title">
                                    <a href={routes.triageBug(id, b.id, qs)}>{b.title}</a>
                                    {b.duplicateOf && (
                                        <span className="t-meta row">
                                            <Copy size={12} aria-hidden /> Duplicate of {b.duplicateOf.ref}
                                        </span>
                                    )}
                                </td>
                                <td>{b.category ? CATEGORY_WORDS[b.category] : "—"}</td>
                                <td>{b.severity ? <Badge tone={SEVERITY[b.severity].tone}>{SEVERITY_WORDS[b.severity]}</Badge> : "—"}</td>
                                <td>{b.priority ? <Badge tone={PRIORITY_TONE[b.priority]}>{b.priority}</Badge> : "—"}</td>
                                <td>
                                    {b.assignee ? (
                                        <span className="row tri-person">
                                            <span className="tri-avatar" aria-hidden>
                                                {initials(b.assignee.name)}
                                            </span>
                                            {b.assignee.name}
                                        </span>
                                    ) : (
                                        "—"
                                    )}
                                </td>
                                <td>
                                    <Badge tone={STATUS_TONE[b.status]}>{STATUS_WORDS[b.status]}</Badge>
                                </td>
                                <td className="tri-num">{b.aiConfidence === null ? "—" : `${b.aiConfidence}%`}</td>
                            </tr>
                        ))}
                    </tbody>
                </table>
            </div>
            <div className="tri-pager">
                <span className="t-meta">{`Showing ${from}–${from + items.length - 1} of ${plural(total, "bug")}`}</span>
                {pages > 1 && (
                    <nav className="row" aria-label="Pages">
                        {page > 1 ? <LinkButton size="sm" icon={ChevronLeft} href={hrefWith({ page: String(page - 1) })}>Previous</LinkButton> : null}
                        <span className="t-meta">{`Page ${page} of ${pages}`}</span>
                        {page < pages ? <LinkButton size="sm" icon={ChevronRight} href={hrefWith({ page: String(page + 1) })}>Next</LinkButton> : null}
                    </nav>
                )}
            </div>
        </>
    );
}
