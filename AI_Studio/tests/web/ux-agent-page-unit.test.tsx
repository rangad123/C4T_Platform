/**
 * The UX agent's page without a browser (web/src/features/agent-workspace/agents/ux.tsx): one sentence, one row per problem, and the rest
 * folded; a failed run never reads as "nothing to fix"; the pages not opened are said.
 */
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const answers = new Map<string, unknown>();
let aiReady = true;
vi.mock("../../web/src/lib/hooks.js", () => ({
    useFetch: (path: string | null) => {
        const data = path === null ? undefined : [...answers].find(([k]) => path.startsWith(k))?.[1];
        return { data, error: undefined, loading: path !== null && !data, reload: async () => {} };
    },
    useOnFinish: () => {},
}));
vi.mock("../../web/src/features/aiconfig/aiconfig.js", () => ({ useMyAi: () => ({ data: {} }), aiReadyOf: () => aiReady }));
// The run's progress is another screen's, with its own tests.
vi.mock("../../web/src/features/agent-workspace/RunStatus.js", () => ({ RunProgress: () => null, RunStatus: () => null }));
const { view } = await import("../../web/src/features/agent-workspace/agents/ux.js");

const page = (path: string, over: object = {}) => ({ path, state: "healthy", checks: [], note: null, run: 1, jobId: "j1", visual: null, ...over });
const outcome = (over: object = {}) => ({ runs: 1, pages: [], counts: { problems: 0, healthy: 0, notChecked: 0, dismissed: 0 }, visualReview: false, issues: [], unlisted: { count: 0, pages: [] }, canOpenMore: true, ...over });
const job = (status: string, error?: string) => ({ jobId: "j1", status, error, createdAt: "2026-11-27T10:00:00Z", progress: {} });
const show = (o: object, j: object = job("COMPLETED")) => {
    answers.set("/projects/p1/workspace/ux/runs", [j]);
    answers.set("/projects/p1/workspace/ux/outcome", o);
    return renderToStaticMarkup(createElement(view.Outcome, { projectId: "p1" }));
};
const text = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").replace(/ ([.,])/g, "$1");
beforeEach(() => {
    answers.clear();
    aiReady = true;
});

const CLEAN = outcome({ pages: [page("/"), page("/login")], counts: { problems: 0, healthy: 2, notChecked: 0, dismissed: 0 }, notAudited: ["/broken", "/slow", "/faq"] });
const ISSUE = { id: "i1", title: "A link leads to a page that does not exist: /careers", what: "Visitors get an error page.", fix: "Correct the link.", severity: "medium", pages: [{ path: "/", run: 1, jobId: "j1" }, { path: "/login", run: 1, jobId: "j1" }], seen: ["/careers returned HTTP 404"] };

describe("nothing wrong", () => {
    it("says so, how many of the pages found were opened and how to open more, and folds the pages", () => {
        const out = text(show(CLEAN));
        expect(out).toContain("Nothing to fix 2 of 5 pages checked: no broken links, script errors or failed requests. To check more, choose Deep or Everything in this agent’s settings.");
        expect(out).toContain("Pages checked (2)");
        expect(out).toContain("Pages not opened (3)");
        expect(out).toContain("/broken, /slow, /faq");
        expect(text(show({ ...CLEAN, canOpenMore: false }))).not.toContain("To check more");
    });

    it("offers the AI screen review only when it was off and the person's AI is ready", () => {
        expect(show(CLEAN)).toContain("ux-offer-review");
        expect(show({ ...CLEAN, visualReview: true })).not.toContain("ux-offer-review");
        aiReady = false;
        expect(show(CLEAN)).not.toContain("ux-offer-review");
    });
});

describe("no result is never said as a good one", () => {
    it("a failed run that opened no page shows no card: the notice above says what stopped it", () => {
        expect(text(show(outcome(), job("FAILED", "The site did not answer"))).trim()).toBe("");
    });
    it("a stopped run, a run still going and a run whose pages all failed do not say Nothing to fix", () => {
        expect(text(show(outcome(), job("FAILED", "Cancelled")))).toContain("No pages checked The run was stopped before it checked a page.");
        expect(text(show(CLEAN, job("VALIDATING")))).toContain("Checking the pages");
        const none = text(show(outcome({ pages: [page("/", { state: "not-checked", note: "Not checked: needs a sign-in." })], counts: { problems: 0, healthy: 0, notChecked: 1, dismissed: 0 } })));
        expect(none).toContain("No pages checked");
        expect(none).toContain("1 page could not be checked");
        expect(none).toContain("Not checked: needs a sign-in.");
    });
});

describe("with problems", () => {
    it("one row per problem with what it means and what to do; the AI's suggestions after the facts and not counted", () => {
        const visual = { state: "please-look", notes: [{ severity: "medium", text: "Step 2 (high confidence): The footer covers the button" }], note: null, screenshot: "a1", run: 1, jobId: "j1" };
        const html = show(outcome({ pages: [page("/", { state: "problems", visual }), page("/login", { state: "problems" })], counts: { problems: 2, healthy: 0, notChecked: 0, dismissed: 0 }, visualReview: true, issues: [ISSUE], unlisted: { count: 3, pages: ["/"] } }));
        const out = text(html);
        expect(out).toContain("1 thing to fix 2 pages checked, 2 with a problem.");
        expect(html.match(/data-testid="ux-problem"/g)).toHaveLength(1);
        expect(out).toContain("Up to 3 more on /");
        expect(out.indexOf("Suggestions from the AI screen review (1)")).toBeGreaterThan(out.indexOf(ISSUE.title));
        expect(html).toContain(">The footer covers the button<");
    });

    it("keeps what a person marked not a bug, with the reason and what was found", () => {
        const out = text(show(outcome({ pages: [page("/", { state: "dismissed", note: "A person marked this not a bug: on purpose.", checks: [{ summary: "s", problems: [{ severity: "high", text: "GET /api returned HTTP 500" }] }] })], counts: { problems: 0, healthy: 0, notChecked: 0, dismissed: 1 } })));
        expect(out).toContain("What was found on 1 page, a person marked not a bug.");
        expect(out).not.toContain("no broken links");
        expect(out).toContain("on purpose.");
        expect(out).toContain("GET /api returned HTTP 500");
    });
});
