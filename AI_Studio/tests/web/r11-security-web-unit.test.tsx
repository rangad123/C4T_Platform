/**
 * The Security agent's Outcome without a browser (web/src/features/agent-workspace/agents/security.tsx):
 *
 *   - one row per problem, named by what is wrong, and the number in the title is the number of rows;
 *   - what passed, what gave no result and what a person marked not a bug are folded, with their counts; no tile, no area list;
 *   - an access problem that is not confirmed yet is apart and not counted as something to fix;
 *   - a confirmed finding whose check passes now is still a row;
 *   - a result that is not complete says so at the top.
 *
 * A .tsx file: it imports the screen itself, which the root tsconfig (no JSX) does not type-check.
 */
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const answers = new Map<string, unknown>();
vi.mock("../../web/src/lib/hooks.js", () => ({
    useFetch: (path: string | null) => {
        const data = path === null ? undefined : [...answers].find(([k]) => path.startsWith(k))?.[1];
        return { data, error: undefined, loading: path !== null && !data, reload: async () => {} };
    },
    useOnFinish: () => {},
}));
const { view } = await import("../../web/src/features/agent-workspace/agents/security.js");

const check = (x: Record<string, unknown>) => ({ testKey: "API-1", title: `Check ${x.testId}`, area: "headers", layer: "web", result: "passed", reason: null, finding: null, severity: null, problems: [], problemTitle: null, where: [], requested: ["GET /"], jobId: "j2", notAgain: null, dismissed: null, ...x });
const BANNER = check({
    testId: "s7",
    title: "The server does not reveal software versions or list folders",
    area: "exposure",
    result: "problem",
    severity: "low",
    requested: ["GET /", "GET /uploads/", "GET /files/"],
    problems: [{ severity: "low", title: "The server tells visitors its software version", where: [], text: 'The Server header reveals the software version ("nginx/1.24.0 (Ubuntu)"), which helps attackers pick known exploits. Hide the version in the server settings.' }],
});
const access = (testId: string, page: string, x: Record<string, unknown> = {}) => check({ testId, title: `Not signed in: cannot open ${page}`, area: "access", result: "problem", severity: "high", reason: `Access control check failed: 1 page may be open\n- [high] Someone who is not signed in can open ${page}.\nHow to fix: Decide on the server.`, problemTitle: `Anyone can open ${page} without signing in`, where: [page], requested: [], ...x });
const finding = (id: string, testId: string, title: string) => ({ id, testId, title, area: "access", label: "Confirmed", severity: "high", expected: "The page is refused", observed: "The page was shown", steps: ["Open it"], reproduced: { same: 3, of: 3 } });

const show = (checks: unknown[], findings: unknown[] = [], roles: unknown[] = []) => {
    answers.clear();
    answers.set("/projects/p1/roles", { roles });
    answers.set("/projects/p1/workspace/security/runs", []);
    answers.set("/projects/p1/workspace/security/outcome", { runs: 2, checks, findings, counts: {} });
    return renderToStaticMarkup(createElement(view.Outcome, { projectId: "p1" })).replaceAll("<!-- -->", "");
};
const count = (html: string, testId: string) => html.split(`data-testid="${testId}"`).length - 1;
/** What a visitor reads before opening anything: every fold's content taken out. */
const closed = (html: string) => {
    let s = html;
    for (let was = ""; was !== s; ) {
        was = s;
        s = s.replace(/<div class="inner[^"]*">(?:(?!<div\b|<\/div>)[\s\S])*<\/div>|<div\b(?![^>]*class="inner)[^>]*>((?:(?!<div\b|<\/div>)[\s\S])*)<\/div>/g, "$1");
    }
    return s.replace(/<[^>]+>/g, " ");
};

describe("the Security outcome", () => {
    beforeEach(() => answers.clear());

    it("the live case: one low problem is one row that says what is wrong, and six passed checks are one fold", () => {
        const html = show([...["s1", "s2", "s3", "s4", "s5", "s6"].map((testId) => check({ testId })), BANNER]);
        expect(html).toContain("1 thing to fix");
        expect(count(html, "security-problem")).toBe(1);
        expect(html).toContain("What passed (6)");
        expect(html).toContain("6 of 7 checks passed");
        expect(html).not.toContain("metrics");
        const first = closed(html);
        expect(first).toContain("The server tells visitors its software version");
        expect(first).not.toContain("does not reveal");
        expect(first).not.toContain("/uploads/");
        // Opened, it says why and what to do; the addresses asked for are kept under the technical details.
        expect(html).toContain("</strong> Hide the version in the server settings.");
        expect(html).toContain("GET /, GET /uploads/, GET /files/");
        expect(html).toContain("Access control was not checked");
    });

    it("an access problem not confirmed yet is apart, and not counted as something to fix", () => {
        const html = show([access("a1", "/admin"), BANNER], [], [{}]);
        expect(html).toContain("1 thing to fix");
        expect(html).toContain("Still to be confirmed (1)");
        expect(count(html, "security-unconfirmed")).toBe(1);
        expect(html).toContain("Anyone can open /admin without signing in");
        expect(html).not.toContain("Access control was not checked");
        expect(show([access("a1", "/admin")])).toContain("Nothing confirmed to fix");
    });

    it("a confirmed finding is a row once, also when its check passes now", () => {
        const f = { id: "f1", label: "Confirmed", verified: true };
        const failing = show([access("a1", "/admin", { finding: f })], [finding("f1", "old-test", "Anyone can open /admin without signing in")]);
        expect(count(failing, "security-problem")).toBe(1);
        expect(failing).toContain("failed the same way in 3 of 3 repeats");
        const passing = show([access("a1", "/admin", { finding: f, result: "passed", severity: null, problemTitle: null })], [finding("f1", "old-test", "Anyone can open /admin without signing in")]);
        expect(passing).toContain("1 thing to fix");
        expect(passing).toContain("not seen in the newest check");
        expect(passing).toContain("What passed (1)");
    });

    it("checks without a result are said at the top, and a result of nothing is not called clean", () => {
        const gap = check({ testId: "s1", result: "could-not-check", reason: "connect ECONNREFUSED" });
        const html = show([gap, check({ testId: "s2" }), { ...BANNER, notAgain: "The run ended before this check." }]);
        expect(closed(html)).toContain("1 check gave no result. For 1 check the newest run gave none, so an older result is shown.");
        expect(html).toContain("Not checked (2)");
        expect(html).toContain("connect ECONNREFUSED");
        const none = show([gap]);
        expect(none).not.toContain("Nothing to fix");
        expect(none).toContain("No results yet");
    });

    it("what a person marked not a bug is folded with the reason, and never counted", () => {
        const html = show([{ ...BANNER, dismissed: "A person marked this not a bug: Known." }, check({ testId: "s1" })]);
        expect(html).toContain("Nothing to fix");
        expect(count(html, "security-problem")).toBe(0);
        expect(html).toContain("Marked not a bug (1)");
        expect(html).toContain("A person marked this not a bug: Known.");
    });

    it("says how many problems a check found beyond the five it lists", () => {
        expect(show([{ ...BANNER, reason: "Security check failed: 8\n- [low] x.\n- ...and 3 more" }])).toContain("3 more problems were found than can be listed.");
    });
});
