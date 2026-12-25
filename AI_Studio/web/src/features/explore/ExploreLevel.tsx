import { useEffect, useState } from "react";
import { api, projectKind, projectShape, type ProjectDetail } from "../../api";
import { Button, Callout } from "../../components/ui";
import { describeApiError } from "../../lib/labels";
import { useFetch } from "../../lib/hooks";
import type { ProjectAgents } from "../testing-agents/testing-agents";
import { hasWorkspace } from "../agent-workspace/workspace";
import { useHere } from "../auth/project-access";
import { LEVEL_SETTINGS, LEVELS, isLevel, type ExploreLevel } from "../../../../src/engine/levels";

const NAME: Record<ExploreLevel, string> = { thorough: "Thorough", deep: "Deep", everything: "Everything" };

/**
 * One plain line per level, from the engine's own table (engine/levels.ts). `caseAgent`: a Test Case Generation project, which writes test
 * cases. `ruleBased`: an agent whose checks are rules (testing-agents/rule-based.ts): the AI writes it no test and reviews no screen.
 */
export function levelLine(level: ExploreLevel, caseAgent = false, ruleBased = false): string {
    const s = LEVEL_SETTINGS[level];
    // How many key pages differs by agent (Localization and Responsive UI take at most 20), so no number is promised.
    if (ruleBased) return `Up to ${s.maxPages} pages, ${s.maxDepth} clicks deep; its checks run on the key pages among them.${level === "thorough" ? " The default." : " More pages, and it takes longer."}`;
    const base = caseAgent
        ? `Up to ${s.maxPages} pages in the tree, ${s.maxDepth} clicks deep, about ${s.maxScenarios} test cases from the AI.`
        : `Up to ${s.maxPages} pages, ${s.maxDepth} clicks deep, about ${s.maxScenarios} tests from the AI.`;
    // A Test Case Generation project has no screen review (P4.1; its exploration turns it off).
    return level === "thorough"
        ? `${base} The default.`
        : `${base} Uses more AI and takes longer.${s.visionByDefault && !caseAgent ? " Includes the AI screen review when your model can read images: screenshots of key pages go to your AI provider." : ""}`;
}

/** The level a project's saved settings hold (thorough when none is saved). */
export function projectLevel(project: ProjectDetail | null | undefined): ExploreLevel {
    const l = project?.application?.config?.level;
    return isLevel(l) ? l : "thorough";
}

/** "How much to explore": Thorough, Deep or Everything, each with its line. */
export function LevelChoice({ value, onChange, name = "explore-level", caseAgent = false, ruleBased = false, disabled }: { value: ExploreLevel; onChange: (l: ExploreLevel) => void; name?: string; caseAgent?: boolean; ruleBased?: boolean; disabled?: boolean }) {
    return (
        <fieldset className="stack-sm" data-testid="explore-level" disabled={disabled} style={{ border: 0, margin: 0, padding: 0, minWidth: 0 }}>
            <legend className="t-section">How much to explore</legend>
            {LEVELS.map((l) => (
                <label className="check" key={l}>
                    <input type="radio" name={name} value={l} checked={value === l} onChange={() => onChange(l)} />
                    <span>
                        <span className="title">{NAME[l]}</span>
                        <span className="hint">{levelLine(l, caseAgent, ruleBased)}</span>
                    </span>
                </label>
            ))}
        </fieldset>
    );
}

/**
 * "AI screen review" for one exploration, shown at a level that includes it (Deep, Everything) and on the UX agent's form, with a model that can read images.
 * `value` is null until the person changes it, and only then is visionChecks sent, so an untouched box leaves it to the level.
 */
export function ScreenReviewChoice({ level, canReadImages, value, onChange }: { level: ExploreLevel; canReadImages: boolean; value: boolean | null; onChange: (v: boolean) => void }) {
    const checked = value ?? (LEVEL_SETTINGS[level].visionByDefault && canReadImages);
    return (
        <label className="check">
            <input type="checkbox" data-testid="screen-review" checked={checked} onChange={(e) => onChange(e.target.checked)} />
            <span>
                <span className="title">AI screen review (screenshots go to your AI provider)</span>
                <span className="hint" data-testid="screen-review-hint">
                    A model that can read images looks at key pages for overlapping or cut-off elements and broken pictures.{" "}
                    {checked ? "It is on for this run; untick it to keep the screenshots from your AI provider." : "It is off for this run; tick it to send screenshots of key pages to your AI provider for review."}
                </span>
            </span>
        </label>
    );
}

/**
 * Project Settings → General: the level later explorations and schedules start from. Not shown for a project that tests only a phone
 * app (phone explorations have their own "How thorough" under Settings → Mobile app, and this level is not read there), nor for a
 * code project, which never explores, nor for a project with the Agent Workspace, whose agents each have their own. A project tested by both
 * the AI agent and code keeps it.
 */
export function ExploreLevelSetting({ id }: { id: string }) {
    const project = useFetch<ProjectDetail>(`/projects/${id}`);
    // A Test Case Generation project's levels count test cases (the server's rule, FX14).
    const agents = useFetch<ProjectAgents>(`/projects/${id}/testing-agents`);
    const may = useHere(id, project).may;
    const saved = projectLevel(project.data);
    const [level, setLevel] = useState<ExploreLevel>(saved);
    const [busy, setBusy] = useState(false);
    const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
    useEffect(() => setLevel(saved), [saved]);
    if (!project.data) return null;
    if (!projectShape(project.data).platforms.includes("web") || projectKind(project.data) === "code") return null;
    // A project with the Agent Workspace: each agent has its own level, on its Settings tab (agent-workspace/AgentSettings.tsx).
    if (agents.loading || hasWorkspace(projectShape(project.data).testingModes, agents.data)) return null;
    const canEdit = may("ai_studio.project.settings") && !project.data.archived_at;
    async function save() {
        setBusy(true);
        setMsg(null);
        try {
            await api(`/projects/${id}/explore-level`, { method: "PUT", body: { level } });
            setMsg({ ok: true, text: `Later explorations and schedules explore at ${NAME[level]}.` });
            project.reload();
        } catch (e) {
            setMsg({ ok: false, text: describeApiError(e) });
        } finally {
            setBusy(false);
        }
    }
    return (
        <div className="card card-pad stack-sm" data-testid="explore-level-setting">
            <LevelChoice value={level} onChange={(l) => (setLevel(l), setMsg(null))} name="project-explore-level" caseAgent={agents.data?.caseAgent === true} disabled={!canEdit} />
            {!project.data.application && <p className="t-meta">Saved once the application has been explored for the first time.</p>}
            {msg && <Callout tone={msg.ok ? "success" : "danger"}>{msg.text}</Callout>}
            {canEdit ? (
                <div>
                    <Button variant="primary" loading={busy} disabled={!project.data.application || level === saved} onClick={() => void save()}>
                        Save
                    </Button>
                </div>
            ) : (
                <p className="t-meta">{project.data.archived_at ? "This project is archived, so its settings are read-only." : "Only people who may change this project’s settings can change this."}</p>
            )}
        </div>
    );
}
