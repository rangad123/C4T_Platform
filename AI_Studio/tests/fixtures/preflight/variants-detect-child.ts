/**
 * Child process for tests/platform/preflight/preflight-e2e-root-cause.test.ts. Playwright fixes its browser folder when it is first loaded, so each machine
 * layout (PLAYWRIGHT_BROWSERS_PATH) needs a fresh process. Runs the real `runVariantChecks` for the Responsive UI agent's sizes on one
 * validated visual web test, with a stand-in executor that passes every script, and prints what was recorded as one JSON line.
 * PF6_CHOICE (JSON): the runner's browser choice, applied the way explore-child.ts does (`useChromium`). PF6_HEADLESS: "1" or "0".
 */
import { useChromium } from "../../../src/engine/discovery/browser.js";
import { TestSpecSchema } from "../../../src/engine/spec/schema.js";
import { runVariantChecks } from "../../../src/engine/validation/variants.js";

const choice = process.env.PF6_CHOICE ? (JSON.parse(process.env.PF6_CHOICE) as { channel?: string; executablePath?: string }) : undefined;
if (choice) useChromium(choice);

const spec = TestSpecSchema.parse({ testId: "WEB-001", title: "Home", kind: "web", type: "visual", steps: [{ action: "navigate", url: "/" }, { action: "assert", check: "screenshot", expected: 100 }] });
const calls: string[][] = [];
const records: Array<{ variant: string; status: string; reason?: string }> = [];
const executor = {
    name: "stand-in",
    execute: async (_f: string, bundle: { scripts: Array<{ testId: string }> }, _e: unknown, o: { projects?: Array<{ name: string }> }) => {
        calls.push((o.projects ?? []).map((p) => p.name));
        return bundle.scripts.flatMap((s) => (o.projects ?? []).map((p) => ({ testId: s.testId, variant: p.name, status: "passed", durationMs: 1, failedStepIndex: -1, steps: [], artifacts: [], responses: [] })));
    },
};
const summary = await runVariantChecks(
    { emit: () => undefined, signal: undefined } as never,
    {
        scratchDir: process.env.TMPDIR ?? "/tmp",
        env: { baseUrl: "http://localhost:9", headless: process.env.PF6_HEADLESS !== "0" } as never,
        render: { baseUrl: "http://localhost:9" } as never,
        workers: 1,
        executor: executor as never,
        sink: { counters: async () => undefined, recordVariant: async (_h: unknown, _s: unknown, r: { variant: string; status: string; reason?: string }) => void records.push({ variant: r.variant, status: r.status, reason: r.reason }) },
    },
    [{ handle: { id: "t", testId: "WEB-001" } as never, spec, validationStatus: "VALIDATED" }],
    ["phone-375", "tablet-768"],
);
console.log(`PF6_RESULT ${JSON.stringify({ calls, records, unavailable: summary.unavailable })}`);
