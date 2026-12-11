/**
 * A failed API test runs once more before the AI sees it, and the repair model is not asked once triage blames the application
 * (AI_STUDIO.md P2-#3, P2-#4). Scripted runner and model: no real calls.
 * Pure: npx vitest run -c vitest.fast.config.ts tests/engine/api/api-rerun-before-triage-unit.test.ts
 */
import { describe, expect, it } from "vitest";
import { loadConfig } from "../../../src/config.js";
import { TestSpecSchema } from "../../../src/engine/spec/schema.js";
import { validateBatch } from "../../../src/engine/validation/validator.js";

const spec = TestSpecSchema.parse({
    testId: "API-001",
    title: "GET /api/orders: succeeds with a valid request",
    kind: "api",
    steps: [{ action: "request", method: "GET", path: "/api/orders" }, { action: "assertResponse", check: "statusClass", expected: "2xx" }],
});
const failed = (testId: string) => ({ testId, status: "failed" as const, durationMs: 1, failedStepIndex: 1, steps: [{ index: 0, title: "1. GET", status: "passed" as const }, { index: 1, title: "2. Request succeeds", status: "failed" as const, error: "Expected 2xx, received 404" }], artifacts: [], responses: [{ method: "GET", path: "/api/orders", status: 404 }] });
const passed = (testId: string) => ({ testId, status: "passed" as const, durationMs: 1, failedStepIndex: -1, steps: [], artifacts: [], responses: [{ method: "GET", path: "/api/orders", status: 200 }] });

async function validate(results: Array<"failed" | "passed">, answers: unknown[]) {
    const config = loadConfig({});
    let runs = 0;
    const asked: unknown[] = [];
    const executor = {
        name: "fake",
        async execute(_a: unknown, batch: { scripts: Array<{ testId: string }> }) {
            return batch.scripts.map((s) => ((results[runs++] ?? "failed") === "passed" ? passed(s.testId) : failed(s.testId)));
        },
    };
    const llm = {
        object: async (o: unknown) => {
            asked.push(o);
            return answers.shift();
        },
    };
    const outcomes = await validateBatch(
        { config, llm: llm as never, emit: () => undefined },
        { scratchDir: config.scratchDir, env: { baseUrl: "http://127.0.0.1:1", headless: true }, render: { baseUrl: "http://127.0.0.1:1" }, model: { pages: [], apis: [] } as never, maxRepairAttempts: 2, workers: 1, executor: executor as never },
        [{ spec, framework: "playwright-api" }],
        { async onAttempt() {}, async onFinal() {} },
    );
    return { outcome: outcomes[0]!, runs, asked: asked.length };
}

describe("a failed API test before the AI", () => {
    it("passes on its one plain re-run without any AI call", async () => {
        const r = await validate(["failed", "passed"], []);
        expect(r).toMatchObject({ runs: 2, asked: 0, outcome: { status: "VALIDATED" } });
    });

    it("fails again, goes to triage, and the repair model is not asked when triage blames the application", async () => {
        const r = await validate(["failed", "failed"], [{ category: "app_defect", fixable: false, reason: "The orders list answers 404 for a valid request." }]);
        expect(r).toMatchObject({ runs: 2, asked: 1, outcome: { status: "NEEDS_REVIEW", reason: "The orders list answers 404 for a valid request." } });
    });
});
