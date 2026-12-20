import { describe, expect, it } from "vitest";
import { TestSpecSchema } from "../../../src/engine/spec/schema.js";
import type { ScriptRun } from "../../../src/engine/validation/runner.js";
import { weakensApiTest } from "../../../src/engine/validation/repair.js";
import { apiFinding } from "../../../src/engine/validation/validator.js";
import { assessSeverity } from "../../../src/engine/validation/severity.js";

const spec = (tags: string[], auth: "default" | "none") =>
    TestSpecSchema.parse({
        testId: "API-001",
        title: "Fixture API test",
        kind: "api",
        tags,
        steps: [
            { action: "request", method: "GET", path: "/x", auth },
            { action: "assertResponse", check: "statusClass", expected: "4xx" },
        ],
    });

const run = (status: number): ScriptRun => ({
    testId: "API-001",
    status: "failed",
    durationMs: 1,
    failedStepIndex: 1,
    steps: [
        { index: 0, title: "1. GET /x", status: "passed" },
        { index: 1, title: "2. Rejected", status: "failed", error: "Expected 4" },
    ],
    artifacts: [],
    responses: [{ method: "GET", path: "/x", status }],
});

describe("apiFinding", () => {
    it("flags any 5xx as a server error", () => {
        expect(apiFinding(spec(["api"], "default"), run(500))).toMatch(/Server error.*500/);
    });
    it("flags a no-credentials test of a documented operation that got 2xx as a security issue", () => {
        expect(apiFinding({ ...spec(["api", "auth"], "none"), source: { origin: "openapi" } }, run(200))).toMatch(/security issue/);
        // A person's own test states the rule too (api-1 left only observed calls out): written here, or imported from a file.
        expect(apiFinding(spec(["api", "auth"], "none"), run(200))).toMatch(/security issue/);
        expect(apiFinding({ ...spec(["api", "auth"], "none"), source: { origin: "imported" } }, run(200))).toMatch(/security issue/);
        expect(apiFinding({ ...spec(["api", "auth"], "none"), source: { origin: "exploration" } }, run(200))).toBeUndefined();
    });
    it("a documented case (C2) whose documented status was answered with a success: the API does not keep a rule its document states", () => {
        const documented = (tags: string[]) =>
            TestSpecSchema.parse({ testId: "API-001", title: "POST /x: rejects", kind: "api", tags, steps: [{ action: "request", method: "POST", path: "/x" }, { action: "assertResponse", check: "status", expected: 400 }] });
        expect(apiFinding(documented(["validation", "documented"]), run(201))).toMatch(/document says HTTP 400.*accepted.*HTTP 201/);
        // another refusal than the documented one, an undocumented case, or a status-class check: left to the repair loop as before
        expect(apiFinding(documented(["validation", "documented"]), run(422))).toBeUndefined();
        expect(apiFinding(documented(["validation"]), run(201))).toBeUndefined();
        expect(apiFinding(spec(["documented"], "default"), run(200))).toBeUndefined();
    });
    it("a documented refusal answered with another refusal is a low finding, and a repair may not rewrite it (owner 2026-12-18)", () => {
        const doc = TestSpecSchema.parse({ testId: "API-001", title: "POST /x: rejects", kind: "api", tags: ["validation"], steps: [{ action: "request", method: "POST", path: "/x" }, { action: "assertResponse", check: "status", expected: 400, source: "API document: POST /x 400" }] });
        const reason = apiFinding(doc, run(422));
        expect(reason).toMatch(/^The API document and the application disagree: the document says HTTP 400 for this request, and GET \/x answered HTTP 422/);
        expect(assessSeverity(doc, "NEEDS_REVIEW", reason)).toMatchObject({ severity: "low" });
        // The caller's or the rate's refusal says nothing about this request: left as a failure.
        for (const status of [401, 403, 429]) expect(apiFinding(doc, run(status))).toBeUndefined();
        const to422 = doc.steps.map((st) => (st.action === "assertResponse" ? { ...st, expected: 422 } : st));
        expect(weakensApiTest(doc, to422)).toMatch(/sourced check API document: POST \/x 400 was changed/);
    });
    it("a probe case (C5, tag invariant) whose stated relation failed on an accepted answer: the API breaks a stated rule", () => {
        const probe = (tags: string[]) =>
            TestSpecSchema.parse({ testId: "API-001", title: "POST /x: requirement 3.9 holds", kind: "api", tags, steps: [{ action: "request", method: "POST", path: "/x" }, { action: "assertResponse", check: "relation", expression: "subtotal == sum(lines[*].lineTotal)", source: "3.9" }] });
        const failedAt = (status: number, error: string): ScriptRun => ({ ...run(status), steps: [{ index: 0, title: "1. POST /x", status: "passed" }, { index: 1, title: "2. Verify", status: "failed", error }] });
        const msg = "Error: Relation check failed (3.9): subtotal == sum(lines[*].lineTotal) is false\n    at x";
        expect(apiFinding(probe(["api", "invariant"]), failedAt(201, msg))).toBe("The API breaks a stated rule (requirement 3.9): Relation check failed (3.9): subtotal == sum(lines[*].lineTotal) is false");
        // not a probe case, a refused answer, or another error: left to the repair loop
        expect(apiFinding(probe(["api"]), failedAt(201, msg))).toBeUndefined();
        expect(apiFinding(probe(["api", "invariant"]), failedAt(400, msg))).toBeUndefined();
        expect(apiFinding(probe(["api", "invariant"]), failedAt(201, "TypeError: x is undefined"))).toBeUndefined();
    });
    it("leaves ordinary expectation mismatches to the repair loop", () => {
        expect(apiFinding(spec(["api"], "default"), run(404))).toBeUndefined();
        expect(apiFinding(spec(["api", "auth"], "none"), run(404))).toBeUndefined();
    });
    it("a code-made security check (C11) whose stated check fails on an answer the API accepted: a finding without AI", () => {
        const check = (origin: string, expected: unknown, check = "status") =>
            TestSpecSchema.parse({ testId: "API-001", title: "Sign-in is limited", kind: "api", tags: ["security"], source: { origin }, steps: [{ action: "request", method: "POST", path: "/x" }, { action: "assertResponse", check, expected, source: "2.14" }] });
        expect(apiFinding(check("security-check", 429), run(200))).toMatch(/stated rule \(2\.14\).*HTTP 200/);
        expect(apiFinding(check("security-check", "undefined", "jsonType"), run(200))).toMatch(/stated rule \(2\.14\)/);
        // Not when the API refused (another refusal goes to repair), and not for a test the AI wrote.
        expect(apiFinding(check("security-check", 429), run(401))).toBeUndefined();
        expect(apiFinding(check("browser-agent", 429), run(200))).toBeUndefined();
    });
    it("C9 read-back, C6 backend and C8 concurrency checks and database checks are judged by code: a failure on an accepted answer is a finding", () => {
        const made = (tags: string[], check: Record<string, unknown>) =>
            TestSpecSchema.parse({ testId: "API-001", title: "Workflow: x", kind: "api", tags, steps: [{ action: "request", method: "POST", path: "/x" }, { action: "assertResponse", ...check }] });
        const failedAt = (status: number, error: string): ScriptRun => ({ ...run(status), steps: [{ index: 0, title: "1. POST /x", status: "passed" }, { index: 1, title: "2. Check", status: "failed", error }] });
        const rel = { check: "relation", expression: "ok == 1" };
        const relErr = "Error: Relation check failed: ok == 1. Values: ok = 3.";
        for (const tag of ["readback", "backend", "concurrency"]) expect(apiFinding(made(["api", "workflow", tag], rel), failedAt(200, relErr))).toMatch(/breaks a stated rule.*ok == 1/);
        expect(apiFinding(made(["api", "workflow", "backend", "duplicate"], { check: "status", expected: 409 }), failedAt(201, "expect(received).toBe(expected)"))).toMatch(/HTTP 409.*accepted.*HTTP 201/);
        const dbErr = "Error: Database check failed: exists users where name = 'N': no stored row matches what the write sent.";
        expect(apiFinding(made(["api", "workflow"], { check: "dbCheck", name: "exists users where name = 'N'" }), failedAt(200, dbErr))).toMatch(/stored data.*no stored row matches/);
        // Not for other tests, a refused answer, or another error: left to the repair loop.
        expect(apiFinding(made(["api", "workflow"], rel), failedAt(200, relErr))).toBeUndefined();
        expect(apiFinding(made(["api", "readback"], rel), failedAt(400, relErr))).toBeUndefined();
        expect(apiFinding(made(["api", "readback"], rel), failedAt(200, "TypeError: x"))).toBeUndefined();
        expect(apiFinding(made(["api", "workflow"], { check: "dbCheck", name: "exists users where name = 'N'" }), failedAt(200, "fetch failed"))).toBeUndefined();
        // A database check at the end of a test follows its last answer, which may be a documented refusal (the deleted record is gone).
        expect(apiFinding(made(["api", "workflow"], { check: "dbCheck", name: "orphans a(b) -> c(d)" }), failedAt(404, "Error: Database check failed: orphans a(b) -> c(d): 1 more row(s) break it"))).toMatch(/stored data/);
        expect(apiFinding(made(["api", "readback"], { check: "status", expected: 409 }), failedAt(409, "x"))).toBeUndefined();
        // A status check that expects a success is not a refusal the API skipped.
        expect(apiFinding(made(["api", "readback"], { check: "status", expected: 200 }), failedAt(201, "x"))).toBeUndefined();
    });
    it("counts each copy of a request sent several times at once: the answer judged is the one before the failing check", () => {
        const spec = TestSpecSchema.parse({ testId: "API-001", title: "Concurrency: x", kind: "api", tags: ["api", "workflow", "concurrency"], steps: [{ action: "request", method: "POST", path: "/x", parallel: 3 }, { action: "request", method: "GET", path: "/x" }, { action: "assertResponse", check: "relation", expression: "count(items) == 1" }] });
        const r: ScriptRun = { ...run(200), failedStepIndex: 2, steps: [{ index: 0, title: "1. POST", status: "passed" }, { index: 1, title: "2. GET", status: "passed" }, { index: 2, title: "3. One record", status: "failed", error: "Error: Relation check failed: count(items) == 1. Values: count(items) = 3." }], responses: [{ method: "POST", path: "/x", status: 201 }, { method: "POST", path: "/x", status: 409 }, { method: "POST", path: "/x", status: 201 }, { method: "GET", path: "/x", status: 200 }] };
        expect(apiFinding(spec, r)).toMatch(/breaks a stated rule/);
    });
});

// oracles-1: a read-back whose stored value is wrong is a finding, and a repair may not make the wrong value the stated expectation.
describe("read-back (C9) of an accepted write", () => {
    const READ_BACK = "standard rule: read-back equals what was written";
    const readback = (expected: string, source?: string) =>
        TestSpecSchema.parse({
            testId: "API-002",
            title: "Workflow: what is written is read back",
            kind: "api",
            type: "workflow",
            tags: ["readback", "mutating"],
            steps: [
                { action: "request", method: "PUT", path: "/api/profile", body: { displayName: "New name" } },
                { action: "assertResponse", check: "statusClass", expected: "2xx" },
                { action: "request", method: "GET", path: "/api/profile" },
                { action: "assertResponse", check: "statusClass", expected: "2xx" },
                { action: "assertResponse", check: "jsonPath", path: "displayName", expected, ...(source ? { source } : {}) },
            ],
        });
    const ran = (writeStatus: number): ScriptRun => ({
        testId: "API-002",
        status: "failed",
        durationMs: 1,
        failedStepIndex: 4,
        steps: [0, 1, 2, 3].map((index) => ({ index, title: `${index + 1}. ok`, status: "passed" as const })).concat({ index: 4, title: "5. The read returns the written displayName", status: "failed", error: 'Error: expect(received).toEqual(expected)\nExpected: "New name"\nReceived: "Old name"' } as never),
        artifacts: [],
        responses: [{ method: "PUT", path: "/api/profile", status: writeStatus }, { method: "GET", path: "/api/profile", status: 200 }],
    });

    it("a sourced read-back that returns another value after a 2xx write is a finding, not a test to repair", () => {
        expect(apiFinding(readback("New name", READ_BACK), ran(200))).toMatch(/does not keep what was written: PUT \/api\/profile was accepted with HTTP 200.*Expected: "New name" Received: "Old name"/);
        // the write was refused, or the check states nothing: left to the repair loop as before
        expect(apiFinding(readback("New name", READ_BACK), ran(400))).toBeUndefined();
        expect(apiFinding(readback("New name"), ran(200))).toBeUndefined();
    });

    it("the same value written another way is not a finding, and a repair may write it the application's way (review)", () => {
        const answered = (expected: string, received: string): ScriptRun => {
            const r = ran(200);
            return { ...r, steps: r.steps.map((st) => (st.index === 4 ? { ...st, error: `Error: expect(received).toEqual(expected)\nExpected: ${expected}\nReceived: ${received}` } : st)) };
        };
        const finding = (expected: string, received: string) => apiFinding(readback("x", READ_BACK), answered(expected, received));
        // a time with milliseconds or another offset, a number as text, a trailing space: kept as written
        expect(finding('"2024-05-01T10:00:00Z"', '"2024-05-01T10:00:00.000Z"')).toBeUndefined();
        expect(finding('"2024-05-01T12:00:00+02:00"', '"2024-05-01T10:00:00.000Z"')).toBeUndefined();
        expect(finding('"2024-05-01T10:00:00Z"', "1714557600000")).toBeUndefined();
        expect(finding('"42"', "42")).toBeUndefined();
        expect(finding('"New name"', '"New name "')).toBeUndefined();
        // real differences stay findings
        expect(finding('"2024-05-01T10:00:00Z"', '"2024-05-01T10:00:01Z"')).toMatch(/does not keep what was written/);
        expect(finding('"42"', "43")).toMatch(/does not keep what was written/);
        expect(finding('"New name"', '"new name"')).toMatch(/does not keep what was written/);
        const timed = (expected: string) =>
            TestSpecSchema.parse({ ...readback("x", READ_BACK), steps: readback("x", READ_BACK).steps.map((st, i) => (i === 4 ? { ...st, path: "updatedAt", expected } : st)) });
        expect(weakensApiTest(timed("2024-05-01T10:00:00Z"), timed("2024-05-01T10:00:00.000Z").steps)).toBeUndefined();
        expect(weakensApiTest(timed("2024-05-01T10:00:00Z"), timed("2024-05-02T10:00:00Z").steps)).toMatch(/sourced check/);
    });

    it("a repair may not change a sourced check's expected value to what the application answered", () => {
        const proposal = (expected: string) => readback(expected).steps;
        expect(weakensApiTest(readback("New name", READ_BACK), proposal("Old name"))).toMatch(/sourced check standard rule: read-back equals what was written was changed/);
        expect(weakensApiTest(readback("New name", READ_BACK), proposal("New name"))).toBeUndefined();
        // an unsourced check may still be corrected
        expect(weakensApiTest(readback("New name"), proposal("Old name"))).toBeUndefined();
    });
});
