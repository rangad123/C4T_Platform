/**
 * Round 8 (webui): buttons inside a form do not send it, and a read that failed is said as such, never shown as "none", "off" or
 * "all good" (no browser: the screens are rendered to HTML with their reads answered by a stand-in for useFetch).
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
// The security section's two gates (module on, project tested for security) are read in effects, which a static render does not run.
vi.mock("../../web/src/features/security/security.js", async (orig) => ({
    // Untyped: naming its type here would pull the web module into the server's tsc, which cannot check it.
    ...(await orig<Record<string, unknown>>()),
    useSecurityStatus: () => ({ enabled: true }),
    useTestingType: () => ({ type: "security" }),
}));
// useRoute reads the address bar.
(globalThis as { location?: unknown }).location ??= { hash: "" };

// The screens are .tsx: the web project's tsc checks them, the server's tsc (which runs over tests/) cannot read JSX, so the path is a variable.
const load = (path: string) => import(/* @vite-ignore */ fileURLToPath(new URL(`../../web/src/${path}.tsx`, import.meta.url))) as Promise<Record<string, FunctionComponent<Record<string, unknown>>>>;
const { Button, FilePicker } = await load("components/ui");
const { UsagePanel } = await load("features/usage/UsagePanel");
const { TestAccountsPanel } = await load("features/identity/TestAccountsPanel");
const { GithubCodeCard } = await load("features/integrations/GithubCodeCard");
const { FlakyPanel } = await load("features/schedules/FlakyPanel");
const { ApplicationDetail } = await load("features/security/Applications");

const down = () => ({ error: new Error("The server could not answer (502). Try again in a moment.") });
const render = (c: FunctionComponent<Record<string, unknown>>, props: Record<string, unknown> = {}) => renderToStaticMarkup(createElement(c, props));

afterEach(() => answers.clear());

describe("a Button inside a form (components/ui.tsx)", () => {
    it("does not send the form unless it says so: Choose .apk or Try again made the project at once", () => {
        expect(render(Button, { children: "Try again" })).toMatch(/<button[^>]*type="button"/);
        expect(render(FilePicker, { id: "f", accept: ".apk", file: null, onChange: () => undefined })).toMatch(/<button[^>]*type="button"/);
        expect(render(Button, { type: "submit", children: "Create project" })).toMatch(/<button[^>]*type="submit"/);
    });
});

describe("the AI usage breakdown (features/usage/UsagePanel.tsx)", () => {
    it("says it could not be read instead of 'No AI use recorded yet'", () => {
        const month = { from: "2026-12-01", to: "2026-12-31", groupBy: "day", currency: "USD", pricing: null, groups: [], series: [{ key: "2026-12-01", calls: 3, inputTokens: 10, outputTokens: 5, totalTokens: 15, cost: null }], totals: { calls: 3, inputTokens: 10, outputTokens: 5, totalTokens: 15, cost: null }, month: { month: "2026-12", usedTokens: 15, limitTokens: null, percent: null, level: "none", warnPercent: 80 } };
        answers.set("/usage?groupBy", down());
        answers.set("/usage/", down());
        answers.set("/usage", { data: month });
        answers.set("/projects", { data: [] });
        const html = render(UsagePanel);
        expect(html).toContain("Could not load where the AI use went");
        expect(html).not.toContain("No AI use recorded yet");
    });
});

describe("panels whose list could not be read", () => {
    it("Test accounts offers Try again, not a Close button that is not there", () => {
        answers.set("/projects/p1/roles", down());
        const html = render(TestAccountsPanel, { projectId: "p1" });
        expect(html).not.toContain("Close this panel");
        expect(html).toMatch(/<button[^>]*>(?:(?!<\/button>).)*Try again/);
    });

    it("Connect GitHub does not say 'Create a project first' when the projects could not be read", () => {
        answers.set("/projects", down());
        const html = render(GithubCodeCard, { canManage: true });
        expect(html).not.toContain("Create a project first");
        expect(html).toContain("could not be read");
    });

    it("Unreliable tests says when which of them are in quarantine could not be read", () => {
        answers.set("/projects/p1/flaky", { data: { tests: [{ id: "t1", title: "Checkout", flipRate: 0.6, runs: 10 }] } });
        answers.set("/projects/p1/quarantine", down());
        const html = render(FlakyPanel, { projectId: "p1", reloadKey: 0 });
        expect(html).toContain("in quarantine could not be read");
    });

    it("an application's assessments are not 'Not assessed yet' when they could not be read", () => {
        answers.set("/v1/security/applications/a1/authorizations", { data: { authorizations: [] } });
        answers.set("/v1/security/applications/a1/approvals", { data: { approvals: [] } });
        answers.set("/v1/security/applications/a1/", down());
        answers.set("/v1/security/applications/a1", { data: { application: { id: "a1", name: "Shop", targetUrl: "https://staging.example.com", scope: [], excludedPaths: [], maxRequestsPerSecond: 2, environment: "staging" }, authorization: { state: "current", message: "Authorized." } } });
        answers.set("/v1/security/projects/p1/assessments", down());
        answers.set("/projects/p1", { data: { id: "p1", name: "Shop" } });
        const html = render(ApplicationDetail, { id: "p1", appId: "a1" });
        expect(html).toContain("Shop");
        expect(html).not.toContain("Not assessed yet");
        expect(html).toContain("502");
    });
});
