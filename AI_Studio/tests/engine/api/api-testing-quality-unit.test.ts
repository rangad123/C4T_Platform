/**
 * Quality round 2026-12-11, lane api-testing: generated API tests and API reports that were wrong on valid APIs (audit findings 1-5,
 * 8-12). Expected values come from the OpenAPI meaning of each document, not from a run of the generators.
 */
import { describe, expect, it } from "vitest";
import { backendOpsChains } from "../../../src/engine/api/backend-ops.js";
import { generateConcurrencySpecs } from "../../../src/engine/api/concurrency.js";
import { parseOpenApi } from "../../../src/engine/api/openapi.js";
import { aimedCases } from "../../../src/engine/api/probes.js";
import { generateApiSpecs, type DraftSpec } from "../../../src/engine/api/test-specs.js";
import { generateApiWorkflowSpecs } from "../../../src/engine/api/workflows.js";
import { loadContractRuntime } from "../../../src/engine/contracts/check.js";
import { diffOpenApi } from "../../../src/engine/contracts/diff.js";
import { addObservations, diffSnapshots, loadDriftRuntime, type OpObservation } from "../../../src/engine/contracts/drift.js";
import { renderScript } from "../../../src/engine/generators/index.js";
import { TestSpecSchema, type Step } from "../../../src/engine/spec/schema.js";

const BASE = "http://127.0.0.1:9999";
const doc = (paths: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({ openapi: "3.0.0", info: { title: "t", version: "1" }, servers: [{ url: BASE }], paths, ...extra });
const ops = (paths: Record<string, unknown>, extra?: Record<string, unknown>) => parseOpenApi(doc(paths, extra), `${BASE}/openapi.json`).operations;
const json = (schema: unknown) => ({ content: { "application/json": { schema } } });
const idList = { "200": { description: "ok", ...json({ type: "array", items: { type: "object", properties: { id: { type: "string" } } } }) } };
const created = { "201": { description: "created", ...json({ type: "object", properties: { id: { type: "string" } } }) } };
const body = (properties: Record<string, unknown>, required = Object.keys(properties)) => ({ required: true, ...json({ type: "object", properties, required }) });
const requests = (s: DraftSpec) => s.steps.filter((x): x is Extract<Step, { action: "request" }> => x.action === "request");
const relations = (specs: DraftSpec[]) => specs.flatMap((s) => s.steps.flatMap((x) => (x.action === "assertResponse" && x.check === "relation" ? [x.expression] : [])));
const GEN = { allowMutating: true, maxPerEndpoint: 50 };

describe("api-testing-1: optional sign-in is not required sign-in", () => {
    it("security [{}, {bearer: []}] allows anonymous calls: no 'rejects requests without credentials' test", () => {
        const eps = ops({ "/api/products": { get: { security: [{}, { bearer: [] }], responses: idList } } });
        expect(eps[0]!.requiresAuth).toBe(false);
        expect(generateApiSpecs(eps, GEN).specs.filter((s) => s.tags.includes("auth"))).toEqual([]);
        // Required sign-in still gets the check.
        const required = ops({ "/api/products": { get: { security: [{ bearer: [] }], responses: idList } } });
        expect(required[0]!.requiresAuth).toBe(true);
    });
});

describe("api-testing-2: deep response schemas keep their meaning", () => {
    it("a valid body five levels deep (nullable field, $ref enum) matches its documented schema", () => {
        const schema = {
            type: "object",
            properties: {
                data: {
                    type: "array",
                    items: { type: "object", properties: { customer: { type: "object", properties: { address: { type: "object", properties: { line2: { type: "string", nullable: true }, country: { $ref: "#/components/schemas/Country" } } } } } } },
                },
            },
        };
        const eps = ops({ "/api/customers": { get: { responses: { "200": { description: "ok", ...json(schema) } } } } }, { components: { schemas: { Country: { type: "string", enum: ["IN", "US"] } } } });
        const documented = eps[0]!.spec!.responses[0]!.schema;
        expect(() => loadContractRuntime().contractAssert({ data: [{ customer: { address: { line2: null, country: "IN" } } }] }, documented)).not.toThrow();
    });
});

const CART = {
    "/api/products": { get: { responses: idList } },
    "/api/cart/items": { post: { requestBody: body({ productId: { type: "string" }, quantity: { type: "integer" } }), responses: { "201": { description: "added" }, "400": { description: "invalid" } } } },
};

describe("api-testing-3: validation tests send a real reference id", () => {
    it("the missing-field and wrong-type tests take productId from the list first", () => {
        const specs = generateApiSpecs(ops(CART), GEN).specs;
        const missing = specs.find((s) => s.title === 'POST /api/cart/items: rejects a body missing required field "quantity"')!;
        const wrong = specs.find((s) => s.title === 'POST /api/cart/items: rejects an invalid type for "quantity"')!;
        for (const s of [missing, wrong]) {
            expect(requests(s)[0]).toMatchObject({ method: "GET", path: "/api/products", extract: { productId: "0.id" } });
            expect((requests(s).at(-1)!.body as Record<string, unknown>).productId).toBe("{{productId}}");
        }
        expect(requests(missing).at(-1)!.body).toEqual({ productId: "{{productId}}" });
    });
});

describe("api-testing-4: a record read without an example id still gets its no-credentials check", () => {
    it("GET /api/orders/{orderId}: the list is read signed in, then the record without credentials", () => {
        const eps = ops(
            {
                "/api/orders": { get: { responses: idList } },
                "/api/orders/{orderId}": { get: { parameters: [{ name: "orderId", in: "path", required: true, schema: { type: "string" } }], responses: { "200": { description: "ok" } } } },
            },
            { security: [{ bearer: [] }], components: { securitySchemes: { bearer: { type: "http", scheme: "bearer" } } } },
        );
        const s = generateApiSpecs(eps, GEN).specs.find((x) => x.title === "GET /api/orders/{orderId}: rejects requests without credentials");
        expect(s).toBeDefined();
        expect(requests(s!).map((r) => [r.method, r.path, r.auth])).toEqual([
            ["GET", "/api/orders", "default"],
            ["GET", "/api/orders/{{orderId}}", "none"],
        ]);
    });
});

describe("api-testing-5: a paged list is not counted", () => {
    const items = (listParams: unknown[]) =>
        ops({
            "/api/items": {
                get: { parameters: listParams, responses: idList },
                post: { requestBody: body({ name: { type: "string" } }), responses: { ...created, "409": { description: "An item with this name already exists" } } },
            },
        });
    const generated = (eps: ReturnType<typeof items>) => [...generateConcurrencySpecs(eps, { dataChanges: true, appUrl: BASE, gate: "bench" }).specs, ...backendOpsChains(eps).map((c) => c.spec)];
    const COUNT = "count([*]) == count($listBefore) + 1";

    it("a list with a limit parameter: the duplicate and concurrency checks keep the refusal but drop the list count", () => {
        const specs = generated(items([{ name: "limit", in: "query", schema: { type: "integer", default: 20 } }]));
        expect(specs).toHaveLength(2);
        expect(relations(specs)).not.toContain(COUNT);
        expect(specs.some((s) => s.steps.some((x) => x.action === "assertResponse" && x.check === "status" && x.expected === 409))).toBe(true);
        expect(relations(specs)).toContainEqual(expect.stringMatching(/^ok == 1 and refused == \d+$/));
    });
    it("an unpaged list keeps the count", () => {
        expect(relations(generated(items([])))).toEqual(expect.arrayContaining([COUNT, COUNT]));
    });
});

describe("api-testing-8: the CRUD list read of a nested collection uses the filled path", () => {
    it("no request goes to the template /users/{userId}/posts", () => {
        const userId = { name: "userId", in: "path", required: true, schema: { type: "string", example: "u1" } };
        const eps = ops({
            "/users/{userId}/posts": {
                parameters: [userId],
                get: { responses: idList },
                post: { requestBody: body({ title: { type: "string" } }), responses: created },
            },
            "/users/{userId}/posts/{postId}": {
                parameters: [userId, { name: "postId", in: "path", required: true, schema: { type: "string" } }],
                get: { responses: { "200": { description: "ok", ...json({ type: "object", properties: { id: { type: "string" }, title: { type: "string" } } }) } } },
            },
        });
        const specs = generateApiWorkflowSpecs(eps, { allowMutating: true, maxWorkflows: 50 }).specs;
        const crud = specs.filter((s) => requests(s).some((r) => r.method === "POST" && r.path === "/users/u1/posts"));
        expect(crud.length).toBeGreaterThan(0);
        expect(crud.flatMap(requests).filter((r) => r.path.includes("{userId}"))).toEqual([]);
        expect(crud.flatMap(requests)).toContainEqual(expect.objectContaining({ method: "GET", path: "/users/u1/posts" }));
    });
});

describe("api-testing-9: the CRUD update sends real reference ids", () => {
    it("PUT /api/orders/{orderId} sends the productId taken from the list", () => {
        const order = body({ productId: { type: "string" }, quantity: { type: "integer" } });
        const eps = ops({
            "/api/products": { get: { responses: idList } },
            "/api/orders": { post: { requestBody: order, responses: created } },
            "/api/orders/{orderId}": { parameters: [{ name: "orderId", in: "path", required: true, schema: { type: "string" } }], put: { requestBody: order, responses: { "200": { description: "ok" } } } },
        });
        const specs = generateApiWorkflowSpecs(eps, { allowMutating: true, maxWorkflows: 50 }).specs;
        const put = specs.flatMap(requests).find((r) => r.method === "PUT");
        expect(put).toBeDefined();
        expect((put!.body as Record<string, unknown>).productId).toBe("{{productId}}");
    });
});

describe("api-testing-10: drift keys a captured slug by the path the test wrote", () => {
    const shape = loadDriftRuntime().driftShape({ id: "x", name: "y" });
    const snapshot = (slug: string, jobId: string) => {
        const operations: Record<string, OpObservation> = {};
        addObservations(operations, [{ method: "GET", path: `/api/products/${slug}`, tpl: "/api/products/{{productId}}", status: 200, obs: shape }]);
        return { jobId, at: "2026-12-11T00:00:00Z", complete: true, operations };
    };
    it("two runs that read different first records report no change", () => {
        const d = diffSnapshots(snapshot("blue-widget", "a"), snapshot("red-widget", "b"));
        expect(d.breaking).toEqual([]);
        expect(d.nonBreaking).toEqual([]);
    });
    it("the script reports the written path next to the sent one", () => {
        const spec = TestSpecSchema.parse({
            testId: "API-001",
            title: "read a product",
            kind: "api",
            category: "Products",
            type: "functional",
            priority: "high",
            steps: [
                { action: "request", method: "GET", path: "/api/products", extract: { productId: "0.id" } },
                { action: "request", method: "GET", path: "/api/products/{{productId}}" },
            ],
            expectedResults: ["ok"],
            source: { origin: "openapi" },
        });
        const script = renderScript(spec, "playwright-api", { baseUrl: BASE }).content;
        expect(script).toContain('tpl: "/api/products/{{productId}}"');
        expect(script).toContain('call(request, "GET", "/api/products", { query: undefined, headers: undefined, body: undefined, auth: true })');
    });
});

describe("api-testing-11: a renamed path parameter is not a breaking change", () => {
    it("/users/{id} → /users/{userId} with the same type", () => {
        const at = (name: string) => doc({ [`/users/{${name}}`]: { get: { parameters: [{ name, in: "path", required: true, schema: { type: "string" } }], responses: { "200": { description: "ok" } } } } });
        expect(diffOpenApi(at("id"), at("userId"))).toEqual({ breaking: [], nonBreaking: [] });
        // A changed type is still seen.
        const typed = doc({ "/users/{id}": { get: { parameters: [{ name: "id", in: "path", required: true, schema: { type: "integer" } }], responses: { "200": { description: "ok" } } } } });
        expect(diffOpenApi(at("userId"), typed).breaking.length).toBeGreaterThan(0);
    });
});

describe("api-testing-12: the boundary aim does not loop over a huge quantity range", () => {
    const PRODUCTS = Array.from({ length: 30 }, (_, i) => ({ id: `p${i}`, price: 7 + i * 2 }));
    const plan = (max: number) => ({
        write: ops(CART).find((e) => e.method === "POST")!,
        refs: new Map([["productId", { values: PRODUCTS.map((p) => p.id), records: PRODUCTS }]]),
        numbers: [{ field: "quantity", min: 1, max, integer: true }],
        others: new Map<string, unknown>(),
    });
    it("an unreachable constant with maximum 2147483647 returns at once", () => {
        const t = performance.now();
        expect(aimedCases(plan(2147483647), [1])).toEqual([]);
        expect(performance.now() - t).toBeLessThan(500);
    });
    it("a quantity far up the range is still found for one record", () => {
        expect(aimedCases(plan(1_000_000), [7 * 5000])).toEqual([[{ path: "/api/cart/items", body: { productId: "p0", quantity: 5000 }, vars: { productId: "p0", quantity: 5000 } }]]);
    });
});

describe("api-testing-6: a 409 means 'a repeat is refused' only when the document says so (owner 2026-12-11)", () => {
    const items = (conflict: string, summary = "Add an item") =>
        ops({
            "/api/items": {
                get: { responses: idList },
                post: { summary, requestBody: body({ name: { type: "string" } }), responses: { ...created, "409": { description: conflict } } },
            },
        });
    const repeats = (eps: ReturnType<typeof items>) => [
        ...generateApiSpecs(eps, GEN).specs.filter((s) => s.title.includes("the same request twice")),
        ...backendOpsChains(eps).filter((c) => c.name.startsWith("duplicate_")),
        ...generateConcurrencySpecs(eps, { dataChanges: true, appUrl: BASE, gate: "bench" }).specs,
    ];
    it("409 'Not enough stock' is another refusal: no duplicate or concurrency check", () => {
        expect(repeats(items("Not enough stock"))).toEqual([]);
    });
    it("409 'The product does not exist' is not a repeat refusal", () => {
        expect(repeats(items("The product does not exist"))).toEqual([]);
        expect(repeats(items("The product no longer exists"))).toEqual([]);
    });
    it("a summary that says the action happens once makes any 409 a repeat refusal", () => {
        expect(repeats(items("Order not payable", "Pay a placed order (once)"))).toHaveLength(3);
    });
    it("409 'Name already taken' refuses a repeat: the duplicate, backend and concurrency checks are made", () => {
        expect(repeats(items("Name already taken"))).toHaveLength(3);
    });
});

describe("api-testing-7: PUT and DELETE never go to the document's example record (owner 2026-12-11)", () => {
    it("PUT and DELETE /api/users/{id} with example 1: only a made-up id is sent", () => {
        const id = { name: "id", in: "path", required: true, schema: { type: "integer", example: 1 } };
        const eps = ops(
            {
                "/api/users/{id}": {
                    parameters: [id],
                    put: { requestBody: body({ name: { type: "string" } }), responses: { "200": { description: "ok" }, "404": { description: "not found" } } },
                    delete: { responses: { "204": { description: "deleted" }, "404": { description: "not found" } } },
                },
            },
            { security: [{ bearer: [] }], components: { securitySchemes: { bearer: { type: "http", scheme: "bearer" } } } },
        );
        const specs = generateApiSpecs(eps, GEN).specs;
        const sent = specs.flatMap(requests).filter((r) => r.method === "PUT" || r.method === "DELETE");
        expect(sent.length).toBeGreaterThan(0);
        expect(sent.filter((r) => r.path === "/api/users/1")).toEqual([]);
        expect(new Set(sent.map((r) => r.path))).toEqual(new Set(["/api/users/999999999", "/api/users/abc"]));
        // No no-credentials check on the made-up id: a 404 for the missing record would pass it whether or not sign-in is checked.
        expect(specs.find((s) => s.title === "DELETE /api/users/{id}: rejects requests without credentials")).toBeUndefined();
    });
});
