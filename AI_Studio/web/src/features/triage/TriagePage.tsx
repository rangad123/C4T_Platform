import { Bug, ChevronLeft, ChevronRight, Copy, FileSpreadsheet, PencilLine, RefreshCw, Search, Upload, UserCheck } from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";
import type { ProjectDetail } from "../../api";
import { bringIntoView, ProjectPlace } from "../../components/ProjectHub";
import { Badge, Button, Disclosure, EmptyState, ErrorState, LinkButton, ListSkeleton, MenuItem, Skeleton } from "../../components/ui";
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

/** The lists by name. Bugs and Triaged bugs are always offered; the others open from "What to do next", which also gives their counts. */
const LISTS: Record<TriageTab, { label: string; note?: string }> = {
    all: { label: "Bugs", note: "Every bug as it was filed." },
    triaged: { label: "Triaged bugs", note: "The bugs the AI has analysed, with their current category, severity and priority." },
    critical: { label: "To fix now", note: "Critical severity or priority P0. A value from the report or from a person counts before the AI's." },
    needsReview: { label: "Waiting for a decision" },
    duplicates: { label: "Possible duplicates" },
    high: { label: "High priority (P1)" },
    medium: { label: "Medium priority (P2)" },
    defer: { label: "Can wait (P3)" },
};

/** The list's tabs: the two main lists, and the open one when it is another. */
export const tabsShown = (s: TriageSummary, open: TriageTab): TriageTab[] => [...new Set<TriageTab>(["all", ...(s.tabs.triaged > 0 ? (["triaged"] as const) : []), open])];

const initials = (name: string) =>
    name
        .split(/\s+/)
        .filter(Boolean)
        .slice(0, 2)
        .map((w) => w[0]!.toUpperCase())
        .join("");

/** A Bug Triage project's dashboard: what to do next with its one main action, then the bug list with its filters. */
export function TriagePage({ id, project }: { id: string; /** The project, when the page that opened this already read it. */ project?: Fetched<ProjectDetail> }) {
    const { query } = useRoute();
    const tab = (Object.hasOwn(LISTS, query.get("tab") ?? "") ? query.get("tab") : "all") as TriageTab;
    const page = Math.max(1, Number(query.get("page")) || 1);
    const filters = Object.fromEntries(FILTER_KEYS.map((k) => [k, query.get(k) ?? undefined]));
    const summary = useFetch<TriageSummary>(`${triagePath(id)}/summary`);
    // Bugs and Triaged bugs are the server's "all" tab in its filed or triaged view.
    const view = tab === "all" ? "filed" : tab === "triaged" ? "triaged" : undefined;
    const list = useFetch<{ items: BugRow[]; total: number }>(`${triagePath(id)}/bugs${queryString({ ...filters, tab: view ? "all" : tab, view, limit: PAGE_SIZE, offset: (page - 1) * PAGE_SIZE })}`);
    const [dialog, setDialog] = useState<"import" | "add" | null>(null);
    const [reportError, setReportError] = useState<string | null>(null);
    const [search, setSearch] = useState(query.get("q") ?? "");
    const filtersOn = (["severity", "priority", "category", "status", "assignee"] as const).filter((k) => query.get(k)).length;
    // Only as the page opens: clearing the last filter must not fold the filters under the person's hand.
    const [filtersOpen] = useState(filtersOn > 0);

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
    const note = tab === "all" && s && s.tabs.triaged > 0 ? `${LISTS.all.note} What the AI set is under Triaged bugs.` : LISTS[tab].note;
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
            subtitle="Bring in bug reports, let the AI analyse them, then decide."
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
            ) : s.tabs.all === 0 ? (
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
                <>
                    {/* Every link here opens a list, which is below: show it, even when the link is the one already open. */}
                    <div
                        onClick={(e) => {
                            const link = (e.target as Element).closest("a[href]");
                            if (link) setSearch(""); // These links drop the search with the filters.
                            showListAfter(link);
                        }}
                    >
                        <NextSteps s={s} hrefWith={hrefWith}>
                            <RunButton
                                projectId={id}
                                summary={s}
                                onFinished={reload}
                                next={
                                    s.tiles.awaitingApproval > 0 && (
                                        <LinkButton variant="primary" icon={UserCheck} href={hrefWith({ tab: "needsReview", ...NO_FILTERS })}>
                                            Review the waiting bugs
                                        </LinkButton>
                                    )
                                }
                                menu={(close) =>
                                    can?.export && (
                                        <MenuItem
                                            icon={FileSpreadsheet}
                                            onClick={() => {
                                                close();
                                                setReportError(null);
                                                triageApi.report(id).catch((e: Error) => setReportError(e.message));
                                            }}
                                        >
                                            Generate triage report
                                        </MenuItem>
                                    )
                                }
                            >
                                {importButton}
                                {addButton}
                            </RunButton>
                            {reportError && (
                                <p className="error-text" role="alert">
                                    {reportError}
                                </p>
                            )}
                        </NextSteps>
                    </div>
                    <section className="card tri-list" id="tri-bugs" tabIndex={-1} aria-label="Bugs">
                        <nav className="tri-tabs" aria-label="Bug lists" ref={tabs}>
                            {tabsShown(s, tab).map((t) => (
                                <a key={t} className="tab" href={hrefWith({ tab: t })} aria-current={tab === t ? "page" : undefined}>
                                    {LISTS[t].label}
                                    {(t === "all" || t === "triaged") && <span className="count">{s.tabs[t]}</span>}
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
                            <Disclosure label={filtersOn ? `Filters (${filtersOn} on)` : "Filters"} defaultOpen={filtersOpen}>
                                <div className="tri-filter-row">
                                    <FilterSelect name="severity" label="Severity" value={query.get("severity")} options={SEVERITIES.map((v) => [v, SEVERITY_WORDS[v]])} onPick={replace} />
                                    <FilterSelect name="priority" label="Priority" value={query.get("priority")} options={PRIORITIES.map((v) => [v, v])} onPick={replace} />
                                    <FilterSelect name="category" label="Category" value={query.get("category")} options={CATEGORIES.map((v) => [v, CATEGORY_WORDS[v]])} onPick={replace} />
                                    <FilterSelect name="status" label="Status" value={query.get("status")} options={[...BUG_STATUSES.map((v) => [v, STATUS_WORDS[v]] as [string, string]), [INVALID, "Not a bug or needs info"]]} onPick={replace} />
                                    {s.settings.options.assignment && <FilterSelect name="assignee" label="Assigned to" value={query.get("assignee")} options={[["none", "Nobody"]]} onPick={replace} />}
                                </div>
                            </Disclosure>
                        </div>
                        {note && (
                            <p className="t-meta tri-note" data-testid="tab-note">
                                {note}
                            </p>
                        )}
                        <BugTable id={id} list={list} page={page} qs={qs} hrefWith={hrefWith} />
                    </section>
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

/** A link that carries a count opens exactly the bugs it counts, so it drops the filters that are on. */
const NO_FILTERS = { q: null, severity: null, priority: null, category: null, status: null, assignee: null };

/** What waits for a person, most urgent first, each line opening its list; then the less urgent counts, and the actions (children). */
export function NextSteps({ s, hrefWith, children }: { s: TriageSummary; hrefWith: (c: Record<string, string | null>) => string; children?: ReactNode }) {
    const t = s.tiles;
    const { approval, duplicates } = s.settings.options;
    const list = (tab: TriageTab, status: string | null = null) => hrefWith({ ...NO_FILTERS, tab, status });
    const now = [
        { n: t.critical, text: `${plural(t.critical, "bug")} to fix now`, meta: "critical severity or priority P0", href: list("critical") },
        { n: t.awaitingApproval, text: `${plural(t.awaitingApproval, "bug")} waiting for ${!approval ? "review" : s.can.approve ? "your approval" : "approval"}`, href: list("needsReview") },
        { n: duplicates ? t.duplicates : 0, text: `${plural(t.duplicates, "possible duplicate")} to decide`, href: list("duplicates") },
    ].filter((x) => x.n > 0);
    const later = [
        { n: t.high, text: "high priority (P1)", href: list("high") },
        { n: t.medium, text: "medium priority (P2)", href: list("medium") },
        { n: t.low, text: "can wait for the next release (P3)", href: list("defer") },
        { n: s.insights.invalid, text: "not a bug or waiting for information", href: list("all", INVALID) },
    ].filter((x) => x.n > 0);
    return (
        <section className="card card-pad stack" aria-labelledby="tri-next-title" data-testid="next-steps">
            <h2 className="t-section" id="tri-next-title" style={{ margin: 0 }}>
                {now.length ? "What to do next" : s.newOrChanged ? `${plural(s.newOrChanged, "bug")} ${s.newOrChanged === 1 ? "is" : "are"} not analysed yet` : "No bug is urgent or waiting for a decision"}
            </h2>
            {now.length > 0 && (
                <ul className="tri-next">
                    {now.map((x) => (
                        <li key={x.href}>
                            <a href={x.href}>{x.text}</a>
                            {x.meta && <span className="t-meta">{x.meta}</span>}
                        </li>
                    ))}
                </ul>
            )}
            {later.length > 0 && (
                <p className="t-meta tri-later">
                    Less urgent:{" "}
                    {later.map((x, i) => (
                        <span key={x.href}>
                            {i > 0 && ", "}
                            <a href={x.href}>{`${x.n} ${x.text}`}</a>
                        </span>
                    ))}
                </p>
            )}
            {children}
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

/** The columns after the title; one that is empty on every row of the page is left out. */
const COLUMNS: Array<{ head: string; cell: (b: BugRow) => ReactNode }> = [
    { head: "Category", cell: (b) => b.category && CATEGORY_WORDS[b.category] },
    { head: "Severity", cell: (b) => b.severity && <Badge tone={SEVERITY[b.severity].tone}>{SEVERITY_WORDS[b.severity]}</Badge> },
    { head: "Priority", cell: (b) => b.priority && <Badge tone={PRIORITY_TONE[b.priority]}>{b.priority}</Badge> },
    {
        head: "Assigned to",
        cell: (b) =>
            b.assignee && (
                <span className="row tri-person">
                    <span className="tri-avatar" aria-hidden>
                        {initials(b.assignee.name)}
                    </span>
                    {b.assignee.name}
                </span>
            ),
    },
    { head: "Status", cell: (b) => <Badge tone={STATUS_TONE[b.status]}>{STATUS_WORDS[b.status]}</Badge> },
];

export function BugTable({ id, list, page, qs, hrefWith }: { id: string; list: Fetched<{ items: BugRow[]; total: number }>; page: number; qs: string; hrefWith: (c: Record<string, string | null>) => string }) {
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
    const columns = COLUMNS.filter((c) => items.some((b) => c.cell(b)));
    return (
        <>
            <div className="tri-scroll">
                <table className="tri-table" data-testid="bug-table">
                    <thead>
                        <tr>
                            <th scope="col">Bug ID</th>
                            <th scope="col">Title</th>
                            {columns.map((c) => (
                                <th key={c.head} scope="col">
                                    {c.head}
                                </th>
                            ))}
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
                                {columns.map((c) => (
                                    <td key={c.head} className={c.cell(b) ? undefined : "tri-empty"}>
                                        {c.cell(b) || "—"}
                                    </td>
                                ))}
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
