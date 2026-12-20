/**
 * C5 invariant probe (Phase 4 T13) without a browser or a server: an in-memory shop with bench-shop's cart rules stands in for the
 * application. Expected values come from the requirements: 3.9 (subtotal is the sum of the line totals) and 4.5 (free shipping from
 * $50.00 after the discount).
 */
import { describe, expect, it } from "vitest";
import { parseOpenApi } from "../../../src/engine/api/openapi.js";
import { aimedCases, expressionConstants, fetchClient, generateCase, MAX_PROBE_WRITES, MAX_SHRINK_REQUESTS, probeInvariant, withValues, type ProbeEnv, type ProbeHttp } from "../../../src/engine/api/probes.js";
import { interpolate, TestSpecSchema } from "../../../src/engine/spec/schema.js";
import { checkRelation, parseRelation } from "../../../src/engine/validation/relation.js";
import type { Invariant } from "../../../src/engine/validation/invariants.js";

const ref = (n: string) => ({ $ref: `#/components/schemas/${n}` });
const json = (schema: object) => ({ content: { "application/json": { schema } } });
const DOC = {
    openapi: "3.0.3",
    info: { title: "Shop", version: "1" },
    paths: {
        "/api/register": { post: { requestBody: json({ type: "object", required: ["email", "password"], properties: { email: { type: "string", format: "email" }, password: { type: "string", minLength: 8 } } }), responses: { 201: { description: "Created" } } } },
        // As bench-shop documents it: no request body.
        "/api/login": { post: { responses: { 200: { description: "Signed in" }, 401: { description: "Wrong email or password" } } } },
        "/api/products": { get: { responses: { 200: { description: "Products", ...json({ type: "object", properties: { products: { type: "array", items: { type: "object", properties: { id: { type: "string" }, price: { type: "integer" } } } } } }) } } } },
        "/api/cart/items": { post: { requestBody: json({ type: "object", required: ["productId"], properties: { productId: { type: "string" }, quantity: { type: "integer", minimum: 1, maximum: 10 } } }), responses: { 201: { description: "Added", ...json(ref("Cart")) }, 400: { description: "Invalid" } } } },
    },
    components: { schemas: { Cart: { type: "object", properties: { lines: { type: "array", items: { type: "object", properties: { lineTotal: { type: "integer" } } } }, subtotal: { type: "integer" }, discount: { type: "integer" }, shipping: { type: "integer" } } } } },
};
const APIS = parseOpenApi(DOC, "http://shop.test/openapi.json").operations;
const PRODUCTS = [
    { id: "p1", price: 1250 },
    { id: "p2", price: 3450 },
    { id: "p3", price: 425 },
];

/** The shop: one cart per account (a sign-up starts a new one). `defect` switches a bench seed's behaviour on. */
/** `products` and `freeFrom` (null: shipping is never free) stand in for a shop whose amounts are whole money, not cents. */
function shop(defect?: "BS-02" | "BS-11", o: { listNeedsSignIn?: boolean; products?: typeof PRODUCTS; freeFrom?: number | null } = {}) {
    const products = o.products ?? PRODUCTS;
    const freeFrom = o.freeFrom === undefined ? 5000 : o.freeFrom;
    let requests = 0;
    const credentials: boolean[] = [];
    const env: ProbeEnv & { requests: () => number; credentials: boolean[] } = {
        apis: APIS,
        dataChanges: true,
        requests: () => requests,
        credentials,
        async newClient(credential): Promise<ProbeHttp> {
            credentials.push(credential);
            let lines: Array<{ productId: string; quantity: number }> = [];
            let signedIn = false;
            return {
                async send(method, path, body) {
                    requests++;
                    const b = (body ?? {}) as Record<string, unknown>;
                    if (path === "/api/register") return (signedIn = true), { status: 201, json: {} };
                    // The fresh account's own email and password would sign in; the probe never knows them, so any other body is refused.
                    if (path === "/api/login") return { status: 401, json: { error: "Email or password is wrong." } };
                    if (path === "/api/products") return o.listNeedsSignIn && !signedIn ? { status: 401, json: { error: "Sign in first." } } : { status: 200, json: { products } };
                    if (method === "POST" && path === "/api/cart/items") {
                        const p = products.find((x) => x.id === b.productId);
                        const q = Number(b.quantity ?? 1);
                        if (!p) return { status: 404, json: {} };
                        const line = lines.find((l) => l.productId === p.id);
                        if ((line?.quantity ?? 0) + q > 10) return { status: 400, json: { error: "too many" } };
                        if (line) line.quantity += q;
                        else lines = [...lines, { productId: p.id, quantity: q }];
                        const priced = lines.map((l) => ({ unitPrice: products.find((x) => x.id === l.productId)!.price, lineTotal: products.find((x) => x.id === l.productId)!.price * l.quantity }));
                        const subtotal = priced.reduce((s, l, i) => s + (defect === "BS-02" && i === priced.length - 1 && priced.length > 1 ? l.unitPrice : l.lineTotal), 0);
                        const free = freeFrom !== null && (defect === "BS-11" ? subtotal > freeFrom : subtotal >= freeFrom);
                        return { status: 201, json: { lines: priced, subtotal, discount: 0, shipping: free ? 0 : 500 } };
                    }
                    return { status: 404, json: {} };
                },
            };
        },
    };
    return env;
}

const SUM: Invariant = { requirementId: "3.9", endpoint: "POST /api/cart/items", setup: [], write: "POST /api/cart/items", expression: "subtotal == sum(lines[*].lineTotal)" };
const FREE: Invariant = { requirementId: "4.5", endpoint: "POST /api/cart/items", setup: [], write: "POST /api/cart/items", expression: "(subtotal - discount >= 5000) implies shipping == 0" };
const planLike = {
    write: APIS.find((a) => a.path === "/api/cart/items")!,
    refs: new Map([["productId", { values: PRODUCTS.map((p) => p.id), records: PRODUCTS }]]),
    numbers: [{ field: "quantity", min: 1, max: 10, integer: true }],
    others: new Map<string, unknown>(),
};

describe("invariant probe", () => {
    it("the same seed gives the same case; another seed another one; values stay in the documented range and the listed ids", () => {
        const a = generateCase(planLike, 7, 12);
        expect(generateCase(planLike, 7, 12)).toEqual(a);
        expect(generateCase(planLike, 8, 12)).not.toEqual(a);
        expect(a).toHaveLength(12);
        for (const w of a) {
            expect(["p1", "p2", "p3"]).toContain(w.body!.productId);
            expect(w.body!.quantity).toBeGreaterThanOrEqual(1);
            expect(w.body!.quantity).toBeLessThanOrEqual(10);
        }
    });

    it("aims at the stated amount: a cart of exactly $50.00 from the listed prices", () => {
        expect(expressionConstants(FREE.expression)).toEqual([5000]);
        expect(expressionConstants('round(x, 2) == 1 and code == "SAVE10" and y > 0.10')).toEqual([2]);
        expect(aimedCases(planLike, [5000])).toEqual([[{ path: "/api/cart/items", body: { productId: "p1", quantity: 4 }, vars: { productId: "p1", quantity: 4 } }]]);
    });

    it("sends nothing with data changes off", async () => {
        const env = { ...shop("BS-02"), dataChanges: false };
        const r = await probeInvariant(SUM, env, { seed: 1 });
        expect(r).toMatchObject({ outcome: "skipped", reason: expect.stringMatching(/data changes are off/), requests: 0 });
        expect(env.requests()).toBe(0);
        expect(r.spec).toBeUndefined();
    });

    it.each([1, 2, 3, 4, 5])("finds BS-02 with seed %i, shrinks it to two lines within the request cap, and saves the case with its seed", async (seed) => {
        const env = shop("BS-02");
        const r = await probeInvariant(SUM, env, { seed });
        expect(r.outcome).toBe("failed");
        expect(r.writes).toBeLessThanOrEqual(MAX_PROBE_WRITES);
        expect(r.case).toHaveLength(2);
        expect(r.message).toMatch(/Relation check failed/);
        // The list read on its own fresh account (sign-up and read), the generation run (sign-up and its writes, two of them checks), and at most 20 more while shrinking.
        expect(env.requests()).toBeLessThanOrEqual(2 + 1 + r.writes + MAX_SHRINK_REQUESTS);
        const spec = TestSpecSchema.parse({ ...r.spec, testId: "API-001" });
        expect(spec.testData.probeSeed).toBe(String(seed));
        expect(spec.steps[0]).toMatchObject({ action: "request", path: "/api/register" });
        expect(spec.steps.filter((s) => s.action === "assertResponse" && s.check === "relation")).toHaveLength(2);
        expect(spec.description).toMatch(new RegExp(`seed ${seed}\\b.*held 1 time before it failed`));
        // The same seed on the same application gives the same saved case.
        expect((await probeInvariant(SUM, shop("BS-02"), { seed })).case).toEqual(r.case);
    });

    it("finds BS-11 by the boundary aim alone, and holds on the clean shop", async () => {
        const r = await probeInvariant(FREE, shop("BS-11"), { seed: 3 });
        expect(r).toMatchObject({ outcome: "failed", held: 0, case: [{ body: { productId: "p1", quantity: 4 } }] });
        const clean = await probeInvariant(FREE, shop(), { seed: 3 });
        expect(clean.outcome).toBe("held");
        expect(clean.held).toBeGreaterThan(0);
        expect(TestSpecSchema.parse({ ...clean.spec, testId: "API-002" }).testData.probeSeed).toBe("3");
        expect((await probeInvariant(SUM, shop(), { seed: 3 })).outcome).toBe("held");
    });

    // oracles-3: a rule `A implies B` is judged only on writes after which A was true; a stated $50.00 read as cents that no cart can reach is read as 50.
    it("never reports a conditional rule as held when no write reached its condition, and reads a stated amount in the shop's units", async () => {
        const whole = [{ id: "p1", price: 12 }, { id: "p2", price: 34 }, { id: "p3", price: 5 }];
        const stated = { ...FREE, expression: "(subtotal - discount >= 50 * 100) implies shipping == 0" };
        const neverFree = await probeInvariant(stated, shop(undefined, { products: whole, freeFrom: null }), { seed: 3 });
        expect(neverFree).toMatchObject({ outcome: "failed", message: expect.stringMatching(/subtotal - discount >= 50\) implies shipping == 0/) });
        expect((await probeInvariant(stated, shop(undefined, { products: whole, freeFrom: 50 }), { seed: 3 })).outcome).toBe("held");
        // An amount the model wrote stays as written; with no cart reaching it, nothing was judged.
        const unreached = await probeInvariant(FREE, shop(undefined, { products: whole, freeFrom: null }), { seed: 3 });
        expect(unreached).toMatchObject({ outcome: "skipped", reason: "no write reached its condition: (subtotal - discount >= 5000)" });
        expect(unreached.spec).toBeUndefined();
        // On the cents shop the stated amount stays 5000 and is aimed at.
        expect(expressionConstants(stated.expression)).toEqual([5000]);
        expect((await probeInvariant(stated, shop("BS-11"), { seed: 3 })).outcome).toBe("failed");
    });

    it("on a fresh account only its session is sent: no run token at probe time, and auth none in the saved test", async () => {
        const env = shop("BS-02");
        const r = await probeInvariant(SUM, env, { seed: 1 });
        expect(env.credentials.length).toBeGreaterThan(1);
        expect(env.credentials.every((c) => c === false)).toBe(true);
        expect(r.spec!.steps.filter((s) => s.action === "request").every((s) => s.action === "request" && s.auth === "none")).toBe(true);
        // Without a documented sign-up the probe runs on the project's account, with its credential.
        const noSignUp = { ...shop("BS-02"), apis: APIS.filter((a) => a.path !== "/api/register") };
        const p = await probeInvariant(SUM, noSignUp, { seed: 1 });
        expect(new Set(noSignUp.credentials)).toEqual(new Set([true]));
        expect(p.spec!.steps.filter((s) => s.action === "request").every((s) => s.action === "request" && s.auth === "default")).toBe(true);
    });

    it("a reference list that needs sign-in is read with a fresh account's own session, never the run's token", async () => {
        const env = shop("BS-02", { listNeedsSignIn: true });
        const r = await probeInvariant(SUM, env, { seed: 1 });
        expect(r.outcome).toBe("failed");
        expect(r.case.every((w) => ["p1", "p2", "p3"].includes(String(w.body!.productId)))).toBe(true);
        expect(env.credentials.every((c) => c === false)).toBe(true);
    });

    it("the fetch session sends only the headers it is given, and its own cookies", async () => {
        const seen: Array<Record<string, string>> = [];
        const fake = (async (_u: URL, init: RequestInit) => {
            seen.push(init.headers as Record<string, string>);
            return new Response("{}", { status: 201, headers: { "set-cookie": "sid=abc; Path=/; HttpOnly" } });
        }) as unknown as typeof fetch;
        const c = fetchClient("http://shop.test", {}, fake);
        await c.send("POST", "/api/register", { email: "a@b.c" });
        await c.send("GET", "/api/cart");
        expect(seen).toEqual([{ accept: "application/json", "content-type": "application/json" }, { accept: "application/json", cookie: "sid=abc" }]);
        await expect(c.send("GET", "//evil.test/x")).rejects.toThrow(/only paths on the application/);
    });

    it("the saved relation carries the values each write sent, and stays inside the grammar", () => {
        const text = withValues('lineTotal == $quantity * unitPrice and name != "$quantity"', { quantity: 3 });
        expect(text).toBe('lineTotal == (3) * unitPrice and name != "$quantity"');
        expect(parseRelation(text).ok).toBe(true);
        expect(checkRelation(withValues("x == $q", { q: -2 }), { body: { x: -2 } }).held).toBe(true);
    });
    // paid-rbac-1 API-030 / API-031: the write sent "test-title-<unique>" but the relation compared with the literal "test-title-{{unique}}".
    it("a write with {{unique}} is checked against the value it sent, at probe time and in the saved test", async () => {
        const NOTES_DOC = {
            openapi: "3.0.3",
            info: { title: "Notes", version: "1" },
            paths: {
                "/api/register": { post: { requestBody: json({ type: "object", required: ["email", "password"], properties: { name: { type: "string" }, email: { type: "string", format: "email" }, password: { type: "string", minLength: 8 } } }), responses: { 201: { description: "Created" } } } },
                "/api/notes": {
                    get: { responses: { 200: { description: "Notes", ...json({ type: "object", properties: { notes: { type: "array", items: { type: "object", properties: { id: { type: "string" }, title: { type: "string" } } } } } }) } } },
                    post: { requestBody: json({ type: "object", required: ["title"], properties: { title: { type: "string", maxLength: 120 }, body: { type: "string" } } }), responses: { 201: { description: "Created", ...json({ type: "object", properties: { id: { type: "string" }, title: { type: "string" }, body: { type: "string" } } }) } } },
                },
            },
        };
        const notes: Array<{ id: string; title: string; body: string }> = [];
        const env: ProbeEnv = {
            apis: parseOpenApi(NOTES_DOC, "http://notes.test/openapi.json").operations,
            dataChanges: true,
            async newClient() {
                return {
                    async send(method, path, body) {
                        const b = (body ?? {}) as Record<string, string>;
                        if (path === "/api/register") return { status: 201, json: {} };
                        if (method === "POST" && path === "/api/notes") {
                            const n = { id: `n${notes.length + 1}`, title: b.title!, body: b.body ?? "" };
                            notes.push(n);
                            return { status: 201, json: n };
                        }
                        if (method === "GET" && path === "/api/notes") return { status: 200, json: { notes } };
                        return { status: 404, json: {} };
                    },
                };
            },
        };
        const invs: Invariant[] = [
            { requirementId: "3.3", endpoint: "POST /api/notes", setup: [], write: "POST /api/notes", expression: "title == $title and body == $body" },
            { requirementId: "3.1", endpoint: "POST /api/notes", setup: [], write: "POST /api/notes", read: "GET /api/notes", expression: "contains(notes[*].title, $title)" },
        ];
        for (const inv of invs) {
            const r = await probeInvariant(inv, env, { seed: 477012884 });
            expect(r.outcome, r.message).toBe("held");
            const spec = TestSpecSchema.parse({ ...r.spec, testId: "API-030" });
            const relations = spec.steps.filter((s) => s.action === "assertResponse" && s.check === "relation");
            expect(relations.length).toBeGreaterThan(0);
            // Replay: the script's own unique value fills the body and the test data alike; the relation must hold against what was stored.
            const unique = "1763830000000";
            const data: Record<string, string> = { unique };
            for (const [k, v] of Object.entries(spec.testData)) data[k] = interpolate(v, { unique });
            const write = spec.steps.find((s) => s.action === "request" && s.path === "/api/notes" && s.method === "POST") as { body: Record<string, string> };
            const sent = JSON.parse(interpolate(JSON.stringify(write.body), data)) as { title: string; body: string };
            const stored = { id: "n1", ...sent };
            for (const step of relations) {
                const expression = (step as { expression: string }).expression;
                expect(expression).not.toContain("{{");
                expect(checkRelation(expression, { body: inv.read ? { notes: [stored] } : stored, vars: data }).held, expression).toBe(true);
                expect(checkRelation(expression, { body: inv.read ? { notes: [{ ...stored, title: "other" }] } : { ...stored, title: "other" }, vars: data }).held).toBe(false);
            }
        }
    });

    // paid-shop-1: the model put the sign-up in each invariant's setup ("POST /api/register"). The probe signs up its fresh account
    // itself, so the setup registered the same account again, got HTTP 409, and all 5 invariants were skipped (BS-02 and BS-11 missed).
    it("a setup that repeats the sign-up is the probe's own sign-up: it is not sent twice, and the invariant is probed", async () => {
        const base = shop("BS-02");
        const emails = new Set<string>();
        const env: ProbeEnv = {
            ...base,
            async newClient(credential) {
                const c = await base.newClient(credential);
                return {
                    async send(method, path, body) {
                        if (path === "/api/register") {
                            const email = String((body as { email?: unknown } | undefined)?.email);
                            if (emails.has(email)) return { status: 409, json: { error: "An account with this email already exists." } };
                            emails.add(email);
                        }
                        return c.send(method, path, body);
                    },
                };
            },
        };
        const r = await probeInvariant({ ...SUM, setup: ["POST /api/register"] }, env, { seed: 1 });
        expect(r.reason).toBeUndefined();
        expect(r.outcome).toBe("failed");
        const spec = TestSpecSchema.parse({ ...r.spec, testId: "API-001" });
        expect(spec.steps.filter((s) => s.action === "request" && s.path === "/api/register")).toHaveLength(1);
    });

    it("a setup that signs in again is not sent: the probe's fresh account is signed in by its sign-up (paid shop-4/-5: every probe stopped at 'the setup POST /api/login answered HTTP 401')", async () => {
        for (const setup of [["POST /api/login"], ["POST /api/register", "POST /api/login"]]) {
            const r = await probeInvariant({ ...SUM, setup }, shop("BS-02"), { seed: 1 });
            expect(r.reason).toBeUndefined();
            expect(r.outcome).toBe("failed");
            const spec = TestSpecSchema.parse({ ...r.spec, testId: "API-001" });
            expect(spec.steps.filter((s) => s.action === "request" && s.path === "/api/login")).toEqual([]);
        }
        expect((await probeInvariant({ ...FREE, setup: ["POST /api/login"] }, shop(), { seed: 1 })).outcome).toBe("held");
    });
});
