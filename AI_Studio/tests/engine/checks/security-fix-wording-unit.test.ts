/**
 * The security report joins the fixes of one check into one "What to do next" line, so each fix the headers check states must name the header it
 * means: "Add the header." after "Add X-Frame-Options: DENY ..." told the developer nothing (audit r4-walk2-1).
 */
import { expect, it } from "vitest";
import { evaluateSecurity, type SecurityCall } from "../../../src/engine/security/checks.js";
import { splitProblem } from "../../../src/platform/agent-outcomes/security-words.js";

it("every missing header's fix names that header", async () => {
    const call: SecurityCall = { status: 200, headers: {}, text: "", url: "https://shop.test/", sent: {}, setCookies: [] };
    const message = await evaluateSecurity("securityHeaders", [call]);
    const lines = (message ?? "").split("\n").filter((l) => l.startsWith("- ["));
    expect(lines).toHaveLength(5);
    const header = /Content-Security-Policy|X-Frame-Options|X-Content-Type-Options|Referrer-Policy|Strict-Transport-Security/;
    for (const line of lines) expect(splitProblem(line.replace(/^- \[\w+\] /, "")).fix, line).toMatch(header);
});
