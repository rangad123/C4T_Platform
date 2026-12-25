/**
 * Round 8, lane apitest: uploaded API documents read wrongly, and generated API tests that were wrong (no browser, no AI).
 */
import { EventEmitter } from "node:events";
import type { Page } from "playwright";
import { describe, expect, it } from "vitest";
import { NetworkInterceptor } from "../../../src/engine/discovery/network.js";
import { parseOpenApi } from "../../../src/engine/api/openapi.js";
import { generateApiSpecs } from "../../../src/engine/api/test-specs.js";
import { answersJson } from "../../../src/engine/api/documented-status.js";
import { loadContractRuntime } from "../../../src/engine/contracts/check.js";
import { generateLatencySpecs } from "../../../src/engine/performance/latency.js";
import { generateLoadSpecs } from "../../../src/engine/performance/load.js";
import type { ApiEndpointModel } from "../../../src/engine/understanding/app-model.js";

type Req = { action: "request"; method: string; path: string; auth: string; body?: any; headers?: Record<string, string>; query?: Record<string, string> };
const requests = (s: { steps: any[] }): Req[] => s.steps.filter((x) => x.action === "request");
const byTitle = <T extends { title: string }>(specs: T[], part: string) => specs.find((s) => s.title.includes(part));
const all = { allowMutating: true, maxPerEndpoint: 20 };
const contractHolds = (json: unknown, schema: unknown) => () => loadContractRuntime().contractAssert(json, schema);

const swagger2 = (paths: Record<string, unknown>, top: Record<string, unknown> = {}) => parseOpenApi({ swagger: "2.0", host: "pets.test", basePath: "/v2", ...top, paths }, "http://pets.test/v2/swagger.json").operations;
const oas = (version: string, paths: Record<string, unknown>) => parseOpenApi({ openapi: version, paths }, "http://shop.test/openapi.json").operations;

describe("apitest-r8-1: a Swagger 2 document's produces says the answers are JSON", () => {
    const pets = swagger2(
        {
            "/pet": {
                post: {
                    parameters: [{ in: "body", name: "body", required: true, schema: { type: "object", required: ["name"], properties: { name: { type: "string" } } } }],
                    responses: { "200": { description: "ok", schema: { type: "object", properties: { name: { type: "string" } } } } },
                },
            },
        },
        { produces: ["application/json"] },
    );
    it("the answers carry the media type, so a payload echoed in JSON is data, not a reflected script", () => {
        expect(answersJson(pets[0]!)).toBe(true);
        const injection = byTitle(generateApiSpecs(pets, all).specs, "handles injection payloads")!;
        expect(injection.steps.some((s: any) => s.check === "bodyNotContains")).toBe(false);
    });
});

describe("apitest-r8-2: Swagger 2 form fields are the request body", () => {
    const token = swagger2({
        "/token": {
            post: {
                consumes: ["application/x-www-form-urlencoded"],
                parameters: [
                    { in: "formData", name: "grant_type", type: "string", required: true, enum: ["password"] },
                    { in: "formData", name: "username", type: "string", required: true },
                    { in: "formData", name: "password", type: "string", required: true },
                    { in: "formData", name: "scope", type: "integer" },
                ],
                responses: { "200": { description: "token" }, "400": { description: "bad" } },
            },
        },
        "/pet/{petId}/uploadImage": {
            post: {
                consumes: ["multipart/form-data"],
                parameters: [{ in: "path", name: "petId", type: "integer", required: true, "x-example": 1 }, { in: "formData", name: "file", type: "file", required: true }],
                responses: { "200": { description: "ok" } },
            },
        },
    });
    const out = generateApiSpecs(token, all);
    it("the sign-in's happy path sends the form, form-encoded, with the project's account", () => {
        const happy = requests(byTitle(out.specs, "POST /v2/token: succeeds with a valid request")!).at(-1)!;
        expect(happy.body).toEqual({ grant_type: "password", username: "{{credentials.username}}", password: "{{credentials.password}}", scope: 1 });
        expect(happy.headers).toEqual({ "Content-Type": "application/x-www-form-urlencoded" });
    });
    it("a form carries text only: no wrong-type case for a text field, one for the number field", () => {
        const wrong = out.specs.filter((s) => s.title.startsWith("POST /v2/token: rejects an invalid type")).map((s) => s.title);
        expect(wrong).toEqual(['POST /v2/token: rejects an invalid type for "scope"']);
    });
    it("a file upload is not tested with a JSON body: it is skipped with a reason", () => {
        expect(out.specs.some((s) => s.title.includes("uploadImage"))).toBe(false);
        expect(out.skipped.find((s) => s.endpoint.includes("uploadImage"))?.reason).toMatch(/file upload/);
    });
});

describe("apitest-r8-3: Swagger 2 x-nullable lets a field be null", () => {
    it("a null nickname documented x-nullable is no contract difference", () => {
        const ops = swagger2({ "/pet": { get: { responses: { "200": { description: "ok", schema: { type: "object", properties: { nickname: { type: "string", "x-nullable": true } } } } } } } });
        expect(contractHolds({ nickname: null }, ops[0]!.spec!.responses[0]!.schema)).not.toThrow();
    });
});

describe("apitest-r8-4: OpenAPI 3.1 type lists ([\"integer\", \"null\"]) are read as their type", () => {
    const people = oas("3.1.0", {
        "/api/people": {
            post: {
                requestBody: { content: { "application/json": { schema: { type: "object", required: ["name", "age"], properties: { name: { type: "string" }, age: { type: ["integer", "null"], minimum: 0 } } } } } },
                responses: { "201": { description: "Created", content: { "application/json": { schema: { type: "object", properties: { age: { type: ["integer", "null"] } } } } } }, "422": { description: "Invalid" } },
            },
        },
    });
    const specs = generateApiSpecs(people, all).specs;
    it("the happy path sends a number for the age", () => {
        expect(requests(byTitle(specs, "succeeds with a valid request")!).at(-1)!.body.age).toBe(0);
    });
    it("the wrong-type case for age sends text, not a valid integer", () => {
        expect(requests(byTitle(specs, 'invalid type for "age"')!).at(-1)!.body.age).toBe("not-a-number");
    });
    it("a null age in the answer is allowed", () => {
        expect(contractHolds({ age: null }, people[0]!.spec!.responses[0]!.schema)).not.toThrow();
    });
});

describe("apitest-r8-5: a range status key (2XX) is a documented success", () => {
    const items = oas("3.0.3", { "/api/items": { get: { responses: { "2XX": { description: "ok" }, "404": { description: "none yet" } } } } });
    it("the happy path expects 2xx, not the 404", () => {
        const specs = generateApiSpecs(items, all).specs;
        expect(specs.map((s) => s.title)).toContain("GET /api/items: succeeds with a valid request");
        expect(specs[0]!.steps.find((s: any) => s.action === "assertResponse")).toMatchObject({ check: "statusClass", expected: "2xx" });
    });
    it("the endpoint's statuses include the success", () => {
        expect([...items[0]!.statuses].sort((a, b) => a - b)).toEqual([200, 404]);
    });
});

describe("apitest-r8-6: a required query parameter gets a value of its documented type and format", () => {
    it("a date and a boolean are sent as a date and as true, in the API test, speed check and load check", () => {
        const reports = oas("3.0.3", {
            "/api/reports": {
                get: {
                    parameters: [
                        { in: "query", name: "from", required: true, schema: { type: "string", format: "date" } },
                        { in: "query", name: "paid", required: true, schema: { type: "boolean" } },
                        { in: "query", name: "q", required: true, schema: { type: "string" } },
                    ],
                    responses: { "200": { description: "ok" } },
                },
            },
        });
        const want = { from: "2030-01-01", paid: "true", q: "test" };
        expect(requests(byTitle(generateApiSpecs(reports, all).specs, "succeeds")!).at(-1)!.query).toEqual(want);
        expect(requests(generateLatencySpecs(reports, { maxEndpoints: 5 })[0]!)[0]!.query).toEqual(want);
        expect(requests(generateLoadSpecs(reports, { maxEndpoints: 3 })[0]!)[0]!.query).toEqual(want);
    });
});

describe("apitest-r8-7: speed and load checks send the required headers the document lists", () => {
    it("X-Tenant-Id goes with the measured request (without it every answer is a refusal, which is never measured)", () => {
        const products = oas("3.0.3", { "/api/products": { get: { parameters: [{ in: "header", name: "X-Tenant-Id", required: true, schema: { type: "string" }, example: "acme" }], responses: { "200": { description: "ok" } } } } });
        expect(requests(generateLatencySpecs(products, { maxEndpoints: 5 })[0]!)[0]!.headers).toEqual({ "X-Tenant-Id": "acme" });
        expect(requests(generateLoadSpecs(products, { maxEndpoints: 3 })[0]!)[0]!.headers).toEqual({ "X-Tenant-Id": "acme" });
    });
});

describe("apitest-r8-8: discovery keeps signed tokens and one-time codes out of observed bodies and addresses", () => {
    async function kept(url: string, sent: Record<string, unknown>): Promise<{ body: unknown; examplePath?: string }> {
        const page = new EventEmitter();
        const net = new NetworkInterceptor();
        net.attach(page as unknown as Page);
        net.setCurrentPage("https://app.test/");
        const request = { url: () => url, method: () => "POST", resourceType: () => "fetch", headers: () => ({}), allHeaders: async () => ({}), postData: () => JSON.stringify(sent) };
        page.emit("response", { url: () => url, status: () => 200, request: () => request, headers: () => ({ "content-type": "application/json" }), json: async () => ({}) });
        await new Promise((r) => setTimeout(r, 0));
        const ep = net.getDiscoveredEndpoints()[0]!;
        return { body: ep.sampleRequestBody, examplePath: ep.examplePath };
    }
    const jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJl";
    it("a refresh token, a Google sign-in credential, a jwt field and verification codes are redacted", async () => {
        const { body } = await kept("https://app.test/api/token/refresh/", { refresh: jwt, credential: jwt, jwt: "opaque-token-1", verificationCode: "482913", otp_code: "1", totp: "123456", mfaCode: "9" });
        expect(Object.values(body as object).every((v) => v === "[redacted]")).toBe(true);
    });
    it("ordinary values keep theirs (a refresh flag, a coupon code, a client id)", async () => {
        expect((await kept("https://app.test/api/cart", { refresh: true, couponCode: "SAVE10", clientId: "web" })).body).toEqual({ refresh: true, couponCode: "SAVE10", clientId: "web" });
    });
    it("a signed token in an address is redacted whatever the parameter is called", async () => {
        expect((await kept(`https://app.test/api/verify?t=${jwt}&page=2`, {})).examplePath).toBe("/api/verify?t=redacted&page=2");
    });
});

describe("apitest-r8-9: an observed write whose body held a secret gets no happy path that sends \"[redacted]\"", () => {
    it("POST /api/auth/refresh observed with a redacted refresh token: no 'succeeds' test", () => {
        const refresh = { method: "POST", path: "/api/auth/refresh", origin: "http://shop.test", statuses: [200], queryParams: [], source: "network", usedIn: ["/"], examplePath: "/api/auth/refresh", sampleRequestBody: { refreshToken: "[redacted]" }, requestSchema: { type: "object", properties: { refreshToken: { type: "string" } } } } as unknown as ApiEndpointModel;
        const titles = generateApiSpecs([refresh], all).specs.map((s) => s.title);
        expect(titles.some((t) => t.includes("succeeds with a valid request"))).toBe(false);
    });
});

describe("apitest-r8-10: examples given as a list (3.1 schemas) or as named examples (3.0 parameters) are read", () => {
    it("GET /api/orders/{orderId} with a named example, and a 3.1 path parameter with an examples list, get a happy path", () => {
        const named = oas("3.0.3", { "/api/orders/{orderId}": { get: { parameters: [{ in: "path", name: "orderId", required: true, schema: { type: "string" }, examples: { first: { value: "ORD-1001" } } }], responses: { "200": { description: "ok" } } } } });
        const listed = oas("3.1.0", { "/api/users/{id}": { get: { parameters: [{ in: "path", name: "id", required: true, schema: { type: "integer", examples: [42] } }], responses: { "200": { description: "ok" } } } } });
        expect(requests(byTitle(generateApiSpecs(named, all).specs, "succeeds")!)[0]!.path).toBe("/api/orders/ORD-1001");
        expect(requests(byTitle(generateApiSpecs(listed, all).specs, "succeeds")!)[0]!.path).toBe("/api/users/42");
    });
});
