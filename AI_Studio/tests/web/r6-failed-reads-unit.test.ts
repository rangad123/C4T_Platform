/**
 * Round 6 (webui): a read that failed is said as such, never shown as a value the person can then save (no browser: the screens are
 * rendered to HTML with their reads answered by a stand-in for useFetch / useJobEvents).
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { createElement, type FunctionComponent } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { fileURLToPath } from "node:url";

/** The answer each read gets, by path prefix: data, or a failure. */
const answers = new Map<string, { data?: unknown; error?: Error }>();
vi.mock("../../web/src/lib/hooks.js", async (orig) => ({
    ...(await orig<typeof import("../../web/src/lib/hooks.js")>()),
    useFetch: (path: string | null) => {
        const hit = path === null ? undefined : [...answers].find(([p]) => path.startsWith(p))?.[1];
        return { data: hit?.data, error: hit?.error, loading: false, reload: async () => undefined };
    },
}));
const events = { failed: false };
vi.mock("../../web/src/lib/stream.js", async (orig) => ({
    ...(await orig<typeof import("../../web/src/lib/stream.js")>()),
    useJobEvents: () => ({ data: [], loading: false, failed: events.failed, reload: async () => undefined }),
}));

// The screens are .tsx: the web project's tsc checks them, the server's tsc (which runs over tests/) cannot read JSX, so the path is a variable.
const screen = (path: string) => {
    const file = fileURLToPath(new URL(`../../web/src/features/${path}.tsx`, import.meta.url));
    return import(/* @vite-ignore */ file) as Promise<Record<string, FunctionComponent<Record<string, unknown>>>>;
};
const { LimitsForms } = await screen("usage/UsageForms");
const { SchedulePanel } = await screen("security/SchedulePanel");
const { ApprovalsPanel, AuthorizationForm } = await screen("security/Applications");
const { LeftAlone } = await screen("phone/PhoneProgress");

const down = () => ({ error: new Error("The server could not answer (502). Try again in a moment.") });
const app = { id: "a1", targetUrl: "https://staging.example.com", scope: [], excludedPaths: [], maxRequestsPerSecond: 2, environment: "staging" } as never;
/** The button whose text is `label`, as rendered. */
const button = (html: string, label: string) => html.match(new RegExp(`<button[^>]*>(?:(?!</button>).)*${label}(?:(?!</button>).)*</button>`))?.[0];

afterEach(() => {
    answers.clear();
    events.failed = false;
});

describe("platform limits whose read failed (features/usage/UsageForms.tsx)", () => {
    it("says so and cannot be saved: empty fields would remove the real limits", () => {
        answers.set("/usage/budgets", down());
        answers.set("/projects", { data: [] });
        const html = renderToStaticMarkup(createElement(LimitsForms, { onSaved: () => undefined }));
        expect(html).toContain("502");
        expect(html).not.toContain('id="usage-month-limit"');
        expect(button(html, "Save limits")).toMatch(/disabled/);
    });

    it("still offers the form once the limits are read", () => {
        answers.set("/usage/budgets", { data: { platform: { monthlyTokens: 1000, jobTokens: null, warnPercent: 80, monthlySource: "app", jobSource: "none" }, projects: [] } });
        answers.set("/projects", { data: [] });
        const html = renderToStaticMarkup(createElement(LimitsForms, { onSaved: () => undefined }));
        expect(html).toContain('id="usage-month-limit"');
        expect(button(html, "Save limits")).not.toMatch(/disabled/);
    });
});

describe("a security schedule whose read failed (features/security/SchedulePanel.tsx)", () => {
    it("is not shown as Off, and offers no Save that would switch it off", () => {
        answers.set("/", down());
        const html = renderToStaticMarkup(createElement(SchedulePanel, { app, canChange: true, authorized: true }));
        expect(html).toContain("502");
        expect(html).not.toContain("<b>Off</b>");
        expect(button(html, "Save schedule")).toBeUndefined();
    });
});

describe("recording an authorization (features/security/Applications.tsx)", () => {
    it("is held back while the statement for the chosen accounts could not be worded: the passive one is not what gets recorded", () => {
        answers.set("/v1/security/applications/a1/cross-account", { data: { designation: { accountA: "alice", accountB: "bob" } } });
        answers.set("/v1/security/applications/a1/authorization-statement", down());
        const html = renderToStaticMarkup(createElement(AuthorizationForm, { app, statement: "I confirm a passive assessment.", onCancel: () => undefined, onDone: () => undefined }));
        expect(html).not.toContain("I confirm a passive assessment.");
        expect(html).toContain("could not be worded");
        expect(button(html, "Record authorization")).toMatch(/disabled/);
    });

    it("shows the server's statement and lets it be recorded once it is worded", () => {
        answers.set("/v1/security/applications/a1/cross-account", { data: { designation: { accountA: "alice", accountB: "bob" } } });
        answers.set("/v1/security/applications/a1/authorization-statement", { data: { statement: "I confirm, naming alice and bob." } });
        const html = renderToStaticMarkup(createElement(AuthorizationForm, { app, onCancel: () => undefined, onDone: () => undefined }));
        expect(html).toContain("I confirm, naming alice and bob.");
        expect(button(html, "Record authorization")).not.toMatch(/disabled/);
    });

    it("says when the approvals above passive could not be read, instead of leaving the section out", () => {
        answers.set("/v1/security/applications/a1/approvals", down());
        const html = renderToStaticMarkup(createElement(ApprovalsPanel, { app }));
        expect(html).toContain("502");
    });
});

describe("what the AI left alone on a phone (features/phone/PhoneProgress.tsx LeftAlone)", () => {
    it("says the list could not be read, rather than showing nothing", () => {
        events.failed = true;
        expect(renderToStaticMarkup(createElement(LeftAlone, { jobId: "j1" }))).toContain("could not be read");
    });
    it("shows nothing when the read worked and nothing was left alone", () => {
        expect(renderToStaticMarkup(createElement(LeftAlone, { jobId: "j1" }))).toBe("");
    });
});
