/**
 * The framing check wants a protection a browser honours: X-Frame-Options DENY or SAMEORIGIN, or a CSP frame-ancestors rule that does
 * not allow every site. ALLOWALL, the dropped ALLOW-FROM and `frame-ancestors *` leave the page open to clickjacking.
 */
import { describe, expect, it } from "vitest";
import { evaluateSecurity, type SecurityCall } from "../../../src/engine/security/checks.js";

const page = (headers: Record<string, string>): SecurityCall[] => [
    { status: 200, url: "http://app.test/", text: "<html></html>", headers: { "content-type": "text/html", "content-security-policy": "default-src 'self'", "x-content-type-options": "nosniff", "referrer-policy": "no-referrer", ...headers } },
];
const frame = (headers: Record<string, string>) => evaluateSecurity("securityHeaders", page(headers), "frame");

describe("framing protection values", () => {
    it("fails on values a browser ignores or that allow everyone", async () => {
        for (const h of [{} as Record<string, string>, { "x-frame-options": "ALLOWALL" }, { "x-frame-options": "ALLOW-FROM https://a.test" }, { "content-security-policy": "default-src 'self'; frame-ancestors *" }]) {
            expect(await frame(h), JSON.stringify(h)).toContain("Other sites can show this page in a frame");
        }
    });

    it("judges frame-ancestors when it is there, as browsers then ignore X-Frame-Options, and counts a bare scheme as every site", async () => {
        for (const h of [
            { "x-frame-options": "DENY", "content-security-policy": "default-src 'self'; frame-ancestors *" } as Record<string, string>,
            { "x-frame-options": "SAMEORIGIN", "content-security-policy": "frame-ancestors https:" },
            { "content-security-policy": "frame-ancestors 'self' http: https:" },
        ]) {
            expect(await frame(h), JSON.stringify(h)).toContain("Other sites can show this page in a frame");
        }
        // a named list protects even next to an X-Frame-Options value browsers do not know
        expect(await frame({ "x-frame-options": "ALLOWALL", "content-security-policy": "frame-ancestors 'self'" })).toBeUndefined();
    });

    it("passes on DENY, SAMEORIGIN (any case, repeated) and a frame-ancestors list of named sites", async () => {
        for (const h of [{ "x-frame-options": "DENY" } as Record<string, string>, { "x-frame-options": "sameorigin" }, { "x-frame-options": "SAMEORIGIN, SAMEORIGIN" }, { "content-security-policy": "default-src 'self'; frame-ancestors 'none'" }, { "content-security-policy": "frame-ancestors 'self' https://partner.test" }]) {
            expect(await frame(h), JSON.stringify(h)).toBeUndefined();
        }
    });
});
