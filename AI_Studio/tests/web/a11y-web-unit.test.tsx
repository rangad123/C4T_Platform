/**
 * The Accessibility agent's Outcome without a browser (web/src/features/agent-workspace/agents/accessibility.tsx): one sentence, one row per
 * problem however many pages it is on, and everything else folded with its count.
 *
 * A .tsx file: it imports the screen itself, which the root tsconfig (no JSX) does not type-check.
 */
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { notReachedReason, SIGNS_IN_TAG, stayedStep } from "../../src/engine/a11y/specs.js";

const answers = new Map<string, unknown>();
vi.mock("../../web/src/lib/hooks.js", () => ({
    useFetch: (path: string | null) => {
        const data = path === null ? undefined : [...answers].find(([k]) => path.startsWith(k))?.[1];
        return { data, error: undefined, loading: path !== null && !data, reload: async () => {} };
    },
    useOnFinish: () => {},
}));
vi.mock("../../web/src/features/agent-workspace/RunStatus.js", () => ({ RunStatus: () => null, RunProgress: () => createElement("div", { "data-testid": "run-progress" }) }));
const { view } = await import("../../web/src/features/agent-workspace/agents/accessibility.js");

type Sev = "critical" | "serious" | "moderate" | "minor";
const issue = (rule: string, severity: Sev, where = `#${rule}`, elements = 1) => ({ rule, severity, help: `Help for ${rule}`, elements, where });
const page = (path: string, state: string, x: Record<string, unknown> = {}) => ({ path, state, issues: [], review: [], moreRules: 0, note: null, run: 1, jobId: "j1", ...x });
const rule = (r: string, severity: Sev, pages = 1, x: Record<string, unknown> = {}) => ({ rule: r, severity, help: `Help for ${r}`, pages, elements: pages, ...x });

function html(pages: Array<ReturnType<typeof page>>, rules: Array<ReturnType<typeof rule>> = [], x: { notAudited?: string[]; status?: string } = {}): string {
    answers.set("/projects/p1/workspace/accessibility/runs", [{ jobId: "j1", status: x.status ?? "COMPLETED", createdAt: "2026-12-30T10:00:00Z", progress: {} }]);
    answers.set("/projects/p1/workspace/accessibility/outcome", { runs: 1, pages, rules, counts: {}, notAudited: x.notAudited });
    return renderToStaticMarkup(createElement(view.Outcome, { projectId: "p1" })).replaceAll("<!-- -->", "");
}
const count = (out: string, testId: string) => out.split(`data-testid="${testId}"`).length - 1;
/** The reason the engine saves for a page that sent the visitor to its sign-in page. */
const signInNote = (tags: string[] = []) =>
    notReachedReason({ tags, steps: [{ action: "navigate", url: "/orders" }, ...stayedStep("/orders")] } as never, { status: "failed", steps: [{ index: 2, status: "failed", error: 'Received string: "https://shop.test/login"' }] } as never)!;

beforeEach(() => answers.clear());

describe("the Accessibility agent's Outcome", () => {
    it("says the result in one sentence, with one row per problem in plain words and its page", () => {
        const five = [issue("button-name", "critical"), issue("image-alt", "critical"), issue("label", "critical"), issue("color-contrast", "serious"), issue("link-name", "serious")];
        const out = html([page("/a11y", "issues", { issues: five }), ...Array.from({ length: 11 }, (_, n) => page(`/p${n}`, "clean"))], five.map((i) => rule(i.rule, i.severity)));
        expect(out).toContain("5 things to fix on 1 page</h3>");
        expect(out).toContain("Checked: 12 pages.");
        expect(count(out, "a11y-problem")).toBe(5);
        expect(out).toContain("A button has no name</span><span class=\"t-meta\">/a11y</span>");
        expect(out).toContain("People using a screen reader hear only “button” and cannot tell what it does.");
        expect(out).toContain("4.1.2 Name, Role, Value (level A)");
        expect(out).toContain("Pages with no problems (11)");
        // Nothing empty is shown.
        expect(out).not.toMatch(/\(0\)|Smaller things|For a person to look at|Pages not checked|not a bug/);
    });

    it("shows the same element on several pages as one row with its pages, and says it is probably one shared part", () => {
        const menu = issue("button-name", "critical", "header > button.menu");
        const out = html([page("/", "issues", { issues: [menu] }), page("/cart", "issues", { issues: [menu] })], [rule("button-name", "critical", 2)]);
        expect(out).toContain("1 thing to fix on 2 pages</h3>");
        expect(count(out, "a11y-problem")).toBe(1);
        expect(out).toContain("2 pages: /, /cart");
        expect(out).toContain("It is in the same place on 2 pages, so it is probably one shared part, such as the header: fix it once.");
        expect(out.split("header &gt; button.menu").length - 1).toBe(1);
        // Different elements on two pages are not called one shared part.
        expect(html([page("/", "issues", { issues: [menu] }), page("/cart", "issues", { issues: [issue("button-name", "critical", "#pay")] })], [rule("button-name", "critical", 2)])).not.toContain("shared part");
    });

    it("keeps what axe could not decide, and issues below the failing level, out of the things to fix", () => {
        const out = html([page("/", "issues", { issues: [issue("html-xml-lang-mismatch", "moderate")], review: [issue("color-contrast", "serious")] })], [rule("html-xml-lang-mismatch", "moderate", 1, { belowLevel: true })]);
        expect(out).toContain("Nothing to fix</h3>");
        expect(count(out, "a11y-problem")).toBe(0);
        expect(out).toContain("Smaller things to consider (1)");
        expect(out).toContain("For a person to look at (1)");
        expect(out).toContain("Possible: some text is too faint to read easily");
        expect(out).toContain("The colours could not be measured");
    });

    it("says in one line that pages need a sign-in, and where to add it, only when the run had none", () => {
        const out = html([page("/", "clean"), page("/orders", "not-checked", { note: signInNote() }), page("/slow", "not-checked", { note: "Could not be checked: timeout" })]);
        expect(out).toContain("2 pages were not checked");
        expect(out).toContain("1 of them needs a sign-in. Add it in <a");
        expect(out).toContain("Pages not checked (2)");
        expect(out).toContain("Checked: 1 of the 3 pages found.");
        expect(html([page("/", "clean"), page("/orders", "not-checked", { note: signInNote([SIGNS_IN_TAG]) })])).not.toContain("Add it in");
    });

    it("never says there is nothing to fix when no page was checked, or before the run has ended", () => {
        expect(html([page("/", "not-checked", { note: "Could not be checked: timeout" })])).toContain("No page was checked</h3>");
        expect(html([])).not.toContain("Nothing to fix");
        expect(html([page("/", "clean"), page("/b", "not-checked", { note: "Not checked yet." })], [], { status: "VALIDATING" })).toContain("Nothing to fix so far</h3>");
    });

    it("shows the run's progress above the result while it runs, and below it once it has ended", () => {
        const at = (status: string) => {
            const out = html([page("/", "clean")], [], { status });
            return out.indexOf('data-testid="run-progress"') < out.indexOf('data-testid="a11y-result"');
        };
        expect([at("VALIDATING"), at("COMPLETED")]).toEqual([true, false]);
    });

    it("says an old run counted more problems than it named", () => {
        const out = html([page("/", "issues", { issues: [issue("label", "critical")], moreRules: 2 })], [rule("label", "critical")]);
        expect(out).toContain("At least 1 thing to fix on 1 page");
        expect(out).toContain("An older run counted 2 more problems on these pages without naming them.");
    });
});
