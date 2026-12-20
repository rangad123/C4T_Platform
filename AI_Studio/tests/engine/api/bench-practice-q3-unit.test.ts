/**
 * Quality round 3, Practice Store benchmark (audit-bench-practice.md): bench-practice-2 (the API access survey signs in password-only
 * accounts whatever credential the project has), -3 (the OpenAPI media-type example is the request body's values) and -5 (a signed-in
 * API access check's steps say the sign-in and the request) and -7 (the project's own sign-in reads the lists too, and another account's
 * record refused with 403 where the document gives 404 reveals that it exists). Scripted requests only: no browser, no app.
 */
import { describe, expect, it } from "vitest";
import { parseOpenApi } from "../../../src/engine/api/openapi.js";
import { generateApiSpecs } from "../../../src/engine/api/test-specs.js";
import { ACCESS_HELPER_SOURCE, ACCESS_API_HELPER_SOURCE, generateApiAccessSpecs, generateApiListSpecs, surveyApiRoles, type ApiRequester, type RoleLogin } from "../../../src/engine/identity/access.js";

const BASE = "http://127.0.0.1:9999";
/** A requester that answers GET /api/admin/orders by who calls it. */
const as = (who: string, answers: Record<string, number>): ApiRequester => ({ get: async (url) => ({ status: () => (new URL(url).pathname === "/api/admin/orders" ? (answers[who] ?? 404) : 404) }) });
const STATUS = { anonymous: 401, admin: 200, customer2: 403 };

describe("bench-practice-2: the API access survey with a project token and password-only accounts", () => {
    // The store's documented set-up: the project has its own Bearer token (for the API tests); the accounts have passwords, no tokens.
    const roles: RoleLogin[] = [
        { name: "admin", username: "admin@practice.test", password: "pw" },
        { name: "customer2", username: "otp@practice.test", password: "pw" },
    ];
    const callable = [{ method: "GET", path: "/api/admin/orders", called: "/api/admin/orders", statuses: [200, 401, 403] }];

    it("signs each account in with a session of its own and calls the privileged endpoints as each", async () => {
        const signedIn: string[][] = [];
        let closed = false;
        const got = await surveyApiRoles(as("crawl", STATUS), BASE, callable, callable, roles, async (rs) => {
            signedIn.push(rs.filter((r) => !r.apiToken).map((r) => r.name));
            return { sessions: new Map(["anonymous", "admin", "customer2"].map((w) => [w, as(w, STATUS)])), close: async () => void (closed = true) };
        });
        expect(signedIn).toEqual([["admin", "customer2"]]);
        expect(got?.viewers).toEqual(["admin", "customer2"]);
        expect(got?.access).toEqual([{ method: "GET", path: "/api/admin/orders", called: "/api/admin/orders", status: STATUS, signedIn: ["admin", "customer2"], documented: [401, 403] }]);
        expect(closed).toBe(true);
        // The survey's answers become the checks: the visitor and customer2 must be refused what admin reaches.
        expect(generateApiAccessSpecs(got!.access).map((s) => s.title)).toEqual(["Not signed in: cannot call GET /api/admin/orders", "“customer2” account: cannot call GET /api/admin/orders"]);
    });

    it("calls an account with its API token without signing it in, and skips when no account can be called", async () => {
        const withToken: RoleLogin[] = [{ name: "admin", username: "a", password: "pw", apiToken: "tok" }];
        let asked = false;
        const got = await surveyApiRoles(as("anonymous", STATUS), BASE, callable, [], withToken, async () => ((asked = true), undefined));
        expect(asked).toBe(false);
        expect(got?.viewers).toEqual(["admin"]);
        expect(await surveyApiRoles(as("anonymous", STATUS), BASE, callable, [], roles, async () => undefined)).toBeUndefined();
    });
});

describe("bench-practice-3: the OpenAPI media-type example is the request body's values", () => {
    const doc = (media: Record<string, unknown>, path = "/api/cart/discount") =>
        parseOpenApi(
            {
                openapi: "3.0.0",
                info: { title: "t", version: "1" },
                servers: [{ url: BASE }],
                paths: { [path]: { post: { requestBody: { required: true, content: { "application/json": { schema: { type: "object", required: ["code"], properties: { code: { type: "string" }, note: { type: "string" } } }, ...media } } }, responses: { 200: { description: "ok" }, 400: { description: "bad code" } } } } },
            },
            `${BASE}/openapi.json`,
        ).operations;
    const happyBody = (eps: ReturnType<typeof doc>) => {
        const spec = generateApiSpecs(eps, { allowMutating: true, maxPerEndpoint: 50 }).specs.find((s) => s.tags.includes("happy-path"))!;
        return spec.steps.find((s) => s.action === "request")!.body as Record<string, unknown>;
    };

    it("sends the documented example's values (example, or the first of examples), and makes up only the fields it leaves out", () => {
        expect(happyBody(doc({ example: { code: "SAVE10" } }))).toEqual({ code: "SAVE10", note: "test-note-{{unique}}" });
        expect(happyBody(doc({ examples: { ten: { summary: "10 % off", value: { code: "SAVE10" } } } }))).toEqual({ code: "SAVE10", note: "test-note-{{unique}}" });
    });

    it("keeps made-up values for a create of a resource the path also lists, so its creates do not repeat one key", () => {
        const eps = parseOpenApi(
            {
                openapi: "3.0.0",
                info: { title: "t", version: "1" },
                servers: [{ url: BASE }],
                paths: { "/api/products": { get: { responses: { 200: { description: "ok" } } }, post: { requestBody: { required: true, content: { "application/json": { schema: { type: "object", required: ["sku"], properties: { sku: { type: "string" } } }, example: { sku: "WID-001" } } } }, responses: { 201: { description: "created" }, 409: { description: "Conflict" } } } } },
            },
            `${BASE}/openapi.json`,
        ).operations;
        expect(happyBody(eps.filter((e) => e.method === "POST"))).toEqual({ sku: "test-sku-{{unique}}" });
    });

    it("keeps made-up values for a sign-up, which needs a new account every time", () => {
        const signUp = doc({ example: { code: "SAVE10" } }, "/api/auth/signup");
        expect((signUp[0]!.spec!.requestBody!.schema as { properties: { code: { example?: unknown } } }).properties.code.example).toBeUndefined();
    });
});

describe("bench-practice-5: a signed-in API access check's steps say the sign-in and the request", () => {
    it("names the account to sign in as, then the call and the refusal expected", () => {
        const [spec] = generateApiAccessSpecs([{ method: "GET", path: "/api/admin/orders", called: "/api/admin/orders", status: { admin: 200, customer2: 403 }, signedIn: ["admin", "customer2"], documented: [401, 403] }]);
        const words = spec!.steps.map((s) => s.description);
        expect(words[0]).toMatch(/sign in as the “customer2” test account/);
        expect(words[1]).toBe("With that session, send GET /api/admin/orders; it must be refused (HTTP 401 or 403)");
    });
});

describe("bench-practice-7: the owner of shared records is compared, and a 403 for another account's record reveals it exists", () => {
    // Practice Store NOTE_403: the project's own sign-in owns note 3; GET /api/notes/{id} is documented 401 or 404 (requirement 10.5).
    const NOTES: Record<string, Array<{ id: number; title: string }>> = { main: [{ id: 3, title: "Shared" }], admin: [], customer2: [{ id: 7, title: "Mine" }] };
    const lister = (who: string): ApiRequester => ({
        get: async (url) => {
            const at = new URL(url).pathname;
            return { status: () => (at === "/api/notes" ? 200 : 404), text: async () => JSON.stringify(at === "/api/notes" ? NOTES[who] ?? [] : {}) };
        },
    });
    const lists = [
        { method: "GET", path: "/api/notes", called: "/api/notes", statuses: [200, 401] },
        { method: "GET", path: "/api/notes/{id}", called: "/api/notes/{id}", statuses: [200, 401, 404] },
    ];
    const roles: RoleLogin[] = [
        { name: "admin", username: "admin@practice.test", password: "pw" },
        { name: "customer2", username: "otp@practice.test", password: "pw" },
    ];
    const main: RoleLogin = { name: "main", username: "owner@practice.test", password: "pw" };

    it("the project's own sign-in reads the lists, never the privileged survey, and another account gets a check of its record", async () => {
        const signedIn: string[][] = [];
        const got = await surveyApiRoles(lister("crawl"), BASE, [{ method: "GET", path: "/api/admin/orders", called: "/api/admin/orders", statuses: [200, 403] }], lists, roles, async (rs) => {
            signedIn.push(rs.map((r) => r.name));
            return { sessions: new Map(["anonymous", "admin", "customer2", "main"].map((w) => [w, lister(w)])), close: async () => undefined };
        }, [main]);
        expect(signedIn).toEqual([["admin", "customer2", "main"]]);
        expect(got?.viewers).toEqual(["admin", "customer2", "main"]);
        expect(Object.keys(got!.access[0]!.status)).not.toContain("main");
        expect(got!.lists).toEqual([{ list: "/api/notes", detail: "/api/notes/{id}", documented: [401, 404], items: { admin: [], customer2: [{ id: "7" }], main: [{ id: "3" }] } }]);
        const specs = generateApiListSpecs(got!.lists, { max: 8 });
        const check = specs.find((s) => s.title === "“customer2” account: cannot read a record of “main” through the API (GET /api/notes/3)");
        expect(check).toBeDefined();
        // "main" is the project's sign-in: no test account of that name is asked for.
        expect(check!.preconditions).toEqual(["The project's sign-in and a test account named “customer2” are set up for this project"]);
    });

    it("a 403 for another account's record where the document gives 404 is a medium finding that says the record exists", () => {
        const web = new Function(`${ACCESS_HELPER_SOURCE}\nreturn accessOffDocument;`)() as (cfg: object, status: number) => string | undefined;
        const api = new Function(`${ACCESS_API_HELPER_SOURCE}\nreturn accessStatusAssert;`)() as (last: { status: number }, spec: string) => void;
        const record = { api: true, refuse: true, as: "customer2", path: "/api/notes/3", by: "main", of: "main", sev: "high", documented: "401 or 404" };
        const said = web(record, 403)!;
        expect(said).toMatch(/^Access control check failed: 1 refusal differs from the API document\n- \[medium\] /);
        expect(said).toContain("the 403 reveals that the record exists");
        expect(() => api({ status: 403 }, JSON.stringify(record))).toThrow(/\[medium\].*reveals that the record exists/);
        // The documented 404 passes; a privileged endpoint's 403 against a documented 404 keeps the general wording.
        expect(web(record, 404)).toBeUndefined();
        const { of: _of, ...endpoint } = record;
        expect(web(endpoint, 403)).not.toContain("reveals that the record exists");
    });
});
