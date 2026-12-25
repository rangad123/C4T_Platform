/**
 * Round 9 owner decisions r9-1 and r9-2 (2026-12-25). r9-1: a plain-English web test follows the project's "include tests that change
 * data", so its writer keeps the read-back check after a save. r9-2: with that switch off, planned scenarios create, edit and delete no
 * record, as exploration submits no form then: the planner's and the writer's instructions say so. No browser, no real model: the writer
 * is a stand-in that records what it was asked.
 */
import { describe, expect, it, vi } from "vitest";

const asked = vi.hoisted(() => ({ inputs: [] as Array<Record<string, unknown>> }));
vi.mock("../../../src/engine/discovery/browser.js", async (importOriginal) => ({
    ...(await importOriginal<typeof import("../../../src/engine/discovery/browser.js")>()),
    launchChromium: async () => ({ close: async () => undefined }),
}));
vi.mock("../../../src/engine/web/author.js", async (importOriginal) => ({
    ...(await importOriginal<typeof import("../../../src/engine/web/author.js")>()),
    authorWebSpec: async (input: Record<string, unknown>) => {
        asked.inputs.push(input);
        return { status: "blocked", explanation: "stand-in writer", steps: [] };
    },
}));

import { loadConfig } from "../../../src/config.js";
import { runPlainAuthoring, type PlainRequest } from "../../../src/engine/authoring/plain.js";
import type { EngineContext } from "../../../src/engine/context.js";
import type { LlmClient } from "../../../src/engine/llm/provider.js";
import { runGeneration, type GenerationRequest, type GenerationSink } from "../../../src/engine/orchestrator.js";
import { planningSystem } from "../../../src/engine/planning/planner.js";
import type { StoredPlan } from "../../../src/engine/planning/preview.js";
import { ScenarioSchema } from "../../../src/engine/spec/schema.js";
import { authoringSystem } from "../../../src/engine/web/author.js";

const O = "http://shop.test";
const llm = { modelName: "scripted", model: {} as never, usage: { inputTokens: 0, outputTokens: 0 }, text: async () => "", object: async () => ({}) } as unknown as LlmClient;
const ctx = () => ({ config: loadConfig({}), llm, emit: () => undefined }) as unknown as EngineContext;

/** A sink that accepts everything and answers the few calls whose answer is used. */
function sink(): GenerationSink {
    let keys = 0;
    return new Proxy({} as GenerationSink, {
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
}

describe("a plain-English web test follows the project's data-changes switch (r9-1)", () => {
    const plain = (allowChanges: boolean): PlainRequest => ({ description: "Add a product named Lamp and check it is listed", kind: "web", url: `${O}/`, model: null, allowChanges });

    it("its writer is told whether the project allows tests that change data", async () => {
        for (const allowChanges of [true, false]) {
            asked.inputs.length = 0;
            await runPlainAuthoring(ctx(), plain(allowChanges), sink());
            expect(asked.inputs).toHaveLength(1);
            expect(asked.inputs[0]!.allowPurchases).toBe(allowChanges);
        }
    });
});

describe("planned scenarios change no data while the switch is off (r9-2)", () => {
    it("the planner is told to plan no scenario that adds, changes or deletes a record only when the switch is off", () => {
        expect(planningSystem(false)).toMatch(/NEVER plan a scenario that adds, changes or deletes a record/);
        expect(planningSystem(false)).toMatch(/validation\s+scenarios that submit values the form must refuse/);
        expect(planningSystem(true)).not.toMatch(/adds, changes or deletes a record/);
    });

    it("the writer is told to stop before a save only for a read-only scenario", () => {
        expect(authoringSystem({ readOnly: true })).toMatch(/Never add, change or delete a record/);
        expect(authoringSystem({})).not.toMatch(/Never add, change or delete a record/);
        expect(authoringSystem({ allowPurchases: true })).not.toMatch(/Never add, change or delete a record/);
    });

    it("a planned scenario is written read-only with the switch off, and as before with it on", async () => {
        const scenarios = [ScenarioSchema.parse({ scenarioId: "S-001", title: "Add a product", description: "x", category: "Catalogue", expectedResults: ["The product is listed"] })];
        const plan: StoredPlan = {
            version: 1, createdAt: new Date().toISOString(), scenarios, analysed: true, specBaseTrusted: false, accessReach: [], apiAccess: [], warnings: [],
            model: { url: O, origin: O, siteType: "shop", purpose: "", features: [], pages: [], navigation: [], apis: [], authentication: { required: false, mechanisms: [], loggedIn: false }, journeys: [], externalDependencies: [], documentedTestCases: [], stats: { pagesVisited: 0, pagesSkipped: 0, apisFound: 0, durationMs: 1 } } as never,
        };
        const executor = { name: "stub", execute: async () => [] };
        for (const allowMutatingApiTests of [false, true]) {
            asked.inputs.length = 0;
            const req = {
                url: O, maxPages: 5, maxDepth: 1, maxScenarios: 5, targets: ["web"], allowMutatingApiTests, plan, useMemory: false, runTestCases: true,
                healthChecks: false, securityChecks: false, accessibility: false, accessChecks: false, inputChecks: false, contractChecks: false,
            } as unknown as GenerationRequest;
            await runGeneration({ ...ctx(), executor } as unknown as EngineContext, req, sink());
            const planned = asked.inputs.filter((i) => (i.scenario as { scenarioId?: string } | undefined)?.scenarioId === "S-001");
            expect(planned.length).toBeGreaterThan(0);
            for (const i of planned) expect(i.readOnly === true).toBe(!allowMutatingApiTests);
        }
    });
});
