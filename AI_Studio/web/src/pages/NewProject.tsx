import { Globe, ListChecks, Play, Sparkles } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { api, type ProjectDetail } from "../api";
import { Button, Callout, LinkButton, PageHeader } from "../components/ui";
import { FieldHelp } from "../components/Tooltip";
import { usePage } from "../components/Shell";
import { normalizeUrl } from "../lib/url";
import { useConfig, useDocumentTitle, useFetch } from "../lib/hooks";
import { go, routes } from "../lib/router";
import { describeApiError } from "../lib/labels";
import type { AgentInputs } from "../features/requirements/AgentInputs";
import { MissingInputsDialog } from "../features/requirements/AgentInputsDialog";
import { EXPLORING_OFF_HERE } from "../features/runs/runs-here";
import { ExploreOnRunnerNote, ExploreStartError } from "../features/runs/ExploreOnRunner";
import { useReadiness } from "../features/runners/my-runner";
import { aiProblemOf, aiReadyOf, keylessRun, useMyAi } from "../features/aiconfig/aiconfig";
import { LevelChoice, projectLevel, ScreenReviewChoice } from "../features/explore/ExploreLevel";
import { LEVEL_SETTINGS, type ExploreLevel } from "../../../src/engine/levels";
import { projectAgentView } from "../features/testing-agents/case-agent";
import type { AgentDetail, ProjectAgents } from "../features/testing-agents/testing-agents";
import type { LocalizationSettings } from "../../../src/engine/localization/settings";
import { LOCALIZATION_DEFAULT, LocalePicker, localizationProblem } from "../features/agent-workspace/agents/localization";
import { SIZE_DEFAULT, SizePicker } from "../features/agent-workspace/agents/responsive-ui";
import { agentSettingsPath, type AgentSettingsAnswer } from "../features/agent-workspace/AgentSettings";

/**
 * Explore an existing project's application (`#/new?project=`): Start exploring the first time, Explore again after (with Explore every
 * page again). A new project is made on Create a project (`#/create`); the old `#/new` without a project is redirected there (lib/aliases.ts).
 */
export function NewProject({ projectId, agentId }: { projectId: string; /** A run of one testing agent (`#/new?project=&agent=`, Agent Workspace D1). */ agentId?: string | null }) {
    const existing = useFetch<ProjectDetail>(`/projects/${projectId}`);
    // A project that never ran anything is explored for the first time: there is nothing to explore "again" or to reuse.
    const first = existing.data ? !existing.data.latestJob : false;
    // A check agent's run (every agent but Test Case Generation) has no plan step: its page says only what the run does, the address,
    // the agent's own options and Start (W3 review H1).
    const checkAgent = Boolean(agentId && agentId !== "test-generation");
    const catalogue = useFetch<AgentDetail>(checkAgent ? `/testing-agents/${agentId}` : null).data?.agent;
    const title = checkAgent ? `Run the ${catalogue?.name ?? "testing agent"}` : first ? "Start exploring" : "Explore again";
    useDocumentTitle(title);
    usePage({
        crumbs: checkAgent
            ? [{ label: "Projects", href: routes.home }, { label: existing.data?.name ?? "Project", href: routes.project(projectId) }, { label: catalogue?.name ?? "Testing agent" }]
            : [{ label: "Projects", href: routes.home }, { label: existing.data?.name ?? "Project", href: routes.project(projectId) }, { label: title }],
        nav: "projects",
    });
    const config = useConfig();
    // What the project's testing agents need lives on its Requirements tab; here only whether something mandatory is missing.
    const inputs = useFetch<AgentInputs>(`/projects/${projectId}/agent-inputs`);
    // A run of one agent asks only for what that agent misses (D1). Unnamed, the run is Test Case Generation's when it is chosen, or the one
    // chosen agent's (the server's rule, testing-agents/workspace-routes.ts), so only that agent's inputs are asked for.
    const chosen = inputs.data?.agents?.ids ?? [];
    const runAgent = agentId ?? (chosen.includes("test-generation") ? "test-generation" : chosen.length === 1 ? chosen[0] : undefined);
    const missing = (inputs.data?.missing ?? []).filter((m) => !runAgent || m.agent === runAgent);
    const [askOpen, setAskOpen] = useState(false);
    const asked = useRef(false);
    useEffect(() => {
        if (!asked.current && missing.length) {
            asked.current = true;
            setAskOpen(true);
        }
    }, [missing.length]);

    const [url, setUrl] = useState("");
    const [urlError, setUrlError] = useState("");
    const [scope, setScope] = useState("");
    // How much to explore (the project's saved level, else Thorough) and whether every page goes to the AI again.
    const [level, setLevel] = useState<ExploreLevel | null>(null);
    const [fullExploration, setFullExploration] = useState(false);
    // AI screen review: null = the level decides; set only when the person changes the box.
    const [screenReview, setScreenReview] = useState<boolean | null>(null);
    // A run of the Performance agent may include a load check (its `allows`); off unless the person ticks it.
    const [loadCheck, setLoadCheck] = useState(false);
    // A Responsive UI run: the screen sizes it checks beside desktop (the job's `variants`).
    const [sizes, setSizes] = useState<string[]>(SIZE_DEFAULT);
    // A Localization run: the languages it compares and how the site picks its language (the job's `localizationSettings`).
    const [locales, setLocales] = useState<LocalizationSettings>(LOCALIZATION_DEFAULT);
    // A run of one agent starts from that agent's saved settings (its Settings tab); what the person changes here is for this run only.
    const mineRead = useFetch<AgentSettingsAnswer>(agentId ? agentSettingsPath(projectId, agentId) : null);
    const mine = mineRead.data?.settings;
    // Start waits for them: the run sends its level, sizes and languages, and the server takes those over the saved ones.
    const settingsPending = Boolean(agentId) && !mineRead.data;
    const prefilled = useRef(false);
    useEffect(() => {
        if (!mine || prefilled.current) return;
        prefilled.current = true;
        if (mine.level) setLevel(mine.level);
        if (mine.variants) setSizes(mine.variants);
        if (mine.localizationSettings) setLocales(mine.localizationSettings);
        if (mine.visionChecks !== undefined) setScreenReview(mine.visionChecks);
    }, [mine]);
    // Hidden when the project's testing agents leave it off (no UX agent).
    const agentSwitches = useFetch<ProjectAgents>(`/projects/${projectId}/testing-agents`);
    const screenReviewOff = agentSwitches.data?.applies === true && agentSwitches.data.switches?.visionChecks === "off";
    // A Test Case Generation project (founder 2026-11-19): the exploration builds the tree and writes test cases, and nothing is run.
    const caseAgent = agentId ? agentId === "test-generation" : projectAgentView(existing.data, agentSwitches.data).caseAgent;
    // Where the person comes from and goes back to: the agent's own page for a run of one agent.
    const home = agentId ? routes.projectAgent(projectId, agentId) : routes.project(projectId);
    const chosenLevel = level ?? projectLevel(existing.data);
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<unknown>(null);
    // Runners mode: the exploration runs on the person's own runner, so it starts only once that runner can take it.
    const ready = useReadiness({ can: ["web", "explore"] });
    const runnersOnly = ready.mode === "runners";
    const blocked = runnersOnly ? ready.loading || !ready.ready : config?.runsHere === false;

    useEffect(() => {
        if (existing.data?.application?.url && !url) setUrl(existing.data.application.url);
    }, [existing.data]); // eslint-disable-line react-hooks/exhaustive-deps

    // Without a usable AI key of the person's: a rule-based agent runs as it is; an unnamed exploration explores only the API (said in the callout).
    const myAi = useMyAi().data;
    const aiReady = aiReadyOf(myAi);
    const aiMissing = aiReady === false;
    // The UX agent's saved screen review (its Settings tab) still needs the key: the run would ask for it.
    const keyless = keylessRun(agentId, caseAgent, mine?.visionChecks);
    // The AI screen review is the level's: offered only where the level turns it on, as a way to keep screenshots from the AI provider.
    // The UX agent's run offers it at every level: the screen review is that agent's own choice.
    const offerReview = !screenReviewOff && (LEVEL_SETTINGS[chosenLevel].visionByDefault || agentId === "ux") && aiReady === true;
    const agents = inputs.data?.applies && inputs.data.agents ? inputs.data.agents : null;
    // A Test Case Generation project may work from its active requirements alone, with no address (SPEC R16).
    const activeRequirements = useFetch<{ requirements: unknown[] }>(caseAgent ? `/projects/${projectId}/requirements?status=active` : null);
    const fromRequirements = caseAgent && !url.trim() && (activeRequirements.data?.requirements.length ?? 0) > 0;

    function submit(e: React.FormEvent) {
        e.preventDefault();
        void begin();
    }

    /** Explore, then stop at a plan: nothing is created or run until the person has looked (see the plan on the project page). */
    async function begin() {
        setError(null);
        if (runnersOnly && blocked) return;
        if (settingsPending) return;
        // The picker says why (two languages, the source among them).
        if (agentId === "localization" && localizationProblem(locales)) return;
        if (missing.length) return setAskOpen(true);
        if (caseAgent && !url.trim() && !fromRequirements) return setUrlError(NO_ADDRESS_OR_REQUIREMENTS);
        let address: string | undefined;
        if (!fromRequirements) {
            const n = normalizeUrl(url);
            if (!n.url) return setUrlError(n.error!);
            address = n.url;
        }
        setUrlError("");
        setBusy(true);
        try {
            const id = projectId;
            // The checks are the project's testing agents' (the server applies them, or its usual checks when none are saved), and the
            // sign-in, API access, OpenAPI document and requirements are the ones kept on the Requirements tab.
            await api(`/projects/${id}/test-generation`, {
                method: "POST",
                body: { url: address, plan: true, ...(agentId ? { agentId } : {}), ...(aiMissing && keyless === "api-only" ? { targets: ["api"] } : {}), scope: scope.trim() || undefined, level: chosenLevel, ...(fullExploration && !first ? { fullExploration: true } : {}), ...(screenReview !== null && offerReview ? { visionChecks: screenReview } : {}), ...(agentId === "performance" && loadCheck ? { loadChecks: true } : {}), ...(agentId === "responsive-ui" ? { variants: sizes } : {}), ...(agentId === "localization" ? { localizationChecks: true, localizationSettings: locales } : {}) },
            });
            go(home);
        } catch (err) {
            setError(err);
            setBusy(false);
        }
    }

    const urlField = (hint: string) => (
        <div className="field">
            <label htmlFor="url" className="lg">
                Application URL
            </label>
            <p className="hint" id="url-hint">
                {hint}
            </p>
            <div className="input-wrap">
                <Globe size={18} className="lead" aria-hidden />
                <input
                    id="url"
                    className="input input-lg"
                    type="text"
                    inputMode="url"
                    autoComplete="url"
                    placeholder="https://example.com"
                    value={url}
                    onChange={(e) => {
                        setUrl(e.target.value);
                        setUrlError("");
                    }}
                    aria-describedby="url-hint"
                    aria-invalid={!!urlError}
                />
            </div>
            {urlError && <div className="error-text">{urlError}</div>}
        </div>
    );
    const loadCheckBox = agentId === "performance" && (
        <label className="check">
            <input type="checkbox" data-testid="load-check" checked={loadCheck} onChange={(e) => setLoadCheck(e.target.checked)} />
            <span>
                <span className="title">Include a load check</span>
                <span className="hint">Up to ten users at once on up to three safe API calls. Never run on a production environment.</span>
            </span>
        </label>
    );
    const agentSettingsNote = agentId && (
        <p className="t-meta" data-testid="agent-settings-note">
            This run starts from the agent’s <a href={routes.projectAgent(projectId, agentId, "settings")}>Settings</a>, its AI model too. What you change here is for this run only.
        </p>
    );
    // A check agent that opens pages (all but the API agent) reaches the pages behind a sign-in only with the project's test account (sheet 35.8).
    const signInNote = checkAgent && agentId !== "api" && inputs.data && (
        inputs.data.signIn.username ? (
            <p className="t-meta" data-testid="signin-note">
                Signs in as {inputs.data.signIn.username}, so the pages behind the sign-in are explored too. Change it in <a href={routes.projectSettings(projectId, "signin")}>Settings → Sign-in</a>.
            </p>
        ) : (
            <Callout tone="info" title="Pages behind a sign-in are left out" actions={<LinkButton size="sm" href={routes.projectSettings(projectId, "signin")}>Add a test account</LinkButton>}>
                <span data-testid="signin-note">No test account is saved for this project, so this run explores{agentId === "responsive-ui" ? " and pictures" : ""} only the pages a visitor can open. To include the signed-in pages, add the account’s sign-in in Settings → Sign-in before you start.</span>
            </Callout>
        )
    );
    // What may stop or change the run, said only when it applies: no AI key, runs that do not start here, a refusal.
    const blockers = (
        <>
            {aiMissing && keyless !== "as-is" && (
                <Callout tone="warning" title="You have no usable AI key" actions={<LinkButton size="sm" href={routes.aiKeys}>Open AI keys</LinkButton>}>
                    {aiProblemOf(myAi)} {caseAgent ? "Writing test cases needs it." : keyless === "api-only" ? "Exploring the web application needs it, so only the application’s API is explored here. API tests are created without the AI." : "This agent needs it."}
                </Callout>
            )}
            {runnersOnly ? (
                <ExploreOnRunnerNote ready={ready} />
            ) : config?.runsHere === false && (
                <Callout tone="warning" title="Exploring does not run here">
                    <span data-testid="exploring-off">{EXPLORING_OFF_HERE} Explore where tests run, or once tests are switched on here.</span>
                </Callout>
            )}
            {agentId && mineRead.error && !mineRead.data && (
                <Callout tone="danger" title="The agent’s settings could not be read" actions={<Button size="sm" onClick={() => void mineRead.reload()}>Try again</Button>}>
                    {describeApiError(mineRead.error)} Start waits for them, so the run does not go ahead with the default settings instead of the saved ones.
                </Callout>
            )}
            {error !== null && <ExploreStartError error={error} />}
        </>
    );

    if (checkAgent)
        return (
            <div style={{ maxWidth: 720 }}>
                <PageHeader
                    title={title}
                    subtitle={<span data-testid="agent-run-does">{catalogue?.summary ?? ""}</span>}
                    actions={
                        <LinkButton href={home} variant="ghost">
                            Cancel
                        </LinkButton>
                    }
                />
                <form className="card card-pad stack" onSubmit={submit} noValidate data-testid="agent-run-form">
                    {urlField("The address of the website this agent checks.")}
                    {signInNote}
                    {agentId === "responsive-ui" && <SizePicker value={sizes} onChange={setSizes} />}
                    {agentId === "localization" && <LocalePicker value={locales} onChange={setLocales} />}
                    {offerReview && <ScreenReviewChoice level={chosenLevel} canReadImages value={screenReview} onChange={setScreenReview} />}
                    {loadCheckBox}
                    {agentSettingsNote}
                    {blockers}
                    <div className="row">
                        <Button type="submit" variant="primary" size="lg" icon={Play} loading={busy} disabled={blocked || settingsPending}>
                            {busy ? "Starting…" : "Start"}
                        </Button>
                    </div>
                    {askOpen && <MissingInputsDialog projectId={projectId} missing={missing} onClose={() => setAskOpen(false)} />}
                </form>
            </div>
        );

    const form = (
        <form className="stack" onSubmit={submit} noValidate>
            <div className="card card-pad stack">
                {urlField(caseAgent ? `Enter the address of the website, or leave it empty to write the test cases from the project’s requirements. ${CASE_AGENT_HINT}` : "Enter the address of the website you want to test. We’ll explore it and show you a plan. Nothing is created until you say so.")}
                <div className="field">
                    <FieldHelp htmlFor="scope" label="Focus (optional)" help={`Told to the AI when it ${caseAgent ? "writes the test cases" : "plans which tests to write"}. The whole application is still explored.`} />
                    <input id="scope" className="input" value={scope} onChange={(e) => setScope(e.target.value)} placeholder="Everything — or e.g. “search and checkout only”" />
                </div>
                <LevelChoice value={chosenLevel} onChange={setLevel} caseAgent={caseAgent} />
                {agentId === "responsive-ui" && <SizePicker value={sizes} onChange={setSizes} />}
                {offerReview && <ScreenReviewChoice level={chosenLevel} canReadImages value={screenReview} onChange={setScreenReview} />}
                {loadCheckBox}
                {agentSettingsNote}
                {!first && (
                    <label className="check">
                        <input type="checkbox" data-testid="full-exploration" checked={fullExploration} onChange={(e) => setFullExploration(e.target.checked)} />
                        <span>
                            <span className="title">Explore every page again</span>
                            <span className="hint">Pages unchanged since the last exploration are normally reused. This sends every page to the AI again.</span>
                        </span>
                    </label>
                )}

                {blockers}

                <div className="row">
                    <Button type="submit" variant="primary" size="lg" icon={Sparkles} loading={busy} disabled={blocked || settingsPending}>
                        {busy ? "Starting…" : title}
                    </Button>
                    {agents && (
                        <span className="hint" data-testid="explore-agents">
                            {agentId ? `The ${CASE_AGENT_NAME} writes this project’s test cases.` : caseAgent ? caseAgentSentence(agents.names) : agents.source === "chosen" ? `Checked by this project’s testing agents: ${agents.names.join(", ")}.` : "No testing agents saved for this project yet, so every kind of test is planned."}
                        </span>
                    )}
                </div>
                <p className="t-meta" data-testid="ai-note">
                    {caseAgent ? "Exploring uses your AI key: it reads each page and writes the test cases in plain English." : "Exploring a web application uses your AI key: it decides what to test, writes the tests and corrects a test that fails along the way. Tests for an API alone are created without it."}
                </p>
            </div>
            <p className="t-meta" data-testid="inputs-note">
                <ListChecks size={14} aria-hidden style={{ verticalAlign: "-2px", marginRight: 6 }} />
                {caseAgent ? (
                    <>
                        The sign-in the agent uses is kept in <a href={routes.projectSettings(projectId, "signin")}>Settings → Sign-in</a>; the requirements on the project’s <a href={routes.requirements(projectId)}>Requirements</a> tab.
                    </>
                ) : (
                    <>
                        The sign-in and API access the agents use are kept in <a href={routes.projectSettings(projectId, "signin")}>Settings → Sign-in</a>; the OpenAPI document and the requirements on the project’s <a href={routes.requirements(projectId)}>Requirements</a> tab. Which agents test it is set in <a href={routes.projectSettings(projectId)}>Settings → General</a>.
                    </>
                )}
            </p>
            {askOpen && <MissingInputsDialog projectId={projectId} missing={missing} onClose={() => setAskOpen(false)} />}
        </form>
    );

    return (
        <div style={{ maxWidth: 720 }}>
            <PageHeader
                title={title}
                subtitle={first ? "Explore this application for the first time. You see a plan before anything is created." : caseAgent ? "Explore this application again. What it finds is added to the same tree, with its test cases." : "Explore this application again. Existing tests are kept."}
                actions={
                    <LinkButton href={home} variant="ghost">
                        Cancel
                    </LinkButton>
                }
            />
            {form}
        </div>
    );
}

/** What an exploration of a Test Case Generation project does (SPEC P4.3): no checks, nothing run. */
const CASE_AGENT_HINT = "We’ll explore the application, add to its tree and write test cases. Nothing is run.";
const CASE_AGENT_NAME = "Test Case Generation Agent";
/** SPEC R16.2, as the server says it (case-agent.ts NO_ADDRESS_OR_REQUIREMENTS). */
const NO_ADDRESS_OR_REQUIREMENTS = "Add the application's address or a requirements document first.";

/** Who writes the test cases; other agents chosen with it run on their own from the Workspace (each run is one agent). */
function caseAgentSentence(names: string[]): string {
    const others = names.filter((n) => n !== CASE_AGENT_NAME);
    const base = `The ${CASE_AGENT_NAME} writes this project’s test cases.`;
    if (!others.length) return base;
    const list = others.length > 1 ? `${others.slice(0, -1).join(", ")} and ${others.at(-1)}` : others[0];
    return `${base} The ${list} ${others.length > 1 ? "each run on their own" : "runs on its own"}, from the Workspace.`;
}
