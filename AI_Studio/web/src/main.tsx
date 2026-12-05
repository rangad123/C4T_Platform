import { StrictMode, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { Shell } from "./components/Shell";
import { AuthGate } from "./features/auth/AuthGate";
import { RunDetail } from "./features/runs/RunDetail";
import { RunsPage } from "./features/runs/RunsPage";
import { SetupPage } from "./features/setup/SetupPage";
import { AgentRunsPage } from "./features/workspace/AgentRunsPage";
import { AgentPage } from "./features/agent-workspace/AgentPage";
import { RequirementsPage } from "./features/workspace/RequirementsPage";
import { ScriptsPage } from "./features/workspace/ScriptsPage";
import { SuitesPage } from "./features/workspace/SuitesPage";
import { TestCasesPage } from "./features/workspace/TestCasesPage";
import { CreateProjectPage } from "./features/workspace/CreateProjectPage";
import { DashboardPage, FoldersPage, ProfilePage } from "./features/workspace/GlobalPages";
import { LibrariesPage } from "./features/libraries/LibrariesPage";
import { IntegrationsPage } from "./features/integrations/IntegrationsPage";
import { NewCodePage } from "./features/code/EditorPage";
import { AgentDetailPage, AgentsPage } from "./features/testing-agents/AgentsPage";
import { RecorderPage } from "./features/recorder/RecorderPage";
import { BugPage } from "./features/triage/BugPage";
import { TriagePage } from "./features/triage/TriagePage";
import { ReleaseDetail } from "./features/manual/ReleaseDetail";
import { GuidePage } from "./features/guide/GuidePage";
import { SecurityHome, SecurityPage } from "./features/security/SecurityPage";
import { HelpProvider } from "./features/guide/HelpContext";
import { TourProvider } from "./features/guide/Tour";
import { resolveAlias } from "./lib/aliases";
import { agentTabOf, useRoute } from "./lib/router";
import { Home } from "./pages/Home";
import { NewProject } from "./pages/NewProject";
import { ProjectOverview } from "./pages/ProjectOverview";
import { Settings } from "./pages/Settings";
import { TestDetail } from "./pages/TestDetail";
import { tabOf } from "./features/workbench/test-model";
import "./styles/tokens.css";
import "./styles/base.css";
import "./styles.css";

function Pages() {
    const { parts, query } = useRoute();
    const [a, b, c, d] = parts;
    if (!a) return <Home />;
    // Explore an existing project; `#/new` without one is redirected to Create a project (lib/aliases.ts).
    if (a === "new" && query.get("project")) return <NewProject projectId={query.get("project")!} agentId={query.get("agent")} key={`${query.get("project")}/${query.get("agent") ?? ""}`} />;
    // The global places (docs/product-restructure/INFORMATION_ARCHITECTURE.md). `#/` stays the project list.
    if (a === "dashboard") return <DashboardPage />;
    if (a === "create") return <CreateProjectPage />;
    // Founder review 2026-11-19 (Q2): Test development is out of the sidebar for now, so an old link or bookmark opens Projects.
    if (a === "develop") return <Home />;
    // `#/runners` and `#/runners/:id` (removed in round 45) are redirected to Your runner in Settings (lib/aliases.ts).
    if (a === "integrations") return <IntegrationsPage />;
    // Reusable libraries (round 37) took the Folders place; grouping projects into folders opens from the Projects page.
    if (a === "libraries") return <LibrariesPage />;
    if (a === "project-folders") return <FoldersPage />;
    if (a === "agents") return b ? <AgentDetailPage id={b} key={b} /> : <AgentsPage />;
    if (a === "profile") return <ProfilePage />;
    if (a === "settings") return <Settings />;
    if (a === "security") return <SecurityHome />;
    if (a === "guide") return <GuidePage />;
    // One page per test; the tab is the route (`#/tests/:id/steps|text|code|history`, the bare route opens Steps; `/builder` is redirected in App).
    if (a === "tests" && b) return <TestDetail id={b} key={b} tab={tabOf(c) ?? "steps"} />;
    if (a === "projects" && b) {
        // The places, in lifecycle order. Older links (the Library, Release and Setup places, schedule, runners, objects, blocks,
        // helpers, releases, manual-cases, compliance) are redirected in App (lib/aliases.ts).
        if (c === "requirements") return <RequirementsPage id={b} rid={d} key={d ? `${b}/${d}` : b} />;
        if (c === "tests") return <TestCasesPage id={b} key={b} />;
        if (c === "suites") return <SuitesPage id={b} suiteId={d} key={`${b}/${d ?? ""}`} />;
        if (c === "scripts") return <ScriptsPage id={b} key={b} />;
        if (c === "agent") return <AgentRunsPage id={b} runId={d} key={`${b}/${d ?? ""}`} />;
        // One testing agent of the Agent Workspace: `#/projects/:id/agents/:agentId[?tab=runs|setup]`, `…/agents/:agentId/runs/:jobId`.
        if (c === "agents" && d) return <AgentPage id={b} agentId={d} tab={agentTabOf(query.get("tab"))} runId={parts[4] === "runs" ? parts[5] : undefined} key={`${b}/${d}`} />;
        if (c === "runs") return d ? <RunDetail id={b} jobId={d} key={`${b}/${d}`} /> : <RunsPage id={b} key={b} />;
        if (c === "settings") return <SetupPage id={b} key={b} />;
        if (c === "release" && d) return <ReleaseDetail id={b} releaseId={d} key={`${b}/${d}`} />;
        if (c === "write-code") return <NewCodePage id={b} key={b} />;
        // The Security Assessment section: its own pages under #/projects/:id/security/... (separate from functional testing).
        if (c === "security") return <SecurityPage id={b} rest={parts.slice(3)} key={`${b}/security`} />;
        if (c === "record") return <RecorderPage id={b} key={b} />;
        // A Bug Triage project's dashboard (its filters in the query) and one bug (features/triage).
        if (c === "triage") return d ? <BugPage projectId={b} bugId={d} key={`${b}/${d}`} /> : <TriagePage id={b} key={b} />;
        return <ProjectOverview id={b} key={b} />;
    }
    return <Home />;
}

function App() {
    const { parts, query } = useRoute();
    // An old link goes to the place and section that now hold the page; replacing (not pushing) keeps Back working.
    const moved = resolveAlias(parts, query);
    useEffect(() => {
        if (moved) location.replace(`${location.pathname}${location.search}${moved}`);
    }, [moved]);
    if (moved) return null;
    return (
        <AuthGate>
            <HelpProvider>
                <TourProvider>
                    <Shell routeKey={parts.join("/")}>
                        <Pages />
                    </Shell>
                </TourProvider>
            </HelpProvider>
        </AuthGate>
    );
}

createRoot(document.getElementById("root")!).render(
    <StrictMode>
        <App />
    </StrictMode>,
);
