/**
 * bench-seeded-9: the creation job validates a sign-up test the writer wrote with run tag qa7k2q, the tag the writer already used to
 * register while it wrote the test. The job's runs must type a tag of their own (as every later run does, validate-only.ts), and each
 * repeat of a passing test its own again, or the app answers "already exists" and a working test is reported. No browser, no real model:
 * the writer and the machine that runs the scripts are stand-ins.
 */
import { describe, expect, it, vi } from "vitest";

const WRITER_TAG = "qa7k2q";
vi.mock("../../../src/engine/discovery/browser.js", async (importOriginal) => ({
    ...(await importOriginal<typeof import("../../../src/engine/discovery/browser.js")>()),
    launchChromium: async () => ({ close: async () => undefined }),
}));
vi.mock("../../../src/engine/web/author.js", async (importOriginal) => ({
    ...(await importOriginal<typeof import("../../../src/engine/web/author.js")>()),
    authorWebSpec: async () => ({
        status: "complete",
        explanation: "done",
        testData: { runTag: WRITER_TAG },
        steps: [
            { action: "navigate", url: "/register", description: "open" },
            { action: "fill", locator: { by: "label", value: "Email" }, value: `${WRITER_TAG}.new@example.test`, description: "email" },
            { action: "click", locator: { by: "role", role: "button", value: "Create account" }, description: "create" },
            { action: "assert", check: "visible", locator: { by: "text", value: "Products" }, description: "catalogue" },
        ],
    }),
}));

import { loadConfig } from "../../../src/config.js";
import type { EngineContext } from "../../../src/engine/context.js";
import type { LlmClient } from "../../../src/engine/llm/provider.js";
import { runGeneration, type GenerationRequest, type GenerationSink } from "../../../src/engine/orchestrator.js";
import type { StoredPlan } from "../../../src/engine/planning/preview.js";
import { ScenarioSchema } from "../../../src/engine/spec/schema.js";

const O = "http://shop.test";

describe("the creation job's validation of a sign-up test", () => {
    it("never types the writer's run tag, and each repeat types a new one", async () => {
        const scenarios = [ScenarioSchema.parse({ scenarioId: "S-001", title: "Register a new account", description: "x", category: "Account", expectedResults: ["The catalogue is shown"] })];
        const plan: StoredPlan = {
            version: 1, createdAt: new Date().toISOString(), scenarios, analysed: true, specBaseTrusted: false, accessReach: [], apiAccess: [], warnings: [],
            model: { url: O, origin: O, siteType: "shop", purpose: "", features: [], pages: [], navigation: [], apis: [], authentication: { required: false, mechanisms: [], loggedIn: false }, journeys: [], externalDependencies: [], documentedTestCases: [], stats: { pagesVisited: 0, pagesSkipped: 0, apisFound: 0, durationMs: 1 } } as never,
        };
        let keys = 0;
        const sink = new Proxy({} as GenerationSink, {
            get: (_t, k) => {
                if (k === "then" || k === "loadMemory" || k === "saveMemory" || k === "restoreTest" || k === "rememberPhone") return undefined;
                if (k === "agentAction") return () => undefined;
                return async (...args: unknown[]) => {
                    if (k === "nextTestKey") return `${String(args[0])}-${String(++keys).padStart(3, "0")}`;
                    if (k === "createTest") return { id: `t${keys}`, testId: (args[0] as { spec: { testId: string } }).spec.testId };
                    if (k === "startAgentRun") return "run-1";
                    if (k === "loadBaselines") return [];
                    return undefined;
                };
            },
        });
        // Every script the machine is given, by test; each one "passes".
        const ran: Array<{ testId: string; content: string }> = [];
        const executor = {
            name: "stub",
            execute: async (_f: string, b: { scripts: Array<{ testId: string; content: string }> }) => {
                ran.push(...b.scripts);
                return b.scripts.map((x) => ({ testId: x.testId, status: "passed", durationMs: 1, failedStepIndex: -1, steps: [], artifacts: [], responses: [] }));
            },
        };
        const llm = { modelName: "scripted", model: {} as never, usage: { inputTokens: 0, outputTokens: 0 }, text: async () => "", object: async () => ({}) } as unknown as LlmClient;
        const req = {
            url: O, maxPages: 5, maxDepth: 1, maxScenarios: 5, targets: ["web"], allowMutatingApiTests: true, plan, useMemory: false, runTestCases: true,
            healthChecks: false, securityChecks: false, accessibility: false, accessChecks: false, inputChecks: false, contractChecks: false,
        } as unknown as GenerationRequest;
        await runGeneration({ config: loadConfig({}), llm, emit: () => undefined, executor } as unknown as EngineContext, req, sink);

        const signUp = ran.filter((s) => /\.new@example\.test/.test(s.content));
        // The first run and the level's repeats of the passing test.
        expect(signUp.length).toBeGreaterThan(1);
        for (const s of signUp) expect(s.content).not.toContain(WRITER_TAG);
        // The tag a script types is its RUN_TAG: the run sets no AITP_RUN_TAG, so each render's own (audit r4-export-2: read at run time).
        const tags = signUp.map((s) => /AITP_RUN_TAG \|\| "(qa[0-9a-z]{4})"/.exec(s.content)?.[1]);
        expect(tags.every(Boolean)).toBe(true);
        expect(new Set(tags).size).toBe(signUp.length);
    });
});

describe("a validation re-run of a test that makes records (a retry, a repair's run, the confirming run)", () => {
    it("types a run tag of its own, not the first run's: the first run already registered with it", async () => {
        const { validateBatch } = await import("../../../src/engine/validation/validator.js");
        const { TestSpecSchema } = await import("../../../src/engine/spec/schema.js");
        const spec = TestSpecSchema.parse({
            testId: "WEB-001",
            title: "Register a new account",
            kind: "web",
            testData: { runTag: WRITER_TAG },
            steps: [
                { action: "navigate", url: "/register" },
                { action: "fill", locator: { by: "label", value: "Email" }, value: `${WRITER_TAG}.new@example.test` },
                { action: "assert", check: "visible", locator: { by: "text", value: "Products" } },
            ],
        });
        // The first run registers and then fails at its last check; the re-run must not meet "already exists".
        const ran: string[] = [];
        const executor = {
            name: "stub",
            execute: async (_f: string, b: { scripts: Array<{ testId: string; content: string }> }) =>
                b.scripts.map((x) => {
                    ran.push(x.content);
                    const failed = ran.length === 1;
                    return { testId: x.testId, status: failed ? "failed" : "passed", durationMs: 1, failedStepIndex: failed ? 2 : -1, steps: [], artifacts: [], responses: [], ...(failed ? { error: "heading renamed" } : {}) };
                }),
        };
        const ctx = { config: loadConfig({}), llm: undefined as never, emit: () => undefined } as unknown as EngineContext;
        const deps = { scratchDir: loadConfig({}).scratchDir, env: { baseUrl: O, headless: true }, render: { baseUrl: O, runTag: "qa1111" }, model: { pages: [], apis: [] } as never, maxRepairAttempts: 0, workers: 1, retryFailures: 1, executor: executor as never };
        await validateBatch(ctx, deps, [{ spec, framework: "playwright" }], { async onAttempt() {}, async onFinal() {} });
        const tags = ran.map((c) => /(qa[0-9a-z]{4})\.new@example\.test/.exec(c)?.[1]);
        expect(tags).toHaveLength(2);
        expect(tags[0]).toBe("qa1111");
        expect(tags[1]).toMatch(/^qa[0-9a-z]{4}$/);
        expect(tags[1]).not.toBe("qa1111");
    });
});

describe("a check of an address, a class or an ARIA template that holds the run tag (review engine-a 1)", () => {
    it("expects the tag the script runs with, on the platform and in a download", async () => {
        const { renderScript } = await import("../../../src/engine/generators/index.js");
        const { TestSpecSchema } = await import("../../../src/engine/spec/schema.js");
        const spec = TestSpecSchema.parse({
            testId: "WEB-002",
            title: "Add a note",
            kind: "web",
            testData: { runTag: "qa7k2z" },
            steps: [
                { action: "navigate", url: "/notes/new" },
                { action: "fill", locator: { by: "label", value: "Title" }, value: "Note qa7k2z" },
                { action: "assert", check: "urlPattern", expected: "/notes/note-qa7k2z*" },
                { action: "assert", check: "class", locator: { by: "testId", value: "item" }, expected: "item-qa7k2z" },
                { action: "assert", check: "ariaSnapshot", locator: { by: "role", role: "list" }, expected: "- listitem: Note qa7k2z" },
            ],
        });
        // The argument of a check's call, worked out with the tag the script runs with.
        const argOf = (content: string, call: string, tag: string): unknown => {
            const arg = new RegExp(`\\.${call}\\((.+)\\);$`, "m").exec(content)?.[1];
            return new Function("RUN_TAG", `return ${arg};`)(tag);
        };
        for (const [ctx, tag] of [[{ baseUrl: O, runTag: "qa1111" }, "qa1111"], [{ baseUrl: O }, "qa9xyz"]] as const) {
            const { content } = renderScript(spec, "playwright", ctx);
            expect((argOf(content, "toHaveURL", tag) as RegExp).test(`${O}/notes/note-${tag}-1`)).toBe(true);
            expect((argOf(content, "toHaveClass", tag) as RegExp).test(`row item-${tag}`)).toBe(true);
            expect(argOf(content, "toMatchAriaSnapshot", tag)).toBe(`- listitem: Note ${tag}`);
        }
    });
});
