/**
 * Quality round 3 (2026-12-18), lane api: generated API tests that were wrong on valid APIs or missed real defects (audit api-1..10).
 * Expected values come from the OpenAPI meaning of each document, not from a run of the generators.
 */
import { describe, expect, it } from "vitest";
import { backendOpsChains } from "../../../src/engine/api/backend-ops.js";
import { parseOpenApi } from "../../../src/engine/api/openapi.js";
import { generateApiSpecs, type DraftSpec } from "../../../src/engine/api/test-specs.js";
import { generateApiWorkflowSpecs } from "../../../src/engine/api/workflows.js";
import { loadContractRuntime } from "../../../src/engine/contracts/check.js";
import { diffOpenApi } from "../../../src/engine/contracts/diff.js";
import { normalizeApiPath } from "../../../src/engine/discovery/network.js";
import { mergeApis } from "../../../src/engine/orchestrator.js";
import { TestSpecSchema, type Step } from "../../../src/engine/spec/schema.js";
import type { ApiEndpointModel } from "../../../src/engine/understanding/app-model.js";
import type { ScriptRun } from "../../../src/engine/validation/runner.js";
import { apiFinding } from "../../../src/engine/validation/validator.js";

const BASE = "http://127.0.0.1:9999";
const doc = (paths: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({ openapi: "3.0.0", info: { title: "t", version: "1" }, servers: [{ url: BASE }], paths, ...extra });
const ops = (paths: Record<string, unknown>, extra?: Record<string, unknown>) => parseOpenApi(doc(paths, extra), `${BASE}/openapi.json`).operations;
const json = (schema: unknown) => ({ content: { "application/json": { schema } } });
const idList = { "200": { description: "ok", ...json({ type: "array", items: { type: "object", properties: { id: { type: "string" } } } }) } };
const created = { "201": { description: "created", ...json({ type: "object", properties: { id: { type: "string" } } }) } };
const body = (properties: Record<string, unknown>, required = Object.keys(properties)) => ({ required: true, ...json({ type: "object", properties, required }) });
const requests = (s: DraftSpec) => s.steps.filter((x): x is Extract<Step, { action: "request" }> => x.action === "request");
const BEARER = { security: [{ bearer: [] }], components: { securitySchemes: { bearer: { type: "http", scheme: "bearer" } } } };
const GEN = { allowMutating: true, maxPerEndpoint: 50 };
const observed = (method: string, path: string, extra: Partial<ApiEndpointModel> = {}): ApiEndpointModel => ({ method, path, origin: BASE, statuses: [200], queryParams: [], source: "network", usedIn: ["/"], ...extra });

/** The run of a spec whose request steps were answered with `statuses` and whose step `failedAt` failed. */
const runOf = (spec: DraftSpec, failedAt: number, statuses: number[]): ScriptRun => ({
    testId: "API-001",
    status: "failed",
    durationMs: 1,
    failedStepIndex: failedAt,
    steps: spec.steps.slice(0, failedAt + 1).map((_s, index) => ({ index, title: `${index + 1}. step`, status: index === failedAt ? "failed" : "passed", error: index === failedAt ? "Expected 4xx" : undefined })),
    artifacts: [],
    responses: requests(spec).slice(0, statuses.length).map((r, i) => ({ method: r.method, path: r.path, status: statuses[i]! })),
});

describe("api-1: the browser sending its token does not make an endpoint documented as signed-in", () => {
    it("a documented sign-in requirement answered 200 without credentials is a security finding", () => {
        // An observed call's 200 is a low "check this" finding instead (owner decision 12, api-decisions-r3-unit.test.ts).
        const documented = generateApiSpecs(ops({ "/api/orders": { get: { responses: idList } } }, BEARER), GEN).specs.find((s) => s.tags.includes("auth"))!;
        expect(apiFinding(TestSpecSchema.parse({ ...documented, testId: "API-002" }), runOf(documented, 1, [200]))).toMatch(/requiring authentication/);
    });
    it("an operation the document makes optional sign-in stays optional after the browser called it with its token", () => {
        const optional = ops({ "/api/products": { get: { security: [{}, { bearer: [] }], responses: idList } } });
        const merged = mergeApis(optional, [observed("GET", "/api/products", { requiresAuth: true })], new Set([BASE]));
        expect(merged).toHaveLength(1);
        expect(merged[0]!.requiresAuth).toBe(false);
    });
});

describe("api-2: a writeOnly field is not expected in a response", () => {
    it("a required writeOnly password is not missing from GET /api/me", () => {
        const user = { type: "object", required: ["email", "password"], properties: { email: { type: "string" }, password: { type: "string", writeOnly: true } } };
        const schema = ops({ "/api/me": { get: { responses: { "200": { description: "ok", ...json(user) } } } } })[0]!.spec!.responses[0]!.schema;
        expect(() => loadContractRuntime().contractAssert({ email: "a@b.co" }, schema)).not.toThrow();
        // A missing required field that is not writeOnly is still a difference.
        expect(() => loadContractRuntime().contractAssert({ password: "x" }, schema)).toThrow(/response\.email: is missing/);
    });
});

describe("api-3: the no-credentials, boundary and injection checks of a write send a real reference", () => {
    const eps = () =>
        ops(
            {
                "/api/products": { get: { responses: idList } },
                "/api/orders": {
                    post: {
                        requestBody: body({ productId: { type: "string" }, note: { type: "string" }, quantity: { type: "integer" } }),
                        responses: { "201": { description: "created" }, "401": { description: "not signed in" } },
                    },
                },
            },
            BEARER,
        );
    it("the auth check reads a real productId first and accepts any refusal below 404 (401 or 403, whichever the document lists)", () => {
        const specs = generateApiSpecs(eps(), GEN).specs;
        const auth = specs.find((s) => s.title === "POST /api/orders: rejects requests without credentials")!;
        expect(requests(auth).map((r) => [r.method, r.path, r.auth])).toEqual([
            ["GET", "/api/products", "default"],
            ["POST", "/api/orders", "none"],
        ]);
        expect((requests(auth).at(-1)!.body as Record<string, unknown>).productId).toBe("{{productId}}");
        expect(auth.steps.slice(-2)).toMatchObject([
            { action: "assertResponse", check: "statusClass", expected: "4xx" },
            { action: "assertResponse", check: "statusBelow", expected: 404 },
        ]);
    });
    it("the auth check takes a 404 when the document gives 404 and no 401/403 (an API that hides private records)", () => {
        const checks = (responses: Record<string, unknown>) => {
            const auth = generateApiSpecs(ops({ "/api/repos": { get: { responses } } }, BEARER), GEN).specs.find((s) => s.title === "GET /api/repos: rejects requests without credentials")!;
            return auth.steps.filter((x) => x.action === "assertResponse").map((x) => (x as { check: string }).check);
        };
        expect(checks({ "200": { description: "ok" }, "404": { description: "not found" } })).toEqual(["statusClass"]);
        expect(checks({ "200": { description: "ok" }, "401": { description: "no" }, "404": { description: "not found" } })).toEqual(["statusClass", "statusBelow"]);
    });
    it("the injection and boundary payloads go into the free-text field, with a real productId", () => {
        const specs = generateApiSpecs(eps(), GEN).specs;
        const injection = specs.find((s) => s.title === 'POST /api/orders: handles injection payloads in "note" safely')!;
        expect(injection).toBeDefined();
        expect(requests(injection)[0]).toMatchObject({ method: "GET", path: "/api/products" });
        for (const r of requests(injection).slice(1)) expect((r.body as Record<string, unknown>).productId).toBe("{{productId}}");
        expect(specs.some((s) => s.title === 'POST /api/orders: handles boundary values for "note" without a server error')).toBe(true);
    });
    it("without a list for the reference the write gets no such checks (a made-up id would be refused as unknown)", () => {
        const noList = eps().filter((e) => e.path !== "/api/products");
        const titles = generateApiSpecs(noList, GEN).specs.map((s) => s.title);
        expect(titles.filter((t) => /without credentials|injection|boundary/.test(t))).toEqual([]);
    });
});

describe("api-4: readOnly fields are not sent", () => {
    it("Pet.id (readOnly) is neither in the body nor checked as an input", () => {
        const pet = { type: "object", required: ["id", "name"], properties: { id: { type: "integer", readOnly: true, minimum: 1 }, name: { type: "string" } } };
        const eps = ops({ "/api/pets": { post: { requestBody: { required: true, ...json(pet) }, responses: { "201": { description: "created" }, "400": { description: "invalid" } } } } });
        const specs = generateApiSpecs(eps, GEN).specs;
        expect(specs.map((s) => s.title).filter((t) => t.includes('"id"'))).toEqual([]);
        const happy = specs.find((s) => s.tags.includes("happy-path"))!;
        expect(requests(happy).at(-1)!.body).not.toHaveProperty("id");
    });
});

describe("api-5: the write-read and login chains never write to the document's example record", () => {
    it("PUT /api/users/{id} (example 1) is not sent to /api/users/1", () => {
        const id = { name: "id", in: "path", required: true, schema: { type: "integer", example: 1 } };
        const user = { type: "object", properties: { id: { type: "integer" }, name: { type: "string" } } };
        const eps = ops(
            {
                "/auth/login": { post: { security: [], requestBody: body({ email: { type: "string" }, password: { type: "string" } }), responses: { "200": { description: "ok", ...json({ type: "object", properties: { token: { type: "string" } } }) } } } },
                "/api/users/{id}": {
                    parameters: [id],
                    get: { responses: { "200": { description: "ok", ...json(user) } } },
                    put: { requestBody: body({ name: { type: "string" } }), responses: { "200": { description: "ok", ...json(user) } } },
                    delete: { responses: { "204": { description: "gone" } } },
                },
            },
            BEARER,
        );
        const sent = generateApiWorkflowSpecs(eps, { allowMutating: true, maxWorkflows: 50 }).specs.flatMap(requests);
        expect(sent.filter((r) => r.method !== "GET" && r.path === "/api/users/1")).toEqual([]);
    });
});

describe("api-6: required header parameters are sent", () => {
    it("POST /api/payments with a required Idempotency-Key: every request carries one, each its own", () => {
        const key = { name: "Idempotency-Key", in: "header", required: true, schema: { type: "string" } };
        const eps = ops({
            "/api/payments": { get: { responses: idList }, post: { parameters: [key], requestBody: body({ amount: { type: "integer" } }), responses: created } },
            "/api/payments/{id}": { get: { parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }], responses: { "200": { description: "ok", ...json({ type: "object", properties: { id: { type: "string" }, amount: { type: "integer" } } }) } } } },
        });
        const happy = generateApiSpecs(eps, GEN).specs.find((s) => s.title === "POST /api/payments: succeeds with a valid request")!;
        expect(requests(happy).at(-1)!.headers?.["Idempotency-Key"]).toEqual(expect.stringContaining("{{unique}}"));
        const crud = generateApiWorkflowSpecs(eps, { allowMutating: true, maxWorkflows: 50 }).specs.find((s) => s.tags.includes("crud"))!;
        const keys = requests(crud).filter((r) => r.method === "POST").map((r) => r.headers?.["Idempotency-Key"]);
        expect(keys.length).toBeGreaterThan(1);
        expect(keys.every(Boolean)).toBe(true);
        // Two creates in one chain are two payments: the same key would make the second one answer with the first.
        expect(new Set(keys).size).toBe(keys.length);
    });
});

describe("api-7: the idempotency check needs no list", () => {
    it("POST /api/payments with an Idempotency-Key and only GET /api/payments/{id}: the duplicate chain is made", () => {
        const key = { name: "Idempotency-Key", in: "header", required: true, schema: { type: "string" } };
        const eps = ops({
            "/api/payments": { post: { parameters: [key], requestBody: body({ amount: { type: "integer" } }), responses: created } },
            "/api/payments/{id}": { get: { parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }], responses: created } },
        });
        const chain = backendOpsChains(eps).find((c) => c.name === "duplicate_api_payments");
        expect(chain).toBeDefined();
        expect(chain!.spec.steps).toContainEqual(expect.objectContaining({ check: "jsonPath", expected: "{{firstId}}", path: "id" }));
        expect(chain!.spec.steps.some((s) => s.action === "assertResponse" && s.check === "relation")).toBe(false);
    });
});

describe("api-8: an observed write's body is probed", () => {
    it("POST /api/feedback seen with {message, rating}: injection and boundary checks on message", () => {
        const feedback = observed("POST", "/api/feedback", { statuses: [201], examplePath: "/api/feedback", requestSchema: { type: "object", properties: { message: { type: "string" }, rating: { type: "number" } } }, sampleRequestBody: { message: "hi", rating: 5 } });
        const specs = generateApiSpecs([feedback], GEN).specs;
        const injection = specs.find((s) => s.title === 'POST /api/feedback: handles injection payloads in "message" safely')!;
        expect(injection).toBeDefined();
        expect(requests(injection)[0]!.body).toEqual({ message: "' OR '1'='1' --", rating: 5 });
        expect(specs.some((s) => s.title === 'POST /api/feedback: handles boundary values for "message" without a server error')).toBe(true);
        // One observation does not say what is required or typed.
        expect(specs.map((s) => s.title).filter((t) => /missing required|invalid type/.test(t))).toEqual([]);
    });
});

describe("api-9: a record address is one endpoint", () => {
    it("an observed slug address merges into its documented template", () => {
        const slug = ops({ "/api/products/{slug}": { get: { parameters: [{ name: "slug", in: "path", required: true, schema: { type: "string" } }], responses: { "200": { description: "ok" } } } } });
        const merged = mergeApis(slug, [observed("GET", "/api/products/blue-widget", { usedIn: ["/products/blue-widget"] })], new Set([BASE]));
        expect(merged).toHaveLength(1);
        expect(merged[0]!.usedIn).toContain("/products/blue-widget");
    });
    it("a documented literal address is kept apart from the template next to it", () => {
        const both = ops({
            "/api/products/featured": { get: { responses: { "200": { description: "ok" } } } },
            "/api/products/{slug}": { get: { parameters: [{ name: "slug", in: "path", required: true, schema: { type: "string" } }], responses: { "200": { description: "ok" } } } },
        });
        const merged = mergeApis(both, [observed("GET", "/api/products/featured", { usedIn: ["/home"] })], new Set([BASE]));
        expect(merged.find((e) => e.path === "/api/products/featured")!.usedIn).toContain("/home");
        expect(merged.find((e) => e.path === "/api/products/{slug}")!.usedIn).not.toContain("/home");
    });
    it("prefixed record codes become a template without a document; version and page words do not", () => {
        expect(normalizeApiPath("/api/orders/ORD-0042")).toBe("/api/orders/{id}");
        expect(normalizeApiPath("/api/orders/inv_10023")).toBe("/api/orders/{id}");
        expect(normalizeApiPath("/api/v2/orders")).toBe("/api/v2/orders");
        expect(normalizeApiPath("/api/guide/step-1")).toBe("/api/guide/step-1");
        // Lower-case names with digits are endpoints of their own.
        for (const p of ["/api/crypto/sha256", "/api/codecs/h264", "/api/reports/fy2024"]) expect(normalizeApiPath(p)).toBe(p);
    });
});

describe("api-10: the API diff sees narrowed constraints and new nulls", () => {
    const pets = (name: unknown, qty: unknown, email: unknown) =>
        doc({
            "/pets": {
                post: {
                    requestBody: { required: true, ...json({ type: "object", properties: { name, qty } }) },
                    responses: { "200": { description: "ok", ...json({ type: "object", required: ["email"], properties: { email } }) } },
                },
            },
        });
    it("maxLength, pattern, maximum and nullable are breaking; integer to number on a request is not", () => {
        const d = diffOpenApi(
            pets({ type: "string" }, { type: "integer" }, { type: "string" }),
            pets({ type: "string", maxLength: 10, pattern: "^[a-z]+$" }, { type: "integer", maximum: 5 }, { type: "string", nullable: true }),
        );
        expect(d.breaking).toHaveLength(4);
        const widened = diffOpenApi(pets({ type: "string" }, { type: "integer" }, { type: "string" }), pets({ type: "string" }, { type: "number" }, { type: "string" }));
        expect(widened.breaking).toEqual([]);
        expect(widened.nonBreaking.map((c) => c.message)).toContainEqual(expect.stringMatching(/qty.*integer to number/));
        // A response that narrows number to integer still reads as a number: not breaking either; the other way is.
        const resp = (t: string) => doc({ "/n": { get: { responses: { "200": { description: "ok", ...json({ type: "object", properties: { n: { type: t } } }) } } } } });
        expect(diffOpenApi(resp("number"), resp("integer")).breaking).toEqual([]);
        expect(diffOpenApi(resp("integer"), resp("number")).breaking).toHaveLength(1);
    });
    it("a changed pattern or format is noted, not breaking: it may accept more", () => {
        const name = (s: object) => pets({ type: "string", ...s }, { type: "integer" }, { type: "string" });
        for (const [from, to] of [[{ pattern: "^[a-z]+$" }, { pattern: "^[a-z0-9]+$" }], [{ format: "email" }, { format: "idn-email" }]]) {
            const d = diffOpenApi(name(from!), name(to!));
            expect(d.breaking).toEqual([]);
            expect(d.nonBreaking).toHaveLength(1);
        }
    });
});
