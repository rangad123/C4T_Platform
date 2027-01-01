/**
 * Round 10 (web-settings): the settings screens say what they could not read instead of hiding it, a schedule's next run is said in the
 * server time the page names, and changing a shared integration can clear an optional field (no browser: screens are rendered to HTML
 * with their reads answered by a stand-in for useFetch).
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { createElement, type FunctionComponent } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { fileURLToPath } from "node:url";

// A browser in New York: the server's zone must win over the browser's.
process.env.TZ = "America/New_York";

const answers = new Map<string, { data?: unknown; error?: Error }>();
vi.mock("../../web/src/lib/hooks.js", async (orig) => ({
    ...(await orig<typeof import("../../web/src/lib/hooks.js")>()),
    useFetch: (path: string | null) => {
        const hit = path === null ? undefined : [...answers].find(([p]) => path.startsWith(p))?.[1];
        return { data: hit?.data, error: hit?.error, loading: false, reload: async () => undefined };
    },
}));
(globalThis as { location?: unknown }).location ??= { hash: "" };

const load = (path: string) => import(/* @vite-ignore */ fileURLToPath(new URL(`../../web/src/${path}.tsx`, import.meta.url))) as Promise<Record<string, (...a: never[]) => unknown>>;
const { whenText } = (await import(/* @vite-ignore */ fileURLToPath(new URL("../../web/src/features/schedules/schedules.ts", import.meta.url)))) as { whenText: (iso: string | null, now?: number, timeZone?: string) => string };
const { connectionBody } = (await load("features/integrations/IntegrationsPage")) as unknown as { connectionBody: (fields: unknown[], values: Record<string, string>, current?: { config: Record<string, unknown> }) => Record<string, unknown> | string };
const { AgentInputs } = await load("features/requirements/AgentInputs");
const { ProjectSignInPanel } = await load("features/identity/ProjectSignIn");
const { AgentDefaults } = await load("features/agent-workspace/AgentSettings");
const { refusalShown } = (await load("features/agent-workspace/agents/localization")) as unknown as { refusalShown: (r: { text: string; box: string } | null, extra: string) => string };

const down = () => ({ error: new Error("The server could not answer (502). Try again in a moment.") });
const render = (c: unknown, props: Record<string, unknown> = {}) => renderToStaticMarkup(createElement(c as FunctionComponent<Record<string, unknown>>, props));

afterEach(() => answers.clear());

describe("a schedule's next run (features/schedules/schedules.ts whenText)", () => {
    // 02:00 in India on 25 December is 20:30 UTC on the 24th; it is 19:00 UTC on the 24th now (00:30 on the 25th in India).
    const next = "2026-12-24T20:30:00Z";
    const now = Date.parse("2026-12-24T19:00:00Z");

    it("is said in the server's time zone, the one the page names", () => {
        const text = whenText(next, now, "Asia/Kolkata");
        expect(text).toMatch(/^Today at /);
        expect(text).toMatch(/02:00/);
    });

    it("counts the day in that zone too", () => {
        // In UTC the next run is still today, at 20:30.
        const text = whenText(next, now, "UTC");
        expect(text).toMatch(/^Today at /);
        expect(text).toMatch(/08:30|20:30/);
        // In Tokyo it is already the 25th now (04:00) and the run is at 05:30 the same day.
        expect(whenText(next, now, "Asia/Tokyo")).toMatch(/^Today at 05:30/);
    });
});

describe("changing a shared integration (features/integrations/IntegrationsPage.tsx connectionBody)", () => {
    const fields = [
        { key: "owner", label: "Owner" },
        { key: "repo", label: "Repository" },
        { key: "token", label: "Access token", secret: true },
        { key: "apiUrl", label: "GitHub Enterprise API address", optional: true },
    ];
    const current = { config: { owner: "acme", repo: "shop", apiUrl: "https://ghe.example.com/api/v3" } };

    it("sends an emptied optional field empty, so the server clears it", () => {
        expect(connectionBody(fields, { owner: "acme", repo: "shop", token: "new-token", apiUrl: "" }, current)).toEqual({ owner: "acme", repo: "shop", token: "new-token", apiUrl: "" });
    });

    it("keeps a secret left empty out, and refuses an emptied required field", () => {
        expect(connectionBody(fields, { owner: "acme", repo: "shop", token: "", apiUrl: "https://ghe.example.com/api/v3" }, current)).toEqual({ owner: "acme", repo: "shop", apiUrl: "https://ghe.example.com/api/v3" });
        expect(connectionBody(fields, { owner: "", repo: "shop", token: "", apiUrl: "" }, current)).toBe("Owner is needed.");
    });

    it("sends nothing for an empty optional field of a new connection", () => {
        expect(connectionBody(fields, { owner: "acme", repo: "shop", token: "t", apiUrl: "" })).toEqual({ owner: "acme", repo: "shop", token: "t" });
    });
});

describe("a failed read of what the agents need (features/requirements/AgentInputs.tsx, identity/ProjectSignIn.tsx)", () => {
    it("is said on the Requirements tab, not shown as a project the agents do not test", () => {
        answers.set("/projects/p1/agent-inputs", down());
        const html = render(AgentInputs, { projectId: "p1" });
        expect(html).toContain("What the agents need could not be read");
        expect(html).toContain("Try again");
    });

    it("is said on Settings, Sign-in instead of leaving the API access out", () => {
        answers.set("/projects/p1/sign-in", { data: { username: "qa@example.com", hasPassword: true, hasTotp: false, site: "https://shop.example.com" } });
        answers.set("/projects/p1/agent-inputs", down());
        const html = render(ProjectSignInPanel, { projectId: "p1" });
        expect(html).toContain("Main account");
        expect(html).toContain("The API access could not be read");
    });
});

describe("an agent's AI model when the person's models are not read (features/agent-workspace/AgentSettings.tsx)", () => {
    it("says the read failed and does not call the saved model 'not one of your AI keys'", () => {
        answers.set("/projects/p1/workspace/ux/settings", { data: { keys: ["model"], settings: { model: { provider: "anthropic", model: "claude-sonnet-5-5" } } } });
        answers.set("/projects/p1/ai-model", down());
        answers.set("/projects/p1", { data: { id: "p1", name: "Shop", archived_at: null } });
        const html = render(AgentDefaults, { projectId: "p1", agentId: "ux" });
        expect(html).toContain("Your AI models could not be read");
        expect(html).not.toContain("not one of your AI keys");
        expect(html).not.toContain("each person’s default AI key");
        expect(html).toContain("claude-sonnet-5-5");
    });
});

describe("a refused 'Another language' (features/agent-workspace/agents/localization.tsx refusalShown)", () => {
    const refused = { text: "That language is already chosen.", box: "de-DE" };

    it("is said while the box still holds the refused tag", () => {
        expect(refusalShown(refused, "de-DE")).toBe("That language is already chosen.");
        expect(refusalShown(refused, " de-DE ")).toBe("That language is already chosen.");
    });

    it("goes away when the box is cleared or changed", () => {
        expect(refusalShown(refused, "")).toBe("");
        expect(refusalShown(refused, "fr-FR")).toBe("");
        expect(refusalShown(null, "de-DE")).toBe("");
    });
});
