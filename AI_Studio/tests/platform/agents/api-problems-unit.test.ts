/**
 * The API agent's failed tests as problems (src/platform/agent-outcomes/api-problems.ts): one per cause, in plain words; a sign-in that did
 * not hold is one line and no application fault, while a call that alone refuses the signed-in account stays a problem.
 */
import { describe, expect, it } from "vitest";
import type { ApiFinding, ApiTestRow } from "../../../src/platform/agent-outcomes/api.js";
import { apiTitle, callWords, judgeSignIn, problemsOf } from "../../../src/platform/agent-outcomes/api-problems.js";

let n = 0;
function row(call: string, result: "pass" | "fail", got: number, o: Partial<ApiTestRow> & { sent?: string; reason?: string } = {}): ApiTestRow {
    const { sent, reason = "", ...over } = o;
    const [method = "", path = ""] = call.split(" ");
    const [m = "", p = ""] = (sent ?? call).split(" ");
    const id = `t${++n}`;
    return { testId: id, testKey: id, title: `${call}: a check`, method, path, expectedStatus: "2xx", contract: "not-checked", contractNote: null, result, jobId: "j1", answered: [got], got, auth: "sent", checks: ["happy-path"], evidence: { request: { method: m, path: p, query: null, body: null }, response: { statuses: [got], reason } }, ...over };
}
const noAuth = (call: string) => row(call, "pass", 401, { auth: "none", expectedStatus: "4xx", checks: ["auth"] });
const judged = (tests: ApiTestRow[], findings: ApiFinding[] = []) => {
    judgeSignIn(tests, new Set(findings.map((f) => f.testId)));
    const problems = problemsOf(tests, findings);
    return { problems, title: apiTitle(tests, problems) };
};
const LIVE = ["GET /api/admin/users", "GET /api/cart/items", "GET /api/orders", "GET /api/orders", "GET /api/orders/{id}", "GET /api/notes"];

describe("401 on signed-in calls", () => {
    it("six of them, no protected call accepted: one line about the sign-in, no application problem", () => {
        const { problems, title } = judged([...LIVE.map((c) => row(c, "fail", 401)), ...LIVE.map(noAuth), row("GET /api/products", "pass", 200)]);
        expect(problems.map((p) => [p.kind, p.title, p.testIds.length])).toEqual([["sign-in", "The test account was not signed in (6 calls answered 401)", 6]]);
        expect(title).toBe("Not fully tested: the sign-in did not work");
    });

    it("a call that was accepted earlier in the run and then refused: signed out during the run", () => {
        const { problems } = judged([row("GET /api/notes", "pass", 200), noAuth("GET /api/notes"), row("GET /api/notes", "fail", 401, { title: "Workflow: list → detail (GET /api/notes → GET /api/notes/{id})", checks: ["workflow"] }), row("GET /api/orders", "fail", 401)]);
        expect(problems.map((p) => p.title)).toEqual(["The test account was signed out during the run (2 calls answered 401)"]);
    });

    it("one call alone refusing the account others accept stays a problem, whatever the run said of it", () => {
        const alone = row("GET /api/orders", "fail", 401, { couldNotValidate: true });
        const { problems, title } = judged([alone, noAuth("GET /api/orders"), row("GET /api/notes", "pass", 200), noAuth("GET /api/notes")]);
        expect(problems.map((p) => [p.kind, p.title])).toEqual([["problem", "Listing orders refuses the signed-in test account"]]);
        expect(alone.couldNotValidate).toBeUndefined();
        expect(title).toBe("1 API call has a problem");
    });

    it("a public call that answers is no proof that the account was signed in", () => {
        const open = row("GET /api/products", "pass", 200);
        const notRefused = row("GET /api/products", "fail", 200, { auth: "none", expectedStatus: "4xx", checks: ["auth"] });
        const { problems } = judged([row("GET /api/orders", "fail", 401), open, notRefused]);
        expect(problems.map((p) => p.kind).sort()).toEqual(["problem", "sign-in"]);
        expect(problems.find((p) => p.kind === "problem")!.title).toBe("Listing products works without signing in");
    });

    it("a check that passed only because its call was answered 401 is not counted as passed", () => {
        const unknown = row("GET /api/orders/{id}", "pass", 401, { expectedStatus: "4xx", checks: ["not-found"] });
        const mixed = row("GET /api/notes/{id}", "pass", 404, { expectedStatus: "4xx", checks: ["not-found"], answered: [401, 404] });
        judged([row("GET /api/orders/{id}", "fail", 401), unknown, mixed]);
        expect([unknown.result, unknown.signIn, mixed.result]).toEqual(["fail", "never", "pass"]);
    });

    it("each run and each named account is judged on its own", () => {
        const other = row("GET /api/orders", "fail", 401, { account: "bob" });
        judged([other, row("GET /api/notes", "pass", 200), noAuth("GET /api/notes")]);
        expect(other.signIn).toBe("never");
    });
});

describe("one row per problem", () => {
    it("says every difference from the document that one call showed, each once", () => {
        const differs = (contractNote: string) => row("GET /api/cart", "fail", 200, { contract: "differs", contractNote });
        const { problems } = judged([differs("total is a string"), differs("id is missing."), differs("total is a string")]);
        expect(problems.map((p) => p.testIds.length)).toEqual([3]);
        expect(problems[0]!.what).toMatch(/What differs: total is a string; id is missing\.$/);
    });
    it("a failure a person marked not a bug is listed with their words, and is no problem", () => {
        const { problems, title } = judged([row("GET /api/cart", "fail", 500, { dismissed: "A person marked this not a bug: by design" })]);
        expect(problems.map((p) => [p.kind, p.what])).toEqual([["dismissed", "A person marked this not a bug: by design"]]);
        expect(title).toBe("Nothing to fix");
    });
    it("puts the failures of one call for one reason together, a workflow's and a set-up call's included; worst first", () => {
        const { problems, title } = judged([
            row("GET /api/orders", "fail", 404),
            row("GET /api/notes", "fail", 500),
            row("GET /api/notes/{id}", "fail", 500, { sent: "GET /api/notes" }),
            row("GET /api/notes", "fail", 500, { title: "Workflow: list → detail (GET /api/notes)", checks: ["workflow"] }),
        ]);
        expect(problems.map((p) => [p.title, p.calls, p.testIds.length])).toEqual([
            ["Listing notes fails with a server error", ["GET /api/notes"], 3],
            ["Listing orders is not found", ["GET /api/orders"], 1],
        ]);
        expect(title).toBe("2 API calls have a problem");
    });

    it("two different problems of one call are two rows, and the count says so", () => {
        const { problems, title } = judged([row("GET /api/orders", "fail", 200, { contract: "differs", contractNote: "total is missing" }), row("GET /api/orders", "fail", 200, { auth: "none", expectedStatus: "4xx", checks: ["auth"] })]);
        expect(problems.map((p) => p.title)).toEqual(["Listing orders works without signing in", "Listing orders answers differently from the API document"]);
        expect(title).toBe("2 problems in 1 API call");
    });

    it("keeps apart what is to review and what gave no clear answer, and every failed test is in exactly one row", () => {
        const tests = [row("GET /a", "fail", 500), row("GET /b", "fail", 500, { toReview: "Not verified yet." }), row("GET /c", "fail", 400, { couldNotValidate: true }), row("GET /d", "fail", 401)];
        const { problems } = judged(tests);
        expect(problems.map((p) => p.kind).sort()).toEqual(["problem", "review", "sign-in", "unclear"]);
        expect(problems.flatMap((p) => p.testIds).sort()).toEqual(tests.map((t) => t.testId).sort());
    });

    it("shows a verified finding on its test's row, and one of an older run's test as a row of its own", () => {
        const t = row("GET /api/health", "fail", 500);
        const f = (id: string, testId: string): ApiFinding => ({ id, testId, endpoint: "GET /api/old", title: "Old one", state: "confirmed", stateLabel: "Confirmed", severity: "high", expected: "200", observed: "500", reproduced: { same: 3, of: 3 } });
        const { problems } = judged([t], [f("f1", t.testId), f("f2", "gone")]);
        expect(problems.map((p) => [p.title, p.severity, p.findingIds]).sort()).toEqual([["Old one", "high", ["f2"]], ["Reading health fails with a server error", "high", ["f1"]]]);
    });
});

it("says what a call does in words, and the call itself when its address does not tell", () => {
    expect(["GET /api/v1/orders", "GET /api/orders/{id}", "GET /api/cart/items", "POST /api/orders", "PUT /api/categories/{id}", "DELETE /api/notes/{id}", "GET /api/status", "POST /api/auth/login", "GET /"].map(callWords)).toEqual([
        "Listing orders", "Opening one order", "Listing cart items", "Creating an order", "Changing one category", "Deleting one note", "Reading status", "The call POST /api/auth/login", "The call GET /",
    ]);
});
