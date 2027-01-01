/**
 * The API agent's Outcome without a browser (web/src/features/agent-workspace/agents/api.tsx): each thing is on the page once, each fold's
 * count is its rows', and a sign-in that did not work says what to do.
 */
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";

const answers = new Map<string, unknown>();
vi.mock("../../web/src/lib/hooks.js", () => ({
    useFetch: (path: string | null) => ({ data: path === null ? undefined : answers.get(path), error: undefined, loading: false, reload: async () => {} }),
    useOnFinish: () => {},
}));
const { view } = await import("../../web/src/features/agent-workspace/agents/api.js");

const test = (id: string, path: string, result: string, over: object = {}) => ({ testId: id, testKey: id, title: `GET ${path}: succeeds with a valid request`, method: "GET", path, expectedStatus: "2xx", contract: "not-checked", contractNote: null, result, evidence: null, ...over });
const problem = (id: string, kind: string, title: string, testIds: string[]) => ({ id, kind, title, calls: ["GET /x"], what: "What.", fix: "Fix.", severity: null, testIds, findingIds: [] });
const html = (o: object) => {
    answers.set("/projects/p1/workspace/api/outcome", { runs: 1, headline: "", findings: [], notTested: [], ...o });
    return renderToStaticMarkup(createElement(view.Outcome, { projectId: "p1" })).replaceAll("<!-- -->", "");
};

it("one row per problem, then what passed and what was not tested in folds that count their rows", () => {
    const out = html({
        title: "1 API call has a problem",
        summary: { tests: 4, passed: 2, failed: 1, notRun: 1 },
        tests: [test("a", "/a", "fail"), test("b", "/b", "pass", { contract: "matches" }), test("c", "/c", "pass"), test("d", "/d", "not-run")],
        problems: [problem("1", "problem", "Listing a fails", ["a"])],
        notTested: [{ jobId: "j", text: "24 API calls and 6 workflows that change data were not tested.", count: 30, changesData: true }, { jobId: "j", text: "GET /live is not tested.", count: 1 }],
    });
    expect(out).toContain("Checked 3 API calls: 2 of 3 checks passed.");
    expect(out.split("Listing a fails")).toHaveLength(2);
    expect(out).toContain("What passed (2)");
    expect(out).toContain("Not tested (32)");
    expect(out).toContain("requirements?inputs=open");
    // Whether an answer matches the document is said only where it was checked.
    expect(out.split("matches the API document")).toHaveLength(2);
    expect(out).not.toContain("not checked");
});

it("a sign-in that did not work is said once, above the problems, with where to correct it", () => {
    const out = html({ title: "Not fully tested: the sign-in did not work", summary: { tests: 2, passed: 0, failed: 2, notRun: 0 }, tests: [test("a", "/a", "fail"), test("b", "/b", "fail")], problems: [problem("sign-in", "sign-in", "The test account was not signed in (2 calls answered 401)", ["a", "b"])] });
    expect(out.split("The test account was not signed in")).toHaveLength(2);
    expect(out).toContain("Settings → Sign-in");
    expect(out).not.toContain("To fix");
    expect(out).not.toContain("What passed");
});
