import { ArrowRight, ExternalLink, FileSpreadsheet, Network, ShieldCheck } from "lucide-react";
import { projectShape, type ProjectDetail } from "../../api";
import { ArchivedNote } from "../../components/ProjectHub";
import { ProjectHead } from "../../components/ProjectKind";
import { Badge, Callout, Disclosure, ErrorState, LinkButton, ListSkeleton } from "../../components/ui";
import { hostOf } from "../../lib/format";
import { friendlyError } from "../../lib/labels";
import { useFetch, useOnFinish } from "../../lib/hooks";
import { routes } from "../../lib/router";
import { ProjectTabs } from "../../pages/ProjectOverview";
import { QualityCard } from "../dashboard/QualityCard";
import { sec } from "../security/security";
import { AgentAvatar } from "../testing-agents/testing-agents";
import { SetupChecklist } from "../workspace/SetupChecklist";
import type { ProjectKnowledge } from "../explore/knowledge";
import { KnowledgeReuse } from "./KnowledgeReuse";
import { RunAgentLink } from "./Preflight";
import { failedWhy, groupOf, statusWords, type AgentGroup, type WorkspaceAgent, type WorkspaceAnswer } from "./workspace";
import { ProjectAccessProvider } from "../auth/project-access";
import "./workspace.css";

/**
 * The landing of a project with the Agent Workspace (SPEC §1, D2): each chosen agent once, as one row, in the group
 * it belongs to: what needs attention, the other results, and what never ran. Nothing moves between agents by itself (D4).
 */
export function Workspace({ id, p, needsSecrets }: { id: string; p: ProjectDetail; needsSecrets: Array<{ label: string }> }) {
    const ws = useFetch<WorkspaceAnswer>(`/projects/${id}/workspace`, (d) => (d?.agents.some((a) => a.status === "running") ? 3000 : null));
    const url = p.application?.url;
    const agents = ws.data?.agents ?? [];
    // Shared knowledge, read again only while an agent runs, and once more when it ends.
    const running = agents.some((a) => a.status === "running");
    const knowledge = useFetch<ProjectKnowledge>(`/projects/${id}/knowledge`, () => (running ? 5000 : null));
    useOnFinish(running, () => void knowledge.reload());
    const known = Boolean(knowledge.data && knowledge.data.status !== "empty");
    // The page has read the project: each card's Run says what this person may do from that one answer.
    return (
        <ProjectAccessProvider projectId={id} project={p}>
            <ProjectHead
                project={p}
                subtitle={
                    url ? (
                        <a href={url} target="_blank" rel="noreferrer" className="row" style={{ gap: 4 }}>
                            {hostOf(url)} <ExternalLink size={13} aria-hidden />
                        </a>
                    ) : (
                        !p.mobile && <span>No application yet</span>
                    )
                }
            />
            <ProjectTabs id={id} active="overview" modes={projectShape(p).testingModes} />
            {p.archived_at && <ArchivedNote id={id} />}
            <div className="stack" data-testid="workspace">
                <SetupChecklist id={id} />
                {needsSecrets.length > 0 && (
                    <Callout tone="warning" title="Some details need entering again" actions={<LinkButton size="sm" href={routes.setup(id, "storage")}>Open Storage and backup</LinkButton>}>
                        {needsSecrets.map((n) => n.label).join("; ")}. They are never part of a backup.
                    </Callout>
                )}
                {ws.loading ? (
                    <ListSkeleton rows={3} />
                ) : ws.error ? (
                    <ErrorState error={friendlyError(ws.error.message)} onRetry={() => void ws.reload()} />
                ) : (
                    <>
                        <div className="stack" data-testid="workspace-agents">
                            {GROUPS.map((g) => (
                                <AgentRows key={g.id} projectId={id} title={g.title} rows={agents.filter((a) => groupOf(a) === g.id)} />
                            ))}
                        </div>
                        {known && (
                            <Disclosure label="Knowledge and reuse">
                                <KnowledgeReuse projectId={id} project={p} k={knowledge} />
                            </Disclosure>
                        )}
                        <Disclosure label="How work moves between agents">
                            <Flow projectId={id} agents={agents} known={known} />
                        </Disclosure>
                        {/* Confirmed bugs, regressions, stability and pull requests over the last weeks (Phase 6); hidden until there is something to say. */}
                        <QualityCard projectId={id} passRate={false} />
                    </>
                )}
            </div>
        </ProjectAccessProvider>
    );
}

const GROUPS: Array<{ id: AgentGroup; title: string }> = [
    { id: "attention", title: "Needs attention" },
    { id: "other", title: "Running or finished" },
    { id: "not-run", title: "Not run yet" },
];

function AgentRows({ projectId, title, rows }: { projectId: string; title: string; rows: WorkspaceAgent[] }) {
    if (!rows.length) return null;
    return (
        <section className="stack-sm" aria-label={title}>
            <h2 className="t-section">
                {title} ({rows.length})
            </h2>
            <div className="card divided">
                {rows.map((a) => (
                    <AgentRow key={a.id} projectId={projectId} a={a} />
                ))}
            </div>
        </section>
    );
}

/** One agent: its state and one line. An agent with a result opens it (Run is on its page); one that never ran says what it does and runs. */
function AgentRow({ projectId, a }: { projectId: string; a: WorkspaceAgent }) {
    const s = statusWords(a);
    const why = failedWhy(a);
    const notRun = groupOf(a) === "not-run";
    return (
        <article className="ws-card" data-agent={a.id} aria-labelledby={`ws-${a.id}-h`}>
            <AgentAvatar id={a.id} size="sm" />
            <div className="ws-card-main">
                <div className="ws-card-head">
                    <h3 className="t-card" id={`ws-${a.id}-h`}>
                        <a href={routes.projectAgent(projectId, a.id)}>{a.name}</a>
                    </h3>
                    {/* "Not run yet" is its group's title already. */}
                    {a.status !== "not-run" && <Badge tone={s.tone}>{s.label}</Badge>}
                </div>
                {a.status === "not-run" && <p className="t-secondary">{a.summary}</p>}
                {a.headline && (
                    <p className="ws-headline" data-testid="agent-headline">
                        {a.headline}
                    </p>
                )}
                {why && (
                    <p className="t-secondary" data-testid="agent-failed-why">
                        {why}
                    </p>
                )}
                {a.status === "needs-input" && (
                    <p className="t-secondary" data-testid="agent-needs">
                        {a.needs.join(" ")}
                    </p>
                )}
            </div>
            {notRun ? (
                // The same Run as the agent page; the Workspace makes no checks, so it is the link unless a RunBlocker is given.
                <RunAgentLink projectId={projectId} size="sm" href={routes.newProject({ project: projectId, agent: a.id })} testId={`run-blocked-${a.id}`}>
                    Run<span className="sr-only"> the {a.name}</span>
                </RunAgentLink>
            ) : (
                <LinkButton size="sm" icon={ArrowRight} href={routes.projectAgent(projectId, a.id)}>
                    Open<span className="sr-only"> the {a.name}</span>
                </LinkButton>
            )}
        </article>
    );
}

/** The real handoffs (SPEC §1): the shared tree, and the manual exports between agents and places (D4). */
function Flow({ projectId, agents, known }: { projectId: string; agents: WorkspaceAgent[]; known: boolean }) {
    const has = (id: string) => agents.some((a) => a.id === id);
    return (
        <div className="stack-sm" data-testid="workspace-flow">
            <ol className="ws-flow">
                <li>
                    <Network size={18} aria-hidden />
                    <span>
                        <strong>One memory of the site.</strong> Every agent’s run adds to the site memory that later runs reuse. The tree you see is built by the Test Case Generation agent.{known && " What it holds is under Knowledge and reuse above."}
                    </span>
                </li>
                {has("test-generation") && (
                    <li>
                        <FileSpreadsheet size={18} aria-hidden />
                        <span>
                            <strong>Test cases to a code project.</strong> Download the test case workbook from <a href={routes.projectAgent(projectId, "test-generation")}>Test Case Generation</a> and import it into a code project to make test scripts.
                        </span>
                    </li>
                )}
                {has("security") && (
                    <li>
                        <ShieldCheck size={18} aria-hidden />
                        <span>
                            <strong>Security findings to the Security Assessment.</strong> What the Security agent finds is evidence for a <a href={sec.overview(projectId)}>Security Assessment</a>.
                        </span>
                    </li>
                )}
            </ol>
            <p className="t-meta">
                Nothing moves by itself: each agent runs when you start it, on a timetable from <a href={routes.runs(projectId, "schedules")}>Schedules</a>, or when your pipeline reports a new version from{" "}
                <a href={routes.runs(projectId, "deploys")}>After a deploy</a>, where pull request lines show too.
            </p>
        </div>
    );
}
