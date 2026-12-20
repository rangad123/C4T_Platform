/**
 * The API tests expect what the OpenAPI document says (sheet 28 follow-up, E2E on the Practice Store):
 *   - a call whose document lists no 2xx answer is tested for its documented status (an endpoint that always fails with 500);
 *   - a streaming call (a WebSocket upgrade, a text/event-stream answer) gets no request test, with a reason, instead of a timeout;
 *   - a payload echoed inside a JSON answer is not a reflected-payload failure; the check stays where the answer may be HTML;
 *   - a valid call answered with the documented 404 of a fixed address is tested for that status (documentedCallerStatus, applied by
 *     the validator before any AI repair); one answered with a documented 403 is a finding to review (documentedRefusal, owner 2026-12-18).
 * Pure: npx vitest run -c vitest.fast.config.ts tests/engine/api/api-documented-status-unit.test.ts
 */
import { describe, expect, it } from "vitest";
import { documentedCallerStatus, documentedRefusal } from "../../../src/engine/api/documented-status.js";
import { parseOpenApi } from "../../../src/engine/api/openapi.js";
import { apiTokenRefused, tokenServedCalls } from "../../../src/engine/evidence/failure-facts.js";
import { generateApiSpecs, type DraftSpec } from "../../../src/engine/api/test-specs.js";
import type { TestSpec } from "../../../src/engine/spec/schema.js";
import type { ScriptRun } from "../../../src/engine/validation/runner.js";
import { assessSeverity } from "../../../src/engine/validation/severity.js";

const json = (schema: object = { type: "object", properties: { ok: { type: "boolean" } } }) => ({ content: { "application/json": { schema } } });
const err = (description: string) => ({ description, ...json({ type: "object", properties: { error: { type: "object" } } }) });
const DOC = {
    openapi: "3.1.0",
    info: { title: "Shop", version: "1" },
    paths: {
        "/api/broken": { get: { summary: "Always fails", responses: { 500: err("Server error") } } },
        "/api/live/ws": { get: { summary: "WebSocket chat", responses: { 101: { description: "Switching Protocols (WebSocket)" }, 426: err("Upgrade required") } } },
        "/api/live/events": { get: { summary: "Events", responses: { 200: { description: "OK", content: { "text/event-stream": { schema: { type: "string" } } } } } } },
        "/api/mailbox": { get: { summary: "Mailbox", parameters: [{ name: "to", in: "query", required: true, schema: { type: "string" } }], responses: { 200: { description: "OK", ...json() }, 400: err("Invalid") } } },
        "/search": { get: { summary: "Search page", parameters: [{ name: "q", in: "query", schema: { type: "string" } }], responses: { 200: { description: "OK", content: { "text/html": { schema: { type: "string" } } } } } } },
        "/api/admin/users": { get: { summary: "Every account", security: [{ bearerAuth: [] }], responses: { 200: { description: "OK", ...json() }, 401: err("Not signed in"), 403: err("Admins only") } } },
        "/api/account/avatar": { get: { summary: "Your avatar", security: [{ bearerAuth: [] }], responses: { 200: { description: "OK", content: { "image/png": {} } }, 401: err("Not signed in"), 404: err("Not found") } } },
        "/api/products/{id}": { get: { summary: "One product", parameters: [{ name: "id", in: "path", required: true, example: 1, schema: { type: "integer" } }], responses: { 200: { description: "OK", ...json() }, 404: err("Not found") } } },
    },
    components: { securitySchemes: { bearerAuth: { type: "http", scheme: "bearer" } } },
};
const apis = parseOpenApi(DOC as never, "http://shop.test/openapi.json").operations;
const gen = generateApiSpecs(apis, { allowMutating: false, maxPerEndpoint: 6 });
const of = (endpoint: string) => gen.specs.filter((s) => s.title.startsWith(`${endpoint}:`));
const happy = (endpoint: string) => of(endpoint).find((s) => s.tags.includes("happy-path"))!;
const statusStep = (s: DraftSpec) => s.steps.find((x) => x.action === "assertResponse" && (x.check === "status" || x.check === "statusClass")) as { check: string; expected: unknown } | undefined;

describe("API tests from the document", () => {
    it("keeps each answer's media type from the document", () => {
        const events = apis.find((a) => a.path === "/api/live/events")!;
        expect(events.spec!.responses[0]).toMatchObject({ status: "200", contentType: "text/event-stream" });
    });

    it("tests a call that documents no 2xx answer for its documented status", () => {
        expect(statusStep(happy("GET /api/broken"))).toMatchObject({ check: "status", expected: 500 });
        expect(happy("GET /api/broken").title).toBe("GET /api/broken: answers its documented 500");
        // A call with a documented success still expects it.
        expect(statusStep(happy("GET /api/products/{id}"))).toMatchObject({ check: "statusClass", expected: "2xx" });
    });

    it("makes no request test for a streaming call, and says why", () => {
        expect(of("GET /api/live/ws")).toEqual([]);
        expect(of("GET /api/live/events")).toEqual([]);
        expect(gen.skipped).toEqual([
            { endpoint: "GET /api/live/ws", reason: expect.stringMatching(/WebSocket/) },
            { endpoint: "GET /api/live/events", reason: expect.stringMatching(/event stream/) },
        ]);
    });

    it("checks a reflected payload only where the answer may be HTML, never inside a JSON answer", () => {
        const injection = (endpoint: string) => of(endpoint).find((s) => s.tags.includes("injection"))!;
        const reflected = (s: DraftSpec) => s.steps.some((x) => x.action === "assertResponse" && x.check === "bodyNotContains");
        expect(reflected(injection("GET /api/mailbox"))).toBe(false);
        // The injection test still checks there is no server error.
        expect(injection("GET /api/mailbox").steps.filter((x) => x.action === "assertResponse" && x.check === "statusBelow")).toHaveLength(2);
        expect(reflected(injection("GET /search"))).toBe(true);
    });
});

const doc = (path: string) => {
    const ep = apis.find((a) => `${a.method} ${a.path}` === path)!;
    return { method: ep.method, path: ep.path, statuses: ep.statuses, requiresAuth: ep.requiresAuth, summary: ep.summary, spec: ep.spec };
};
const asSpec = (d: DraftSpec): TestSpec => ({ ...d, testId: "API-001" }) as TestSpec;
/** A failed run of the happy path: the request answered `status`, the status step failed. */
const failedAt = (s: TestSpec, status: number, path: string): ScriptRun => ({
    testId: s.testId,
    status: "failed",
    durationMs: 5,
    error: "expect(received).toBe(expected)",
    failedStepIndex: s.steps.findIndex((x) => x.action === "assertResponse" && x.check === "statusClass"),
    steps: [],
    artifacts: [],
    responses: [{ method: "GET", path, status }],
});

describe("a valid call this account is refused, as the document lists for it", () => {
    it("a documented 403 on the happy path stays a finding to review, never the test's new expected result", () => {
        const s = asSpec(happy("GET /api/admin/users"));
        const run = failedAt(s, 403, "/api/admin/users");
        expect(documentedCallerStatus(s, run, doc("GET /api/admin/users"))).toBeUndefined();
        expect(documentedRefusal(s, run, doc("GET /api/admin/users"))).toMatch(/^The API refused a call this account was expected to make: GET \/api\/admin\/users answered HTTP 403 \("Admins only"\)/);
        // Not listed, or not the happy path's 2xx check: no such finding.
        expect(documentedRefusal(s, failedAt(s, 401, "/api/admin/users"), doc("GET /api/admin/users"))).toBeUndefined();
        expect(documentedRefusal(s, failedAt(s, 403, "/api/account/avatar"), doc("GET /api/account/avatar"))).toBeUndefined();
        expect(documentedRefusal(s, { ...run, failedStepIndex: 0 }, doc("GET /api/admin/users"))).toBeUndefined();
    });

    it("the finding is medium, and a 403 counts like a 401 only for a call the saved token was served before (review 2, finding 5)", () => {
        const s = asSpec(happy("GET /api/admin/users"));
        const run = failedAt(s, 403, "/api/admin/users");
        // A person decides whether the account, the rule or an ended session is wrong: not as severe as the happy path's own priority.
        expect(assessSeverity(s, "NEEDS_REVIEW", documentedRefusal(s, run, doc("GET /api/admin/users")))?.severity).toBe("medium");
        const steps = Array.from({ length: run.failedStepIndex + 1 }, (_, index) => ({ index, status: index === run.failedStepIndex ? "failed" : "passed" }));
        // Django REST Framework answers an expired session with 403: a call the token was answered 2xx earlier in the run counts.
        const served = tokenServedCalls([{ spec: s, run: { responses: [{ method: "GET", path: "/api/admin/users?page=1", status: 200 }] } }]);
        expect(apiTokenRefused(s, { ...run, steps }, { apiToken: "t" }, served)).toBe(true);
        // A token that never had permission there: its own finding, not "the token stopped".
        expect(apiTokenRefused(s, { ...run, steps }, { apiToken: "t" })).toBe(false);
        expect(apiTokenRefused(s, { ...run, steps, responses: [{ method: "GET", path: "/api/admin/users", status: 404 }] }, { apiToken: "t" }, served)).toBe(false);
    });

    it("is tested for the documented 404 of a fixed address (no avatar yet)", () => {
        const s = asSpec(happy("GET /api/account/avatar"));
        expect(statusStep(documentedCallerStatus(s, failedAt(s, 404, "/api/account/avatar"), doc("GET /api/account/avatar"))!.spec)).toMatchObject({ check: "status", expected: 404 });
    });

    it("stays a failure otherwise: a status the document does not list, a 404 for a record, a 500, or not the happy path", () => {
        const admin = asSpec(happy("GET /api/admin/users"));
        expect(documentedCallerStatus(admin, failedAt(admin, 404, "/api/admin/users"), doc("GET /api/admin/users"))).toBeUndefined();
        expect(documentedCallerStatus(admin, failedAt(admin, 401, "/api/admin/users"), doc("GET /api/admin/users"))).toBeUndefined();
        const product = asSpec(happy("GET /api/products/{id}"));
        expect(documentedCallerStatus(product, failedAt(product, 404, "/api/products/1"), doc("GET /api/products/{id}"))).toBeUndefined();
        const unauth = asSpec(of("GET /api/admin/users").find((s) => s.tags.includes("auth"))!);
        expect(documentedCallerStatus(unauth, { ...failedAt(unauth, 403, "/api/admin/users"), failedStepIndex: 1 }, doc("GET /api/admin/users"))).toBeUndefined();
        expect(documentedCallerStatus(admin, failedAt(admin, 403, "/api/admin/users"), undefined)).toBeUndefined();
    });
});
