import { ArrowDown, ArrowUp, ChevronDown, ChevronRight, Clock, Download, FileJson, FileText, FileUp, FileX, MonitorSmartphone, MoreHorizontal, Pencil, Search, SlidersHorizontal, Trash2 } from "lucide-react";
import { useMemo, useRef, useState } from "react";
import { RunsOnLine } from "../features/agents/RunsOnLine";
import { FrameworksLine } from "../features/frameworks/FrameworksLine";
import { CheckVariantsPanel } from "../features/variants/CheckVariantsPanel";
import { MaestroImportPanel } from "../features/imports/MaestroImportPanel";
import { specImportBody } from "../features/imports/imports";
import { WriteTestDialog } from "../features/authoring/WriteTestDialog";
import { BuildTestDialog } from "../features/builder/BuildTestButton";
import { NewTestMenu } from "../features/authoring/NewTestMenu";
import { EXPORT_ICONS, ExportDialog, ImportDialog, type ExportItem } from "../features/authoring/ImportExport";
import { GitImportDialog } from "../features/code/GitImportDialog";
import { useHere } from "../features/auth/project-access";
import { HandWrittenBadge } from "../features/code/TakeOver";
import { CompatBadge } from "../features/variants/CompatBadge";
import { api, downloadFrom, projectKind, type ProjectDetail, type TestSummary, type ValidationStatus } from "../api";
import { usePage } from "../components/Shell";
import { Button, Callout, EmptyState, ErrorState, ListSkeleton, Menu, MenuItem, SeverityBadge, StatusBadge, Badge, severityKey, statusKey } from "../components/ui";
import { BadgeKey, Tooltip } from "../components/Tooltip";
import { help } from "../lib/help";
import { plural } from "../lib/format";
import { useDocumentTitle, useFetch, useOnFinish } from "../lib/hooks";
import { KIND_LABEL, PRIORITY_LABEL, cleanReason, describeApiError, friendlyError, isActive, typeLabel } from "../lib/labels";
import { go, routes, useRoute } from "../lib/router";
import { ProjectTabs } from "./ProjectOverview";
import { RunMenu } from "../features/runs/RunMenu";
import { RunStrip } from "../features/runs/RunStrip";
import { SelectToggle, SelectionBar, useTestSelection, type TestSelection } from "../features/runs/Selection";
import { SuiteFromSelection } from "../features/suites/SuiteFromSelection";
import { EXPLORING_OFF_HERE, useExecutionMode, useRunsHere } from "../features/runs/runs-here";
import { versionHref, type ScriptRow } from "../features/review/review";
import { DeleteScriptDialog, RenameScript, RowIconButton, RowMenu } from "../features/scripts/ScriptManage";
import "../features/authoring/authoring.css";

/** Tests rendered per area before "Show more": keeps big suites fast and scannable. */
const PAGE_SIZE = 50;

type Filter = "all" | "validated" | "review" | "failed" | "notrun";

const FILTERS: Array<{ key: Filter; label: string; match: (s: ValidationStatus) => boolean }> = [
    { key: "all", label: "All", match: () => true },
    { key: "validated", label: "Passing", match: (s) => s === "VALIDATED" },
    { key: "review", label: "Needs a look", match: (s) => s === "NEEDS_REVIEW" },
    { key: "failed", label: "Failing", match: (s) => s === "FAILED_VALIDATION" },
    { key: "notrun", label: "Not run yet", match: (s) => s === "PENDING" || s === "VALIDATING" },
];

/** What each status chip keeps (the filter's own `match` above): the status definitions, and "Not run yet" also holds tests running now. */
const FILTER_TIP: Record<Filter, string | undefined> = {
    all: undefined,
    validated: help("testStatus", "VALIDATED"),
    review: help("testStatus", "NEEDS_REVIEW"),
    failed: help("testStatus", "FAILED_VALIDATION"),
    notrun: "Tests that have no result yet, including any that are running right now.",
};

/** The requirements a script covers (GET /projects/:id/requirements/links), as chips. */
interface RequirementLink {
    requirementId: string;
    ref: string;
    title: string;
    kind: "automated" | "manual";
    testId: string;
}

export function ProjectTests({ id }: { id: string }) {
    const route = useRoute();
    // Scripts made from test cases are built one case after the other, the next job starting just after one ends (case-scripts.ts): a few
    // more looks after a case's job ends, so the list keeps filling by itself across that gap (sheet #26).
    const chainLooks = useRef(0);
    const project = useFetch<ProjectDetail>(`/projects/${id}`, (d) => {
        const j = d?.latestJob;
        if (isActive(j?.status)) chainLooks.current = 3;
        else if (j?.caseId && (j.casesLeft ?? 0) > 0 && chainLooks.current > 0) chainLooks.current--;
        else chainLooks.current = 0;
        return isActive(j?.status) || chainLooks.current > 0 ? 3000 : null;
    });
    const tests = useFetch<TestSummary[]>(`/projects/${id}/tests`, () => (isActive(project.data?.latestJob?.status) || chainLooks.current > 0 ? 3000 : null));
    // The Requirement column, and the Status column's word about drafts waiting for review (features/review).
    const reqLinks = useFetch<{ links: RequirementLink[] }>(`/projects/${id}/requirements/links`);
    const reviews = useFetch<{ scripts: ScriptRow[] }>(`/projects/${id}/scripts`);
    // What this person may do in this project: Import needs tests.write, other browsers tests.run, the downloads reports.export.
    const here = useHere(id, project);
    const writeWhy = here.why("ai_studio.tests.write");
    const runWhy = here.why("ai_studio.tests.run");
    const exportWhy = here.why("ai_studio.reports.export");
    // Renaming and ordering need tests.write, deleting tests.delete: a person without them sees none of those buttons.
    const canEdit = !writeWhy;
    const canDelete = !here.why("ai_studio.tests.delete");
    const [deleting, setDeleting] = useState<TestSummary | null>(null);
    /** Said to a screen reader after a move: where the script went. */
    const [moved, setMoved] = useState("");
    const moving = useRef(false);
    const name = project.data?.name;
    useOnFinish(isActive(project.data?.latestJob?.status), () => {
        void tests.reload();
        void reviews.reload();
    });
    useDocumentTitle(name ? `Test scripts · ${name}` : "Test scripts");
    usePage({ crumbs: [{ label: "Projects", href: routes.home }, { label: name ?? "…", href: routes.project(id) }, { label: "Test scripts" }], nav: "projects" });

    const initial = (route.query.get("status") as Filter | null) ?? "all";
    const [filter, setFilter] = useState<Filter>(FILTERS.some((f) => f.key === initial) ? initial : "all");
    const [q, setQ] = useState("");
    const [showMore, setShowMore] = useState(false);
    const [kind, setKind] = useState("");
    const [priority, setPriority] = useState("");
    const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
    const [limits, setLimits] = useState<Record<string, number>>({});
    const [notice, setNotice] = useState<{ tone: "success" | "danger"; text: string } | null>(null);
    // Test development opens a way of writing a test straight away (routes.newTest).
    const [showWrite, setShowWrite] = useState(route.query.get("start") === "describe");
    const [showBuild, setShowBuild] = useState(route.query.get("start") === "build");
    // The first-run page ("Start from tests I have") opens the import chooser straight away.
    const [showImport, setShowImport] = useState(route.query.get("start") === "import");
    const [showVariants, setShowVariants] = useState(false);
    const [showExport, setShowExport] = useState(false);
    const [showMaestro, setShowMaestro] = useState(false);
    const [showGit, setShowGit] = useState(route.query.get("git") === "1");
    /** Only tests that pass in Chrome but fail on another browser or screen size. */
    const [differs, setDiffers] = useState(false);
    const [weak, setWeak] = useState(route.query.get("quality") === "weak");
    /** Only tests in quarantine (they still run, but count for nothing). */
    const [held, setHeld] = useState(route.query.get("quarantine") === "1");
    /** Choosing tests to run (the Run control counts them). */
    const selection = useTestSelection();

    const all = tests.data ?? [];
    const counts = useMemo(() => Object.fromEntries(FILTERS.map((f) => [f.key, all.filter((t) => f.match(t.validationStatus)).length])) as Record<Filter, number>, [all]);
    const shown = useMemo(() => {
        const f = FILTERS.find((x) => x.key === filter)!;
        const needle = q.trim().toLowerCase();
        return all.filter((t) => f.match(t.validationStatus) && (!kind || t.kind === kind) && (!priority || t.priority === priority) && (!differs || (t.compat?.failing.length ?? 0) > 0) && (!weak || t.quality?.level === "weak") && (!held || Boolean(t.quarantine)) && (!needle || `${t.testId} ${t.title}`.toLowerCase().includes(needle)));
    }, [all, filter, q, kind, priority, differs, weak, held]);
    const groups = useMemo(() => {
        const m = new Map<string, TestSummary[]>();
        for (const t of shown) m.set(t.suite, [...(m.get(t.suite) ?? []), t]);
        // Areas with something to look at first, then alphabetical.
        const needs = (items: TestSummary[]) => items.some((t) => t.validationStatus === "NEEDS_REVIEW" || t.validationStatus === "FAILED_VALIDATION");
        return [...m.entries()].sort(([a, ia], [b, ib]) => Number(needs(ib)) - Number(needs(ia)) || a.localeCompare(b));
    }, [shown]);

    const job = project.data?.latestJob;
    const hasValidated = counts.validated > 0;
    const filtersActive = filter !== "all" || q || kind || priority || differs || weak || held;
    const heldCount = all.filter((t) => t.quarantine).length;
    const weakCount = all.filter((t) => t.quality?.level === "weak").length;
    const differCount = all.filter((t) => (t.compat?.failing.length ?? 0) > 0).length;
    const reqsOf = useMemo(() => {
        const m = new Map<string, RequirementLink[]>();
        for (const l of reqLinks.data?.links ?? []) if (l.kind === "automated") m.set(l.testId, [...(m.get(l.testId) ?? []), l]);
        for (const list of m.values()) list.sort((a, b) => a.ref.localeCompare(b.ref, undefined, { numeric: true }));
        return m;
    }, [reqLinks.data]);
    const reviewOf = useMemo(() => new Map((reviews.data?.scripts ?? []).map((r) => [r.testId, r])), [reviews.data]);
    // Exploring makes tests only for agent projects (and older mixed ones); a code project never offers it.
    const explores = projectKind(project.data) !== "code";
    const runsHere = useRunsHere();
    // Runners mode: an exploration runs on the person's own runner; the explore page says whether it can take it now.
    const runnersOnly = useExecutionMode() === "runners";
    const reloadAll = () => void Promise.all([tests.reload(), project.reload(), reviews.reload()]);

    /**
     * Moves a script one place up or down among the scripts shown in its group: the whole project's order is sent (the server keeps
     * it, and the list, review and "run all" follow it). The focus stays on the same button, or on the other one at the end of the list.
     */
    async function move(t: TestSummary, items: TestSummary[], dir: "up" | "down") {
        // One move at a time: each works out the whole order from the list on screen, which is old until the last move's reload.
        if (moving.current) return;
        const at = items.findIndex((x) => x.id === t.id);
        const other = items[dir === "up" ? at - 1 : at + 1];
        if (!other) return;
        const order = all.map((x) => x.id).filter((x) => x !== t.id);
        order.splice(order.indexOf(other.id) + (dir === "up" ? 0 : 1), 0, t.id);
        moving.current = true;
        try {
            await api(`/projects/${id}/tests/order`, { method: "PUT", body: { testIds: order } });
            await tests.reload();
            setMoved(`Moved “${t.title}” ${dir}, to place ${dir === "up" ? at : at + 2} of ${items.length}.`);
            requestAnimationFrame(() => {
                const want = (d: string) => document.querySelector<HTMLButtonElement>(`[data-move="${t.id}:${d}"]:not([disabled])`);
                (want(dir) ?? want(dir === "up" ? "down" : "up"))?.focus();
            });
        } catch (e) {
            setNotice({ tone: "danger", text: `The order was not changed: ${describeApiError(e)}` });
            await tests.reload();
        } finally {
            moving.current = false;
        }
    }

    async function fetchFile(path: string, filename: string) {
        try {
            await downloadFrom(path, filename);
        } catch (e) {
            setNotice({ tone: "danger", text: `Download failed: ${describeApiError(e)}` });
        }
    }

    const exportItems: ExportItem[] = [
        { key: "zip", icon: EXPORT_ICONS.zip, title: "Tests to run in your own pipeline", text: "The tests that pass, as a folder that runs anywhere: exact package versions, a lockfile and a README with three steps.", button: "Download tests", disabled: !hasValidated || Boolean(exportWhy), ...(exportWhy ? { tip: exportWhy } : hasValidated ? {} : { tip: "Needs at least one passing test: only passing tests are in the folder." }), run: () => void fetchFile(`/projects/${id}/download`, `${name ?? "tests"}-tests.zip`) },
        { key: "json", icon: FileJson, title: "Tests as JSON", text: "Every test, in the format Import understands.", button: "Export as JSON", disabled: all.length === 0, run: () => void fetchFile(`/projects/${id}/specs`, `${name ?? "tests"}-specs.json`) },
        { key: "pdf", icon: FileText, title: "Report as PDF", text: "The project's results, ready to share.", button: "Download PDF", disabled: all.length === 0 || Boolean(exportWhy), ...(exportWhy ? { tip: exportWhy } : {}), run: () => void fetchFile(`/projects/${id}/report?format=pdf`, `${name ?? "project"}-report.pdf`) },
        { key: "html", icon: FileText, title: "Report as a web page", text: "The same report as one HTML file.", button: "Download web page", disabled: all.length === 0 || Boolean(exportWhy), ...(exportWhy ? { tip: exportWhy } : {}), run: () => void fetchFile(`/projects/${id}/report?format=html`, `${name ?? "project"}-report.html`) },
        { key: "junit", icon: EXPORT_ICONS.junit, title: "Results for your pipeline", text: "JUnit XML, read by most CI tools.", button: "Download results", disabled: all.length === 0 || Boolean(exportWhy), ...(exportWhy ? { tip: exportWhy } : {}), run: () => void fetchFile(`/projects/${id}/junit`, `${name ?? "tests"}-results.xml`) },
    ];

    async function importSpecs(file: File) {
        try {
            const json = JSON.parse(await file.text());
            const body = specImportBody(json);
            if (!body) throw new Error("The file should contain a list of test specs, or an object with a “specs” list.");
            const res = await api(`/projects/${id}/specs`, { method: "POST", body });
            setNotice({ tone: "success", text: `Imported ${res.tests.length} test${res.tests.length === 1 ? "" : "s"}${res.jobId ? ". We’re running them now." : res.notRun ? `. ${res.notRun}` : "."}` });
            reloadAll();
        } catch (e) {
            const details = (e as { details?: Array<{ index: number }> }).details;
            setNotice({ tone: "danger", text: `Import failed: ${e instanceof SyntaxError ? "that file isn’t valid JSON." : describeApiError(e)}${details?.length ? ` (test ${details[0]!.index + 1} is invalid)` : ""}` });
        }
    }

    return (
        <>
            {/* The hub above already says "Test scripts" and the sub-tab "Scripts": this row keeps only the counts and the actions. */}
            <header className="sec-head">
                <div className="titles">{all.length > 0 && <div className="sub" data-testid="scripts-counts">{`${plural(all.length, "test script")}, ${counts.validated} passing${counts.review + counts.failed ? `, ${counts.review + counts.failed} not passing` : ""}`}</div>}</div>
                <div className="actions">
                        <Button icon={FileUp} data-tour="import-scripts" disabled={Boolean(writeWhy) || isActive(job?.status)} tip={writeWhy ?? (isActive(job?.status) ? "Wait until the job that is running has finished." : "Bring scripts from a JSON file, Maestro flows or a Git repository.")} onClick={() => setShowImport(true)}>
                            Import
                        </Button>
                        {/* Choosing where tests run and which ones is one control (UX-A); making a script is another. While scripts are
                            being selected, the selection bar's Run selected is the one Run. */}
                        {!selection.selecting && <RunMenu projectId={id} tests={all} />}
                        <NewTestMenu projectId={id} onDescribe={() => setShowWrite(true)} />
                        <Menu label="More actions" icon={MoreHorizontal} iconOnly>
                            {(close) => (
                                <>
                                    <MenuItem icon={Download} onClick={() => { close(); setShowExport(true); }}>
                                        Export…
                                    </MenuItem>
                                    <MenuItem icon={MonitorSmartphone} disabled={Boolean(runWhy) || isActive(job?.status) || counts.validated === 0} tip={runWhy ?? (counts.validated === 0 ? "Needs at least one passing test." : isActive(job?.status) ? "Wait until the job that is running has finished." : "Choose other browsers and screen sizes to run the passing web tests on.")} onClick={() => { close(); setShowVariants(true); }}>
                                        Check other browsers &amp; screen sizes
                                    </MenuItem>
                                </>
                            )}
                        </Menu>
                </div>
            </header>
            <ProjectTabs id={id} active="scripts" count={all.length} />

            <div className="stack">
                <RunsOnLine projectId={id} />
                <FrameworksLine projectId={id} />
                {notice && <Callout tone={notice.tone}>{notice.text}</Callout>}
                <span className="sr-only" aria-live="polite" data-testid="move-said">
                    {moved}
                </span>
                {showWrite && <WriteTestDialog projectId={id} busy={isActive(job?.status)} onClose={() => setShowWrite(false)} onStarted={() => void project.reload()} onDone={reloadAll} />}
                {showBuild && <BuildTestDialog projectId={id} onClose={() => setShowBuild(false)} />}
                {showMaestro && <MaestroImportPanel projectId={id} busy={isActive(job?.status)} onClose={() => setShowMaestro(false)} onImported={reloadAll} />}
                {showGit && <GitImportDialog projectId={id} onClose={() => setShowGit(false)} onImported={reloadAll} />}
                {showImport && !writeWhy && <ImportDialog onClose={() => setShowImport(false)} disabled={isActive(job?.status)} onJsonFile={(file) => void importSpecs(file)} onMaestro={() => setShowMaestro(true)} onGit={() => setShowGit(true)} />}
                {showVariants && <CheckVariantsPanel projectId={id} onStarted={() => void project.reload()} onClose={() => setShowVariants(false)} />}
                {showExport && <ExportDialog onClose={() => setShowExport(false)} items={exportItems} />}
                {deleting && (
                    <DeleteScriptDialog
                        testId={deleting.id}
                        title={deleting.title}
                        onClose={() => setDeleting(null)}
                        onDeleted={() => {
                            setNotice({ tone: "success", text: `Deleted “${deleting.title}”.` });
                            setDeleting(null);
                            selection.set([...selection.picked].filter((x) => x !== deleting.id));
                            reloadAll();
                            void reqLinks.reload();
                        }}
                    />
                )}
                <RunStrip projectId={id} />
                {/* Without these reads a draft waiting for review looks like any script, and every script as covering no requirement. */}
                {((reqLinks.error && !reqLinks.data) || (reviews.error && !reviews.data)) && (
                    <Callout tone="warning" title="Part of this list could not be read" actions={<Button size="sm" onClick={() => void Promise.all([reqLinks.reload(), reviews.reload()])}>Try again</Button>}>
                        {[reqLinks.error && !reqLinks.data ? "Which requirements each script covers is not shown." : "", reviews.error && !reviews.data ? "Which scripts are drafts waiting for review is not shown." : ""].filter(Boolean).join(" ")}
                    </Callout>
                )}
                {isActive(job?.status) && (job?.mode === "generate" || job?.mode === "plain" || job?.mode === undefined) && (
                    <Callout tone="info" title={explores ? "Tests are still being created" : job?.caseId ? "Test scripts are being made from your test cases" : "Test scripts are being written"} actions={<a className="btn btn-sm" href={explores ? routes.project(id) : routes.run(id, job!.jobId)}>View progress</a>}>
                        {explores ? "New tests appear here as soon as they’re ready." : "New test scripts appear here as soon as they’re ready."}
                        {job?.caseId && ` They are not run: run them with Run when you are ready.${job.casesLeft ? ` ${plural(job.casesLeft, "more test case")} after this one.` : ""}`}
                    </Callout>
                )}

                {tests.loading ? (
                    <ListSkeleton rows={6} />
                ) : tests.error ? (
                    <ErrorState error={friendlyError(tests.error.message)} onRetry={tests.reload} />
                ) : all.length === 0 ? (
                    <div className="card">
                        {isActive(job?.status) ? (
                            <EmptyState icon={Clock} title="Your test scripts are on their way">{explores ? "We’re still exploring the application." : "Your test scripts are being written."} They’ll show up here as they’re created.</EmptyState>
                        ) : (
                            <EmptyState
                                icon={FileX}
                                title="No test scripts yet"
                                seeHow={{ topic: "first-steps", query: "start in 10 minutes" }}
                                actions={
                                    // New test script and Import are in the header above: the empty list does not repeat them.
                                    explores ? (
                                        <a className="btn" href={routes.newProject({ project: id })}>
                                            Start exploring
                                        </a>
                                    ) : undefined
                                }
                            >
                                {explores ? "Make your first test script with New test script, bring scripts you already have with Import, or explore the application and the AI writes tests for it." : "Make your first test script with New test script, have the AI write them from your test cases on Test cases, or bring scripts you already have with Import."}
                                {explores && !runnersOnly && !runsHere ? ` ${EXPLORING_OFF_HERE}` : ""}
                            </EmptyState>
                        )}
                    </div>
                ) : (
                    <>
                        <div className="stack-sm">
                            <div className="row">
                                <div className="input-wrap" style={{ flex: "1 1 240px", maxWidth: 360 }}>
                                    <Search size={16} className="lead" aria-hidden />
                                    <input className="input" type="search" placeholder="Search scripts" aria-label="Search scripts" value={q} onChange={(e) => setQ(e.target.value)} />
                                </div>
                                <Button variant="ghost" icon={SlidersHorizontal} aria-expanded={showMore} onClick={() => setShowMore((s) => !s)}>
                                    Filters
                                </Button>
                                <SelectToggle selection={selection} />
                            </div>
                            {selection.selecting && <SelectionBar selection={selection} shownIds={shown.map((t) => t.id)} run={<><SuiteFromSelection projectId={id} testIds={[...selection.picked]} canWrite={!writeWhy} /><RunMenu projectId={id} tests={all} selectedIds={[...selection.picked]} label="Run selected" variant="primary" /></>} />}
                            <div className="chips" role="group" aria-label="Filter by status">
                                {FILTERS.filter((f) => f.key === "all" || counts[f.key] > 0 || filter === f.key).map((f) => (
                                    <Tooltip key={f.key} content={FILTER_TIP[f.key]}>
                                        <button className="chip" aria-pressed={filter === f.key} onClick={() => setFilter(f.key)}>
                                            {f.label} <span className="n">{counts[f.key]}</span>
                                        </button>
                                    </Tooltip>
                                ))}
                                {(weakCount > 0 || weak) && (
                                    <Tooltip content="Tests that pass but check very little, so they could pass even if the feature broke.">
                                        <button className="chip" aria-pressed={weak} onClick={() => setWeak((w) => !w)}>
                                            Weak checks <span className="n">{weakCount}</span>
                                        </button>
                                    </Tooltip>
                                )}
                                {(heldCount > 0 || held) && (
                                    <Tooltip content="Unreliable tests that still run but do not count.">
                                        <button className="chip" aria-pressed={held} onClick={() => setHeld((h) => !h)}>
                                            Quarantined <span className="n">{heldCount}</span>
                                        </button>
                                    </Tooltip>
                                )}
                                {(differCount > 0 || differs) && (
                                    <Tooltip content="Tests that pass in Chrome but fail on another browser or screen size.">
                                        <button className="chip" aria-pressed={differs} onClick={() => setDiffers((d) => !d)}>
                                            Differs by browser <span className="n">{differCount}</span>
                                        </button>
                                    </Tooltip>
                                )}
                                {/* The badges in the rows are not tab stops (one per row): this explains the ones the list shows. */}
                                <BadgeKey label="the badges in this list" entries={[...statusKey(all.map((t) => t.validationStatus)), ...severityKey(all.map((t) => t.severity?.severity))]} />
                            </div>
                            {showMore && (
                                <div className="grid-2" style={{ maxWidth: 520 }}>
                                    <div className="field">
                                        <label htmlFor="f-kind">Type</label>
                                        <select id="f-kind" className="input" value={kind} onChange={(e) => setKind(e.target.value)}>
                                            <option value="">All types</option>
                                            {(["web", "api", "mobile", "desktop"] as const).filter((k) => all.some((t) => t.kind === k)).map((k) => (
                                                <option key={k} value={k}>{KIND_LABEL[k]}</option>
                                            ))}
                                        </select>
                                    </div>
                                    <div className="field">
                                        <label htmlFor="f-pri">Priority</label>
                                        <select id="f-pri" className="input" value={priority} onChange={(e) => setPriority(e.target.value)}>
                                            <option value="">Any priority</option>
                                            {Object.entries(PRIORITY_LABEL).map(([k, v]) => (
                                                <option key={k} value={k}>{v}</option>
                                            ))}
                                        </select>
                                    </div>
                                </div>
                            )}
                        </div>

                        {groups.length === 0 ? (
                            <div className="card">
                                <EmptyState icon={Search} title="No tests match" actions={<Button onClick={() => { setFilter("all"); setQ(""); setKind(""); setPriority(""); setDiffers(false); setWeak(false); setHeld(false); }}>Clear filters</Button>}>
                                    Nothing matches your search and filters.
                                </EmptyState>
                            </div>
                        ) : (
                            <div>
                                {groups.map(([suite, items]) => {
                                    const open = !collapsed.has(suite);
                                    const ok = items.filter((t) => t.validationStatus === "VALIDATED").length;
                                    const attn = items.filter((t) => t.validationStatus === "NEEDS_REVIEW" || t.validationStatus === "FAILED_VALIDATION").length;
                                    return (
                                        <section className="card group" key={suite}>
                                            <button className="group-head" aria-expanded={open} onClick={() => setCollapsed((c) => { const n = new Set(c); n.has(suite) ? n.delete(suite) : n.add(suite); return n; })}>
                                                <ChevronDown size={16} className="chev" aria-hidden />
                                                <span className="name">{suite}</span>
                                                <span className="t-meta">
                                                    {items.length} test{items.length === 1 ? "" : "s"} · {ok} passing{attn ? ` · ${attn} not passing` : ""}
                                                </span>
                                            </button>
                                            {open && (
                                                <>
                                                    <ScriptHead suite={suite} ids={items.slice(0, limits[suite] ?? PAGE_SIZE).map((t) => t.id)} selection={selection} manage={canEdit || canDelete} />
                                                    <ul className="list divided" aria-label={`Test scripts in ${suite}`}>
                                                        {items.slice(0, limits[suite] ?? PAGE_SIZE).map((t, i) => (
                                                            <li key={t.id}>
                                                                <ScriptRowView
                                                                    t={t}
                                                                    projectId={id}
                                                                    app={project.data?.mobile?.appPackage ?? undefined}
                                                                    reqs={reqLinks.error && !reqLinks.data ? null : (reqsOf.get(t.id) ?? [])}
                                                                    review={reviewOf.get(t.id)}
                                                                    selection={selection}
                                                                    manage={{
                                                                        canEdit,
                                                                        canDelete,
                                                                        first: i === 0,
                                                                        last: i === items.length - 1,
                                                                        onMove: (dir) => void move(t, items, dir),
                                                                        onRenamed: () => void Promise.all([tests.reload(), reviews.reload()]),
                                                                        onDelete: () => setDeleting(t),
                                                                    }}
                                                                />
                                                            </li>
                                                        ))}
                                                    </ul>
                                                    {items.length > (limits[suite] ?? PAGE_SIZE) && (
                                                        <div className="more-row">
                                                            <Button size="sm" onClick={() => setLimits((l) => ({ ...l, [suite]: (l[suite] ?? PAGE_SIZE) + PAGE_SIZE }))}>
                                                                Show {Math.min(PAGE_SIZE, items.length - (limits[suite] ?? PAGE_SIZE))} more
                                                            </Button>
                                                            <span className="t-meta">
                                                                Showing {limits[suite] ?? PAGE_SIZE} of {items.length}
                                                            </span>
                                                        </div>
                                                    )}
                                                </>
                                            )}
                                        </section>
                                    );
                                })}
                                {filtersActive && <p className="t-meta" style={{ marginTop: 12 }}>Showing {shown.length} of {all.length} test scripts.</p>}
                            </div>
                        )}
                    </>
                )}
            </div>
        </>
    );
}

/** The column names above a group's rows, with a box that chooses every row shown in the group. */
function ScriptHead({ suite, ids, selection, manage }: { suite: string; ids: string[]; selection: TestSelection; manage: boolean }) {
    const all = ids.length > 0 && ids.every((x) => selection.picked.has(x));
    return (
        <div className={`script-head${manage ? " can-manage" : ""}`}>
            <label className="run-pick sr-check">
                <input
                    type="checkbox"
                    checked={all}
                    aria-label={`Select every script in ${suite}`}
                    onChange={() => {
                        if (!selection.selecting) selection.setSelecting(true);
                        selection.set(all ? [...selection.picked].filter((x) => !ids.includes(x)) : [...new Set([...selection.picked, ...ids])]);
                    }}
                />
            </label>
            <span>ID</span>
            <span>Test script</span>
            <span>Script</span>
            <span>Requirement</span>
            <span>Status</span>
            {manage ? <span className="sr-only">Actions</span> : <span />}
        </div>
    );
}

/** Where a script's row opens it: its DSL tab, or the Code tab for a script that is code only (a hand-written one has no DSL). */
const scriptHref = (t: TestSummary) => routes.testTab(t.id, t.custom ? "code" : "text");

/** The review word of a script whose latest version waits for a decision (drafts never run until approved, D-18). */
function reviewWord(projectId: string, r: ScriptRow | undefined): { text: string; href: string } | null {
    if (!r?.latest || (r.latest.state !== "draft" && r.latest.state !== "in_review")) return null;
    const inReview = r.latest.state === "in_review";
    // `waiting`: no version of it is approved, so it does not run at all yet.
    const text = r.waiting ? (inReview ? "In review, not run yet" : "Draft, waiting for review") : inReview ? "New version in review" : "New version, waiting for review";
    return { text, href: versionHref(projectId, r.testId, r.latest.version) };
}

/**
 * One script: ID, title (the link to its workbench), the DSL | Code pair that opens it on that tab, the requirements it covers, its
 * status. A click anywhere else on the row opens the script too.
 */
/** What a person may do to a row, and how: rename and order need tests.write, delete tests.delete (neither: no buttons at all). */
interface RowManage {
    canEdit: boolean;
    canDelete: boolean;
    /** The first or last row shown in its group: it cannot move further that way. */
    first: boolean;
    last: boolean;
    onMove: (dir: "up" | "down") => void;
    onRenamed: () => void;
    onDelete: () => void;
}

function ScriptRowView({ t, projectId, app, reqs, review, selection, manage }: { t: TestSummary; projectId: string; /** The project’s Android app: shown after Phone on a phone test. */ app?: string; /** null: the links could not be read. */ reqs: RequirementLink[] | null; review: ScriptRow | undefined; selection: TestSelection; manage: RowManage }) {
    const [renaming, setRenaming] = useState(false);
    const managed = manage.canEdit || manage.canDelete;
    const tone = { VALIDATED: "var(--status-success-fg)", NEEDS_REVIEW: "var(--status-warning-fg)", FAILED_VALIDATION: "var(--status-error-fg)", PENDING: "var(--text-muted)", VALIDATING: "var(--status-info-fg)" }[t.validationStatus];
    const word = reviewWord(projectId, review);
    const shownReqs = (reqs ?? []).slice(0, 2);
    return (
        <div
            className={`list-row script-row${managed ? " can-manage" : ""}`}
            data-testid="script-row"
            onClick={(e) => {
                if (renaming || (e.target as HTMLElement).closest("a, button, input, label, form, .menu")) return;
                go(scriptHref(t));
            }}
        >
            <label className="run-pick sr-check">
                <input
                    type="checkbox"
                    checked={selection.picked.has(t.id)}
                    aria-label={`Select ${t.title}`}
                    onChange={() => {
                        if (!selection.selecting) selection.setSelecting(true);
                        selection.toggle(t.id);
                    }}
                />
            </label>
            <span className="sr-id mono">{t.testId}</span>
            <span className="main">
                {renaming ? (
                    <RenameScript
                        testId={t.id}
                        title={t.title}
                        onCancel={() => setRenaming(false)}
                        onDone={() => {
                            setRenaming(false);
                            manage.onRenamed();
                        }}
                    />
                ) : (
                    <a className="title sr-title" href={scriptHref(t)}>
                        {t.title}
                    </a>
                )}
                <span className="meta">
                    {typeLabel(t.type)}
                    <span className="dot-sep" />
                    {PRIORITY_LABEL[t.priority]}
                    <span className="dot-sep" />
                    {KIND_LABEL[t.kind]}
                    {t.kind === "mobile" && app ? <span className="ph-app">, {app}</span> : null}
                </span>
                {(t.validationStatus !== "VALIDATED" || t.unreadable) && t.validationReason && <span className="meta truncate" style={{ color: tone }}>{cleanReason(t.validationReason)}</span>}
                {t.quarantine && <span className="meta truncate" data-testid="quarantine-reason">In quarantine, not counted: {t.quarantine.reason}</span>}
                {(t.custom || t.quarantine || t.quality?.level === "weak" || t.compat || t.severity) && (
                    <span className="sr-badges">
                        {t.custom && <HandWrittenBadge />}
                        {t.quarantine && <Badge tone="info" title={`In quarantine: ${t.quarantine.reason}`}>Quarantined</Badge>}
                        {t.quality?.level === "weak" && <Badge tone="neutral" title={t.quality.reasons.join(" ")}>Weak checks</Badge>}
                        <CompatBadge compat={t.compat} />
                        {t.severity && <SeverityBadge severity={t.severity.severity} basis={t.severity.basis} />}
                    </span>
                )}
            </span>
            <span className="sr-views" role="group" aria-label="Open the script as">
                <a href={routes.testTab(t.id, "text")} aria-label={`DSL of ${t.testId}`} title={t.custom ? "This script is code only: the DSL tab says so" : "The plain steps of this script"}>
                    DSL
                </a>
                <a href={routes.testTab(t.id, "code")} aria-label={`Code of ${t.testId}`} title="The code of this script">
                    Code
                </a>
            </span>
            <span className="sr-reqs">
                {shownReqs.map((r) => (
                    <a key={r.requirementId} className="req-chip" href={routes.requirement(projectId, r.requirementId)} title={r.title}>
                        {r.ref}
                    </a>
                ))}
                {reqs && reqs.length > shownReqs.length && <span className="t-meta" title={reqs.slice(2).map((r) => r.ref).join(", ")}>+{reqs.length - shownReqs.length}</span>}
                {reqs === null ? <span className="t-meta" title="The requirement links could not be read">Not read</span> : reqs.length === 0 && <span className="t-meta">None</span>}
            </span>
            <span className="sr-status">
                <StatusBadge status={t.validationStatus} />
                {word && (
                    <a className="sr-review" href={word.href} data-testid="script-review-link">
                        {word.text}
                    </a>
                )}
            </span>
            {managed ? (
                <span className="sr-actions" role="group" aria-label={`Change ${t.title}`}>
                    {manage.canEdit && (
                        <>
                            <RowIconButton icon={ArrowUp} name={`Move ${t.title} up`} tip="Move up" disabled={manage.first} data-move={`${t.id}:up`} onClick={() => manage.onMove("up")} />
                            <RowIconButton icon={ArrowDown} name={`Move ${t.title} down`} tip="Move down" disabled={manage.last} data-move={`${t.id}:down`} onClick={() => manage.onMove("down")} />
                        </>
                    )}
                    <RowMenu name={`Actions for ${t.title}`} tip="Script actions" icon={MoreHorizontal}>
                        {(close) => (
                            <>
                                {manage.canEdit && (
                                    <MenuItem icon={Pencil} onClick={() => (close(), setRenaming(true))}>
                                        Rename
                                    </MenuItem>
                                )}
                                {manage.canDelete && (
                                    <MenuItem icon={Trash2} onClick={() => (close(), manage.onDelete())}>
                                        Delete…
                                    </MenuItem>
                                )}
                            </>
                        )}
                    </RowMenu>
                </span>
            ) : (
                <ChevronRight size={18} className="chev" aria-hidden />
            )}
        </div>
    );
}
