/**
 * Round 10 (security lane): the read-only security checks and how their findings are worded and rated. The cross-account case is in
 * tests/security/security-cross-account-unit.test.ts, the agent's one-run view in tests/platform/agents/agent-outcome-security.test.ts.
 */
import { describe, expect, it } from "vitest";
import { evaluateSecurity, type SecurityCall, type SecurityCheck } from "../../../src/engine/security/checks.js";
import { parseSecurityReason, securityFinding } from "../../../src/engine/security/specs.js";
import { fromCheckFailure, normalize } from "../../../src/security/findings/normalize.js";
import type { TestSpec } from "../../../src/engine/spec/schema.js";
import type { ScriptRun } from "../../../src/engine/validation/runner.js";

const call = (over: Partial<SecurityCall> = {}): SecurityCall => ({ status: 200, headers: {}, text: "", url: "https://shop.test/", sent: {}, setCookies: [], ...over });

/** The finding a failed run gives, after the runner kept its usual 800 characters of the step's error (Playwright writes "Error: " first). */
function findingOf(check: SecurityCheck, message: string): string | undefined {
    const spec = { steps: [{ action: "request", method: "GET", path: "/" }, { action: "assertResponse", check }] } as unknown as TestSpec;
    const run = { status: "failed", steps: [{ index: 0, title: "1. Request", status: "passed" }, { index: 1, title: "2. Check", status: "failed", error: `Error: ${message}`.slice(0, 800) }] } as unknown as ScriptRun;
    return securityFinding(spec, run);
}
const problemLines = (reason: string) => reason.split("\n").filter((l) => /^- \[\w+\] /.test(l));

describe("a long failure message keeps whole lines and its worst severity (security-1)", () => {
    it("a page with no security headers on https lists all five, each with its fix", async () => {
        const message = (await evaluateSecurity("securityHeaders", [call()]))!;
        const lines = problemLines(findingOf("securityHeaders", message)!);
        expect(lines).toHaveLength(5);
        for (const line of lines) expect(line, line).toMatch(/\. Add [^.]+.*\.$|\. Use .*\.$/);
        expect(lines.some((l) => l.includes("Strict-Transport-Security is missing"))).toBe(true);
    });

    it("session cookies: the medium one is shown and rated even when it comes after five low ones", async () => {
        const lows = ["sid_a", "sid_b", "sid_c", "sid_d", "sid_e"].map((n) => `${n}=1; HttpOnly; Secure`);
        const message = (await evaluateSecurity("cookieFlags", [call({ setCookies: [...lows, "sessionid=1; Secure; SameSite=Lax"] })]))!;
        const reason = findingOf("cookieFlags", message)!;
        expect(reason).toMatch(/^Security check failed: 6 session cookies not fully protected\n/);
        expect(parseSecurityReason(reason).severity).toBe("medium");
        expect(reason).toContain('Cookie "sessionid" is missing HttpOnly');
        // every shown line is whole, and the rest are counted
        for (const line of problemLines(reason)) expect(line).toMatch(/Add the flag\(s\) where the cookie is set\.$/);
        const left = /- \.\.\.and (\d+) more$/.exec(reason);
        expect(Number(left?.[1]) + problemLines(reason).length).toBe(6);
    });

    it("CORS: an address that echoes any origin with credentials is rated high though six low ones came first", async () => {
        const echo = (path: string, creds: boolean): SecurityCall =>
            call({ url: `https://shop.test${path}`, sent: { origin: "https://untrusted-origin.example" }, headers: { "access-control-allow-origin": "https://untrusted-origin.example", ...(creds ? { "access-control-allow-credentials": "true" } : {}) } });
        const message = (await evaluateSecurity("corsPolicy", [...["/a", "/b", "/c", "/d", "/e", "/f"].map((p) => echo(p, false)), echo("/api/me", true)]))!;
        const reason = findingOf("corsPolicy", message)!;
        expect(parseSecurityReason(reason).severity).toBe("high");
        expect(reason).toContain("/api/me echoes back any Origin and allows credentials");
    });

    it("open redirects: every shown line is whole after the runner's cut", async () => {
        const hops = ["/login?next=", "/login?next=", "/go?url=", "/out?dest="].map((p, i) =>
            call({ status: 302, url: `https://shop.test${p}${i % 2 ? "%2F%2Fc4t-probe.invalid%2F" : "https%3A%2F%2Fc4t-probe.invalid%2F"}`, headers: { location: i % 2 ? "//c4t-probe.invalid/" : "https://c4t-probe.invalid/" } }),
        );
        const reason = findingOf("openRedirect", (await evaluateSecurity("openRedirect", hops))!)!;
        const lines = problemLines(reason);
        expect(lines.length).toBeGreaterThan(0);
        for (const line of lines) expect(line).toMatch(/check the address against an allow-list\.$/);
        expect(Number(/- \.\.\.and (\d+) more$/.exec(reason)?.[1] ?? 0) + lines.length).toBe(4);
    });
});

describe("a header sent twice arrives joined with \", \" (security-2)", () => {
    const all = { "content-security-policy": "default-src 'self'", "x-frame-options": "DENY", "x-content-type-options": "nosniff", "referrer-policy": "no-referrer" };

    it("nosniff set by both the app and its proxy is still nosniff", async () => {
        expect(await evaluateSecurity("securityHeaders", [call({ url: "http://shop.test/", headers: { ...all, "x-content-type-options": "nosniff, nosniff" } })], "nosniff")).toBeUndefined();
        expect(await evaluateSecurity("securityHeaders", [call({ url: "http://shop.test/", headers: { ...all, "x-content-type-options": "sniff, nosniff" } })], "nosniff")).toContain("X-Content-Type-Options: nosniff is missing");
    });

    it("two Content-Security-Policy headers: the one with frame-ancestors protects framing", async () => {
        const { "x-frame-options": _x, ...noXfo } = all;
        expect(await evaluateSecurity("securityHeaders", [call({ url: "http://shop.test/", headers: { ...noXfo, "content-security-policy": "default-src 'self', frame-ancestors 'none'" } })], "frame")).toBeUndefined();
        expect(await evaluateSecurity("securityHeaders", [call({ url: "http://shop.test/", headers: { ...noXfo, "content-security-policy": "default-src 'self', frame-ancestors *" } })], "frame")).toContain("Other sites can show this page in a frame");
        // frame-ancestors * in one policy and a named list in the other: browsers enforce both, so only the named sites may frame it
        expect(await evaluateSecurity("securityHeaders", [call({ url: "http://shop.test/", headers: { ...noXfo, "content-security-policy": "frame-ancestors *, frame-ancestors 'self'" } })], "frame")).toBeUndefined();
    });
});

describe("the framing finding's steps match what was seen (security-5)", () => {
    it("does not say the X-Frame-Options header is missing when it is there and frame-ancestors allows every site", async () => {
        const seen = call({ headers: { "x-frame-options": "DENY", "content-security-policy": "default-src 'self'; frame-ancestors *" } });
        const message = (await evaluateSecurity("securityHeaders", [seen], "frame"))!;
        const [draft] = fromCheckFailure("securityHeaders", message, seen).map((r) => normalize(r));
        expect(draft?.title).toBe("Pages can be shown in a frame by other sites");
        expect(draft?.reproduction).not.toMatch(/There is no X-Frame-Options header/);
        expect(draft?.reproduction).toMatch(/frame-ancestors rule that allows every site/);
    });
});
