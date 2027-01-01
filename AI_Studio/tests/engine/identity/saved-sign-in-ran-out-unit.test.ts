/**
 * Owner decision 39 (r4-signin-8): a saved sign-in that runs out during a run. A test that started from it and failed on a sign-in address
 * showing a password field is classed as the environment ("the saved sign-in ran out during the run"), not the application, in the
 * test's result, in a finding's attempts and in the findings a run leaves; and the second such test in a row signs in again for the tests
 * after it. No browser (the real run is in tests/engine/steps/conditions-time.test.ts).
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { savedSignInRanOutIn } from "../../../src/engine/auth/captcha-run.js";
import { prepareRunExtras, RENEW_LINE, sessionSetupSource, signedOutStreak, withSessionLine } from "../../../src/engine/auth/run-session.js";
import { sanitizeEvidence } from "../../../src/engine/evidence/model.js";
import { classify } from "../../../src/engine/findings/classify.js";
import { FindingViewSchema } from "../../../src/engine/findings/view.js";
import { TestSpecSchema, type TestSpec } from "../../../src/engine/spec/schema.js";
import type { ScriptRun } from "../../../src/engine/validation/runner.js";
import { A11Y_FAILURE_PREFIX } from "../../../src/engine/a11y/audit.js";
import { HEALTH_FAILURE_PREFIX } from "../../../src/engine/health/checks.js";
import { classifyFailedRun } from "../../../src/engine/validation/validator.js";
import { attemptOf } from "../../../src/platform/findings/adapters.js";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "aitp-ran-out-"));
const spec = (steps: unknown[] = [{ action: "navigate", url: "/account" }, { action: "assert", check: "visible", locator: { by: "role", role: "heading", value: "Your account" } }]): TestSpec =>
    TestSpecSchema.parse({ testId: "WEB-201", kind: "web", title: "The account page shows the orders", steps });
let n = 0;
/** A failed run whose stored evidence says what the page showed (as runner.ts storeEvidence writes it). */
function failed(ev: Record<string, unknown>, status: ScriptRun["status"] = "failed"): ScriptRun {
    const file = path.join(tmp, `ev-${n++}.json`);
    fs.writeFileSync(file, JSON.stringify({ v: 1, durationMs: 1, counts: { requests: 0, requestsKept: 0, console: 0, consoleKept: 0 }, steps: [], requests: [], console: [], ...ev }));
    return { testId: "WEB-201", status, durationMs: 1, failedStepIndex: 1, steps: [{ index: 0, title: "1. open", status: "passed" }, { index: 1, title: "2. heading", status: "failed", error: "Error: expect(locator).toBeVisible() failed\nLocator: getByRole('heading', { name: 'Your account' })" }], artifacts: [{ kind: "evidence", path: file }], responses: [] };
}

describe("a test whose saved sign-in ran out during the run", () => {
    it("is labelled from its failure evidence: started from the saved sign-in, ended on a sign-in address with a password field", () => {
        const reason = savedSignInRanOutIn(spec(), failed({ savedSignIn: true, signInForm: "/login" }));
        expect(reason).toMatch(/^The saved sign-in ran out during the run: this test started signed in and ended on the sign-in page \(\/login\)/);
        expect(classifyFailedRun(spec(), failed({ savedSignIn: true, signInForm: "/users/sign_in" }))).toEqual({ status: "FAILED_VALIDATION", reason: expect.stringMatching(/^The saved sign-in ran out during the run/) });
    });

    it("is not relabelled: a password field on another page, a test without the saved sign-in, a passing run, a test that opens the sign-in page itself", () => {
        expect(savedSignInRanOutIn(spec(), failed({ savedSignIn: true, signInForm: "/settings/password" }))).toBeUndefined();
        expect(classifyFailedRun(spec(), failed({ savedSignIn: true, signInForm: "/settings/password" }))).toBeUndefined();
        expect(savedSignInRanOutIn(spec(), failed({ signInForm: "/login" }))).toBeUndefined();
        expect(savedSignInRanOutIn(spec(), failed({ savedSignIn: true }))).toBeUndefined();
        expect(savedSignInRanOutIn(spec(), failed({ savedSignIn: true, signInForm: "/login" }, "passed"))).toBeUndefined();
        const ownSignInPage = spec([{ action: "navigate", url: "/login" }, { action: "assert", check: "visible", locator: { by: "role", role: "heading", value: "Welcome" } }]);
        expect(savedSignInRanOutIn(ownSignInPage, failed({ savedSignIn: true, signInForm: "/login" }))).toBeUndefined();
    });

    it("is an environment attempt in a finding, and an ordinary failure on a password page stays the application's", () => {
        const view = (ev: Record<string, unknown>) => {
            const run = failed(ev);
            const parsed = sanitizeEvidence(JSON.parse(fs.readFileSync(run.artifacts[0]!.path, "utf8")))!;
            const a = attemptOf(run, spec(), parsed);
            return { a, view: FindingViewSchema.parse({ id: "f", projectId: "p", source: { kind: "execution", id: "t" }, state: "detected", title: "t", testId: "t", detectedAt: "2026-12-19T00:00:00.000Z", expected: { text: "The heading shows.", source: "R-1", stated: "explicit" }, observed: "", steps: [], attempts: [a, a] }) };
        };
        const out = view({ savedSignIn: true, signInForm: "/login" });
        expect(out.a.environment).toMatch(/^The saved sign-in ran out during the run/);
        expect(classify(out.view).class).toBe("environment");
        const other = view({ savedSignIn: true, signInForm: "/settings/password" });
        expect(other.a.environment).toBeUndefined();
        expect(classify(other.view).class).not.toBe("environment");
    });

    it("keeps the evidence's sign-in page and saved-sign-in mark through sanitising", () => {
        expect(sanitizeEvidence({ v: 1, durationMs: 1, counts: { requests: 0, requestsKept: 0, console: 0, consoleKept: 0 }, steps: [], requests: [], console: [], signInForm: "/login", savedSignIn: true })).toMatchObject({ signInForm: "/login", savedSignIn: true });
    });
});

describe("signing in again between tests", () => {
    it("happens only on the second test in a row that ended signed out", () => {
        expect(signedOutStreak(0, true)).toEqual({ streak: 1, renew: false });
        expect(signedOutStreak(1, true)).toEqual({ streak: 0, renew: true });
        expect(signedOutStreak(1, false)).toEqual({ streak: 0, renew: false });
        expect(signedOutStreak(0, false)).toEqual({ streak: 0, renew: false });
        // Over a run: two apart are not in a row; two in a row renew once.
        let streak = 0;
        const renewed: boolean[] = [];
        for (const out of [true, false, true, false, true, true, true]) {
            const r = signedOutStreak(streak, out);
            streak = r.streak;
            renewed.push(r.renew);
        }
        expect(renewed).toEqual([false, false, false, false, false, true, false]);
    });

    it("is added after each signed-in test of a run that can renew, using the renewal the run's setup already has", async () => {
        const s = 'import { test, expect } from "@playwright/test";\ntest("x", async () => {});\n';
        expect(withSessionLine(s)).not.toContain("renewAfterTest");
        expect(withSessionLine(s, false, true)).toContain(RENEW_LINE);
        const setup = sessionSetupSource("https://app.example/account");
        expect(setup).toContain("export async function renewAfterTest(");
        expect(setup).toContain("const signedOutStreak = function");
        expect(setup).toContain("await renewSignIn(testInfo.config)");
        // The renewed sign-in replaces the run's copy in one step (other workers read it meanwhile), never written in place.
        expect(setup).not.toContain("storageState({ path: file");
        expect(setup).toMatch(/storageState\(\{ path: tmp\b[\s\S]*renameSync\(tmp, file\)/);
        // The renewing browser keeps to the run's proxy (a runner's address guard), as the tests' own browsers do.
        expect(setup).toMatch(/browser\.newContext\(\{[^)]*\.\.\.\(use\.proxy \? \{ proxy: use\.proxy \} : \{\}\)/);
        const dir = fs.mkdtempSync(path.join(tmp, "run-"));
        fs.writeFileSync(path.join(dir, "playwright.config.ts"), 'export default {\n    testDir: ".",\n};\n');
        const state = JSON.stringify({ cookies: [], origins: [], checkUrl: "https://app.example/account" });
        const extras = await prepareRunExtras(dir, [{ content: s, session: true }, { content: s }], state, undefined);
        expect(extras.content({ content: s, session: true })).toContain(RENEW_LINE);
        expect(extras.signedIn({ content: s, session: true })).toBe(true);
        expect(extras.signedIn({ content: s })).toBe(false);
        expect(extras.content({ content: s })).toBe(s);
        await extras.end();
    });
});

describe("a check that finished on a page with a captcha", () => {
    const audit = (check: string, error: string, ev: Record<string, unknown>) => {
        const s = spec([{ action: "navigate", url: "/contact" }, { action: "assert", check }]);
        const run = failed(ev);
        run.steps[1]!.error = `Error: ${error}`;
        return classifyFailedRun(s, run);
    };
    const captcha = { kind: "reCAPTCHA", w: 304, h: 78, inForm: true, form: "contact", fields: true, path: "/contact" };
    const answered = (status: number) => ({ requests: [{ t: 1, step: 1, method: "GET", type: "document", path: "/contact", status }] });
    const a11y = `${A11Y_FAILURE_PREFIX} 1 rule\n- [critical] label: a field has no label`;
    const health = `${HEALTH_FAILURE_PREFIX} 1 JavaScript error was reported on this page\n- [medium] Uncaught error: boom`;

    it("keeps what it found when the captcha sits in the site's own form", () => {
        expect(audit("a11y", a11y, { captcha, ...answered(200) })).toEqual({ status: "NEEDS_REVIEW", reason: expect.stringContaining("a field has no label") });
        expect(audit("noConsoleErrors", health, { captcha, ...answered(200) })).toEqual({ status: "NEEDS_REVIEW", reason: expect.stringContaining("Uncaught error: boom") });
    });

    it("says captcha when the page may be a challenge page, and when the check did not finish", () => {
        const stopped = { status: "NEEDS_REVIEW", reason: expect.stringMatching(/^This page has a captcha/) };
        expect(audit("a11y", a11y, { captcha: { ...captcha, fields: false }, ...answered(200) })).toEqual(stopped);
        expect(audit("a11y", a11y, { captcha: { ...captcha, fields: undefined }, ...answered(200) })).toEqual(stopped); // an older script
        expect(audit("a11y", a11y, { captcha, ...answered(403) })).toEqual(stopped);
        expect(audit("a11y", "page.evaluate: Target closed", { captcha, ...answered(200) })).toEqual(stopped);
        expect(audit("visible", "expect(locator).toBeVisible() failed", { captcha, ...answered(200) })).toEqual(stopped);
    });

    it("the saved sign-in having run out still comes first: the sign-in page is not the page the check was for", () => {
        expect(audit("a11y", a11y, { captcha: { ...captcha, path: "/login" }, savedSignIn: true, signInForm: "/login" })?.reason).toMatch(/^The saved sign-in ran out/);
    });

    it("the stored evidence keeps whether the form has fields", () => {
        const stored = sanitizeEvidence({ v: 1, durationMs: 1, counts: { requests: 0, requestsKept: 0, console: 0, consoleKept: 0 }, steps: [], requests: [], console: [], captcha });
        expect(stored?.captcha?.fields).toBe(true);
    });
});
