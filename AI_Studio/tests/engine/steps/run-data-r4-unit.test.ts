/**
 * Round 4 (r4-data): test data stays the test's own across runs. Every path that types data a second time gets values of its own:
 *   - the browser and screen-size checks (variants), each variant its own run tag (r4-data-1);
 *   - verification and "Check the fix" attempts, each attempt its own run tag (r4-data-2);
 *   - the rows of a data-driven test, each row its own {{unique}} (r4-data-3);
 *   - API bodies: a documented example of a field the API says must be unique, and a body seen in the browser, carry {{unique}}
 *     (r4-data-4, r4-data-6);
 *   - phone tests from an exploration: the email and username it typed carry {{unique}} (r4-data-5).
 * No browser, no AI: executors and requests are doubles that record what they were given.
 */
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import ts from "typescript";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../../../src/config.js";
import type { EngineContext } from "../../../src/engine/context.js";
import type { ScriptExecutor } from "../../../src/engine/frameworks/index.js";
import { renderScript } from "../../../src/engine/generators/index.js";
import { parseOpenApi } from "../../../src/engine/api/openapi.js";
import { generateApiSpecs } from "../../../src/engine/api/test-specs.js";
import { stepsOf } from "../../../src/engine/mobile/explore/candidates.js";
import { FAKE_VALUES } from "../../../src/engine/mobile/explore/fake-data.js";
import { TestSpecSchema } from "../../../src/engine/spec/schema.js";
import type { ApiEndpointModel } from "../../../src/engine/understanding/app-model.js";
import type { ScriptRun } from "../../../src/engine/validation/runner.js";
import { runVariantChecks } from "../../../src/engine/validation/variants.js";
import { bootstrap, type Platform } from "../../../src/platform/bootstrap.js";
import { CandidateFindingStore } from "../../../src/platform/findings/candidate-finding-store.js";
import { harvestExecutionFindings, verifyDepsOf, verifyFindings, type VerifyDeps } from "../../../src/platform/findings/verify-service.js";
import { DEFAULT_JOB_OPTIONS } from "../../../src/platform/repo.js";

const BASE = "http://127.0.0.1:5998";
/** The tag the writer stored with the test, and the one the main run typed. */
const STORED = "qa7k2q";
const MAIN = "qam41n";
/** A sign-up whose email carries the stored tag (what the writer's testValue tool gives). */
const signUp = (testId = "WEB-001") =>
    TestSpecSchema.parse({
        testId,
        title: "Register a new account",
        kind: "web",
        category: "Registration",
        source: { origin: "browser-agent" },
        testData: { runTag: STORED },
        steps: [
            { action: "navigate", url: "/register" },
            { action: "fill", locator: { by: "label", value: "Email" }, value: `ada.lovelace.${STORED}.1@example.com` },
            { action: "click", locator: { by: "role", role: "button", value: "Create account" } },
            { action: "assert", check: "visible", locator: { by: "text", value: "Products" } },
        ],
    });
/** The run tags a script types (the email in its fill step). */
const typedTags = (content: string) => [...new Set([...content.matchAll(/ada\.lovelace\.(qa[0-9a-z]{4})\.1@example\.com/g)].map((m) => m[1]!))];

describe("r4-data-1: each browser or screen-size variant types a run tag of its own", () => {
    const config = loadConfig({});
    const ctx: EngineContext = { config, llm: undefined as never, emit: () => undefined };

    it("never the stored tag, never the main run's, and never the same tag on two variants", async () => {
        const typed: Array<{ variant: string; tags: string[] }> = [];
        const executor: ScriptExecutor = {
            name: "fake",
            async execute(_adapter, batch, _env, opts) {
                const runs: ScriptRun[] = [];
                for (const s of batch.scripts)
                    for (const p of opts.projects ?? []) {
                        typed.push({ variant: p.name, tags: typedTags(s.content) });
                        runs.push({ testId: s.testId, status: "passed", durationMs: 1, failedStepIndex: -1, steps: [], artifacts: [], responses: [], variant: p.name } as ScriptRun);
                    }
                return runs;
            },
        };
        const spec = signUp();
        const sink = { counters: async () => undefined, recordVariant: async () => undefined } as never;
        await runVariantChecks(ctx, { scratchDir: config.scratchDir, env: { baseUrl: BASE, headless: true }, render: { baseUrl: BASE, runTag: MAIN }, workers: 2, executor, sink, detect: () => ({ chromium: true, firefox: true, webkit: true }) }, [{ handle: { id: spec.testId } as never, spec, validationStatus: "VALIDATED" }], ["firefox", "webkit"]);
        expect(typed.map((t) => t.variant).sort()).toEqual(["firefox", "webkit"]);
        const tags = typed.flatMap((t) => t.tags);
        expect(tags).toHaveLength(2);
        expect(tags).not.toContain(STORED);
        expect(tags).not.toContain(MAIN);
        expect(new Set(tags).size).toBe(2);
    });
});

describe("r4-data-2: each verification attempt types a run tag of its own", () => {
    let platform: Platform;
    let dir = "";
    beforeAll(() => {
        for (const k of ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GOOGLE_GENERATIVE_AI_API_KEY", "LLM_API_KEY"]) process.env[k] = "";
        dir = fs.mkdtempSync(path.join(os.tmpdir(), "aitp-r4-data-"));
        platform = bootstrap(loadConfig({ DATA_DIR: dir, API_KEY: "r4-data-key", SECRET_KEY: "r4-data-secret-0123456789abcdefghij", SCHEDULER_ENABLED: "false", WORKER_EMBEDDED: "false" }));
    });
    afterAll(() => {
        platform?.db.close();
        fs.rmSync(dir, { recursive: true, force: true });
    });

    const failed: ScriptRun = {
        testId: "WEB-001",
        status: "failed",
        durationMs: 1,
        failedStepIndex: 3,
        steps: [
            { index: 0, title: "1. open", status: "passed" },
            { index: 1, title: "2. fill", status: "passed" },
            { index: 2, title: "3. click", status: "passed" },
            { index: 3, title: "4. check", status: "failed", error: "Error: expect(locator).toBeVisible() failed" },
        ],
        artifacts: [],
        responses: [],
    };

    it("the writer's stored tag is never typed again, and no two attempts type the same one", async () => {
        const projectId = String(platform.repo.createProject({ name: "r4-data verify" }).id);
        const appId = platform.repo.createApplication(projectId, BASE, { ...DEFAULT_JOB_OPTIONS, allowMutatingApiTests: true }, undefined);
        const suiteId = platform.repo.getOrCreateSuite(projectId, "Registration", "registration");
        const testId = platform.repo.insertTest({ projectId, suiteId, jobId: null, spec: signUp(), framework: "playwright", validationStatus: "VALIDATED" });
        const job = await platform.repo.createJob(projectId, appId, { ...DEFAULT_JOB_OPTIONS, mode: "validate", testIds: [testId] });
        const t = platform.repo.getTest(testId)!;
        const [finding] = await harvestExecutionFindings(new CandidateFindingStore(platform.sql), { projectId, jobId: job.id, failed: [{ test: { id: t.id, title: t.title, spec: t.spec, meta: t.generationMeta, testKey: t.testKey, framework: t.framework }, run: failed }] });
        const perAttempt: string[][] = [];
        const execute: VerifyDeps["execute"] = async (_a, batch, _e, opts) => {
            const n = opts.attempts ?? 1;
            for (let i = 0; i < n; i++) perAttempt.push(batch.scripts.flatMap((s) => typedTags(s.content)));
            return Array.from({ length: n }, () => failed);
        };
        await verifyFindings({ ...verifyDepsOf(platform, job, { execute }), findings: [finding!], attempts: 3 });
        expect(perAttempt).toHaveLength(3);
        const tags = perAttempt.flat();
        expect(tags).toHaveLength(3);
        expect(tags).not.toContain(STORED);
        expect(new Set(tags).size).toBe(3);
    });
});

/** Runs a rendered Playwright API script with doubles for the test runner and the request, and returns the bodies each test sent. */
async function bodiesSent(content: string): Promise<unknown[][]> {
    // Vitest sets BASE_URL to "/" for Vite; the rendered script reads it (r4-export-3), so name the API address as a platform run does.
    vi.stubEnv("API_BASE_URL", BASE);
    const js = ts.transpileModule(content, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
    const tests: Array<() => Promise<void>> = [];
    const sent: unknown[][] = [];
    let current: unknown[] = [];
    const request = {
        fetch: async (_url: string, o: { data?: unknown }) => {
            current.push(o.data);
            return { status: () => 201, text: async () => "{}", headers: () => ({}), headersArray: () => [] };
        },
    };
    const anything: unknown = new Proxy(() => anything, { get: () => anything, apply: () => anything });
    const test = Object.assign((_title: string, _details: unknown, fn: (f: unknown) => Promise<void>) => void tests.push(() => fn({ request })), {
        afterEach: () => undefined,
        beforeEach: () => undefined,
        step: async (_t: string, fn: () => Promise<unknown>) => fn(),
        info: () => anything,
    });
    const real = createRequire(import.meta.url);
    const req = (m: string) => (m === "@playwright/test" ? { test, expect: anything } : real(m));
    new Function("require", "module", "exports", js)(req, { exports: {} }, {});
    for (const run of tests) {
        current = [];
        await run();
        sent.push(current);
    }
    return sent;
}

describe("r4-data-3: each row of a data-driven test types a {{unique}} of its own", () => {
    const rows = { roles: { columns: ["role"], rows: [{ role: "admin" }, { role: "viewer" }, { role: "editor" }] } };
    const spec = TestSpecSchema.parse({
        testId: "API-001",
        title: "Create a user for each role",
        kind: "api",
        testData: { dataSet: "roles", contact: "qa+{{unique}}@example.com" },
        steps: [
            { action: "request", method: "POST", path: "/api/users", auth: "none", body: { email: "qa+{{unique}}@example.com", contact: "{{contact}}", role: "{{role}}" } },
            { action: "assertResponse", check: "statusClass", expected: "2xx" },
        ],
    });

    it("three rows send three different emails, in the step and in the test's own values", async () => {
        const sent = (await bodiesSent(renderScript(spec, "playwright-api", { baseUrl: BASE, dataSets: rows }).content)) as Array<Array<{ email: string; contact: string; role: string }>>;
        expect(sent.map((b) => b[0]!.role)).toEqual(["admin", "viewer", "editor"]);
        expect(new Set(sent.map((b) => b[0]!.email)).size).toBe(3);
        expect(new Set(sent.map((b) => b[0]!.contact)).size).toBe(3);
        for (const b of sent) expect(b[0]!.email).toMatch(/^qa\+\d+@example\.com$/);
    });

    it("an ordinary test (no data set) still sends one {{unique}} for the whole test", async () => {
        const plain = TestSpecSchema.parse({ ...spec, testData: { contact: "qa+{{unique}}@example.com" }, steps: [{ ...spec.steps[0]!, body: { email: "qa+{{unique}}@example.com", contact: "{{contact}}" } }] });
        const [b] = (await bodiesSent(renderScript(plain, "playwright-api", { baseUrl: BASE }).content)) as Array<Array<{ email: string; contact: string }>>;
        expect(b![0]!.contact).toBe(b![0]!.email);
    });
});

describe("r4-data-4: a documented example of a field the API says must be unique is sent with {{unique}}", () => {
    const doc = {
        openapi: "3.0.0",
        servers: [{ url: BASE }],
        paths: {
            "/api/products": {
                post: {
                    requestBody: { required: true, content: { "application/json": { schema: { type: "object", required: ["sku", "name"], properties: { sku: { type: "string" }, name: { type: "string" }, price: { type: "number" } } }, example: { sku: "W-100", name: "Widget", price: 9.5 } } } },
                    responses: { 201: { description: "Created" }, 409: { description: "A product with this SKU already exists" } },
                },
            },
            "/api/users": {
                post: {
                    requestBody: { content: { "application/json": { schema: { type: "object", properties: { email: { type: "string", format: "email", example: "jane@example.com" }, name: { type: "string", example: "Jane" } } } } } },
                    responses: { 201: { description: "Created" }, 409: { description: "Email already taken" } },
                },
            },
            "/api/cart/discount": {
                post: {
                    requestBody: { content: { "application/json": { schema: { type: "object", properties: { code: { type: "string" } } }, example: { code: "SAVE10" } } } },
                    responses: { 200: { description: "Applied" }, 409: { description: "Code already applied" } },
                },
            },
        },
    };
    const specs = generateApiSpecs(parseOpenApi(doc as never, `${BASE}/openapi.json`).operations, { allowMutating: true, maxPerEndpoint: 50 }).specs;
    const bodies = (title: string) => specs.find((s) => s.title === title)!.steps.filter((s) => s.action === "request").map((s) => (s as { body?: Record<string, unknown> }).body);

    it("the happy path and the duplicate check send a new SKU and email each run; the duplicate check sends the same one twice", () => {
        expect(bodies("POST /api/products: succeeds with a valid request")).toEqual([{ sku: "W-100-{{unique}}", name: "Widget", price: 9.5 }]);
        expect(bodies("POST /api/products: rejects the same request twice (a duplicate)")).toEqual([{ sku: "W-100-{{unique}}", name: "Widget", price: 9.5 }, { sku: "W-100-{{unique}}", name: "Widget", price: 9.5 }]);
        expect(bodies("POST /api/users: succeeds with a valid request")).toEqual([{ email: "jane+{{unique}}@example.com", name: "Jane" }]);
    });

    it("a validation check of another field does not meet the SKU an earlier test created", () => {
        expect(bodies('POST /api/products: rejects a body missing required field "name"')).toEqual([{ sku: "W-100-{{unique}}", price: 9.5 }]);
    });

    it("a value the 409 does not call taken (a code that is 'already applied') stays the documented one", () => {
        expect(bodies("POST /api/cart/discount: succeeds with a valid request")).toEqual([{ code: "SAVE10" }]);
    });
});

describe("r4-data-6: a body seen in the browser is sent with {{unique}} in place of the exploration's own unique values", () => {
    it("the time value the exploration typed becomes {{unique}}; other values stay", () => {
        const ep: ApiEndpointModel = { method: "POST", path: "/api/notes", source: "network", statuses: [201], sampleRequestBody: { title: "Note 1765432100123", email: "qa+17654321001230@example.com", tag: "work" } } as ApiEndpointModel;
        const happy = generateApiSpecs([ep], { allowMutating: true, maxPerEndpoint: 50 }).specs.find((s) => s.tags.includes("happy-path"))!;
        expect(happy.steps.find((s) => s.action === "request")).toMatchObject({ body: { title: "Note {{unique}}", email: "qa+{{unique}}@example.com", tag: "work" } });
    });
});

describe("r4-data-5: a phone test from an exploration types a new email and username each run", () => {
    const typed = (text: string, field: string) => stepsOf([{ kind: "type", screen: "s1", label: field, loc: { by: "testId", value: field }, text }]).steps[0];

    it("the explorer's test email and username carry {{unique}}; other harmless values stay as typed", () => {
        expect(typed(FAKE_VALUES.email, "email")).toMatchObject({ action: "fill", value: "test+{{unique}}@example.com" });
        expect(typed(FAKE_VALUES.username, "username")).toMatchObject({ action: "fill", value: "testuser{{unique}}" });
        expect(typed(FAKE_VALUES.name, "name")).toMatchObject({ action: "fill", value: "Test User" });
        expect(typed("{{credentials.username}}", "login")).toMatchObject({ action: "fill", value: "{{credentials.username}}" });
    });
});
