/**
 * verify-r3-8 (owner 2026-12-18): runs use the language and time zone the project's exploring browser used, saved with the project. A
 * date recorded as "18/12/2026, 9:30 pm" on one computer must not read "12/18/2026, 4:00 PM" on the runner that replays it.
 * Pure: npx vitest run -c vitest.fast.config.ts tests/engine/validation/browser-locale-unit.test.ts
 */
import { describe, expect, it } from "vitest";
import { WireRunEnv } from "../../../src/agent-protocol/schema.js";
import type { ExecutionEnv, ScriptExecutor } from "../../../src/engine/frameworks/types.js";
import { browserLocaleOf, configFor, type RunEnv } from "../../../src/engine/validation/runner.js";
import { toRunEnv } from "../../../src/agent/mapping.js";
import { toWireEnv } from "../../../src/platform/runners/agent-routing.js";
import { inProjectLocale } from "../../../src/platform/runs/job-runner.js";

const INDIA = { locale: "en-IN", timezoneId: "Asia/Kolkata" };

describe("the project's language and time zone reach every run", () => {
    it("the run's Playwright config sets them; a language variant keeps its own", () => {
        const cfg = configFor([], undefined, undefined, INDIA);
        expect(cfg).toContain('locale: "en-IN",');
        expect(cfg).toContain('timezoneId: "Asia/Kolkata",');
        expect(configFor([])).not.toMatch(/locale|timezoneId/);
        const variant = configFor([{ name: "language", device: "Desktop Chrome", use: { locale: "de-DE", timezoneId: "Europe/Berlin" } }], undefined, undefined, INDIA);
        // Playwright lays a project's `use` over the shared one: the variant's value sits in its project, the project's in the shared `use`.
        const [, projectsBlock, shared] = /projects: \[([\s\S]*?)\n    \],\n    use: \{([\s\S]*?)\n    \}/.exec(variant)!;
        expect(projectsBlock).toContain('"locale":"de-DE"');
        expect(shared).toContain('locale: "en-IN",');
        expect(shared).not.toContain("de-DE");
    });

    it("a value a browser would refuse is never used", () => {
        expect(browserLocaleOf(INDIA)).toEqual(INDIA);
        expect(browserLocaleOf({ locale: "en-IN", timezoneId: "Mars/Olympus" })).toBeUndefined();
        expect(browserLocaleOf({ locale: 'en"});process.exit(1)//', timezoneId: "UTC" })).toBeUndefined();
        expect(browserLocaleOf({ locale: null, timezoneId: null })).toBeUndefined();
        // An offset zone Node accepts but the runner protocol refuses: storing it would fail every later runner task of the project.
        expect(browserLocaleOf({ locale: "en-IN", timezoneId: "+05:30" })).toBeUndefined();
    });

    it("travels to a runner and back into its run environment", () => {
        const env: RunEnv = { baseUrl: "http://localhost:7801", headless: true, browserLocale: INDIA };
        const wire = toWireEnv(env);
        expect(WireRunEnv.parse(JSON.parse(JSON.stringify(wire))).browserLocale).toEqual(INDIA);
        expect(toRunEnv(wire).browserLocale).toEqual(INDIA);
    });

    it("a job's executor adds the saved values to each run, keeps a run's own, and stays the same executor otherwise", async () => {
        const seen: ExecutionEnv[] = [];
        const inner: ScriptExecutor = { name: "runner", remote: true, execute: async (_a, _b, e) => (seen.push(e), []) };
        const wrapped = inProjectLocale(inner, INDIA);
        expect([wrapped.name, wrapped.remote]).toEqual(["runner", true]);
        await wrapped.execute("playwright", { scratchDir: "x", scripts: [] } as never, { run: { baseUrl: "http://a", headless: true } }, { workers: 1 });
        await wrapped.execute("playwright", { scratchDir: "x", scripts: [] } as never, { run: { baseUrl: "http://a", headless: true, browserLocale: { locale: "en-US", timezoneId: "UTC" } } }, { workers: 1 });
        expect(seen.map((e) => e.run.browserLocale)).toEqual([INDIA, { locale: "en-US", timezoneId: "UTC" }]);
        expect(inProjectLocale(inner, undefined)).toBe(inner);
    });
});
