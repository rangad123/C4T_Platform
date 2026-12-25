/**
 * Secrets that name their own format are hidden even in plain text with no key word: SendGrid and GitLab keys, a Slack app token and a
 * Slack webhook address (its path is the secret), and a private key block printed by an error page.
 */
import { describe, expect, it } from "vitest";
import { HIDDEN, redactText } from "../../../src/shared/redact-text.js";

const gone = (text: string, secret: string) => {
    const out = redactText(text);
    expect(out.includes(secret), `${secret} in ${out}`).toBe(false);
    expect(out).toContain(HIDDEN);
};

describe("more self-describing secrets", () => {
    it("hides SendGrid, GitLab and Slack app keys", () => {
        gone("mail failed with SG.abcdefghijklmnop.qrstuvwxyz0123456789ABCDEF", "SG.abcdefghijklmnop");
        gone("clone with glpat-abcdefghij1234567890", "glpat-abcdefghij1234567890");
        gone("socket xapp-1-A111-222-abcdefghij", "xapp-1-A111-222-abcdefghij");
    });

    it("hides a Slack webhook address", () => {
        gone("posted to https://hooks.slack.com/services/T0001/B0002/abcdefghijklmnop1234", "abcdefghijklmnop1234");
    });

    it("hides a private key block, whatever its type", () => {
        const pem = "-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEAxyz\n-----END RSA PRIVATE KEY-----";
        gone(`error page said ${pem} and more`, "MIIEowIBAAKCAQEAxyz");
        gone("-----BEGIN PRIVATE KEY-----\nAAAA\nBBBB", "AAAA");
    });

    it("hides a password in an address with no user name (redis://:password@host)", () => {
        gone("cache at redis://:verysecretpass@cache:6379 refused", "verysecretpass");
    });

    it("leaves ordinary words alike alone", () => {
        expect(redactText("The SG.1 group and the xapp mode")).toBe("The SG.1 group and the xapp mode");
    });
});
