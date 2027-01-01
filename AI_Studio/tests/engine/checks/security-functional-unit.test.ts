/**
 * Functional security checks (Phase 4 C11), without a browser: the sensitive-field judgement over captured answers, the rate-limit check's
 * stated limit, caps, gate and throwaway account, the stored-injection variant of a written workflow, and the hand-over draft, which no
 * assessment uses until a person saves it. Expected values come from the bench requirements (bench-shop 8.6, bench-rbac 2.14 and 3.15).
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "../../../src/config.js";
import { confirmShapeHits, RATE_LIMIT_MAX_ATTEMPTS, SENSITIVE_READS_MAX, rateLimitSpec, readAnswers, sensitiveFieldSpecs, sensitiveFields, sensitiveShapes, statedSignInLimit, storedInjectionSpec } from "../../../src/engine/security/functional.js";
import { loadDriftRuntime } from "../../../src/engine/contracts/drift.js";
import { apiGenerator } from "../../../src/engine/generators/api.js";
import { HELD_HELPER_SOURCE } from "../../../src/engine/security/checks.js";
import { TestSpecSchema, type Step } from "../../../src/engine/spec/schema.js";
import type { CapturedCall } from "../../../src/engine/web/correlation.js";
import { bootstrap, type Platform } from "../../../src/platform/bootstrap.js";
import { IdentityStore } from "../../../src/platform/environments/identity-store.js";
import { SecretBox } from "../../../src/platform/secrets/secrets.js";
import { buildServer } from "../../../src/platform/server.js";
import { designationFromListEvidence, readDesignation, readDesignationDraft, writeDesignationDraft } from "../../../src/security/cross-account-store.js";

const call = (body: unknown, more: Partial<CapturedCall> = {}): CapturedCall => ({ method: "GET", path: "/api/profile", status: 200, body: typeof body === "string" ? body : JSON.stringify(body), ...more });
const R_86 = { id: "8.6", text: "No API response ever contains a password or any other sign-in secret." };
const R_214 = { id: "2.14", text: "After 5 failed sign-ins for the same email address within one minute, every sign-in for that email address is refused for one minute with \"Too many failed sign-ins. Try again in a minute.\" (API: 429), even with the right password." };
const R_315 = { id: "3.15", text: "A note's title and text are always shown as plain text, exactly as typed: characters such as < and > never become part of the page's markup." };

describe("sensitive fields in captured answers", () => {
    it("a password field with a value (masked or not) is a hit; names that hold no secret, empty values and refusals are not", () => {
        expect(sensitiveFields([call({ name: "Alice", email: "[hidden]", address: "1 Quay Road", password: "[hidden]" })])).toEqual([{ method: "GET", path: "/api/profile", fields: ["password"], status: 200, shape: "object" }]);
        expect(sensitiveFields([call({ name: "Alice", email: "[hidden]", address: "1 Quay Road" })])).toEqual([]);
        expect(sensitiveFields([call({ passwordPolicy: { minLength: 8 }, hasPassword: true, password: null, pin: "", token: "abc", sessionId: "s1" })])).toEqual([]);
        expect(sensitiveFields([call({ password: "x" }, { status: 401 })])).toEqual([]);
        expect(sensitiveFields([call("<html>password: x</html>")])).toEqual([]);
        // A field that only shares a name with a credential word, holding a number, is not a secret: a food label's salt.
        expect(sensitiveFields([call([{ name: "Sea salt crisps", salt: 1.3 }])])).toEqual([]);
        expect(sensitiveFields([call({ passwordSalt: "k3P9x0aZ" })])).toEqual([{ method: "GET", path: "/api/profile", fields: ["passwordSalt"], status: 200, shape: "object" }]);
        // The app's own placeholder for a secret it did not send is no secret (security-checks-8).
        expect(sensitiveFields([call({ user: "mailer", password: "********" }, { path: "/api/settings/smtp" })])).toEqual([]);
        expect(sensitiveFields([call({ apiSecret: "••••••" })])).toEqual([]);
    });
    it("hash and secret names anywhere in the answer, and hash values under any name, one hit per method and path", () => {
        const bcrypt = `$2b$12$${"a".repeat(53)}`;
        const hits = sensitiveFields([
            call([{ id: 1, password_hash: "x" }], { path: "/api/users?page=1" }),
            call({ id: 2, profile: { digest: bcrypt } }, { path: "/api/users/2" }),
            call({ client_secret: "y" }, { method: "POST", path: "/api/apps", status: 201 }),
            call({ password: "again" }, { path: "/api/users" }),
        ]);
        expect(hits.map((h) => [h.method, h.path, h.fields])).toEqual([
            ["GET", "/api/users", ["0.password_hash"]],
            ["GET", "/api/users/2", ["profile.digest"]],
            ["POST", "/api/apps", ["client_secret"]],
        ]);
    });
    it("only a GET becomes a saved test, sourced from the stated requirement, checking each field is gone", () => {
        const specs = sensitiveFieldSpecs([{ method: "GET", path: "/api/profile", fields: ["password"], status: 200, shape: "object" }, { method: "POST", path: "/api/apps", fields: ["client_secret"], status: 201, shape: "object" }], [R_315, R_86]);
        expect(specs).toHaveLength(1);
        expect(specs[0]!.source).toEqual({ origin: "security-check", requirements: ["8.6"] });
        expect(specs[0]!.steps.at(-1)).toEqual(expect.objectContaining({ action: "assertResponse", check: "jsonType", path: "password", expected: "undefined", source: "8.6" }));
        expect(sensitiveFieldSpecs([{ method: "GET", path: "/api/me", fields: ["password"], status: 200, shape: "object" }])[0]!.source).toEqual({ origin: "security-check" });
    });
    it("a leaked field counts as fixed when it is gone, empty or fully masked, never while any of the value is there", () => {
        const [spec] = sensitiveFieldSpecs([{ method: "GET", path: "/api/users", fields: ["0.password"], status: 200, shape: "array" }]);
        const script = apiGenerator.render(TestSpecSchema.parse({ ...spec, testId: "API-001" }), { baseUrl: "http://shop.test" } as never).content;
        expect(script).toContain('expect(heldType(last.json, ["0","password"])).toBe("undefined");');
        const held = new Function(`${HELD_HELPER_SOURCE}\nreturn heldType;`)() as (v: unknown, path: string[]) => string;
        const user = (password: unknown) => held([{ password }], ["0", "password"]);
        for (const fixed of [undefined, null, "", "  ", "********", "••••••", true]) expect(user(fixed), String(fixed)).toBe("undefined");
        for (const leaked of ["hunter2", "****ter2", "h*****2", "[hidden]", "$2b$10$abc", { hash: "x" }, ["hunter2"], 482913]) expect(user(leaked), JSON.stringify(leaked)).not.toBe("undefined");
        // The records may come in another order the second time: one record that still holds it is enough.
        expect(held([{ password: null }, { password: "hunter2" }], ["0", "password"])).toBe("string");
        expect(held({ user: { name: "A" } }, ["user", "password"])).toBe("undefined");
    });
    it("a field a person wants absent stays strict: null is not absent", () => {
        const spec = TestSpecSchema.parse({ testId: "API-001", title: "No notes", kind: "api", source: { origin: "manual" }, steps: [{ action: "request", method: "GET", path: "/a", auth: "default" }, { action: "assertResponse", check: "jsonType", path: "notes", expected: "undefined" }] });
        const script = apiGenerator.render(spec, { baseUrl: "http://shop.test" } as never).content;
        expect(script).toContain('expect(typeOf(at(last.json, "notes"))).toBe("undefined");');
        expect(script).not.toContain("heldType");
    });
    it("the API tests' own GET answers, as their scripts report them (field names and types only), give the same check (bench-seeded-4)", () => {
        // The exact shape helper the generated API scripts carry: BS-20's answer of GET /api/profile.
        const { driftShape } = loadDriftRuntime();
        const seen = (body: unknown, more: Partial<{ method: string; path: string; status: number }> = {}) => ({ method: "GET", path: "/api/profile", status: 200, obs: driftShape(body), ...more });
        const hits = sensitiveShapes([
            seen({ name: "Alice", email: "a@shop.test", address: "1 Quay Road", password: "secret1" }),
            seen([{ id: 1, user: { passwordHash: "x" } }], { path: "/api/orders?page=1" }),
            seen({ name: "Alice" }, { path: "/api/me" }),
            seen({ password: null, hasPassword: true, pin: "1234" }, { path: "/api/settings" }),
            seen({ password: "x" }, { path: "/api/admin", status: 403 }),
            { method: "POST", path: "/api/profile2", status: 200, obs: driftShape({ password: "x" }) },
            { method: "GET", path: "/api/profile3", status: 200 },
        ]);
        expect(hits).toEqual([
            { method: "GET", path: "/api/profile", fields: ["password"], status: 200, shape: "object" },
            { method: "GET", path: "/api/orders", fields: ["0.user.passwordHash"], status: 200, shape: "array" },
        ]);
        expect(sensitiveFieldSpecs(hits, [R_86]).map((s) => s.title)).toEqual(["GET /api/profile returns no password or other sign-in secret", "GET /api/orders returns no password or other sign-in secret"]);
    });
    it("a shape hit is read again and judged on its value: an empty or masked password holds nothing (review 2, finding 2)", async () => {
        const { driftShape } = loadDriftRuntime();
        const answers: Record<string, unknown> = { "/api/me": { name: "Alice", password: "" }, "/api/smtp": { host: "mail.test", password: "********" }, "/api/profile": { name: "Alice", password: "secret1" } };
        const shapes = sensitiveShapes(Object.entries(answers).map(([path, body]) => ({ method: "GET", path, status: 200, obs: driftShape(body) })));
        // The shapes alone cannot tell: all three look held.
        expect(shapes.map((h) => h.path)).toEqual(["/api/me", "/api/smtp", "/api/profile"]);
        const sent: string[] = [];
        const http = { send: async (method: string, path: string) => (sent.push(`${method} ${path}`), { status: 200, json: answers[path] }) };
        expect((await confirmShapeHits(http, shapes)).map((h) => h.path)).toEqual(["/api/profile"]);
        // Bounded: never more reads than saved checks a run may make (4).
        sent.length = 0;
        await confirmShapeHits(http, Array.from({ length: 9 }, (_, i) => ({ ...shapes[2]!, path: `/api/profile${i}` })));
        expect(sent).toHaveLength(4);
    });
    it("the Security agent reads the answers itself: GET only, never a sign-out, people first, at most the cap, JSON answers only", async () => {
        const sent: string[] = [];
        const answers: Record<string, unknown> = { "/api/profile": { name: "Alice", password: "Password1!" }, "/api/notes": [{ id: 1 }] };
        const http = { send: async (method: string, path: string) => (sent.push(`${method} ${path}`), { status: 200, json: answers[path] }) };
        const many = Array.from({ length: SENSITIVE_READS_MAX + 5 }, (_, i) => `/api/items/${i}`);
        const unsafe = ["/api/logout", "/auth/sign-out", "/api/account/deactivate", "/api/auth/signoff", "/api/notifications/clear", "/api/users/7/delete", "/api/session/log_off"];
        const calls = await readAnswers(http, ["/api/notes", ...unsafe, ...many, "/api/profile", "/api/profile"]);
        expect(sent).toHaveLength(SENSITIVE_READS_MAX);
        expect(sent.every((s) => s.startsWith("GET "))).toBe(true);
        // Never a sign-out or an address that changes data on a GET (security-checks-4).
        expect(sent.filter((s) => unsafe.includes(s.slice(4)))).toEqual([]);
        expect(sent[0]).toBe("GET /api/profile");
        // Only answers that are JSON are kept; the hit then becomes the same saved test as one captured while writing.
        expect(calls.map((c) => c.path)).toEqual(["/api/profile", "/api/notes"]);
        expect(sensitiveFields(calls)).toEqual([{ method: "GET", path: "/api/profile", fields: ["password"], status: 200, shape: "object" }]);
        // A plain list named after an action word is only read, as the crawler reads it.
        sent.length = 0;
        await readAnswers(http, ["/api/purchases", "/api/admin/removed-users"]);
        expect(sent).toEqual(["GET /api/admin/removed-users", "GET /api/purchases"]);
        // An answer that cannot be read is no verdict.
        expect(await readAnswers({ send: async () => Promise.reject(new Error("refused")) }, ["/api/me"])).toEqual([]);
    });
});

const signInApis = [
    { method: "POST", path: "/api/register", statuses: [201, 400, 409], requestSchema: { type: "object", required: ["name", "email", "password"], properties: { name: { type: "string" }, email: { type: "string", format: "email" }, password: { type: "string", minLength: 8 } } } },
    { method: "POST", path: "/api/login", statuses: [200, 401, 429] },
    { method: "POST", path: "/api/admin/users", statuses: [201, 403], requestSchema: { properties: { email: { type: "string" }, password: { type: "string" } } } },
];

describe("rate limit: only from a stated limit, bounded, on a throwaway account", () => {
    it("reads the stated limit (number or word), and nothing from a requirement without one", () => {
        expect(statedSignInLimit([R_86, R_214])).toEqual({ req: R_214, fails: 5, status: 429 });
        // No status named: none is assumed (security-checks-3).
        expect(statedSignInLimit([{ id: "9", text: "After three wrong passwords the account is locked." }])).toEqual({ req: expect.anything(), fails: 3 });
        expect(statedSignInLimit([{ id: "8", text: "A wrong password is answered with 401. After 5 failed sign-ins the account is locked and further attempts get 423." }])).toEqual({ req: expect.anything(), fails: 5, status: 423 });
        expect(statedSignInLimit([{ id: "1", text: "Failed sign-ins are refused with a message." }, { id: "2", text: "Sign-in should be rate limited." }])).toBeUndefined();
    });
    it("reads a limit on every sign-in attempt, failed or not (bench-practice-8)", () => {
        const r39 = { id: "3.9", text: "More than 10 sign-in attempts per minute from one IP address must be refused with 429." };
        expect(statedSignInLimit([r39])).toEqual({ req: r39, fails: 10, status: 429 });
        // Past the attempt cap, so no check: the run log gives that reason, not "no requirement states a sign-in limit".
        expect(rateLimitSpec({ apis: signInApis, requirements: [r39], gate: true }).skipped).toMatch(/^Requirement 3\.9 allows 10 /);
        expect(statedSignInLimit([{ id: "4", text: "The account page lists the last 5 sign-in attempts." }])).toBeUndefined();
    });
    it("no stated limit, no gate, a limit past the cap, no sign-up: no check, and the reason", () => {
        expect(rateLimitSpec({ apis: signInApis, requirements: [R_86], gate: true })).toEqual({ skipped: expect.stringMatching(/No requirement states a sign-in limit/) });
        expect(rateLimitSpec({ apis: signInApis, requirements: [R_214], gate: false })).toEqual({ skipped: expect.stringMatching(/authorization/) });
        expect(rateLimitSpec({ apis: signInApis, requirements: [{ id: "x", text: "After 7 failed sign-ins it is refused (429)." }], gate: true })).toEqual({ skipped: expect.stringMatching(/9 attempts, more than the 7/) });
        // Only the admin's create-a-user has a password field: that is no sign-up, and the shared account is never used instead.
        expect(rateLimitSpec({ apis: signInApis.filter((a) => a.path !== "/api/register"), requirements: [R_214], gate: true })).toEqual({ skipped: expect.stringMatching(/no documented sign-up/) });
    });
    it("a fresh account that is shown to sign in, then the stated failures and one more: at most 7 attempts, never a test account's credentials", () => {
        const { spec } = rateLimitSpec({ apis: signInApis, requirements: [R_214], gate: true });
        const steps = spec!.steps as Array<Step & { path?: string; body?: Record<string, string>; source?: string }>;
        const signIns = steps.filter((s) => s.action === "request" && s.path === "/api/login");
        expect(signIns).toHaveLength(7);
        // security-6: the right password works before any failure; that step is a test problem when it fails (no requirement source).
        expect(steps[2]).toMatchObject({ action: "request", path: "/api/login", body: { password: steps[0]!.body!.password } });
        expect(steps[3]).toEqual(expect.objectContaining({ action: "assertResponse", check: "statusClass", expected: 2 }));
        expect(steps[3]!.source).toBeUndefined();
        expect(signIns.length).toBeLessThanOrEqual(RATE_LIMIT_MAX_ATTEMPTS);
        expect(steps[0]).toMatchObject({ action: "request", method: "POST", path: "/api/register", auth: "none", body: { name: expect.any(String), email: "rate-limit-{{unique}}@example.test", password: expect.stringContaining("{{unique}}") } });
        // "even with the right password" (2.14): the last attempt uses the fresh account's own password.
        expect(signIns.at(-1)!.body).toEqual({ email: "rate-limit-{{unique}}@example.test", password: steps[0]!.body!.password });
        expect(signIns.slice(1, 6).every((s) => s.body!.password !== steps[0]!.body!.password)).toBe(true);
        expect(steps.at(-1)).toEqual(expect.objectContaining({ action: "assertResponse", check: "status", expected: 429, source: "2.14" }));
        expect(JSON.stringify(spec)).not.toMatch(/credentials\.|"auth":"default"/);
    });
    it("a lockout that names no status: the last attempt uses the right password and any 4xx refusal passes (security-checks-3)", () => {
        const { spec } = rateLimitSpec({ apis: signInApis, requirements: [{ id: "4.2", text: "After 5 failed login attempts the account is locked for 15 minutes." }], gate: true });
        const steps = spec!.steps as Array<Step & { path?: string; body?: Record<string, string> }>;
        expect(steps.filter((s) => s.action === "request" && s.path === "/api/login").at(-1)!.body!.password).toBe(steps[0]!.body!.password);
        expect(steps.at(-1)).toEqual(expect.objectContaining({ action: "assertResponse", check: "statusClass", expected: 4, source: "4.2" }));
    });
    it("in the Security agent's run, only a sign-in the application itself called is tried, never one the document merely lists", () => {
        expect(rateLimitSpec({ apis: signInApis, requirements: [R_214], gate: true, calledOnly: true })).toEqual({ skipped: expect.stringMatching(/not seen calling a sign-in endpoint/) });
        const named = signInApis.map((a) => (a.path === "/api/login" ? { ...a, source: "documentation" as const, usedIn: ["/docs/api"] } : a));
        expect(rateLimitSpec({ apis: named, requirements: [R_214], gate: true, calledOnly: true }).spec).toBeUndefined();
        const called = signInApis.map((a) => (a.path === "/api/login" ? { ...a, source: "openapi" as const, usedIn: ["/login"] } : a));
        const { spec } = rateLimitSpec({ apis: called, requirements: [R_214], gate: true, calledOnly: true });
        expect((spec!.steps as Array<Step & { path?: string }>).filter((s) => s.action === "request" && s.path === "/api/login")).toHaveLength(7);
        // The gate still holds there.
        expect(rateLimitSpec({ apis: called, requirements: [R_214], gate: false, calledOnly: true }).spec).toBeUndefined();
    });
    it("sends sign-in attempts only to the application's own paths: a documented path written //host is never used", () => {
        const offHost = signInApis.map((a) => (a.path === "/api/login" ? { ...a, path: "//other-host.example/login" } : a.path === "/api/register" ? { ...a, path: "//other-host.example/register" } : a));
        const r = rateLimitSpec({ apis: offHost, requirements: [R_214], gate: true });
        expect(r.spec).toBeUndefined();
        expect(JSON.stringify(r)).not.toContain("other-host");
    });
});

const signIn: Step[] = [
    { action: "navigate", url: "/login" },
    // A sign-in field the free-text rule would not recognise: the {{credentials}} value alone keeps it unmarked.
    { action: "fill", locator: { by: "label", value: "Username" }, value: "{{credentials.username}}" },
    { action: "fill", locator: { by: "label", value: "Password" }, value: "{{credentials.password}}" },
    { action: "click", locator: { by: "role", role: "button", value: "Sign in" } },
] as Step[];
const workflow: Step[] = [
    ...signIn,
    { action: "navigate", url: "/notes/new" },
    { action: "fill", locator: { by: "label", value: "Title" }, value: "Groceries" },
    { action: "fill", locator: { by: "label", value: "Contact email" }, value: "x@example.test" },
    { action: "fill", locator: { by: "label", value: "Text" }, value: "Milk" },
    { action: "click", locator: { by: "role", role: "button", value: "Save note" } },
    { action: "wait", ms: 0, until: "url", value: "/notes/n" },
    { action: "assert", check: "visible", locator: { by: "text", value: "Groceries" } },
] as Step[];
const created = call({ id: "n5", title: "Groceries" }, { step: 8, method: "POST", path: "/api/notes", status: 201 });

describe("stored injection: the written workflow with a marker", () => {
    it("marks the free-text fields filled before the first successful write, keeps the write and its waits, then looks for the element", () => {
        const spec = storedInjectionSpec({ title: "New note", steps: workflow, calls: [call({ ok: 1 }, { step: 3, method: "POST", path: "/login", status: 401 }), created], requirements: [R_315], dataChanges: true })!;
        const fills = spec.steps.filter((s): s is Extract<Step, { action: "fill" }> => s.action === "fill").map((s) => s.value);
        expect(fills).toEqual(["{{credentials.username}}", "{{credentials.password}}", 'C4T <i data-c4t-probe="1" onmouseover="void 0">probe</i> {{unique}}', "x@example.test", 'C4T <i data-c4t-probe="2" onmouseover="void 0">probe</i> {{unique}}']);
        expect(spec.steps.slice(0, 10)).toEqual(expect.arrayContaining([workflow[8], workflow[9]]));
        // The writer's own check of the old value is gone; the last check is the marker's, sourced from 3.15.
        expect(spec.steps.some((s) => s.action === "assert" && s.check === "visible")).toBe(false);
        expect(spec.steps.at(-1)).toEqual(expect.objectContaining({ action: "assert", check: "count", locator: { by: "css", value: "[data-c4t-probe][onmouseover]" }, expected: 0, source: "3.15" }));
    });
    // r4-flaky-3: the copy runs in the same run as its workflow, and a run gives both one tag: with the same values one sign-up met
    // "already registered" (measured: the copy failed 28 of 30 runs before its marker was typed, and twice the workflow itself failed).
    it("types values of its own: the workflow's tagged values get one more letter, and still carry the tag a run replaces", () => {
        const signUp = [
            { action: "navigate", url: "/register" },
            { action: "fill", locator: { by: "label", value: "Name" }, value: "Lucas Patel qar7eh" },
            { action: "fill", locator: { by: "label", value: "Email" }, value: "lucas.patel.qar7eh.4@example.com" },
            { action: "click", locator: { by: "role", role: "button", value: "Create account" } },
        ] as Step[];
        const made = call({ id: "u3" }, { step: 3, method: "POST", path: "/register", status: 201 });
        const spec = storedInjectionSpec({ title: "Sign up", steps: signUp, calls: [made], dataChanges: true, runTag: "qar7eh" })!;
        const email = spec.steps.find((s): s is Extract<Step, { action: "fill" }> => s.action === "fill" && s.locator.value === "Email")!.value;
        expect(email).not.toBe("lucas.patel.qar7eh.4@example.com");
        expect(email).toContain("qar7eh");
    });
    it("nothing without data changes, without a successful write, or without a free-text field before it", () => {
        expect(storedInjectionSpec({ title: "t", steps: workflow, calls: [created], dataChanges: false })).toBeUndefined();
        expect(storedInjectionSpec({ title: "t", steps: workflow, calls: [{ ...created, status: 400 }], dataChanges: true })).toBeUndefined();
        expect(storedInjectionSpec({ title: "t", steps: workflow, calls: [{ ...created, readBack: true }], dataChanges: true })).toBeUndefined();
        expect(storedInjectionSpec({ title: "t", steps: workflow, calls: [{ ...created, step: 3 }], dataChanges: true })).toBeUndefined();
    });
});

describe("hand-over: a draft designation a person confirms", () => {
    const rows = [
        { list: "/api/notes", detail: "/api/notes/{id}", items: { anonymous: [], ana: [{ id: "n1" }, { id: "n3" }], ben: [{ id: "n2" }, { id: "n3" }] } },
    ];
    let dir: string;
    let platform: Platform;
    let server: Awaited<ReturnType<typeof buildServer>>;
    let projectId: string;
    beforeAll(async () => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), "aitp-c11-"));
        platform = bootstrap(loadConfig({ DATA_DIR: dir, LLM_PROVIDER: "anthropic", WORKER_EMBEDDED: "false", SECURITY_ALLOW_PRIVATE_TARGETS: "true" }));
        server = await buildServer(platform);
        projectId = platform.repo.createProject({ name: "C11 hand-over" }).id as string;
        new IdentityStore(platform.db, new SecretBox(platform.config.dataDir, platform.config.SECRET_KEY)).set(projectId, [
            { name: "ana", username: "ana@example.test", password: "never-typed-1" },
            { name: "ben", username: "ben@example.test", password: "never-typed-2" },
        ]);
    }, 60_000);
    afterAll(async () => {
        await server?.close();
        platform?.db.close?.();
        fs.rmSync(dir, { recursive: true, force: true });
    });
    const api = async (method: "GET" | "POST" | "PUT", url: string, body?: unknown) => {
        const r = await server.inject({ method, url, ...(body !== undefined ? { payload: body as object } : {}) });
        return { status: r.statusCode, json: r.json() };
    };

    it("drafts A's and B's records from the list evidence, and nothing from lists that tell no owner apart", () => {
        expect(designationFromListEvidence(rows)).toEqual({
            accountA: "ana",
            accountB: "ben",
            resources: [
                { path: "/api/notes/n2", kind: "item", owner: "B", label: "In ben's list of /api/notes, not in ana's" },
                { path: "/api/notes/n1", kind: "item", owner: "A", label: "In ana's list of /api/notes, not in ben's" },
            ],
        });
        expect(designationFromListEvidence([{ ...rows[0]!, items: { ana: [{ id: "n3" }], ben: [{ id: "n3" }] } }])).toBeUndefined();
        expect(designationFromListEvidence([{ ...rows[0]!, items: { ana: [{ id: "n1" }] } }])).toBeUndefined();
    });

    it("the draft is shown with the run and findings it came from, never used, and settled when a person saves", async () => {
        const app = await api("POST", `/api/v1/security/projects/${projectId}/applications`, { name: "Notes (staging)", targetUrl: "http://127.0.0.1:9781/", environment: "staging", maxRequestsPerSecond: 5 });
        expect(app.status, JSON.stringify(app.json)).toBe(201);
        const appId = app.json.application.id as string;
        // No application at another origin: nothing is kept.
        expect(writeDesignationDraft(platform.db, { projectId, origin: "http://127.0.0.1:9999", rows, source: { runId: "r1", findings: [] } })).toBeUndefined();
        const kept = writeDesignationDraft(platform.db, { projectId, origin: "http://127.0.0.1:9781/notes", rows, source: { runId: "run-7", findings: ["API-012"] } });
        expect(kept).toEqual({ applicationId: appId, applicationName: "Notes (staging)" });
        // Never applied: the assessment reads only a saved designation (assessment/runner.ts readDesignation).
        expect(readDesignation(platform.db, appId)).toBeUndefined();
        const got = await api("GET", `/api/v1/security/applications/${appId}/cross-account`);
        expect(got.json.designation).toBeNull();
        expect(got.json.draft).toEqual(expect.objectContaining({ designation: designationFromListEvidence(rows), source: { runId: "run-7", findings: ["API-012"] } }));
        // The person reviews it and saves it (here unchanged): it becomes the designation, and the draft is gone.
        const saved = await api("PUT", `/api/v1/security/applications/${appId}/cross-account`, got.json.draft.designation);
        expect(saved.status, JSON.stringify(saved.json)).toBe(200);
        expect(readDesignation(platform.db, appId)).toEqual(got.json.draft.designation);
        expect(readDesignationDraft(platform.db, appId)).toBeUndefined();
        expect((await api("GET", `/api/v1/security/applications/${appId}/cross-account`)).json.draft).toBeNull();
    });
});
