/**
 * Owner decision 42 (r4-flaky-5): a test taken over as code types a new run tag on every run, as a generated one does. Take-over copies the
 * script with the tag it was rendered with, so a sign-up script typed the same address on every run and failed "already registered" from
 * its second run on. Both shapes of taken-over script are covered: one from before r4-export (the tag written out everywhere) and one
 * after (`RUN_TAG = process.env.AITP_RUN_TAG || "<tag>"`). Fake executor, no browser, no AI.
 */
import { describe, expect, it } from "vitest";
import { loadConfig } from "../../../src/config.js";
import type { EngineContext } from "../../../src/engine/context.js";
import type { ScriptExecutor } from "../../../src/engine/frameworks/index.js";
import { renderWithAdapter } from "../../../src/engine/frameworks/registry.js";
import { TestSpecSchema } from "../../../src/engine/spec/schema.js";
import type { AppModel } from "../../../src/engine/understanding/app-model.js";
import type { ScriptRun } from "../../../src/engine/validation/runner.js";
import { validateBatch } from "../../../src/engine/validation/validator.js";
import { runVariantChecks } from "../../../src/engine/validation/variants.js";

const STORED = "qaab12";
const signUp = TestSpecSchema.parse({
    testId: "WEB-001",
    title: "Sign up",
    kind: "web",
    testData: { runTag: STORED, email: `${STORED}.ada@example.test` },
    steps: [
        { action: "navigate", url: "/signup" },
        { action: "fill", locator: { by: "label", value: "Email" }, value: "{{email}}" },
    ],
});
/** The script as take-over copies it: rendered with the tag of the run it came from. */
const afterExport = renderWithAdapter(signUp, "playwright", { baseUrl: "http://127.0.0.1:1", runTag: STORED }).content;
/** A script taken over before r4-export: the tag is written out in the data and the cleanup block. */
const beforeExport = `const data = { "email": "${STORED}.ada@example.test" };\nconst CLEANUP_TAG = "${STORED}";\ntest("WEB-001", async ({ page }) => { await page.getByLabel("Email").fill(data.email); });\n`;

/** The tag a script types when it runs without AITP_RUN_TAG (a runner too old to set it): the one written in it. */
const typedTag = (content: string): string => {
    const tags = new Set(content.match(/qa[0-9a-z]{4}/g));
    expect(tags.size, "one tag throughout the script").toBe(1);
    return [...tags][0]!;
};

const config = loadConfig({});
const ctx: EngineContext = { config, llm: undefined as never, emit: () => undefined };
const model = { pages: [], apis: [] } as unknown as AppModel;
const env = { baseUrl: "http://127.0.0.1:1", headless: true };

/** A fake runner that keeps what it was sent; every run passes. */
function recording() {
    const sent: Array<{ content: string; variant?: string }> = [];
    const executor: ScriptExecutor = {
        name: "fake",
        async execute(_adapter, batch, _env, opts) {
            const variants = opts.projects?.map((p) => p.name) ?? [undefined];
            return batch.scripts.flatMap((s) =>
                variants.map((v) => {
                    sent.push({ content: s.content, ...(v ? { variant: v } : {}) });
                    return { testId: s.testId, status: "passed", durationMs: 1, failedStepIndex: -1, steps: [], artifacts: [], responses: [], ...(v ? { variant: v } : {}) } as ScriptRun;
                }),
            );
        },
    };
    return { sent, executor };
}

describe("a test taken over as code gets a new run tag on every run (decision 42)", () => {
    for (const [shape, content] of [["after r4-export", afterExport], ["before r4-export", beforeExport]] as const) {
        it(`${shape}: run 2 does not type run 1's tag, and neither types the stored one`, async () => {
            const { sent, executor } = recording();
            const run = () =>
                validateBatch(ctx, { scratchDir: config.scratchDir, env, render: { baseUrl: env.baseUrl }, model, maxRepairAttempts: 0, workers: 1, executor }, [{ spec: signUp, framework: "playwright", custom: { filename: "WEB-001.spec.ts", content } }], { async onAttempt() {}, async onFinal() {} });
            const [first] = await run();
            await run();
            expect(sent).toHaveLength(2);
            const [one, two] = sent.map((s) => typedTag(s.content));
            expect(one).not.toBe(STORED);
            expect(two).not.toBe(one);
            // Only the tag changes; the stored code is what the outcome keeps.
            expect(sent[0]!.content.split(one!).join(STORED)).toBe(content);
            expect(first!.script.content).toBe(content);
        });
    }

    it("on two browser variants, each variant types its own tag", async () => {
        const { sent, executor } = recording();
        const sink = { counters: async () => undefined, recordVariant: async () => undefined } as never;
        await runVariantChecks(ctx, { scratchDir: config.scratchDir, env, render: { baseUrl: env.baseUrl }, workers: 1, executor, sink, detect: () => ({ chromium: true, firefox: true, webkit: true }) }, [{ handle: {} as never, spec: signUp, validationStatus: "VALIDATED", custom: { filename: "WEB-001.spec.ts", content: afterExport } }], ["dark", "locale"]);
        expect(sent).toHaveLength(2);
        expect(new Set(sent.map((s) => typedTag(s.content))).size).toBe(2);
    });

    it("a hand-written script with no tag of its own is sent as it is", async () => {
        const { sent, executor } = recording();
        const plain = `test("x", async ({ page }) => { await page.goto("/"); });\n`;
        await validateBatch(ctx, { scratchDir: config.scratchDir, env, render: { baseUrl: env.baseUrl }, model, maxRepairAttempts: 0, workers: 1, executor }, [{ spec: TestSpecSchema.parse({ testId: "WEB-002", title: "Home", kind: "web", steps: [{ action: "navigate", url: "/" }] }), framework: "playwright", custom: { filename: "WEB-002.spec.ts", content: plain } }], { async onAttempt() {}, async onFinal() {} });
        expect(sent[0]!.content).toBe(plain);
    });
});
