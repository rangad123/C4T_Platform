/**
 * The Responsive UI agent's Outcome without a browser (web/src/features/agent-workspace/agents/responsive-ui.tsx and the words it shares
 * with the server, src/platform/agent-outcomes/responsive-ui-words.ts): one sentence, one row per problem, what was not tested first with
 * what to do, each page that was not checked under its reason, and the page × size grid folded.
 *
 * A .tsx file: it imports the screens themselves, which the root tsconfig (no JSX) does not type-check.
 */
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { problemsOf, titleOf, type GridCell, type LayoutIssue, type ResponsiveFindingRow, type ResponsiveOutcome } from "../../src/platform/agent-outcomes/responsive-ui-words.js";

const answers = new Map<string, unknown>();
vi.mock("../../web/src/lib/hooks.js", () => ({
    useFetch: (path: string | null) => ({ data: path === null ? undefined : [...answers].find(([k]) => path.startsWith(k))?.[1], error: undefined, loading: false, reload: async () => {} }),
    useOnFinish: () => {},
}));
vi.mock("../../web/src/features/agent-workspace/RunStatus.js", () => ({ RunProgress: () => null }));
vi.mock("../../web/src/features/auth/project-access.js", () => ({ useHere: () => ({ why: () => undefined, may: () => true }) }));
const { view } = await import("../../web/src/features/agent-workspace/agents/responsive-ui.js");

const PHONE = { id: "mobile-m", label: "Standard mobile", width: 390, height: 844 };
const TABLET = { id: "tablet-p", label: "Tablet portrait", width: 768, height: 1024 };
const DESKTOP = { id: "desktop", label: "Desktop", width: 1280, height: 800 };
const cell = (status: GridCell["status"], more: Partial<GridCell> = {}): GridCell => ({ status, testKey: "WEB-1", reason: null, shot: null, diff: null, finding: null, ...more });
const finding = (id: string, path: string, more: Partial<ResponsiveFindingRow> = {}): ResponsiveFindingRow => ({
    id, jobId: "j1", title: "The page scrolls sideways", path, viewport: PHONE, alsoAt: [], alsoOn: [], kind: "overflow-x", observed: "412px wide in 390px.", expected: "The page fits.", actual: "412px wide in 390px.",
    steps: [], severity: "medium", impact: "Visitors must pan sideways.", confidence: "high", remediation: "Let it shrink.", selector: `#${id}`, shots: [], missingShots: 0, dismissed: null, ...more,
});
const fails = (viewport: string): LayoutIssue => ({ path: "/checkout", viewport, kind: "fails", testKey: "WEB-9", testId: "t9", title: "A visitor checks out", reason: "Click Pay - covered by the cookie banner", shots: [], finding: null });
const outcome = (o: Partial<ResponsiveOutcome>): ResponsiveOutcome => ({ runs: 1, viewports: [PHONE, TABLET, DESKTOP], pages: [], issues: [], findings: [], notStarted: [], ...o });
const html = (o: ResponsiveOutcome, runs: unknown[] = []) => {
    answers.clear();
    answers.set("/projects/p1/workspace/responsive-ui/runs", runs);
    answers.set("/projects/p1/workspace/responsive-ui/outcome", o);
    return renderToStaticMarkup(createElement(view.Outcome, { projectId: "p1" })).replaceAll("<!-- -->", "");
};
const count = (out: string, testId: string) => out.split(`data-testid="${testId}"`).length - 1;
const ok = { "mobile-m": cell("checked"), "tablet-p": cell("checked"), desktop: cell("same") };

describe("one row per problem", () => {
    it("the same problem on three pages is one row, a test that stops at two sizes is one row, and the sentence counts the rows", () => {
        const o = outcome({
            pages: [{ path: "/a", cells: ok }],
            findings: [finding("f1", "/a"), finding("f2", "/b", { severity: "high", viewport: TABLET }), finding("f3", "/c"), finding("f4", "/d", { title: "A table runs off the screen", kind: "table-breaks", severity: "low" }), finding("f5", "/e", { dismissed: "A person marked this not a bug: by design" })],
            issues: [fails("mobile-m"), fails("tablet-p")],
        });
        // Two different script errors share a title and are still two problems.
        const script = (id: string, path: string, observed: string) => ({ ...o.findings[0]!, id, path, alsoOn: [], kind: "script-error" as const, title: "A script fails at this size", observed });
        expect(problemsOf({ ...o, issues: [], findings: [script("x", "/a", "cart is undefined"), script("y", "/b", "map is not defined"), script("z", "/c", "cart is undefined")] }).map((p) => p.pages)).toEqual([["/a", "/c"], ["/b"]]);
        expect(problemsOf(o).map((p) => [p.title, p.severity, p.pages])).toEqual([
            ["The page scrolls sideways", "high", ["/a", "/b", "/c"]],
            ["“A visitor checks out” works on desktop but not on phone and tablet", null, ["/checkout"]],
            ["A table runs off the screen", "low", ["/d"]],
        ]);
        const out = html(o);
        expect(out).toContain(">3 layout problems</h3>");
        expect(count(out, "responsive-problem")).toBe(3);
        expect(out).toContain("Phone and tablet · /a, /b and /c");
        // Each place stays reachable, with its own Not a bug.
        for (const s of ["#f1", "#f2", "#f3", "#f4", "covered by the cookie banner"]) expect(out).toContain(s);
        expect(out.split("Not a bug</button>").length - 1).toBe(4);
        expect(out).toContain("Marked not a bug (1)");
        expect(count(out, "responsive-dismissed-row")).toBe(1);
    });

    it("a page that looks different is listed apart, with the three pictures and Approve while it can be approved", () => {
        const changed = (more: Partial<GridCell>) => cell("changed", { testId: "t1", shot: "new1", diff: "diff1", approved: "old1", finding: { id: "c1", label: "Verification pending", verified: false }, ...more });
        const o = outcome({ pages: [{ path: "/cart", cells: { ...ok, desktop: changed({ approvable: true }) } }, { path: "/faq", cells: { ...ok, desktop: changed({ approvable: false }) } }] });
        expect(titleOf(o)).toBe("2 pages look different from the approved picture");
        const out = html(o);
        expect(out).toContain("Looks different from the approved picture (2)");
        for (const c of ["Approved", "New", "What changed, in red", "Not confirmed yet"]) expect(out).toContain(c);
        expect(out.split("Approve the new picture").length - 1).toBe(1);
        expect(out).not.toContain("Verification pending ·");
    });
});

describe("what was not checked", () => {
    it("a chosen size where nothing ran comes before the result, once, with why and what to do", () => {
        const none = cell("could-not-run", { cause: "browser", reason: "Chromium isn't installed on the computer that runs the platform." });
        const row = (path: string, desktop: GridCell) => ({ path, cells: { "mobile-m": none, "tablet-p": none, desktop } });
        const out = html(outcome({ pages: [row("/", cell("same")), row("/cart", cell("failed", { cause: "sign-in", reason: "Could not sign in as the default account" })), row("/live", cell("failed", { cause: "unstable", reason: "Page is not visually stable" }))] }));
        expect(count(out, "responsive-untested")).toBe(1);
        expect(out).toContain("Not tested: Standard mobile 390 × 844 and Tablet portrait 768 × 1024");
        expect(out.indexOf("responsive-untested")).toBeLessThan(out.indexOf("responsive-result"));
        expect(out.split("Chromium isn&#x27;t installed").length - 1).toBe(1);
        expect(out).toContain(">Nothing looks broken on desktop</h3>");
        expect(out).toContain("Checked 1 of 3 pages on 1 of 3 screen sizes: Desktop 1280 × 800.");
        expect(out).toContain("Not fully checked (2)");
        expect(out).toContain("/cart needs a sign-in that was missing or did not work");
        expect(out).toContain("/live looks different each time, so there is no picture to compare with");
        // No cell only says "Fails": it says which of the three it was.
        expect(out).not.toMatch(/>Fails/);
        for (const w of ["Not signed in", "Keeps changing", "Could not run"]) expect(out).toContain(`>${w}</span>`);
    });

    it("everything checked and fine: one sentence, no empty groups, the grid folded with its count", () => {
        const out = html(outcome({ pages: [{ path: "/", cells: ok }, { path: "/faq", cells: ok }] }));
        expect(out).toContain(">Nothing looks broken on phone, tablet and desktop</h3>");
        expect(out).not.toMatch(/\(0\)|responsive-untested|responsive-unchecked/);
        expect(out).toContain("Pages at each size (2)");
        expect(out).not.toContain("<details class=\"disclosure\" open");
    });

    it("when the last run did not start, the results are named as an earlier run's with what to do, not why again (the page says it above); an older one that did not start is not repeated", () => {
        const stopped = { jobId: "j2", reason: "Chromium is missing.", remediation: "Install it.", blockedBy: "environment" } as never;
        const o = outcome({ pages: [{ path: "/", cells: ok }], notStarted: [stopped] });
        const out = html(o, [{ jobId: "j2", status: "FAILED" }, { jobId: "j1", status: "COMPLETED" }]);
        expect(out).toContain("These results are from an earlier run");
        expect(out).toContain("Install it.");
        expect(out).not.toContain("Chromium is missing.");
        expect(out.indexOf("responsive-not-started")).toBeLessThan(out.indexOf("responsive-result"));
        expect(html(o, [{ jobId: "j3", status: "COMPLETED" }])).not.toContain("earlier run");
    });

    it("pages only pictured are not called fine", () => {
        expect(titleOf(outcome({ viewports: [PHONE], pages: [{ path: "/", cells: { "mobile-m": cell("pictured") } }] }))).toBe("The pages were pictured, not checked");
        expect(titleOf(outcome({ viewports: [DESKTOP], pages: [{ path: "/", cells: { desktop: cell("failed", { cause: "sign-in" }) } }] }))).toBe("Nothing was checked");
    });
});
