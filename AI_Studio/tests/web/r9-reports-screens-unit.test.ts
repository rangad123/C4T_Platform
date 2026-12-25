/**
 * Round 9 (reports): a read that failed is said as such on the screens people act from (where a run goes, which screens a project has,
 * its settings and who may change them), never shown as "none", "no permission" or the wrong place; and the Projects list does not call
 * an Agent Workspace project "Plan ready". No browser: the screens are rendered to HTML with their reads answered by a stand-in for
 * useFetch (round 6's pattern).
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { createElement, type FunctionComponent } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { fileURLToPath } from "node:url";

/** The answer each read gets, by path prefix (the first match in insertion order): data, or a failure. */
const answers = new Map<string, { data?: unknown; error?: Error }>();
vi.mock("../../web/src/lib/hooks.js", async (orig) => ({
    ...(await orig<typeof import("../../web/src/lib/hooks.js")>()),
    useFetch: (path: string | null) => {
        const hit = path === null ? undefined : [...answers].find(([p]) => path.startsWith(p))?.[1];
        return { data: hit?.data, error: hit?.error, loading: false, reload: async () => undefined };
    },
}));
vi.mock("../../web/src/features/security/security.js", async (orig) => ({
    // Untyped: naming its type here would pull the web module into the server's tsc, which cannot check it.
    ...(await orig<Record<string, unknown>>()),
    useSecurityStatus: () => ({ enabled: true }),
    useTestingType: () => ({ type: "security" }),
}));
(globalThis as { location?: unknown }).location ??= { hash: "" };

// The screens are .tsx: the server's tsc (which runs over tests/) cannot read JSX, so the path is a variable.
const load = (path: string) => import(/* @vite-ignore */ fileURLToPath(new URL(`../../web/src/${path}.tsx`, import.meta.url))) as Promise<Record<string, any>>;
const { planReads } = await load("features/runs/RunMenu");
const { RunsPage } = await load("features/runs/RunsPage");
const { rowStatus } = await load("pages/Home");
const { ReportsPage } = await load("features/security/Reports");
const { TriageSettings } = await load("features/triage/TriageSettings");
const { AgentDefaults } = await load("features/agent-workspace/AgentSettings");
const { ProjectAiModelSetting } = await load("features/workspace/ProjectAiModel");
const { ProjectAccessEditor } = await load("features/auth/ProjectAccess");

const down = () => ({ error: new Error("The server could not answer (502). Try again in a moment.") });
const render = (c: FunctionComponent<Record<string, unknown>>, props: Record<string, unknown> = {}) => renderToStaticMarkup(createElement(c, props));
const read = (r: { data?: unknown; error?: Error }) => ({ ...r, loading: false, reload: async () => undefined });

afterEach(() => answers.clear());

describe("the Run panel's side reads (features/runs/RunMenu.tsx)", () => {
    it("waits for the environments, and a failed read is listed instead of starting at the project address", () => {
        const none = read({ data: { hooks: [] } });
        const runner = read({ data: { runOn: "platform" } });
        // A failed environments read: Start waits and the panel says so (it used to start the run at the project address).
        const failed = planReads("project", read(down()), runner, none);
        expect(failed.waiting).toBe(true);
        expect(failed.unread).toHaveLength(1);
        // Not read yet: Start waits too (the first render after opening had no answer and no loading flag yet).
        expect(planReads("project", read({}), runner, none).waiting).toBe(true);
        // A failed runner or reset read leaves the sentence with the wrong place or without the reset: said, Start waits.
        expect(planReads("project", read({ data: { environments: [] } }), read(down()), none)).toMatchObject({ waiting: true, unread: [expect.anything()] });
        // Everything read: nothing to wait for.
        expect(planReads("project", read({ data: { environments: [] } }), runner, none)).toEqual({ waiting: false, unread: [] });
        // A "fixed" run keeps the place of the run it repeats: the environments do not matter.
        expect(planReads("fixed", read(down()), runner, none)).toEqual({ waiting: false, unread: [] });
    });
});

describe("the Runs place (features/runs/RunsPage.tsx)", () => {
    it("says the agents could not be read instead of showing an Agent Workspace project the classic hub", () => {
        answers.set("/projects/p1/testing-agents", down());
        answers.set("/projects/p1", { data: { id: "p1", name: "Shop", testingModes: ["agent"], platforms: ["web"] } });
        const html = render(RunsPage, { id: "p1" });
        expect(html).toContain("Try again");
        expect(html).not.toContain("Compliance");
        expect(html).not.toContain("Releases");
    });
});

describe("a project row on the Projects page (pages/Home.tsx rowStatus)", () => {
    const row = { id: "p1", name: "Shop", created_at: "2026-12-01T00:00:00Z", test_count: 0, validated_count: 0, url: "https://shop.example", testingModes: ["agent"], platforms: ["web"] };
    it("an Agent Workspace project whose agent run finished says how the run went, never Plan ready", () => {
        const st = rowStatus({ ...row, last_job_status: "COMPLETED", last_job_mode: "agent" }, undefined);
        expect(st).toEqual({ job: { status: "COMPLETED", error: null, mode: "agent" } });
        expect(rowStatus({ ...row, last_job_status: "PARTIALLY_COMPLETED", last_job_mode: "agent" }, undefined)).not.toHaveProperty("word", "Plan ready");
    });
    it("an exploration that stopped at a plan still reads Plan ready", () => {
        expect(rowStatus({ ...row, last_job_status: "COMPLETED", last_job_mode: "generate" }, undefined)).toMatchObject({ word: "Plan ready" });
        expect(rowStatus({ ...row, last_job_status: null }, undefined)).toMatchObject({ word: "Not explored yet" });
    });
});

describe("settings screens whose reads failed", () => {
    it("Security Reports says the findings could not be read, not 'No reports yet'", () => {
        answers.set("/v1/security/projects/p1/assessments", { data: { assessments: [] } });
        answers.set("/v1/security/projects/p1/applications", { data: { applications: [] } });
        answers.set("/v1/security/projects/p1/findings", down());
        answers.set("/projects/p1", { data: { id: "p1", name: "Shop" } });
        const html = render(ReportsPage, { id: "p1" });
        expect(html).not.toContain("No reports yet");
        expect(html).toContain("Try again");
    });

    it("Bug Triage settings say the project could not be read instead of loading for good", () => {
        answers.set("/projects/p1", down());
        const html = render(TriageSettings, { id: "p1" });
        expect(html).toContain("Try again");
        expect(html).not.toContain('class="skel"');
    });

    it("an agent's Settings tab does not show the defaults as saved, or a missing permission, when the project could not be read", () => {
        answers.set("/projects/p1/workspace/accessibility/settings", { data: { keys: ["level"], settings: { level: "quick" } } });
        answers.set("/projects/p1", down());
        const html = render(AgentDefaults, { projectId: "p1", agentId: "accessibility" });
        expect(html).not.toContain("needs “Change project settings”");
        expect(html).toContain("Could not load this project");
    });

    it("the project's AI model does not say a permission is missing when the project could not be read", () => {
        answers.set("/projects/p1/ai-model", { data: { selected: null, selectedYours: true, choices: [] } });
        answers.set("/projects/p1", down());
        const html = render(ProjectAiModelSetting, { id: "p1" });
        expect(html).not.toContain("needs “Change project settings”");
        expect(html).toContain("Could not load this project");
    });

    it("the access editor says the projects could not be read, not 'No projects yet', and does not save meanwhile", () => {
        // "Only these projects", none chosen: a Save with the list unread would cut them off from every project.
        const person = { id: "u1-0000000", email: "asha@example.com", name: "Asha", role: "editor", access: { mode: "only", projects: [] } };
        const html = render(ProjectAccessEditor, { person, projects: null, projectsProblem: "The server could not answer (502).", onRetryProjects: () => undefined, onSaved: () => undefined });
        expect(html).not.toContain("No projects yet");
        expect(html).toContain("Could not load the projects");
        expect(html).toMatch(/<button[^>]*aria-disabled="true"[^>]*>Save access/);
    });
});
