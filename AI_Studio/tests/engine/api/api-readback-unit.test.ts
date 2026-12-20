/**
 * C9 read-back chains (Phase 4 T14), generated from bench-shop's own API document: PUT /api/profile then GET /api/profile returns the
 * written fields; POST /api/orders (after the cart and address its 409 names) twice, then the list holds both ids and the detail the
 * created one. Expected values come from the API document and requirements 5.5, 5.7, 6.3 and 7.3, not from a run of the shop.
 */
import { describe, expect, it } from "vitest";
import { parseOpenApi } from "../../../src/engine/api/openapi.js";
import type { DraftSpec } from "../../../src/engine/api/test-specs.js";
import { generateApiWorkflowSpecs } from "../../../src/engine/api/workflows.js";
import { renderScript } from "../../../src/engine/generators/index.js";
import { TestSpecSchema, type Step } from "../../../src/engine/spec/schema.js";
import { benchOpenApi } from "../../fixtures/bench-openapi.js";

const SHOP = parseOpenApi(await benchOpenApi("bench-shop"), "http://127.0.0.1:9602/openapi.json").operations;
const RBAC = parseOpenApi(await benchOpenApi("bench-rbac"), "http://127.0.0.1:9603/openapi.json").operations;
const requests = (s: DraftSpec) => s.steps.filter((x): x is Extract<Step, { action: "request" }> => x.action === "request");
const line = (s: DraftSpec) => requests(s).map((r) => `${r.method} ${r.path}`);
const checks = (s: DraftSpec) => s.steps.filter((x): x is Extract<Step, { action: "assertResponse" }> => x.action === "assertResponse");
const gen = (allowMutating: boolean) => generateApiWorkflowSpecs(SHOP, { allowMutating, maxWorkflows: 50 }).specs;
const named = (title: string) => {
    const s = gen(true).find((x) => x.title.startsWith(title));
    if (!s) throw new Error(`no workflow "${title}"`);
    return s;
};

describe("C9 read-back chains on bench-shop", () => {
    it("PUT /api/profile, then GET /api/profile returns the written name and address, on a fresh account", () => {
        const s = named("Workflow: what is written is read back (PUT /api/profile");
        expect(line(s)).toEqual(["POST /api/register", "PUT /api/profile", "PUT /api/profile", "GET /api/profile"]);
        const [first, put] = [requests(s)[1]!, requests(s)[2]!];
        const body = put.body as Record<string, string>;
        // New values, told apart from the fresh account's own (registered with the plain {{unique}}) and from the first write's.
        expect(body.name).toContain("{{unique}}w");
        expect(body.address).toContain("{{unique}}w");
        expect(body.name).not.toBe((first.body as Record<string, string>).name);
        expect(body.address).not.toBe((first.body as Record<string, string>).address);
        expect(body.address.length).toBeLessThanOrEqual(200);
        const tail = s.steps.slice(s.steps.indexOf(requests(s)[3]!));
        expect(tail).toContainEqual(expect.objectContaining({ check: "jsonPath", path: "name", expected: body.name }));
        expect(tail).toContainEqual(expect.objectContaining({ check: "jsonPath", path: "address", expected: body.address }));
        expect(s.tags).toContain("readback");
    });

    it("POST /api/orders after the cart and the address its refusal names, twice; the list holds both ids, the detail the created one", () => {
        const s = named("Workflow: order lifecycle");
        const setup = ["GET /api/products", "POST /api/cart/items", "POST /api/checkout/address"];
        // GET /api/cart after the first order: its document says the order empties the cart (round 4, r4-plan, BS-07).
        expect(line(s)).toEqual(["POST /api/register", ...setup, "POST /api/orders", "GET /api/cart", "GET /api/orders/{{orderId}}", ...setup, "POST /api/orders", "GET /api/orders"]);
        const [, , addItem, address, order] = requests(s);
        expect(addItem!.body).toEqual({ productId: "{{productId}}", quantity: 1 });
        expect((address!.body as { address: string }).address.length).toBeGreaterThanOrEqual(5);
        expect(order!.extract).toEqual({ orderId: "id" });
        expect(requests(s)[10]!.extract).toEqual({ orderId2: "id" });
        expect(checks(s)).toContainEqual(expect.objectContaining({ check: "jsonPath", path: "id", expected: "{{orderId}}" }));
        expect(checks(s).at(-1)).toMatchObject({ check: "relation", expression: "contains(orders[*].id, $orderId) and contains(orders[*].id, $orderId2)" });
    });

    it("every read-back chain is a valid stored test and renders as an API script", () => {
        for (const s of gen(true).filter((x) => x.tags.includes("readback"))) {
            const spec = TestSpecSchema.parse({ ...s, testId: "API-001" });
            expect(() => renderScript(spec, "playwright-api", { baseUrl: "http://127.0.0.1:9602" })).not.toThrow();
        }
    });

    it("with data changes off, no read-back chain is generated", () => {
        expect(gen(false).filter((s) => s.tags.includes("readback") || requests(s).some((r) => r.method !== "GET"))).toEqual([]);
    });

    it("an update without a documented body sends the create's body: bench-rbac's PUT /api/notes/{id} gets a title (a bodiless PUT is refused on the clean app)", () => {
        const s = generateApiWorkflowSpecs(RBAC, { allowMutating: true, maxWorkflows: 50 }).specs.find((x) => x.title.startsWith("Workflow: note lifecycle"));
        expect(s).toBeDefined();
        const put = requests(s!).find((r) => r.method === "PUT")!;
        expect(put.path).toBe("/api/notes/{{noteId}}");
        expect((put.body as { title?: string }).title).toContain("{{unique}}u");
    });
});

describe("a deleted record leaves the list (quality round 3, workflows-9)", () => {
    it("bench-rbac's note lifecycle lists the notes again after the delete, and the deleted note is not in it", () => {
        const s = generateApiWorkflowSpecs(RBAC, { allowMutating: true, maxWorkflows: 50 }).specs.find((x) => x.title.startsWith("Workflow: note lifecycle"))!;
        expect(line(s).slice(-3)).toEqual(["DELETE /api/notes/{{noteId}}", "GET /api/notes/{{noteId}}", "GET /api/notes"]);
        expect(checks(s).at(-1)).toMatchObject({ check: "relation", expression: expect.stringMatching(/^contains\(.+, \$noteId\) == false$/) });
    });
});

// oracles-5: an update read-back proves the update was stored only for values the record did not hold already.
describe("read-back after a write of example values, numbers and texts", () => {
    const item = { type: "object", properties: { id: { type: "string", readOnly: true }, name: { type: "string", example: "Blue mug" }, price: { type: "number", example: 9.5 }, active: { type: "boolean" }, size: { type: "string", enum: ["S", "M"] }, currency: { type: "string", example: "USD" } } };
    const ok = (schema: object) => ({ description: "ok", content: { "application/json": { schema } } });
    const body = { content: { "application/json": { schema: item } } };
    const doc = {
        openapi: "3.0.3",
        info: { title: "Items", version: "1" },
        paths: {
            "/api/items": { post: { requestBody: body, responses: { 201: ok(item) } } },
            "/api/items/{id}": { get: { responses: { 200: ok(item) } }, put: { responses: { 200: ok(item) } } },
            "/api/profile": { get: { responses: { 200: ok(item) } }, put: { requestBody: body, responses: { 200: ok(item) } } },
        },
    };
    const specs = generateApiWorkflowSpecs(parseOpenApi(doc, "http://items.test/openapi.json").operations, { allowMutating: true, maxWorkflows: 50 }).specs;
    const after = (s: DraftSpec, req: Extract<Step, { action: "request" }>) => checks(s).filter((c) => c.check === "jsonPath" && s.steps.indexOf(c) > s.steps.indexOf(req));

    it("the CRUD update sends other values than the create, and its read-back checks only those", () => {
        const s = specs.find((x) => x.title.startsWith("Workflow: item lifecycle"))!;
        const create = requests(s).find((r) => r.method === "POST")!.body as Record<string, unknown>;
        const put = requests(s).find((r) => r.method === "PUT")!;
        const update = put.body as Record<string, unknown>;
        const back = after(s, put);
        expect(back.map((c) => c.path).sort()).toEqual(["name", "price"]);
        for (const c of back) expect(update[c.path!]).not.toEqual(create[c.path!]);
        // A boolean or a listed value is sent as it was: flipping one on the shared account could lock it or make it an admin.
        expect([update.active, update.size]).toEqual([create.active, create.size]);
        // A documented code the app must accept ("USD") is sent as documented, not with a mark added; only free text changes.
        expect(update.currency).toBe("USD");
    });

    it("the profile read-back writes twice, the second time other values, and checks the second's", () => {
        const s = specs.find((x) => x.title.startsWith("Workflow: what is written is read back (PUT /api/profile"))!;
        const [first, second] = requests(s).filter((r) => r.method === "PUT");
        const back = after(s, second!);
        expect(back.map((c) => c.path).sort()).toEqual(["name", "price"]);
        for (const c of back) {
            expect(c.expected).toEqual((second!.body as Record<string, unknown>)[c.path!]);
            expect(c.expected).not.toEqual((first!.body as Record<string, unknown>)[c.path!]);
        }
    });
});

describe("a sub-resource, then its parent deleted (the stored data must not keep the sub-resource)", () => {
    it("bench-rbac: a second person, a fresh account, a note shared with that person, the note deleted and gone", () => {
        const s = generateApiWorkflowSpecs(RBAC, { allowMutating: true, maxWorkflows: 50 }).specs.find((x) => x.title.startsWith("Workflow: delete a note that has a share"));
        expect(s).toBeDefined();
        expect(line(s!)).toEqual(["POST /api/register", "POST /api/register", "POST /api/notes", "POST /api/notes/{{noteId}}/share", "DELETE /api/notes/{{noteId}}", "GET /api/notes/{{noteId}}"]);
        const [other, , , share] = requests(s!);
        // The sub-resource names the other person, made first, by the address it registered with.
        expect((share!.body as { email: string }).email).toBe((other!.body as { email: string }).email);
        expect(s!.tags).toEqual(expect.arrayContaining(["mutating", "subresource"]));
        expect(checks(s!).at(-1)).toMatchObject({ check: "statusClass", expected: "4xx" });
    });

    it("is not made without a documented body for the sub-resource, or without data changes", () => {
        const noBody = RBAC.map((e) => (e.path === "/api/notes/{id}/share" && e.method === "POST" ? { ...e, spec: { ...e.spec!, requestBody: undefined } } : e));
        expect(generateApiWorkflowSpecs(noBody, { allowMutating: true, maxWorkflows: 50 }).specs.some((x) => x.tags.includes("subresource"))).toBe(false);
        expect(generateApiWorkflowSpecs(RBAC, { allowMutating: false, maxWorkflows: 50 }).specs.some((x) => x.tags.includes("subresource"))).toBe(false);
    });
});

describe("the list check on a paged list (a page may not hold the new records)", () => {
    it("with paging documented, each new record is read by its own address instead; without paging the list check stays", () => {
        const paged = SHOP.map((e) => (e.method === "GET" && e.path === "/api/orders" ? { ...e, spec: { ...e.spec!, parameters: [...(e.spec?.parameters ?? []), { name: "page", location: "query" as const, required: false, type: "integer" }] } } : e));
        const s = generateApiWorkflowSpecs(paged, { allowMutating: true, maxWorkflows: 50 }).specs.find((x) => x.title.startsWith("Workflow: order lifecycle"))!;
        expect(checks(s).some((c) => c.check === "relation" && /contains\(orders/.test(String(c.expression)))).toBe(false);
        expect(line(s).slice(-2)).toEqual(["GET /api/orders/{{orderId}}", "GET /api/orders/{{orderId2}}"]);
        expect(checks(s).at(-1)).toMatchObject({ check: "jsonPath", path: "id", expected: "{{orderId2}}" });
        // The shop's own list has no paging: the list check (BS-12) is kept.
        expect(checks(named("Workflow: order lifecycle")).at(-1)).toMatchObject({ check: "relation" });
    });
});

// Quality round 4 (r4-plan, BS-07): POST /api/orders documents "empties the cart", yet no API test read the cart after an order.
describe("a write that documents emptying another record reads that record afterwards", () => {
    const emptied = (s: DraftSpec) => checks(s).filter((c) => c.check === "relation" && /^count\(.+\) == 0$/.test(String(c.expression)));

    it("bench-shop's order lifecycle reads GET /api/cart after the order and expects its lines empty, citing the API document", () => {
        const s = named("Workflow: order lifecycle");
        const order = requests(s).find((r) => r.method === "POST" && r.path === "/api/orders")!;
        const cart = requests(s)[requests(s).indexOf(order) + 1]!;
        expect(`${cart.method} ${cart.path}`).toBe("GET /api/cart");
        expect(emptied(s)).toEqual([expect.objectContaining({ expression: "count(lines) == 0", source: "API document: POST /api/orders" })]);
        expect(s.steps.indexOf(emptied(s)[0]!)).toBeGreaterThan(s.steps.indexOf(cart));
    });

    it("no other bench workflow gets such a read (nothing else documents emptying a record)", () => {
        const all = [...gen(true), ...generateApiWorkflowSpecs(RBAC, { allowMutating: true, maxWorkflows: 50 }).specs];
        expect(all.filter((s) => emptied(s).length).map((s) => s.title)).toEqual([expect.stringMatching(/^Workflow: order lifecycle/)]);
    });

    it("a write that clears its own collection's cache, or only names an empty record in passing, gets no read", () => {
        const item = { type: "object", properties: { id: { type: "string" }, lines: { type: "array", items: { type: "string" } } } };
        const ok = (schema: object) => ({ description: "ok", content: { "application/json": { schema } } });
        const doc = (summary: string) => ({
            openapi: "3.0.3",
            info: { title: "Items", version: "1" },
            paths: {
                "/api/items": { get: { responses: { 200: ok({ type: "array", items: item }) } }, post: { summary, responses: { 201: ok(item), 409: { description: "Cart empty" } } } },
                "/api/items/{id}": { get: { responses: { 200: ok(item) } } },
                "/api/cart": { get: { responses: { 200: ok(item) } } },
            },
        });
        const crud = (summary: string) => generateApiWorkflowSpecs(parseOpenApi(doc(summary), "http://items.test/openapi.json").operations, { allowMutating: true, maxWorkflows: 50 }).specs.find((x) => x.title.startsWith("Workflow: item lifecycle"))!;
        expect(emptied(crud("Add an item (clears the items cache)"))).toEqual([]);
        expect(emptied(crud("Add an item; refused on an empty cart"))).toEqual([]);
        expect(emptied(crud("Add an item and empty the cart"))).toEqual([expect.objectContaining({ expression: "count(lines) == 0" })]);
    });
});
