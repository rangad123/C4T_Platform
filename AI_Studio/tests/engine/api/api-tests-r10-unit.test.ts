/**
 * Round 10, lane api: API documents read wrongly, generated API tests that judged the wrong thing, and API data kept or shown (no browser, no AI).
 */
import { EventEmitter } from "node:events";
import ts from "typescript";
import type { Page } from "playwright";
import { describe, expect, it } from "vitest";
import { NetworkInterceptor } from "../../../src/engine/discovery/network.js";
import { deref, parseOpenApi } from "../../../src/engine/api/openapi.js";
import { generateApiSpecs } from "../../../src/engine/api/test-specs.js";
import { generateApiWorkflowSpecs } from "../../../src/engine/api/workflows.js";
import { loadContractRuntime } from "../../../src/engine/contracts/check.js";
import { apiGenerator } from "../../../src/engine/generators/api.js";
import type { TestSpec } from "../../../src/engine/spec/schema.js";

type Req = { action: "request"; method: string; path: string; body?: any };
const requests = (s: { steps: any[] }): Req[] => s.steps.filter((x) => x.action === "request");
const byTitle = <T extends { title: string }>(specs: T[], part: string) => specs.find((s) => s.title.includes(part));
const all = { allowMutating: true, maxPerEndpoint: 20 };
const oas = (version: string, paths: Record<string, unknown>) => parseOpenApi({ openapi: version, paths }, "http://shop.test/openapi.json").operations;
const contract = (json: unknown, schema: unknown, status?: number) => () => loadContractRuntime().contractAssert(json, schema, status);
const json = (schema: unknown) => ({ "application/json": { schema } });

describe("api-r10-1: a schema that lists fields but names no type is an object", () => {
    const notes = oas("3.0.3", {
        "/api/notes": {
            post: {
                requestBody: { required: true, content: json({ required: ["title"], properties: { title: { type: "string" }, tags: { items: { type: "string" } } } }) },
                responses: { "201": { description: "made", content: json({ properties: { id: { type: "integer" } } }) }, "400": { description: "bad" } },
            },
        },
    });
    it("the happy path sends an object with the fields (a list for a typeless list), not a text, and the missing-field case exists", () => {
        const specs = generateApiSpecs(notes, all).specs;
        expect(requests(byTitle(specs, "succeeds with a valid request")!).at(-1)!.body).toEqual({ title: "test-title-{{unique}}", tags: ["test-tags-{{unique}}"] });
        expect(byTitle(specs, 'missing required field "title"')).toBeDefined();
    });
    it("the answer's typeless schema is checked as an object", () => {
        const happy = byTitle(generateApiSpecs(notes, all).specs, "succeeds with a valid request")!;
        expect(happy.steps.some((s: any) => s.check === "matchesSchema")).toBe(true);
    });
});

describe("api-r10-1b: a type only guessed from the fields still allows null, as the document does", () => {
    const check = (value: unknown, schema: Record<string, unknown>) => contract({ address: value }, deref({}, { type: "object", properties: { address: schema } }));
    const fields = { properties: { city: { type: "string" } } };
    it("null is no difference where the document names no type; any other value is still checked", () => {
        expect(check(null, fields)).not.toThrow();
        expect(check(null, { items: { type: "string" } })).not.toThrow();
        expect(check(null, { allOf: [fields, { properties: { zip: { type: "string" } } }] })).not.toThrow();
        expect(check({ city: 5 }, fields)).toThrow(/expected string, got integer/);
    });
    it("null is a difference where the document names the type, also when only one part of an allOf does", () => {
        expect(check(null, { type: "object", ...fields })).toThrow(/is null, but the documentation says object/);
        expect(check(null, { allOf: [{ type: "object", ...fields }, { properties: { zip: { type: "string" } } }] })).toThrow(/is null, but the documentation says object/);
    });
});

describe("api-r10-2: a JSON answer documented beside text/plain or XML, or as */*, is data: no reflected-payload step", () => {
    const echo = (content: Record<string, unknown>) =>
        oas("3.0.1", { "/api/products": { post: { requestBody: { content: json({ type: "object", properties: { name: { type: "string" } } }) }, responses: { "200": { description: "Success", content } } } } });
    const product = { type: "object", properties: { name: { type: "string" } } };
    const reflection = (eps: ReturnType<typeof echo>) => byTitle(generateApiSpecs(eps, all).specs, "handles injection payloads")!.steps.some((s: any) => s.check === "bodyNotContains");
    it("ASP.NET's Swashbuckle (text/plain first), Petstore (application/xml first) and springdoc (*/* with an object schema)", () => {
        expect(reflection(echo({ "text/plain": { schema: product }, "application/json": { schema: product }, "text/json": { schema: product } }))).toBe(false);
        expect(reflection(echo({ "application/xml": { schema: product }, "application/json": { schema: product } }))).toBe(false);
        expect(reflection(echo({ "*/*": { schema: product } }))).toBe(false);
        expect(echo({ "text/plain": { schema: product }, "application/json": { schema: product } })[0]!.spec!.responses[0]!.contentType).toBe("application/json");
    });
    it("an answer that may be a page keeps the step (text/html, or */* with a text schema)", () => {
        expect(reflection(echo({ "text/html": { schema: { type: "string" } } }))).toBe(true);
        expect(reflection(echo({ "*/*": { schema: { type: "string" } } }))).toBe(true);
    });
});

describe("api-r10-3: a 204 answer has no body, so the contract check has nothing to compare", () => {
    const schema = { type: "object", required: ["theme"], properties: { theme: { type: "string" } } };
    it("an empty 204 or 205 passes; an empty 200 is still a difference", () => {
        expect(contract(undefined, schema, 204)).not.toThrow();
        expect(contract(undefined, schema, 205)).not.toThrow();
        expect(contract(undefined, schema, 200)).toThrow(/the body is not JSON/);
    });
    it("the script gives the check the answer's status", () => {
        const spec = { testId: "API-001", title: "t", description: "", kind: "api", category: "API", type: "functional", priority: "high", preconditions: [], steps: [{ action: "request", method: "PUT", path: "/api/settings", auth: "default", description: "" }, { action: "assertResponse", check: "matchesSchema", schema, description: "" }], expectedResults: [], testData: {}, tags: [], source: { origin: "openapi" } } as unknown as TestSpec;
        expect(apiGenerator.render(spec, { baseUrl: "http://shop.test" } as never).content).toContain(`contractAssert(last.json, ${JSON.stringify(schema)}, last.status);`);
    });
});

describe("api-r10-4: exclusive bounds (OpenAPI 3.1 numbers, 3.0 flags) are checked and tested", () => {
    it("the contract check reports a value at an exclusive bound, once per value", () => {
        expect(contract({ price: 0 }, { type: "object", properties: { price: { type: "number", exclusiveMinimum: 0 } } })).toThrow(/response\.price: 0 is not above the documented exclusive minimum of 0/);
        expect(contract({ ratio: 1 }, { type: "object", properties: { ratio: { type: "number", exclusiveMaximum: 1 } } })).toThrow(/not below the documented exclusive maximum of 1/);
        expect(contract({ age: 5 }, { type: "object", properties: { age: { type: "integer", minimum: 5, exclusiveMinimum: true } } })).toThrow(/exclusive minimum of 5/);
        expect(contract({ price: 0.01 }, { type: "object", properties: { price: { type: "number", exclusiveMinimum: 0 } } })).not.toThrow();
        expect(contract({ age: 4 }, { type: "object", properties: { age: { type: "integer", minimum: 5, exclusiveMinimum: true } } })).toThrow(/^API contract check failed: 1 difference/);
    });
    it("a documented case sends the bound itself", () => {
        const items = oas("3.1.0", {
            "/api/items": {
                post: {
                    requestBody: { content: json({ type: "object", required: ["price"], properties: { price: { type: "number", exclusiveMinimum: 0 }, stock: { type: "integer", maximum: 100, exclusiveMaximum: true } } }) },
                    responses: { "201": { description: "ok" }, "422": { description: "invalid" } },
                },
            },
        });
        const specs = generateApiSpecs(items, all).specs;
        expect(requests(byTitle(specs, 'rejects "price" at its exclusive minimum (0)')!).at(-1)!.body.price).toBe(0);
        expect(requests(byTitle(specs, 'rejects "stock" at its exclusive maximum (100)')!).at(-1)!.body.stock).toBe(100);
    });
});

describe("api-r10-5: an unknown UUID is shaped as a UUID, so the record lookup is reached", () => {
    const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    it("a path id and a reference field documented as uuid", () => {
        const eps = oas("3.0.3", {
            "/api/orders/{orderId}": { get: { parameters: [{ name: "orderId", in: "path", required: true, schema: { type: "string", format: "uuid" } }], responses: { "200": { description: "ok" }, "404": { description: "no such order" } } } },
            "/api/reviews": { post: { requestBody: { content: json({ type: "object", required: ["productId"], properties: { productId: { type: "string", format: "uuid" }, text: { type: "string" } } }) }, responses: { "201": { description: "ok" }, "404": { description: "no such product" } } } },
        });
        const specs = generateApiSpecs(eps, all).specs;
        expect(requests(byTitle(specs, 'returns 4xx for an unknown "orderId"')!)[0]!.path.split("/").at(-1)).toMatch(uuid);
        expect(requests(byTitle(specs, 'rejects an unknown "productId"')!).at(-1)!.body.productId).toMatch(uuid);
    });
    it("other text ids keep the plain made-up text", () => {
        const eps = oas("3.0.3", { "/api/pages/{slug}": { get: { parameters: [{ name: "slug", in: "path", required: true, schema: { type: "string" } }], responses: { "200": { description: "ok" } } } } });
        expect(requests(byTitle(generateApiSpecs(eps, all).specs, "unknown")!)[0]!.path).toBe("/api/pages/does-not-exist-000");
    });
});

describe("api-r10-6: Strapi's sign-in (identifier and password) signs in as the project's account", () => {
    const local = oas("3.0.3", {
        "/api/auth/local": { post: { requestBody: { content: json({ type: "object", required: ["identifier", "password"], properties: { identifier: { type: "string" }, password: { type: "string" } } }) }, responses: { "200": { description: "ok", content: json({ type: "object", properties: { jwt: { type: "string" } } }) }, "400": { description: "bad" } } } },
        "/api/users/me": { get: { security: [{ bearerAuth: [] }], responses: { "200": { description: "me" }, "401": { description: "signed out" } } } },
    });
    it("the happy path and the log-in workflow send the stored credentials", () => {
        const signedIn = { identifier: "{{credentials.username}}", password: "{{credentials.password}}" };
        expect(requests(byTitle(generateApiSpecs(local, all).specs, "POST /api/auth/local: succeeds with a valid request")!).at(-1)!.body).toEqual(signedIn);
        expect(requests(byTitle(generateApiWorkflowSpecs(local, { allowMutating: true, maxWorkflows: 10 }).specs, "log in")!)[0]!.body).toEqual(signedIn);
    });
    it("a made-up name stays in the other cases, so refused sign-ins never count against the account", () => {
        const missing = byTitle(generateApiSpecs(local, all).specs, 'missing required field "password"')!;
        expect(requests(missing).at(-1)!.body.identifier).toBe("test-identifier-{{unique}}");
    });
});

describe("api-r10-7: discovery keeps a booking's passengers and a compass heading, and still redacts passwords", () => {
    async function kept(sent: Record<string, unknown>): Promise<unknown> {
        const page = new EventEmitter();
        const net = new NetworkInterceptor();
        net.attach(page as unknown as Page);
        net.setCurrentPage("https://app.test/");
        const url = "https://app.test/api/bookings";
        const request = { url: () => url, method: () => "POST", resourceType: () => "fetch", headers: () => ({}), allHeaders: async () => ({}), postData: () => JSON.stringify(sent) };
        page.emit("response", { url: () => url, status: () => 201, request: () => request, headers: () => ({ "content-type": "application/json" }), json: async () => ({}) });
        await new Promise((r) => setTimeout(r, 0));
        return net.getDiscoveredEndpoints()[0]!.sampleRequestBody;
    }
    it("passengers and compassHeading keep their values", async () => {
        expect(await kept({ flightId: 7, passengers: [{ name: "Ann" }], compassHeading: 90, bypassCache: true })).toEqual({ flightId: 7, passengers: [{ name: "Ann" }], compassHeading: 90, bypassCache: true });
    });
    it("passwords, passcodes and a passport number stay redacted", async () => {
        expect(await kept({ password: "x1", newPassword: "x2", passcode: "1234", passportNumber: "X123" })).toEqual({ password: "[redacted]", newPassword: "[redacted]", passcode: "[redacted]", passportNumber: "[redacted]" });
    });
});

describe("api-r10-8: a failed capture names the answer's fields, never its values", () => {
    const spec = { testId: "API-001", title: "t", description: "", kind: "api", category: "API", type: "functional", priority: "high", preconditions: [], steps: [], expectedResults: [], testData: {}, tags: [], source: { origin: "openapi" } } as unknown as TestSpec;
    const content = apiGenerator.render(spec, { baseUrl: "http://shop.test" } as never).content;
    // The script's own helpers (at, typeOf, fieldsOf, capture), run on their own.
    const source = content.slice(content.indexOf("function at("), content.indexOf("/** Never send a request built from"));
    const capture = new Function(`${ts.transpile(source, { target: ts.ScriptTarget.ES2022 })}\nreturn capture;`)() as (res: { status: number; json: unknown; text: string }, name: string, path: string) => string;
    const answer = { data: { accessToken: "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJl", user: { email: "ann@shop.test" } } };
    it("the error lists the field names, and holds no token or e-mail address", () => {
        let message = "";
        try {
            capture({ status: 200, json: answer, text: JSON.stringify(answer) }, "token", "token");
        } catch (e) {
            message = (e as Error).message;
        }
        expect(message).toBe('Could not capture "token": no value at "token" in the HTTP 200 response (its fields: data, data.accessToken, data.user)');
    });
    it("an empty list and a page that is not JSON say so", () => {
        expect(() => capture({ status: 200, json: { items: [] }, text: "" }, "pagingFirst", "items.0.id")).toThrow(/\(its fields: items\)$/);
        expect(() => capture({ status: 200, json: undefined, text: "<html>secret</html>" }, "id", "id")).toThrow(/\(the answer is not JSON\)$/);
        expect(capture({ status: 201, json: { id: 7 }, text: "" }, "id", "id")).toBe("7");
    });
});
