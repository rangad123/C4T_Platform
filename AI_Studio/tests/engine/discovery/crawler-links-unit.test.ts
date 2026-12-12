/** The crawler's link rule (owner decision 1) against the security probes' stricter UNSAFE_GET. */
import { describe, expect, it } from "vitest";
import { DANGEROUS } from "../../../src/engine/discovery/crawler.js";
import { UNSAFE_GET } from "../../../src/engine/security/checks.js";

describe("links the crawler opens", () => {
    it("opens plain lists that security probes still refuse", () => {
        for (const path of ["/purchases", "/orders", "/deleted-items", "/admin/removed-users", "/purchase-orders", "/payments", "/destroyed"]) {
            expect(DANGEROUS.test(path), path).toBe(false);
        }
        for (const path of ["/purchases", "/deleted-items", "/admin/removed-users"]) expect(UNSAFE_GET.test(path), path).toBe(true);
    });
    it("refuses every sign-out address and the action words", () => {
        const refused = ["/logout", "/log_out", "/signout", "/sign-out", "/signoff", "/account/logoff", "/sign_off", "/end-session", "/cart/clear", "/items/3/delete", "/deleteUser", "/delete-account", "/remove?id=3", "/checkout/confirm", "/pay"];
        for (const path of refused) expect(DANGEROUS.test(path), path).toBe(true);
        // Every sign-out address the probes refuse, the crawler refuses too.
        for (const path of refused.slice(0, 8)) expect(UNSAFE_GET.test(path), path).toBe(true);
    });
    it("refuses camelCase actions whose next word starts with d or s", () => {
        for (const path of ["/deleteDraft/7", "/deleteSelected", "/removeDevice?id=3", "/destroySession", "/removeDuplicates"]) expect(DANGEROUS.test(path), path).toBe(true);
    });
});
