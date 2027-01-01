/**
 * Round 10 (web-workspace): the Agent Workspace and the project screens. A poll that another read turns on goes on; a person who may
 * not start or stop a run is told so instead of offered a press the server refuses; a failed read is said, never shown as "nothing"
 * or as the wrong page. No browser: the screens are rendered to HTML with their reads answered by a stand-in for useFetch.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { createElement, type FunctionComponent, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { fileURLToPath } from "node:url";
import { startPolling } from "../../web/src/lib/hooks.js";

/** The answer each read gets, by path prefix (the first match in insertion order): data, or a failure. */
const answers = new Map<string, { data?: unknown; error?: Error }>();
vi.mock("../../web/src/lib/hooks.js", async (orig) => ({
    ...(await orig<typeof import("../../web/src/lib/hooks.js")>()),
    useFetch: (path: string | null) => {
        const hit = path === null ? undefined : [...answers].find(([p]) => path.startsWith(p))?.[1];
        return { data: hit?.data, error: hit?.error, loading: false, reload: async () => undefined };
    },
}));
// useRoute reads the address bar.
(globalThis as { location?: unknown }).location ??= { hash: "" };

// The screens are .tsx: the server's tsc (which runs over tests/) cannot read JSX, so the path is a variable.
const load = (path: string) => import(/* @vite-ignore */ fileURLToPath(new URL(`../../web/src/${path}.tsx`, import.meta.url))) as Promise<Record<string, FunctionComponent<Record<string, unknown>>>>;
const { ProjectAccessProvider } = await load("features/auth/project-access");
const { RunAgentLink } = await load("features/agent-workspace/Preflight");
const { OwnChecks } = await load("features/agent-workspace/AgentPage");
const { RunFailed } = await load("features/agent-workspace/RunFailed");
const { StopRun } = await load("features/runs/StopDialog");
const { ProjectOverview } = await load("pages/ProjectOverview");
const { CandidateFindings } = await load("features/runs/CandidateFindings");
const { pagerLine } = (await load("pages/Home")) as unknown as { pagerLine: (page: number, pages: number, total: number) => string };

const down = () => ({ error: new Error("The server could not answer (502). Try again in a moment.") });
const render = (c: FunctionComponent<Record<string, unknown>>, props: Record<string, unknown> = {}) => renderToStaticMarkup(createElement(c, props));
/** Rendered inside a page that has read the project with these permissions (ProjectHub, the Workspace). */
const asPerson = (permissions: string[], node: ReactNode) => renderToStaticMarkup(createElement(ProjectAccessProvider, { projectId: "p1", project: { id: "p1", access: { permissions } }, children: node }));

afterEach(() => {
    answers.clear();
    vi.useRealTimers();
    vi.unstubAllGlobals();
});

describe("a poll another read turns on (web/src/lib/hooks.ts)", () => {
    // OutcomeFrame: the outcome answered before the runs read said a run is going, so its rule said "no more looks" and polling ended.
    it("goes on when its rule asks for looks again", async () => {
        vi.useFakeTimers();
        const listeners = { addEventListener: () => undefined, removeEventListener: () => undefined };
        vi.stubGlobal("window", { ...listeners, setTimeout: (f: () => void, ms: number) => setTimeout(f, ms) });
        vi.stubGlobal("document", { ...listeners, hidden: false, cookie: "" });
        let calls = 0;
        vi.stubGlobal("fetch", async () => (calls++, Response.json({ ok: true })));
        let active = false;
        const p = startPolling<{ ok: boolean }>("/outcome", () => () => (active ? 3000 : null), () => undefined, () => undefined);
        await p.run();
        expect(calls).toBe(1);
        active = true; // the runs read now says the run goes
        p.wake();
        await vi.advanceTimersByTimeAsync(3000);
        expect(calls).toBe(2);
        p.wake(); // a look is planned already: no second chain
        await vi.advanceTimersByTimeAsync(3000);
        expect(calls).toBe(3);
        p.stop();
    });
});

describe("a person who may not start a run (Agent Workspace)", () => {
    it("sees Run switched off with why, not a link to a start the server refuses", () => {
        const off = asPerson(["ai_studio.tests.run"], createElement(RunAgentLink, { projectId: "p1", href: "#/new?project=p1", children: "Run" }));
        expect(off).not.toContain("href=");
        expect(off).toMatch(/<button[^>]*disabled/);
        const on = asPerson(["ai_studio.tests.generate"], createElement(RunAgentLink, { projectId: "p1", href: "#/new?project=p1", children: "Run" }));
        expect(on).toContain('href="#/new?project=p1"');
    });
    it("is not shown the checks before a run, which the server refuses them on every visit", () => {
        expect(asPerson([], createElement(OwnChecks, { projectId: "p1", agentId: "security", onResult: () => undefined }))).toBe("");
        expect(asPerson(["ai_studio.tests.generate"], createElement(OwnChecks, { projectId: "p1", agentId: "security", onResult: () => undefined }))).toContain("Checks before the run");
    });
    it("sees Retry of a failed run switched off", () => {
        const job = { jobId: "j1", status: "FAILED", error: "The browser crashed", progress: {}, counters: {}, createdAt: "2026-12-25T00:00:00Z" };
        const html = asPerson([], createElement(RunFailed, { projectId: "p1", agentId: "security", job }));
        expect(html).toMatch(/<button[^>]*disabled[^>]*data-testid="retry-run"|<button[^>]*data-testid="retry-run"[^>]*disabled/);
    });
});

describe("Stop (features/runs/StopDialog.tsx)", () => {
    it("is offered only to a person who may run tests: the server refuses anyone else", () => {
        const job = { jobId: "j1", projectId: "p1", mode: "explore" };
        expect(asPerson([], createElement(StopRun, { job }))).toBe("");
        expect(asPerson(["ai_studio.tests.run"], createElement(StopRun, { job }))).toContain("<button");
    });
});

describe("failed reads", () => {
    it("an agent project whose agents could not be read is not shown the old Dashboard", () => {
        answers.set("/projects/p1/testing-agents", down());
        answers.set("/projects/p1/tests", { data: [] });
        answers.set("/projects/p1/schedules", { data: { schedules: [] } });
        answers.set("/projects/p1/storage", { data: { needsSecrets: [] } });
        answers.set("/projects/p1", { data: { id: "p1", name: "Shop", projectType: "testing", testingModes: ["agent"], platforms: ["web"], latestJob: { jobId: "j1", status: "COMPLETED", mode: "explore", progress: {}, createdAt: "2026-12-25T00:00:00Z" } } });
        const html = render(ProjectOverview, { id: "p1" });
        expect(html).toContain("Try again");
        expect(html).not.toContain("Explore again");
    });
    it("a findings list that could not be read offers Try again", () => {
        answers.set("/projects/p1/candidate-findings", down());
        const html = asPerson([], createElement(CandidateFindings, { projectId: "p1", agentId: "security", explores: false }));
        expect(html).toMatch(/<button[^>]*>(?:(?!<\/button>).)*Try again/);
    });
});

describe("the Projects pager (pages/Home.tsx)", () => {
    it("names no range past the last page", () => {
        expect(pagerLine(5, 2, 40)).toBe("40 projects on 2 pages");
        expect(pagerLine(2, 2, 40)).toBe("Page 2 of 2 · 21–40 of 40 projects");
    });
});
