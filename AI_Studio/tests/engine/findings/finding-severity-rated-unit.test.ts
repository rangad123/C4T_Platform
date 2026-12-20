/**
 * A security check rates each problem it finds ("- [medium] …"). Its finding, before any replay is recorded, is as severe as the worst
 * of those, read from the test's stored reason: it showed "High" on its card while the agent's report said Medium (audit r4-walk2-6).
 */
import { describe, expect, it } from "vitest";
import { evaluateSecurity } from "../../../src/engine/security/checks.js";
import { generateSecuritySpecs } from "../../../src/engine/security/specs.js";
import { severityOf } from "../../../src/engine/findings/score.js";
import { TestSpecSchema } from "../../../src/engine/spec/schema.js";
import type { ScriptRun } from "../../../src/engine/validation/runner.js";
import { executionFinding, fromCandidate } from "../../../src/platform/findings/adapters.js";
import { modelFor } from "../../fixtures/checks-app.js";

describe("a security check's finding before any replay", () => {
    it("takes the worst rated problem, not High for any failed security check", async () => {
        const draft = generateSecuritySpecs(modelFor("http://shop.test", [{ path: "/", type: "home" }]))[0]!;
        const spec = TestSpecSchema.parse({ ...draft, testId: "API-001" });
        // Plain http: CSP missing (medium) plus three low ones.
        const reason = (await evaluateSecurity("securityHeaders", [{ status: 200, headers: {}, text: "", url: "http://shop.test/", sent: {}, setCookies: [] }]))!;
        const run: ScriptRun = { testId: "API-001", status: "failed", durationMs: 3, error: `Error: ${reason}`, failedStepIndex: 1, steps: [{ index: 0, title: "1. GET /", status: "passed" }, { index: 1, title: "2. Security headers are present", status: "failed", error: `Error: ${reason}` }], artifacts: [], responses: [] };
        const test = { id: "t-1", title: spec.title, spec, meta: null, testKey: "API-001", framework: "playwright" };
        const f = executionFinding(test, run);
        const record = { id: "f-1", projectId: "p", testId: "t-1", state: "candidate", firstSeenAt: "2026-12-19T00:00:00.000Z", attempts: [], fingerprint: f.fingerprint, finding: f } as never;
        expect(severityOf(fromCandidate(record, { ...test, reason })).severity).toBe("medium");
    });
});
