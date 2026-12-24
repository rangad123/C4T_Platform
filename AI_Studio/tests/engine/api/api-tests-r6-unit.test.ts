/**
 * Quality round 6, lane apitest: generated API tests that were wrong or weak (no browser, no AI).
 */
import { describe, expect, it } from "vitest";
import { parseOpenApi } from "../../../src/engine/api/openapi.js";
import { generateApiSpecs } from "../../../src/engine/api/test-specs.js";
import { generateApiWorkflowSpecs } from "../../../src/engine/api/workflows.js";
import { generateLatencySpecs } from "../../../src/engine/performance/latency.js";
import { generateLoadSpecs } from "../../../src/engine/performance/load.js";
import { apiGenerator } from "../../../src/engine/generators/api.js";
import type { ApiEndpointModel } from "../../../src/engine/understanding/app-model.js";
import type { TestSpec } from "../../../src/engine/spec/schema.js";

type Req = { action: "request"; method: string; path: string; auth: string; body?: any; headers?: Record<string, string> };
const requests = (s: { steps: any[] }): Req[] => s.steps.filter((x) => x.action === "request");
const byTitle = <T extends { title: string }>(specs: T[], part: string) => specs.find((s) => s.title.includes(part));
const ops = (paths: Record<string, unknown>) => parseOpenApi({ openapi: "3.0.0", paths }, "http://shop.test/openapi.json").operations;

const observed = (over: Partial<ApiEndpointModel>): ApiEndpointModel => ({ method: "GET", path: "/api/me", origin: "http://shop.test", statuses: [200], queryParams: [], source: "network", usedIn: ["/"], ...over }) as ApiEndpointModel;

describe("apitest-1: an observed call seen succeeding expects success", () => {
    it("GET /api/me answered 401 on the sign-in page, then 200: the happy path expects 2xx", () => {
        const me = observed({ statuses: [401, 200], examplePath: "/api/me", responseSchema: { type: "object", properties: {} } });
        const happy = byTitle(generateApiSpecs([me], { allowMutating: false, maxPerEndpoint: 10 }).specs, "succeeds with a valid request")!;
        expect(happy.steps.find((s: any) => s.check === "statusClass")).toMatchObject({ expected: "2xx" });
    });
});

describe("apitest-2: speed and load checks leave GETs that act and event streams alone", () => {
    const apis = ops({
        "/user/logout": { get: { responses: { default: { description: "ok" } } } },
        "/unsubscribe": { get: { responses: { "200": { description: "ok" } } } },
        "/events": { get: { responses: { "200": { description: "stream", content: { "text/event-stream": { schema: { type: "string" } } } } } } },
        "/products": { get: { responses: { "200": { description: "ok" } } } },
    });
    it("latency measures only GET /products", () => {
        expect(generateLatencySpecs(apis, { maxEndpoints: 10 }).map((s) => s.title)).toEqual(["GET /products: responds quickly"]);
    });
    it("load puts only GET /products under load", () => {
        expect(generateLoadSpecs(apis, { maxEndpoints: 3 }).map((s) => s.title)).toEqual(["GET /products: handles 10 users at once"]);
    });
});

describe("apitest-3: made-up values keep the documented length and exclusive minimum", () => {
    const apis = ops({
        "/api/users": {
            post: {
                requestBody: { content: { "application/json": { schema: { type: "object", required: ["username", "age"], properties: { username: { type: "string", maxLength: 20 }, zip: { type: "string", maxLength: 10 }, code: { type: "string", minLength: 30 }, age: { type: "integer", minimum: 0, exclusiveMinimum: true } } } } } },
                responses: { "201": { description: "Created" }, "400": { description: "Invalid" } },
            },
        },
    });
    it("the happy path body is valid by the document (unique values rendered at their longest, 17 digits)", () => {
        const happy = byTitle(generateApiSpecs(apis, { allowMutating: true, maxPerEndpoint: 10 }).specs, "succeeds with a valid request")!;
        const body = requests(happy).at(-1)!.body as Record<string, unknown>;
        const len = (v: unknown, digits: number) => String(v).replaceAll("{{unique}}", "0".repeat(digits)).length;
        expect(len(body.username, 17)).toBeLessThanOrEqual(20);
        expect(len(body.zip, 17)).toBeLessThanOrEqual(10);
        expect(len(body.code, 13)).toBeGreaterThanOrEqual(30);
        expect(body.age).toBeGreaterThan(0);
    });
    it("the CRUD create body of a workflow keeps the length too", () => {
        const crud = ops({
            "/api/tags": { post: { requestBody: { content: { "application/json": { schema: { type: "object", properties: { name: { type: "string", maxLength: 16 } } } } } }, responses: { "201": { description: "ok", content: { "application/json": { schema: { type: "object", properties: { id: { type: "integer" } } } } } } } } },
            "/api/tags/{id}": { get: { parameters: [{ name: "id", in: "path", required: true, schema: { type: "integer" } }], responses: { "200": { description: "ok" } } } },
        });
        const chain = generateApiWorkflowSpecs(crud, { allowMutating: true, maxWorkflows: 10 }).specs.find((s) => s.title.includes("lifecycle"))!;
        const name = requests(chain).find((r) => r.method === "POST")!.body.name as string;
        expect(name.replaceAll("{{unique}}", "0".repeat(17)).length).toBeLessThanOrEqual(16);
    });
});

describe("apitest-4: sign-ins and observed passwords", () => {
    const login = observed({ method: "POST", path: "/api/auth/login", examplePath: "/api/auth/login", sentCookie: true, sampleRequestBody: { email: "owner@shop.test", password: "[redacted]" }, requestSchema: { type: "object", properties: { email: { type: "string" }, password: { type: "string" } } }, responseSchema: { type: "object", properties: {} } });
    const register = observed({ ...login, path: "/api/register", examplePath: "/api/register", sampleRequestBody: { email: "qa+1734567890123@example.com", password: "[redacted]", confirmPassword: "[redacted]" } });
    const specs = generateApiSpecs([login, register], { allowMutating: true, maxPerEndpoint: 10, signedIn: true }).specs;

    it("an observed sign-in's happy path signs in as the project's account", () => {
        const happy = byTitle(specs, "POST /api/auth/login: succeeds")!;
        expect(requests(happy).at(-1)!.body).toEqual({ email: "{{credentials.username}}", password: "{{credentials.password}}" });
    });
    it("a documented sign-in's happy path does too, and its negative cases keep made-up names", () => {
        const doc = generateApiSpecs(
            ops({ "/auth/login": { post: { requestBody: { content: { "application/json": { schema: { type: "object", required: ["username", "password"], properties: { username: { type: "string" }, password: { type: "string" } } } } } }, responses: { "200": { description: "ok" }, "401": { description: "Wrong" } } } } }),
            { allowMutating: true, maxPerEndpoint: 10 },
        ).specs;
        expect(requests(byTitle(doc, "succeeds")!).at(-1)!.body).toEqual({ username: "{{credentials.username}}", password: "{{credentials.password}}" });
        expect(JSON.stringify(requests(byTitle(doc, 'missing required field "password"')!))).not.toContain("credentials");
    });
    it("no observed sign-in or sign-up gets the no-credentials check (they are public by use)", () => {
        expect(specs.filter((s) => s.title.includes("rejects requests without credentials"))).toEqual([]);
    });
    it("a redacted observed password is sent as a made-up strong one, the same in its confirmation", () => {
        const body = requests(byTitle(specs, "POST /api/register: succeeds")!).at(-1)!.body;
        expect(body.password).not.toContain("redacted");
        expect(body.confirmPassword).toBe(body.password);
    });
});

describe("apitest-5: a form-only endpoint gets its body form-encoded", () => {
    const apis = ops({
        "/token": {
            post: {
                requestBody: { required: true, content: { "application/x-www-form-urlencoded": { schema: { type: "object", required: ["username", "password"], properties: { username: { type: "string" }, password: { type: "string" } } } } } },
                responses: { "200": { description: "ok", content: { "application/json": { schema: { type: "object", properties: { access_token: { type: "string" } } } } } } },
            },
        },
        "/users/me": { get: { security: [{ bearer: [] }], responses: { "200": { description: "ok" } } } },
    });
    it("the case and the log-in workflow say the form content type", () => {
        const happy = byTitle(generateApiSpecs(apis, { allowMutating: true, maxPerEndpoint: 10 }).specs, "POST /token: succeeds")!;
        expect(requests(happy).at(-1)!.headers).toEqual({ "Content-Type": "application/x-www-form-urlencoded" });
        const chain = generateApiWorkflowSpecs(apis, { allowMutating: true, maxWorkflows: 10 }).specs.find((s) => s.title.includes("log in"))!;
        expect(requests(chain)[0]!.headers).toEqual({ "Content-Type": "application/x-www-form-urlencoded" });
    });
    it("the script sends such a body with Playwright's form option, and a JSON body as data", () => {
        const spec = { testId: "API-001", title: "t", description: "", kind: "api", category: "API", type: "functional", priority: "high", preconditions: [], steps: [], expectedResults: [], testData: {}, tags: [], source: { origin: "openapi" } } as unknown as TestSpec;
        const content = apiGenerator.render(spec, { baseUrl: "http://shop.test" } as never).content;
        const body = content.slice(content.indexOf("async function call("), content.indexOf("const text = await res.text();"));
        // The helper, run on its own: a form header makes `form`, any other body stays `data`.
        const sent: unknown[] = [];
        const run = new Function("request", "allowedAddress", "assertOwnOrigin", "API_BASE_URL", "IGNORE_HTTPS_ERRORS", `${body.replace(/^async function call\([\s\S]*?\): Promise<Call> \{/, "return (async (method, path, opts) => {").replace(/:\s*Record<string, string>/g, "").replace(/ as object/g, "")}\n return res; })`);
        const call = run({ fetch: async (_t: string, o: unknown) => (sent.push(o), {}) }, async (p: string) => `http://shop.test${p}`, () => undefined, "http://shop.test", false);
        return Promise.all([
            call("POST", "/token", { headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: { username: "a", password: "b" }, auth: false }),
            call("POST", "/items", { body: { name: "a" }, auth: false }),
        ]).then(() => {
            expect(sent[0]).toMatchObject({ form: { username: "a", password: "b" } });
            expect(sent[0]).not.toHaveProperty("data");
            expect(sent[1]).toMatchObject({ data: { name: "a" } });
        });
    });
});
