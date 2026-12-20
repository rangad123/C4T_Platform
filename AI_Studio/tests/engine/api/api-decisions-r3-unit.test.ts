/**
 * Quality round 3 owner decisions (2026-12-18), lane api: decision 1 (api-11) paging check for documented paged lists, decision 12
 * (api-1(c)) the no-credentials check for undocumented calls the browser sent with a cookie, and its 2xx as a low "check this" finding.
 */
import { EventEmitter } from "node:events";
import type { Page } from "playwright";
import { describe, expect, it } from "vitest";
import { parseOpenApi } from "../../../src/engine/api/openapi.js";
import { generateApiSpecs, type DraftSpec } from "../../../src/engine/api/test-specs.js";
import { NetworkInterceptor } from "../../../src/engine/discovery/network.js";
import { TestSpecSchema, type Step } from "../../../src/engine/spec/schema.js";
import { checkRelation, RELATION_FAILURE_PREFIX } from "../../../src/engine/validation/relation.js";
import type { ScriptRun } from "../../../src/engine/validation/runner.js";
import { assessSeverity } from "../../../src/engine/validation/severity.js";
import { apiFinding, classifyFailedRun } from "../../../src/engine/validation/validator.js";

const BASE = "http://127.0.0.1:9999";
const GEN = { allowMutating: false, maxPerEndpoint: 50 };
const requests = (s: DraftSpec) => s.steps.filter((x): x is Extract<Step, { action: "request" }> => x.action === "request");
const relations = (s: DraftSpec) => s.steps.flatMap((x) => (x.action === "assertResponse" && x.check === "relation" ? [x.expression!] : []));
const runOf = (spec: DraftSpec, failedAt: number, statuses: number[], error = "failed"): ScriptRun => ({
    testId: "API-001",
    status: "failed",
    durationMs: 1,
    failedStepIndex: failedAt,
    steps: spec.steps.slice(0, failedAt + 1).map((_s, index) => ({ index, title: `${index + 1}. step`, status: index === failedAt ? "failed" : "passed", error: index === failedAt ? error : undefined })),
    artifacts: [],
    responses: requests(spec).slice(0, statuses.length).map((r, i) => ({ method: r.method, path: r.path, status: statuses[i]! })),
});

describe("decision 1 (api-11): a documented paged list gets a read-only paging check", () => {
    const items = (params: unknown[]) =>
        parseOpenApi(
            {
                openapi: "3.0.0",
                info: { title: "t", version: "1" },
                servers: [{ url: BASE }],
                paths: {
                    "/api/items": {
                        get: {
                            parameters: params,
                            responses: { "200": { description: "ok", content: { "application/json": { schema: { type: "object", properties: { items: { type: "array", items: { type: "object", properties: { id: { type: "integer" } } } } } } } } } },
                        },
                    },
                },
            },
            `${BASE}/openapi.json`,
        ).operations;
    const limit = { name: "limit", in: "query", schema: { type: "integer", maximum: 100 } };
    const page = { name: "page", in: "query", schema: { type: "integer" } };
    const sort = { name: "sort", in: "query", schema: { type: "string", enum: ["name", "-name"] } };

    it("asks for one record, then the next page, and checks the size and that the page moved", () => {
        const paging = generateApiSpecs(items([limit, page, sort]), GEN).specs.find((s) => s.tags.includes("paging"))!;
        expect(requests(paging).map((r) => [r.method, r.path, r.query, r.auth])).toEqual([
            ["GET", "/api/items", { limit: "1" }, "default"],
            ["GET", "/api/items", { limit: "1", page: "2" }, "default"],
        ]);
        const [size, moved] = relations(paging);
        // The relations hold on a correct app and fail on one that ignores the size or repeats page 1.
        expect(checkRelation(size!, { body: { items: [{ id: 7 }] } }).held).toBe(true);
        expect(checkRelation(size!, { body: { items: [{ id: 7 }, { id: 8 }] } }).held).toBe(false);
        expect(checkRelation(moved!, { body: { items: [{ id: 8 }] }, vars: { pagingFirst: "7" } }).held).toBe(true);
        expect(checkRelation(moved!, { body: { items: [{ id: 7 }] }, vars: { pagingFirst: "7" } }).held).toBe(false);
    });

    it("a page that ignores the size is a finding, not a test to repair", () => {
        const paging = generateApiSpecs(items([limit]), GEN).specs.find((s) => s.tags.includes("paging"))!;
        expect(requests(paging)).toHaveLength(1);
        const spec = TestSpecSchema.parse({ ...paging, testId: "API-001" });
        // Read from a parameter's name, not from a stated rule (review 2, finding 3).
        expect(apiFinding(spec, runOf(paging, 2, [200], `${RELATION_FAILURE_PREFIX}: count(items[*].id) <= 1`))).toMatch(/^The list does not page as asked \(At most one record comes back\): Relation check failed/);
    });

    it("a list without a documented size parameter gets none", () => {
        expect(generateApiSpecs(items([page, sort]), GEN).specs.some((s) => s.tags.includes("paging"))).toBe(false);
    });

    it("a bare size is a page size only next to a page number; start is no page position; a size enum without 1 is left alone (review 2, finding 3)", () => {
        const int = (name: string, extra: object = {}) => ({ name, in: "query", schema: { type: "integer", ...extra } });
        const paging = (params: unknown[]) => generateApiSpecs(items(params), GEN).specs.find((s) => s.tags.includes("paging"));
        // GET /api/shoes?size=42 filters by shoe size, /api/images?size=256 by image size.
        expect(paging([int("size")])).toBeUndefined();
        expect(paging([int("size"), int("offset")])).toBeUndefined();
        expect(requests(paging([int("size"), page])!).map((r) => r.query)).toEqual([{ size: "1" }, { size: "1", page: "2" }]);
        // An integer start is as likely a timestamp: only the size half is checked.
        expect(requests(paging([limit, int("start")])!)).toHaveLength(1);
        expect(paging([int("limit", { enum: [10, 20, 50] })])).toBeUndefined();
    });

    it("an empty first page is a plain result, never a finding or a repair (review 2, finding 4)", () => {
        const paging = generateApiSpecs(items([limit, page]), GEN).specs.find((s) => s.tags.includes("paging"))!;
        const spec = TestSpecSchema.parse({ ...paging, testId: "API-001" });
        const empty = runOf(paging, 0, [200], 'Could not capture "pagingFirst": no value at "items[0].id" in the HTTP 200 response: {"items":[]}');
        expect(classifyFailedRun(spec, empty)).toEqual({ status: "FAILED_VALIDATION", reason: expect.stringMatching(/^The list was empty: nothing to page\. GET \/api\/items answered HTTP 200/) });
        // A refused first read is still the test's failure to look at.
        expect(classifyFailedRun(spec, runOf(paging, 1, [400]))).toBeUndefined();
    });
});

describe("decision 12 (api-1(c)): an undocumented call the browser sent signed in gets the no-credentials check", () => {
    async function seen(headers: Record<string, string>, cookie?: string) {
        const page = new EventEmitter();
        const net = new NetworkInterceptor();
        net.attach(page as unknown as Page);
        net.setCurrentPage(`${BASE}/orders`);
        // Like Playwright: headers() leaves the cookie out, allHeaders() has it.
        const request = { url: () => `${BASE}/api/orders`, method: () => "GET", resourceType: () => "fetch", headers: () => headers, allHeaders: async () => ({ ...headers, ...(cookie ? { cookie } : {}) }), postData: () => null };
        const response = { url: () => `${BASE}/api/orders`, status: () => 200, request: () => request, headers: () => ({ "content-type": "application/json" }), json: async () => [{ id: 1 }] };
        page.emit("request", request);
        page.emit("response", response);
        await new Promise((r) => setTimeout(r, 0));
        return net.getDiscoveredEndpoints()[0]!;
    }

    it("a call sent with a session cookie (no token) gets the check", async () => {
        const ep = await seen({}, "sid=abc");
        expect(ep.sentCookie).toBe(true);
        expect(generateApiSpecs([ep], { ...GEN, signedIn: true }).specs.some((s) => s.tags.includes("auth"))).toBe(true);
        // Without a cookie or token there is nothing to take away.
        expect(generateApiSpecs([await seen({})], { ...GEN, signedIn: true }).specs.some((s) => s.tags.includes("auth"))).toBe(false);
    });

    it("an exploration that never signed in takes no cookie for a sign-in: an analytics cookie gives no check (review 2, finding 1)", async () => {
        const ep = await seen({}, "_ga=GA1.1.123.456; _gid=GA1.1.789");
        expect(generateApiSpecs([ep], GEN).specs.some((s) => s.tags.includes("auth"))).toBe(false);
        // A token the browser sent is still taken away, signed in or not.
        expect(generateApiSpecs([await seen({ authorization: "Bearer t" })], GEN).specs.some((s) => s.tags.includes("auth"))).toBe(true);
    });

    it("its 2xx without credentials is a low check-this finding", async () => {
        const auth = generateApiSpecs([await seen({ authorization: "Bearer t" })], GEN).specs.find((s) => s.tags.includes("auth"))!;
        const spec = TestSpecSchema.parse({ ...auth, testId: "API-001" });
        const reason = apiFinding(spec, runOf(auth, 1, [200]));
        expect(reason).toMatch(/^Answered without credentials: GET \/api\/orders returned 200/);
        expect(assessSeverity(spec, "NEEDS_REVIEW", reason)?.severity).toBe("low");
        // A server error stays a server error.
        expect(apiFinding(spec, runOf(auth, 1, [500]))).toMatch(/^Server error/);
    });
});
