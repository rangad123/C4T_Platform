/** The crawler's link rule (owner decision 1) against the security probes' stricter UNSAFE_GET. */
import { describe, expect, it } from "vitest";
import type { EngineContext, EngineEvent } from "../../../src/engine/context.js";
import type { BrowserSession } from "../../../src/engine/discovery/browser.js";
import { crawl, DANGEROUS, nextIndex, normalizeUrl, sayCaptcha, UNSAFE_NAME, urlPattern } from "../../../src/engine/discovery/crawler.js";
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
    it("never clicks a control named for signing out, by any of the words its address would be refused for", () => {
        // A header "Log off" button that ends the session by script turned the rest of the crawl into a visitor's (r4-signin-5).
        for (const name of ["Log out", "Logout", "Sign out", "Log off", "Logoff", "Sign off", "LOG OFF"]) expect(UNSAFE_NAME.test(name), name).toBe(true);
        for (const name of ["Login history", "Offers", "Sign-in activity", "Logs"]) expect(UNSAFE_NAME.test(name), name).toBe(false);
    });
    it("refuses camelCase actions whose next word starts with d or s", () => {
        for (const path of ["/deleteDraft/7", "/deleteSelected", "/removeDevice?id=3", "/destroySession", "/removeDuplicates"]) expect(DANGEROUS.test(path), path).toBe(true);
    });
    it("opens pages whose address only contains a sign-out word, and read-only lists", () => {
        for (const path of ["/catalog-outdoor", "/design-outline", "/blog/dialog-outlets", "/users/deactivated", "/pay/history", "/pay-slips", "/pay/slips"]) expect(DANGEROUS.test(path), path).toBe(false);
        for (const path of ["/logout", "/auth/sign-out", "/account?action=logout", "/users/3/deactivate", "/deactivateUser", "/pay/", "/pay?invoice=3", "/pay/now", "/pay-now", "/orders/7/pay-now", "/pay-invoice/3", "/doLogout", "/userLogout", "/userSignOff?x=1"]) expect(DANGEROUS.test(path), path).toBe(true);
    });
});

describe("address patterns (one cap per pattern)", () => {
    it("a routing parameter's value names the page; a page number does not", () => {
        const at = (p: string) => urlPattern(`http://h${p}`);
        expect(at("/index.php?route=account/order")).not.toBe(at("/index.php?route=product/category"));
        expect(at("/app?page=orders")).not.toBe(at("/app?page=users"));
        expect(at("/Default.aspx?view=invoices")).not.toBe(at("/Default.aspx?view=customers"));
        expect(at("/list?page=2")).toBe(at("/list?page=3"));
        expect(at("/index.php?route=product/product&product_id=40")).toBe(at("/index.php?route=product/product&product_id=41"));
        expect(at("/index.php?route=order/7")).toBe(at("/index.php?route=order/8"));
        expect(at("/search?q=shoes")).toBe(at("/search?q=hats"));
        // A random value under a routing name is a cache-buster: one pattern, so the per-pattern cap still holds.
        expect(at("/x?r=a8f3c1")).toBe(at("/x?r=b77e02"));
    });
});

describe("one address per page", () => {
    it("drops campaign and click tags, so a page linked with them is read once, and keeps the rest of the query as written", () => {
        const at = (p: string) => normalizeUrl(p, "http://h/");
        expect(at("/pricing?utm_source=nav&utm_medium=header")).toBe(at("/pricing"));
        expect(at("/pricing?gclid=abc123&fbclid=x")).toBe("http://h/pricing");
        expect(at("/index.php?route=account/order&utm_campaign=mail")).toBe("http://h/index.php?route=account/order");
        expect(at("/search?q=utm_source")).toBe("http://h/search?q=utm_source");
    });
});

describe("which records fill a pattern's cap (bench-practice-6)", () => {
    it("opens orders in different states before a second one in a state already seen", () => {
        // The account page lists the newest first: three pending orders, then a shipped and a delivered one. Cap 3.
        const rows: Array<[number, string]> = [[1007, "pending"], [1006, "pending"], [1005, "pending"], [1002, "shipped"], [1001, "delivered"]];
        const queue = rows.map(([id, status]) => ({ url: `http://h/orders/${id}`, pat: urlPattern(`http://h/orders/${id}`), row: `Order ${id} (${status}) · Download invoice` }));
        const opened: typeof queue = [];
        while (queue.length && opened.length < 3) opened.push(queue.splice(nextIndex(queue, opened), 1)[0]!);
        expect(opened.map((o) => /\((\w+)\)/.exec(o.row)![1])).toEqual(["pending", "shipped", "delivered"]);
    });
    it("keeps the order the links came in when every row is alike, or the address is of another pattern", () => {
        const q = [{ pat: "/products/{id}" }, { pat: "/orders/{id}", row: "Order 2 (shipped)" }, { pat: "/products/{id}" }];
        expect(nextIndex(q, [{ pat: "/products/{id}" }])).toBe(0);
        expect(nextIndex(q, [])).toBe(0);
    });
});

describe("downloads and captchas in the crawl's run log (bench-practice-10)", () => {
    const ctxWith = (events: EngineEvent[]) => ({ emit: (e: EngineEvent) => events.push(e) }) as unknown as EngineContext;
    it("a link that starts a download is not a page that failed to load", async () => {
        const events: EngineEvent[] = [];
        const page = {
            on: () => undefined,
            off: () => undefined,
            url: () => "about:blank",
            goto: async () => {
                throw new Error("page.goto: Download is starting\nCall log: navigating to http://h/api/account/invoice/1001");
            },
        };
        const session = { page, context: { request: { get: async () => Promise.reject(new Error("no sitemap")) } }, network: { setCurrentPage: () => undefined }, lostReason: () => undefined } as unknown as BrowserSession;
        const result = await crawl(session, ctxWith(events), { startUrl: "http://h/api/account/invoice/1001", maxPages: 5, maxDepth: 1, maxPerPattern: 3 });
        expect(result.pages).toEqual([]);
        expect(events.filter((e) => e.kind === "page_failed")).toEqual([]);
    });
    it("a captcha page is reported once a run, though every identity's crawl meets it", () => {
        const events: EngineEvent[] = [];
        const ctx = ctxWith(events);
        for (let i = 0; i < 5; i++) sayCaptcha(ctx, "reCAPTCHA", "http://h/captcha");
        sayCaptcha(ctx, "reCAPTCHA", "http://h/contact");
        expect(events.map((e) => (e.data as { url: string }).url)).toEqual(["http://h/captcha", "http://h/contact"]);
        sayCaptcha(ctxWith(events), "reCAPTCHA", "http://h/captcha");
        expect(events).toHaveLength(3);
    });
});
