/**
 * Round 10, generation lane, without a browser or a real model:
 *   - rebuilding a plain-English test from a new description keeps what a person set on it: its priority and its tags (a
 *     "changes-data" tag is what keeps a form-submitting web test off a read-only production);
 *   - a plain-English web test is run and repaired with what it was built with: the project's "include tests that change data" (the
 *     repair may place an order, as the writer could) and the account's one-time code secret;
 *   - a generated value for a month field keeps its month limits (min="2027-03"), and one for a date and time field its time limits;
 *   - testing the tests never replays a test that changes data (a POST request step, a "changes-data" tag), neither the test itself
 *     nor the stronger version the strength check wrote for it; and going offline counts as a fault only when the page then needed
 *     the network (a check of what the page worked out itself is not "missed").
 * The test writer and the validator are stand-ins (vi.mock); scripts run on a fake executor.
 */
import { describe, expect, it, vi } from "vitest";

const seen = vi.hoisted(() => ({ writer: [] as Array<Record<string, unknown>>, validate: [] as Array<Record<string, unknown>>, extra: [] as unknown[] }));
vi.mock("../../../src/engine/discovery/browser.js", async (importOriginal) => ({
    ...(await importOriginal<typeof import("../../../src/engine/discovery/browser.js")>()),
    launchChromium: async () => ({ close: async () => undefined }),
}));
vi.mock("../../../src/engine/web/author.js", async (importOriginal) => ({
    ...(await importOriginal<typeof import("../../../src/engine/web/author.js")>()),
    authorWebSpec: async (input: { resume?: { prefix: unknown[] } } & Record<string, unknown>) => {
        seen.writer.push(input);
        const prefix = input.resume?.prefix ?? [{ action: "navigate", url: "/cart", description: "" }];
        return { status: "complete", explanation: "stand-in writer", testData: {}, steps: [...prefix, ...seen.extra, { action: "assert", check: "text", locator: { by: "css", value: "#total" }, expected: "Total: $25.00", description: "" }] };
    },
}));
vi.mock("../../../src/engine/validation/validator.js", async (importOriginal) => ({
    ...(await importOriginal<typeof import("../../../src/engine/validation/validator.js")>()),
    validateBatch: async (_ctx: unknown, deps: Record<string, unknown>) => {
        seen.validate.push(deps);
        return [];
    },
}));

import { loadConfig } from "../../../src/config.js";
import { runPlainAuthoring, type PlainRequest } from "../../../src/engine/authoring/plain.js";
import type { EngineContext } from "../../../src/engine/context.js";
import type { ScriptExecutor } from "../../../src/engine/frameworks/index.js";
import type { LlmClient } from "../../../src/engine/llm/provider.js";
import { faultEligibility, faultScript, faultsFor } from "../../../src/engine/mutation/faults.js";
import { checkStrength } from "../../../src/engine/mutation/strength.js";
import type { GenerationSink } from "../../../src/engine/orchestrator.js";
import { createTestData } from "../../../src/engine/testdata/generate.js";
import { ScenarioSchema, TestSpecSchema, type TestSpec } from "../../../src/engine/spec/schema.js";
import type { AppModel } from "../../../src/engine/understanding/app-model.js";
import type { ScriptRun } from "../../../src/engine/validation/runner.js";

const O = "http://shop.test";
const apiPlan = { operation: "GET /api/orders", explanation: "lists the orders", pathValues: [], query: [], body: null, expect: { fields: [], bodyContains: [] } };
const llm = { modelName: "scripted", model: {} as never, usage: { inputTokens: 0, outputTokens: 0 }, text: async () => "", object: async () => apiPlan } as unknown as LlmClient;
const ctx = () => ({ config: loadConfig({}), llm, emit: () => undefined }) as unknown as EngineContext;

/** A sink that accepts everything, answers the few calls whose answer is used, and keeps the specs it was given. */
function sink(specs: TestSpec[]): GenerationSink {
    let keys = 0;
    return new Proxy({} as GenerationSink, {
        get: (_t, k) => {
            if (k === "then" || k === "loadMemory" || k === "saveMemory" || k === "restoreTest" || k === "rememberPhone") return undefined;
            if (k === "agentAction") return () => undefined;
            return async (...args: unknown[]) => {
                if (k === "updateTest" || k === "createTest") {
                    const spec = (k === "updateTest" ? args[1] : args[0]) as { spec?: TestSpec };
                    if (spec.spec) specs.push(spec.spec);
                }
                if (k === "nextTestKey") return `${String(args[0])}-${String(++keys).padStart(3, "0")}`;
                if (k === "createTest") return { id: `t${keys}`, testId: (args[0] as { spec: { testId: string } }).spec.testId };
                if (k === "startAgentRun") return "run-1";
                return undefined;
            };
        },
    });
}

const stored = (kind: "web" | "api"): TestSpec =>
    TestSpecSchema.parse({
        testId: kind === "web" ? "WEB-007" : "API-007",
        title: "Check out the cart",
        kind,
        category: "Checkout",
        priority: "critical",
        tags: ["plain-english", "functional", "changes-data", "smoke"],
        source: { origin: "plain-english" },
        steps: kind === "web" ? [{ action: "navigate", url: "/cart" }] : [{ action: "request", method: "GET", path: "/api/orders" }],
    });

describe("rebuilding a plain-English test keeps what a person set on it", () => {
    const apis = [{ method: "GET", path: "/api/orders", origin: O, statuses: [200], queryParams: [], source: "network", usedIn: [] }];
    const model = { url: `${O}/`, origin: O, pages: [], apis } as unknown as AppModel;

    for (const kind of ["web", "api"] as const) {
        it(`a ${kind} test keeps its priority, its suite and its tags, "changes-data" among them`, async () => {
            const specs: TestSpec[] = [];
            const old = stored(kind);
            const req: PlainRequest = { description: "Open the cart and check the total is $25.00", kind, url: `${O}/`, model, allowChanges: false, replace: { handle: { id: "t7", testId: old.testId }, spec: old } };
            await runPlainAuthoring(ctx(), req, sink(specs));
            const rebuilt = specs.at(-1)!;
            expect(rebuilt.testId).toBe(old.testId);
            expect(rebuilt.priority).toBe("critical");
            expect(rebuilt.category).toBe("Checkout");
            expect(rebuilt.tags).toEqual(expect.arrayContaining(["plain-english", "changes-data", "smoke"]));
        });
    }

    it("a new test is made as before: medium priority, the plain-English suite and tags only", async () => {
        const specs: TestSpec[] = [];
        await runPlainAuthoring(ctx(), { description: "Open the cart and check the total is $25.00", kind: "web", url: `${O}/`, model: null, allowChanges: false }, sink(specs));
        expect(specs[0]).toMatchObject({ priority: "medium", category: "Plain English", tags: ["plain-english", "functional"] });
    });
});

describe("a plain-English web test is run and repaired with what it was built with", () => {
    it("the run's repair may change data when the project allows it, and not when it does not", async () => {
        for (const allowChanges of [true, false]) {
            seen.validate.length = 0;
            await runPlainAuthoring(ctx(), { description: "Buy the lamp and check the order is listed", kind: "web", url: `${O}/`, model: null, allowChanges }, sink([]));
            expect(seen.validate).toHaveLength(1);
            expect(seen.validate[0]!.allowPurchases === true).toBe(allowChanges);
        }
    });

    it("the one-time code secret of the account reaches the writer and the run", async () => {
        const cases: Array<Pick<PlainRequest, "credentials" | "roles">> = [
            { credentials: { username: "ada@example.com", password: "pw-12345", totpSecret: "JBSWY3DPEHPK3PXP" } },
            { roles: [{ name: "admin", username: "admin@example.com", password: "pw-12345", totpSecret: "JBSWY3DPEHPK3PXP" }] },
        ];
        for (const c of cases) {
            seen.validate.length = 0;
            seen.writer.length = 0;
            await runPlainAuthoring(ctx(), { description: "Open the account page and check the name shows", kind: "web", url: `${O}/`, model: null, allowChanges: false, ...c }, sink([]));
            expect((seen.writer[0]!.credentials as { totpSecret?: string }).totpSecret).toBe("JBSWY3DPEHPK3PXP");
            expect((seen.validate[0]!.env as { credentials: { totpSecret?: string } }).credentials.totpSecret).toBe("JBSWY3DPEHPK3PXP");
        }
    });
});

describe("generated test values keep a month or date-and-time field's limits", () => {
    const NOW = new Date("2026-12-25T12:00:00Z");
    const seeds = Array.from({ length: 20 }, (_, i) => `s${i}`);

    it("a month field with a latest month (no coming months) gets that month or an earlier one", () => {
        for (const seed of seeds) expect(createTestData({ seed, now: NOW }).value({ type: "month", name: "period", max: "2026-12" }) <= "2026-12").toBe(true);
    });

    it("a month field with an earliest month gets that month or a later one", () => {
        for (const seed of seeds) expect(createTestData({ seed, now: NOW }).value({ type: "month", name: "start", min: "2027-03" }) >= "2027-03").toBe(true);
    });

    it("a date and time field open from 12:00 to 18:00 on one day gets a time inside it", () => {
        for (const seed of seeds) {
            const v = createTestData({ seed, now: NOW }).value({ type: "datetime-local", name: "slot", min: "2026-12-30T12:00", max: "2026-12-30T18:00" });
            expect(v >= "2026-12-30T12:00" && v <= "2026-12-30T18:00", v).toBe(true);
        }
    });

    it("without limits a month and a date and time are coming ones, as before", () => {
        const gen = createTestData({ seed: "a", now: NOW });
        expect(gen.value({ type: "month", name: "m" }) >= "2026-12").toBe(true);
        expect(gen.value({ type: "datetime-local", name: "at" })).toMatch(/^2027-0[12]-\d{2}T10:30$|^2026-12-(2[6-9]|3[01])T10:30$/);
    });
});

describe("testing the tests never replays a test that changes data", () => {
    const open = { action: "navigate", url: "/cart" };
    const check = { action: "assert", check: "text", locator: { by: "css", value: "#total" }, expected: "Total: $25.00" };
    const spec = (steps: unknown[], tags: string[] = []) => TestSpecSchema.parse({ testId: "WEB-001", title: "The cart total", kind: "web", source: { origin: "browser-agent" }, tags, steps });

    it("a POST request step or a changes-data tag makes a test not replayed; a GET request does not", () => {
        expect(faultEligibility(spec([{ action: "request", method: "POST", path: "/api/cart", body: { item: 1 } }, open, check]), "VALIDATED")).toMatchObject({ eligible: false, reason: expect.stringMatching(/creates records/) });
        expect(faultEligibility(spec([open, check], ["changes-data"]), "VALIDATED")).toMatchObject({ eligible: false });
        expect(faultEligibility(spec([{ action: "request", method: "GET", path: "/api/cart" }, open, check]), "VALIDATED")).toEqual({ eligible: true });
    });

    it("going offline counts only when the page then asks the network for something", async () => {
        const s = spec([open, { action: "click", locator: { by: "role", role: "button", value: "Add" } }, check]);
        const offline = faultsFor(s).find((f) => f.kind === "offline")!;
        const content = faultScript(s, { baseUrl: O }, offline)!.content;
        // The script's own helper, run on a stand-in page: its context goes offline and may then see a request fail.
        const src = /async function faultOffline[\s\S]*?\n}\n/.exec(content)![0].replace(/\(page: [^)]*\)\)?\.Page\)/, "(page)").replace(/: Promise<void>/, "");
        const make = new Function("SOCKET_FAULT", `${src}; return faultOffline;`);
        for (const failing of [false, true]) {
            const state = { kind: "offline", applied: false };
            const listeners: Array<() => void> = [];
            const page = { context: () => ({ setOffline: async () => undefined, on: (_e: string, f: () => void) => void listeners.push(f) }) };
            await (make(state) as (p: unknown) => Promise<void>)(page);
            if (failing) for (const f of listeners) f();
            expect(state.applied, failing ? "a request failed while offline" : "nothing asked the network").toBe(failing);
        }
    });

    it("the stronger version is not replayed with faults when its new steps save a record", async () => {
        const ran: Array<{ testId: string; content: string }> = [];
        // Every fault is missed (each replay passes), so the test is written again; the writer's stronger version saves an order first.
        const executor: ScriptExecutor = {
            name: "fake",
            async execute(_adapter, batch) {
                ran.push(...batch.scripts.map((s) => ({ testId: s.testId, content: s.content })));
                return batch.scripts.map((s): ScriptRun => ({ testId: s.testId, status: "passed", durationMs: 1, failedStepIndex: -1, steps: [], artifacts: [], responses: [] }));
            },
        };
        seen.extra = [{ action: "request", method: "POST", path: "/api/orders", body: { item: 1 }, description: "" }];
        const config = loadConfig({});
        const scenario = ScenarioSchema.parse({ scenarioId: "S-1", title: "The cart total", description: "The cart total", category: "Cart", expectedResults: ["The total is $25.00"] });
        let strengthened = 0;
        try {
            await checkStrength(
                { config, llm: { modelName: "scripted" } as never, emit: () => undefined },
                { scratchDir: config.scratchDir, env: { baseUrl: O, headless: true }, render: { baseUrl: O }, workers: 1, executor, browser: {} as never, baseUrl: O, model: { pages: [], apis: [] } as unknown as AppModel, limit: Infinity },
                [{ spec: spec([open, check]), validationStatus: "VALIDATED", scenario }],
                { async onScored() {}, async onStrengthened() { strengthened++; } },
            );
        } finally {
            seen.extra = [];
        }
        // The stronger version ran once against the application (no fault), and never with a fault built in.
        expect(ran.filter((r) => r.content.includes("/api/orders") && !r.testId.includes("~fault"))).toHaveLength(1);
        expect(ran.filter((r) => r.content.includes("/api/orders") && r.testId.includes("~fault"))).toEqual([]);
        expect(strengthened).toBe(0);
    });
});
