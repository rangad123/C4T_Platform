import { ChevronLeft, ChevronRight, Folder, FolderPlus, LayoutDashboard, List, Search } from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { NewProjectLink } from "../components/NewProjectLink";
import { PLATFORM_WORDS, api, projectKind, projectShape, type ListedRun, type Platform, type ProjectKind, type ProjectPage, type ProjectRow } from "../api";
import { Badge, Button, Callout, ErrorState, JobBadge, LinkButton, ListSkeleton, PageHeader, Ribbon, jobKey, type Tick } from "../components/ui";
import { BadgeKey } from "../components/Tooltip";
import { jobHelp } from "../lib/help";
import { usePage } from "../components/Shell";
import { hostOf, plural, relativeTime } from "../lib/format";
import { friendlyError, isActive, jobLabel, type Tone } from "../lib/labels";
import { useDocumentTitle, useFetch } from "../lib/hooks";
import { routes, useRoute } from "../lib/router";
import { useCan } from "../features/auth/permissions";
import { aiProblemOf, aiReadyOf, useMyAi } from "../features/aiconfig/aiconfig";
import { useReadiness } from "../features/runners/my-runner";
import { RunnerNotReady } from "../features/runs/RunnerNotReady";
import { SeeHow } from "../features/guide/SeeHow";
import type { WorkspaceAgent, WorkspaceAnswer } from "../features/agent-workspace/workspace";
import type { FoldersAnswer } from "../features/workspace/FoldersPage";
import { KIND_HELP, KIND_WORDS, KindTile, PlatformMark, ProjectTags, shortAgentName, type TagAgent } from "../components/ProjectKind";
import { AgentAvatar, type AgentId, type AgentList } from "../features/testing-agents/testing-agents";
import { countsLine, type CaseOutcomeCounts } from "../features/outcome/outcome";

/** "all", "grouped", "none" (not in a folder) or a folder id. */
type FolderFilter = string;

const NOT_EXPLORED = "The AI has not explored this application yet, so it has no tests.";
const NO_SCRIPTS = "This code project has no test scripts yet. Add them on its Test scripts tab.";
const NOT_RUN = "Its test scripts have not been run yet.";
const CASES_NOT_EXPLORED = "The agent has not explored this application yet, so it has no test cases.";

/** "N test cases, M pages" for a Test Case Generation project's row (founder 2026-11-19 P5.2); null before its first run. */
const caseCounts = (o: CaseOutcomeCounts): string | null => (o.runs.length ? countsLine(o.counts) : null);
/** The row's job, in the Test Case Generation words (labels.ts caseJobLabel); the list has no error text, so a stopped run is told by the outcome. */
const caseJob = (p: ProjectRow, o: CaseOutcomeCounts) => ({ status: p.last_job_status!, error: o.runs[0]?.status === "stopped" ? "Cancelled" : null, caseAgent: true });

/**
 * The outcome counts of the listed Test Case Generation projects (GET /projects/:id/outcome?counts=1, one request each: no test cases are sent), asked again whenever the list
 * is (it polls while a project runs). A project whose outcome cannot be read is null: its row then shows what other agent rows show. A
 * project not in the map yet is still being asked about.
 */
function useCaseOutcomes(ids: string[], list: unknown): Map<string, CaseOutcomeCounts | null> {
    const [map, setMap] = useState<Map<string, CaseOutcomeCounts | null>>(new Map());
    const key = ids.join(",");
    useEffect(() => {
        let cancelled = false;
        if (!key) return setMap(new Map());
        void Promise.all(key.split(",").map((id) => api<CaseOutcomeCounts>(`/projects/${id}/outcome?counts=1`).then((o) => [id, o.caseAgent ? o : null] as const, () => [id, null] as const))).then((got) => {
            if (!cancelled) setMap(new Map(got));
        });
        return () => {
            cancelled = true;
        };
    }, [key, list]);
    return map;
}

/** Which answer a row needs: none while one of its agents runs (the row shows the run), and a new one after each run that ends. */
const resultKey = (p: ProjectRow): string | null => {
    const runs = projectKind(p) === "agent" ? (p.latest_runs ?? []).filter((r) => r.agentId) : [];
    return runs.length && !runs.some((r) => isActive(r.status)) ? runs.map((r) => `${r.jobId}:${r.status}`).join(" ") : null;
};
/**
 * What the listed projects' agents found, as each project's Workspace says it (GET /projects/:id/workspace, one request each), so the
 * list and the Workspace never disagree. Asked once per row and again only after a run ends, not with each look of the polled list.
 * `known` is false until a row's answer is there; one that cannot be read has no agents.
 */
function useAgentResults(rows: ProjectRow[]): { of: (id: string) => WorkspaceAgent[]; known: (p: ProjectRow) => boolean } {
    const [map, setMap] = useState<Map<string, { key: string; agents: WorkspaceAgent[] }>>(new Map());
    const asked = useRef(new Map<string, string>());
    useEffect(() => {
        for (const p of rows) {
            const key = resultKey(p);
            if (!key || asked.current.get(p.id) === key) continue;
            asked.current.set(p.id, key);
            void api<WorkspaceAnswer>(`/projects/${p.id}/workspace`).then((w) => w.agents, () => []).then((agents) => setMap((m) => new Map(m).set(p.id, { key, agents })));
        }
    }, [rows]);
    return { of: (id) => map.get(id)?.agents ?? [], known: (p) => resultKey(p) === null || map.get(p.id)?.key === resultKey(p) };
}

/** At most 40 ticks, in proportion; the rest are "waiting" because the project list only knows how many validated. */
function projectTicks(validated: number, total: number): Tick[] {
    const n = Math.min(total, 40);
    const pass = Math.round((validated / total) * n);
    return Array.from({ length: n }, (_, i): Tick => (i < pass ? "pass" : "idle"));
}

/** Projects per page. The page number is in the address (`#/?page=2`, `#/?page=all`), so Back returns to it. */
export const PROJECTS_PAGE_SIZE = 20;

/** `#/` with the page in the query (page 1 has none). */
export const projectsPageHref = (page: number | "all") => (page === "all" ? "#/?page=all" : page > 1 ? `#/?page=${page}` : "#/");

/** The pager's line. Past the last page (an old link) it names no range: "81–40 of 40" reads as a page that holds projects. */
export function pagerLine(page: number, pages: number, total: number): string {
    if (page > pages) return `${plural(total, "project")} on ${plural(pages, "page")}`;
    return `Page ${page} of ${pages} · ${(page - 1) * PROJECTS_PAGE_SIZE + 1}–${Math.min(page * PROJECTS_PAGE_SIZE, total)} of ${plural(total, "project")}`;
}

export function Home() {
    useDocumentTitle("Projects");
    usePage({ crumbs: [{ label: "Projects" }], nav: "projects" });
    const query = useRoute().query;
    const rawPage = query.get("page");
    const all = rawPage === "all";
    const page = all ? 1 : Math.max(1, Math.floor(Number(rawPage) || 1));
    const [showArchived, setShowArchived] = useState(false);
    // The folders to group or filter by; not needed to show the list.
    const folders = useFetch<FoldersAnswer>("/folders");
    const [folder, setFolder] = useState<FolderFilter>("all");
    const [text, setText] = useState("");
    const [q, setQ] = useState("");
    // Typing searches after a short pause; the list is asked for again, on the server, page by page.
    useEffect(() => {
        const t = setTimeout(() => setQ(text.trim()), 300);
        return () => clearTimeout(t);
    }, [text]);
    const params = new URLSearchParams();
    if (showArchived) params.set("archived", "include");
    if (q) params.set("q", q);
    if (folder !== "all" && folder !== "grouped") params.set("folder", folder);
    if (!all) {
        params.set("limit", String(PROJECTS_PAGE_SIZE));
        params.set("offset", String((page - 1) * PROJECTS_PAGE_SIZE));
    }
    // The testing agents, each with the projects using it: one request for every row's agent tiles and the legend.
    const catalogue = useFetch<AgentList>("/testing-agents");
    const agentNames = new Map((catalogue.data?.agents ?? []).map((a) => [a.id, shortAgentName(a.name)]));
    const agentsOf = new Map<string, AgentId[]>();
    for (const a of catalogue.data?.agents ?? []) for (const ref of a.projects) agentsOf.set(ref.id, [...(agentsOf.get(ref.id) ?? []), a.id]);
    const { data, error, loading, reload } = useFetch<ProjectPage | ProjectRow[]>(`/projects?${params.toString()}`, (d) => (rowsOf(d).some((p) => isActive(p.last_job_status)) ? 3000 : null));
    // A filter or search changed: back to the first page (replacing, so Back does not step through every keystroke).
    const filterKey = `${showArchived}|${q}|${folder}`;
    const lastFilter = useRef(filterKey);
    useEffect(() => {
        if (lastFilter.current === filterKey) return;
        lastFilter.current = filterKey;
        if (page > 1) location.replace(`${location.pathname}${location.search}${projectsPageHref(1)}`);
    }, [filterKey, page]);

    const rows = rowsOf(data);
    // Test Case Generation projects (SPEC D3; the server's `caseAgent`, FX14). Their rows show their outcome's counts.
    const caseAgentIds = new Set((catalogue.data?.agents ?? []).flatMap((a) => a.projects.filter((r) => r.caseAgent).map((r) => r.id)));
    const caseIds = rows.filter((p) => caseAgentIds.has(p.id)).map((p) => p.id);
    const outcomes = useCaseOutcomes(caseIds, data);
    const results = useAgentResults(rows);
    // Until the agents and the outcomes are known, an agent row says nothing about its state (it would flicker from "Plan ready").
    // An unread catalogue leaves the Test Case Generation projects unknown: their rows would say "Plan ready" for a project with test cases.
    const pendingOf = (p: ProjectRow) => projectKind(p) === "agent" && (catalogue.loading || (catalogue.error !== undefined && !catalogue.data) || (caseIds.includes(p.id) && !outcomes.has(p.id)) || !results.known(p));
    const total = Array.isArray(data) ? data.length : (data?.total ?? 0);
    const filtering = showArchived || q !== "" || folder !== "all";
    // No project yet (a first visit, or someone not added to any project): the Projects page itself, with one card that says what to do.
    const firstRun = !loading && Boolean(data) && total === 0 && !filtering && page === 1;
    const folderList = folders.data?.folders ?? [];
    const pages = all ? 1 : Math.max(1, Math.ceil(total / PROJECTS_PAGE_SIZE));
    const row = (p: ProjectRow) => <ProjectItem key={p.id} p={p} agents={agentsOf.get(p.id)} names={agentNames} outcome={outcomes.get(p.id) ?? undefined} results={results.of(p.id)} pending={pendingOf(p)} />;
    const groups: Array<{ key: string; title: string; rows: ProjectRow[] }> =
        folder === "grouped"
            ? [...folderList.map((f) => ({ key: f.id, title: f.name, rows: rows.filter((p) => p.folder_id === f.id) })), { key: "none", title: "Not in a folder", rows: rows.filter((p) => !p.folder_id || !folderList.some((f) => f.id === p.folder_id)) }].filter((g) => g.rows.length > 0)
            : [{ key: "all", title: "", rows }];
    const tools = (
        <div className="row" style={{ gap: 12, flexWrap: "wrap", marginBottom: 16 }} data-testid="projects-tools">
            <div className="input-wrap" style={{ flex: "1 1 240px", maxWidth: 360 }}>
                <Search size={16} className="lead" aria-hidden />
                <input className="input" type="search" aria-label="Search projects" placeholder="Search by name or address" maxLength={200} value={text} onChange={(e) => setText(e.target.value)} />
            </div>
            {folderList.length > 0 && (
                <div className="row" style={{ gap: 8 }}>
                    <label htmlFor="projects-folder" className="t-meta">
                        Folder
                    </label>
                    <select id="projects-folder" className="input" value={folder} onChange={(e) => setFolder(e.target.value)} style={{ maxWidth: 260 }}>
                        <option value="all">All projects</option>
                        <option value="grouped">Grouped by folder</option>
                        {folderList.map((f) => (
                            <option key={f.id} value={f.id}>
                                {f.name}
                            </option>
                        ))}
                        <option value="none">Not in a folder</option>
                    </select>
                </div>
            )}
            <label className="row t-meta" style={{ gap: 8, cursor: "pointer" }}>
                <input type="checkbox" checked={showArchived} onChange={(e) => setShowArchived(e.target.checked)} />
                Show archived projects
            </label>
            {(folderList.length > 0 || folders.data?.canCreate) && (
                <LinkButton size="sm" variant="ghost" icon={Folder} href={routes.projectFolders} tip="Group your organisation's projects into folders, for example by client or product line.">
                    Project folders
                </LinkButton>
            )}
            <span className="spacer" />
            <LinkButton size="sm" variant="ghost" icon={LayoutDashboard} href={routes.dashboard} tip="How ready each project is, with the machines and the AI they use.">
                Open the dashboard
            </LinkButton>
        </div>
    );

    return (
        <>
            <PageHeader
                title="Projects"
                subtitle={
                    <>
                        Each project is one application we generate and maintain tests for.{" "}
                        <BadgeKey
                            label="the project statuses"
                            entries={rows.map((p) => {
                                const st = pendingOf(p) ? null : rowStatus(p, outcomes.get(p.id) ?? undefined, agentsOf.get(p.id), agentNames, results.of(p.id));
                                return !st ? null : "job" in st ? jobKey([st.job])[0] : { word: st.word, text: st.tip };
                            })}
                        />
                    </>
                }
                /* An empty Projects page has its own Create a project; one button is enough. */
                actions={data && !firstRun ? <NewProjectLink /> : null}
            />
            {!firstRun && tools}
            {/* Under the search box, not instead of it: a refused search must stay changeable. */}
            {error && !data ? (
                <ErrorState error={friendlyError(error.message)} onRetry={reload} />
            ) : loading && !data ? (
                <ListSkeleton rows={3} />
            ) : firstRun ? (
                <FirstProject onShowArchived={() => setShowArchived(true)} />
            ) : rows.length === 0 ? (
                <p className="t-secondary card card-pad">{page > 1 && total > 0 ? <>There is no page {page}. <a href={projectsPageHref(1)}>Go to the first page</a>.</> : filtering ? "No projects match. Clear the search or the folder to see every project." : "No projects here."}</p>
            ) : (
                groups.map((g) => (
                    <section key={g.key} className="stack-sm" style={{ marginBottom: 16 }} aria-label={g.title || undefined}>
                        {g.title && <h2 className="t-section">{g.title}</h2>}
                        <ul className="card list divided pk-list" aria-busy={loading || undefined}>{g.rows.map(row)}</ul>
                    </section>
                ))
            )}
            {total > 0 && (
                <nav className="row" aria-label="Pages of projects" data-testid="projects-pager" style={{ gap: 12, flexWrap: "wrap" }}>
                    <span className="t-meta" aria-live="polite">
                        {all ? `All ${plural(total, "project")}` : pagerLine(page, pages, total)}
                    </span>
                    <span className="spacer" />
                    {!all && pages > 1 && (
                        <>
                            {page > 1 ? <LinkButton size="sm" icon={ChevronLeft} href={projectsPageHref(page - 1)}>Previous</LinkButton> : <Button size="sm" icon={ChevronLeft} disabled>Previous</Button>}
                            {page < pages ? <LinkButton size="sm" icon={ChevronRight} href={projectsPageHref(page + 1)}>Next</LinkButton> : <Button size="sm" icon={ChevronRight} disabled>Next</Button>}
                        </>
                    )}
                    {all ? (
                        total > PROJECTS_PAGE_SIZE && <LinkButton size="sm" variant="ghost" href={projectsPageHref(1)}>Show {PROJECTS_PAGE_SIZE} per page</LinkButton>
                    ) : (
                        pages > 1 && <LinkButton size="sm" variant="ghost" icon={List} href={projectsPageHref("all")} tip="Every project on one page.">View all</LinkButton>
                    )}
                </nav>
            )}
            {rows.length > 0 && <Legend agents={(catalogue.data?.agents ?? []).filter((a) => a.available).map((a) => ({ id: a.id, name: shortAgentName(a.name), available: a.available }))} />}
        </>
    );
}

/**
 * The Projects page with no project: create one (Create a project asks the platform, testing mode and agents), or ask to be added.
 * What is still missing before tests can run (an AI key, the person's runner) is said here with where it is fixed.
 */
function FirstProject({ onShowArchived }: { onShowArchived: () => void }) {
    const can = useCan();
    // Only archived projects left: the list hides them, so the page says so and offers them (else they are out of reach from here).
    const archived = useFetch<ProjectPage>("/projects?archived=include&limit=1").data?.total ?? 0;
    const myAi = useMyAi().data;
    const ready = useReadiness();
    const create = can("ai_studio.project.create");
    return (
        <div className="stack" data-testid="first-project">
            <div className="card">
                {/* EmptyState's markup with an h2: this card sits right under the page's h1. */}
                <div className="empty">
                    <div className="icon-wrap">
                        <FolderPlus size={22} aria-hidden />
                    </div>
                    <h2 className="t-section">No projects yet</h2>
                    <p>{create ? "One project is one application you test: a website, an Android app or an iPhone app, tested by AI agents or with code." : "You have not been added to a project yet. Ask your Crowd4Test administrator, or a Project Admin of an existing project, to add you."}</p>
                    {create && (
                        <div className="actions">
                            <LinkButton variant="primary" icon={FolderPlus} href={routes.createProject}>
                                Create a project
                            </LinkButton>
                        </div>
                    )}
                    {archived > 0 && (
                        <p className="t-meta">
                            {plural(archived, "archived project")} {archived === 1 ? "is" : "are"} left out of this list.{" "}
                            <Button size="sm" variant="ghost" onClick={onShowArchived}>
                                Show archived projects
                            </Button>
                        </p>
                    )}
                    <SeeHow topic="first-steps" query="start in 10 minutes" />
                </div>
            </div>
            {aiReadyOf(myAi) === false && (
                <Callout tone="warning" title="You have no usable AI key" actions={<LinkButton size="sm" href={routes.aiKeys}>Open AI keys</LinkButton>}>
                    {aiProblemOf(myAi)} Exploring with AI agents needs it; running test scripts does not.
                </Callout>
            )}
            {!ready.loading && <RunnerNotReady reason={ready.reason} />}
        </div>
    );
}

/** What the icons on the rows mean: the kinds, the platforms and every testing agent. */
function Legend({ agents }: { agents: Array<{ id: AgentId; name: string; available: boolean }> }) {
    return (
        <section className="card pk-legend" aria-label="What the icons mean" data-testid="projects-legend">
            <div className="pk-legend-group">
                <h2>Project type</h2>
                <ul>
                    {(["agent", "code", "triage"] as const).map((k) => (
                        <li key={k} title={KIND_HELP[k]}>
                            <KindTile kind={k} size="sm" />
                            {KIND_WORDS[k]}
                        </li>
                    ))}
                </ul>
            </div>
            <div className="pk-legend-group">
                <h2>Platforms</h2>
                <ul>
                    {(Object.keys(PLATFORM_WORDS) as Platform[]).map((p) => (
                        <li key={p}>
                            <PlatformMark platform={p} />
                        </li>
                    ))}
                </ul>
            </div>
            {agents.length > 0 && (
                <div className="pk-legend-group">
                    <h2>Agents</h2>
                    <ul>
                        {agents.map((a) => (
                            <li key={a.id}>
                                <AgentAvatar id={a.id} size="sm" available={a.available} />
                                {a.name}
                            </li>
                        ))}
                    </ul>
                </div>
            )}
        </section>
    );
}

/** The rows of either answer: a page, or the whole list (View all). */
function rowsOf(d: ProjectPage | ProjectRow[] | undefined): ProjectRow[] {
    return Array.isArray(d) ? d : (d?.projects ?? []);
}

/** `line`: what the word stands for, under the project's name. */
type RowStatus = { job: Parameters<typeof JobBadge>[0]["job"]; line?: string } | { word: string; tip: string; tone?: Tone; line?: string };

const LAST_RUN_FAILED = { word: "Last run failed", tip: "The newest run stopped with a problem before it finished; the reason is on its page. Results saved before that are kept.", tone: "danger" } as const;
/** A run that stopped with a problem: not one a person stopped, one that did not start, or one of drafts only. */
const wentWrong = (r: { status: ListedRun["status"]; error: string | null }) => r.status === "FAILED" && jobLabel(r).tone === "danger";

/** One agent's newest run and its result in the Workspace's own words (`a`; absent when that could not be read). */
function agentResult(r: ListedRun, a: WorkspaceAgent | undefined): { word: string; tip: string; tone: Tone; found?: string } {
    const found = (a?.status === "needs-input" ? a.needs.join(" ") : a?.headline) ?? undefined;
    if (wentWrong(r)) return { ...LAST_RUN_FAILED, found };
    const job = { status: r.status, error: r.error, agentId: r.agentId ?? undefined, caseAgent: r.agentId === "test-generation" };
    if (a?.attention && a.status !== "not-started" && !job.caseAgent) return { word: "Needs attention", tip: "An agent found something to look at, could not test part of it, or misses something it needs; the line under the name says which.", tone: "warning", found };
    if (r.status === "FAILED" || job.caseAgent) return { word: jobLabel(job).label, tip: jobHelp(job), tone: jobLabel(job).tone, found };
    if (!a?.headline) return { word: "Last run finished", tip: "The newest run finished; the project says what it did.", tone: "neutral" };
    return { word: "Nothing to fix", tip: "What the agents found last has nothing left to look at.", tone: "success", found };
}

const capital = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/** What the agents' newest runs say together: what went wrong first, each agent with something to do named. */
function agentsStatus(runs: ListedRun[], agents: number, names: Map<AgentId, string>, results: readonly WorkspaceAgent[]): RowStatus {
    const going = runs.find((r) => isActive(r.status));
    if (going) return { job: { status: going.status, error: null, agentId: going.agentId ?? undefined, caseAgent: going.agentId === "test-generation" } };
    const said = runs.map((r) => ({ ...agentResult(r, results.find((a) => a.id === r.agentId)), name: names.get(r.agentId as AgentId) ?? r.agentId! }));
    const failed = said.filter((r) => r.tone === "danger");
    const todo = [...failed, ...said.filter((r) => r.tone === "warning")];
    const worst = todo[0] ?? said[0]!;
    if (agents > 1) {
        const line = todo.map((r) => `${r.name}: ${r.found && r.tone !== "danger" ? r.found : [r.word.toLowerCase(), r.found].filter(Boolean).join(", ")}`).join(" · ");
        const never = agents - runs.length;
        if (!todo.length && never > 0) return { word: worst.word, tip: worst.tip, tone: worst.tone, line: `${never} of ${agents} agents not run yet` };
        const word = failed.length ? `${failed.length} of ${agents} agents failed` : worst.word;
        return { word, tip: worst.tip, tone: worst.tone, line: line || undefined };
    }
    return { word: worst.word, tip: worst.tip, tone: worst.tone, line: worst.found && capital(worst.found) };
}

/** A row's status badge (and its entry in the badge key); null for a Bug Triage project, which has no runs. */
export function rowStatus(p: ProjectRow, outcome: CaseOutcomeCounts | undefined, agents: readonly AgentId[] = [], names: Map<AgentId, string> = new Map(), results: readonly WorkspaceAgent[] = []): RowStatus | null {
    const kind = projectKind(p);
    if (kind === "triage") return null;
    // Runs of the agents the project has now; a Test Case Generation agent alone has its own counts (`outcome`).
    const runs = (p.latest_runs ?? []).filter((r) => r.agentId && (!agents.length || agents.includes(r.agentId as AgentId)));
    if (kind === "agent" && runs.length && !(outcome && agents.length < 2)) return agentsStatus(runs, Math.max(agents.length, runs.length), names, results);
    const newest = { status: p.last_job_status!, error: p.latest_runs?.[0]?.error ?? null };
    if (p.last_job_status && wentWrong(newest) && p.last_job_mode !== "agent" && !(outcome && outcome.runs[0]?.status === "stopped")) return LAST_RUN_FAILED;
    if (outcome) return p.last_job_status ? { job: caseJob(p, outcome) } : { word: "Not explored yet", tip: CASES_NOT_EXPLORED };
    // A code project is never explored: it says what its test scripts have, not "Not explored yet".
    if (kind === "code") return p.test_count === 0 ? { word: "No test scripts yet", tip: NO_SCRIPTS } : p.last_job_status ? finished(p, newest) : { word: "Not run yet", tip: NOT_RUN };
    if (!p.last_job_status) return { word: "Not explored yet", tip: NOT_EXPLORED };
    // An agent's run (Agent Workspace) makes no tests: it says how the run went, never "Plan ready".
    if (p.last_job_mode === "agent") return { job: { status: p.last_job_status, error: null, mode: "agent" } };
    // A project with a finished exploration and no test has only a plan so far: it says so rather than "ready".
    if (p.test_count === 0 && (p.last_job_status === "COMPLETED" || p.last_job_status === "PARTIALLY_COMPLETED")) return { word: "Plan ready", tip: jobHelp({ status: p.last_job_status, planOnly: true }), tone: "info" };
    return finished(p, newest);
}

/** A project of test scripts after a run, by what its tests say now. */
function finished(p: ProjectRow, newest: { status: ListedRun["status"]; error: string | null }): RowStatus {
    if (newest.status === "COMPLETED") return p.validated_count === p.test_count ? { word: "All tests pass", tip: "Every test of the project passed its latest run.", tone: "success" } : { word: "Last run passed", tip: "Every test of the newest run passed; others of the project have not.", tone: "neutral" };
    if (newest.status === "PARTIALLY_COMPLETED") return { word: "Some tests need a look", tip: "The newest run finished; some tests did not pass, or part of it could not run.", tone: "warning" };
    return { job: newest };
}

function ProjectItem({ p, agents, names, outcome, results, pending }: { p: ProjectRow; agents: AgentId[] | undefined; names: Map<AgentId, string>; /** A Test Case Generation project's outcome. */ outcome?: CaseOutcomeCounts; /** What its agents found. */ results: WorkspaceAgent[]; /** Its state is not known yet: nothing is said about it. */ pending?: boolean }): ReactNode {
    const kind: ProjectKind = projectKind(p);
    const tagAgents: TagAgent[] | undefined = agents?.map((id) => ({ id, name: names.get(id) ?? id }));
    const cases = outcome ? { counts: caseCounts(outcome) } : null;
    const status = pending ? null : rowStatus(p, outcome, agents, names, results);
    // A check agent's test that does not pass is a finding: its row says what the runs found, never "20 of 28 tests passing".
    const byAgents = kind === "agent" && !pending && !cases && (p.latest_runs ?? []).some((r) => r.agentId);
    return (
        <li>
            <a className="list-row" href={routes.project(p.id)} data-kind={kind}>
                <KindTile kind={kind} labelled />
                <span className="main">
                    <span className="title truncate">{p.name}</span>
                    <span className="meta truncate">
                        {kind === "triage" ? "Bug Triage" : hostOf(p.url) || "No application yet"}
                        <span className="dot-sep" />
                        {relativeTime(p.created_at)}
                    </span>
                    {/* The count sits under the name, so the row's kind, platform and agents leave the name room. */}
                    {status?.line && (
                        <span className="meta" data-testid="row-result">
                            {status.line}
                        </span>
                    )}
                    {pending || byAgents ? null : cases ? (
                        cases.counts && (
                            <span className="meta truncate" data-testid="row-cases">
                                {cases.counts}
                            </span>
                        )
                    ) : (
                        p.test_count > 0 && (
                            <span className="meta truncate">
                                {p.validated_count} of {p.test_count} tests passing
                            </span>
                        )
                    )}
                </span>
                <span className="pk-facts">
                    <ProjectTags kind={kind} platforms={projectShape(p).platforms} agents={tagAgents} row />
                </span>
                <span className="pk-ribbon">{!pending && !byAgents && !cases && p.test_count > 0 && <Ribbon small ticks={projectTicks(p.validated_count, p.test_count)} label={`${p.validated_count} of ${p.test_count} tests passing`} />}</span>
                <span className="tail">
                    {p.archived_at && <Badge>Archived</Badge>}
                    {status && ("job" in status ? <JobBadge job={status.job} /> : <Badge tone={status.tone} tip={status.tip}>{status.word}</Badge>)}
                </span>
                <ChevronRight size={18} className="chev" aria-hidden />
            </a>
        </li>
    );
}
