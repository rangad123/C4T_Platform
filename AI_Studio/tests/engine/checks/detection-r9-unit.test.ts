/**
 * Round 9 detection lane: rule checks that touched what they must not, judged too little, or flagged a correct header. Expected values
 * come from the intended behaviour. No browser, no AI: the checks' own helpers run against stand-in pages.
 */
import type { Page } from "@playwright/test";
import { describe, expect, it } from "vitest";
import { loadHealthRuntime } from "../../../src/engine/health/checks.js";
import { loadInputRuntime } from "../../../src/engine/inputs/checks.js";
import { evaluateSecurity } from "../../../src/engine/security/checks.js";
import { loadContractRuntime } from "../../../src/engine/contracts/check.js";
import { apiOnAmount } from "../../../src/engine/findings/expectation.js";
import { TestSpecSchema } from "../../../src/engine/spec/schema.js";

describe("noBrokenLinks never requests a link that signs out or is not a GET", () => {
    // A signed-in page: the link check's requests carry the page's own session, so a GET to a sign-out address ends it for the run.
    const anchors: Array<{ href: string; method?: string }> = [
        { href: "https://shop.test/index.php?route=account/logout" }, // OpenCart
        { href: "https://shop.test/users/sign_out" }, // Devise
        { href: "https://shop.test/Account/LogOff" }, // ASP.NET
        { href: "https://shop.test/posts/7", method: "delete" }, // Rails link_to ..., method: :delete
        { href: "https://shop.test/go" }, // redirects to the sign-out address
        { href: "https://shop.test/index.php?route=product/category&path=20" },
        { href: "https://shop.test/posts/8" },
    ];
    const run = async () => {
        const asked: string[] = [];
        const answer = (url: string) => {
            const u = new URL(url);
            if (u.pathname.startsWith("/aitp-missing-")) return { status: () => 404, headers: () => ({}) };
            if (u.pathname === "/go") return { status: () => 302, headers: () => ({ location: "/index.php?route=account/logout" }) };
            return { status: () => 200, headers: () => ({}) };
        };
        const el = (a: { href: string; method?: string }) => ({ href: a.href, getAttribute: (k: string) => (k === "href" ? a.href : k === "data-method" ? (a.method ?? null) : null) });
        const page = {
            url: () => "https://shop.test/account",
            waitForLoadState: async () => undefined,
            $$eval: async (sel: string, fn: (els: unknown[]) => unknown) => (sel === "a[href]" ? fn(anchors.map(el)) : []),
            evaluate: async () => [],
            request: {
                head: async (url: string) => (asked.push(url), answer(url)),
                get: async (url: string) => (asked.push(url), answer(url)),
            },
        } as unknown as Page;
        await loadHealthRuntime().healthAssert(page, { origin: "https://shop.test", errors: [], failed: [], insecure: [] }, "noBrokenLinks");
        return asked.filter((u) => !u.includes("/aitp-missing-"));
    };

    it("sign-out addresses in the query, with an underscore or as LogOff, a data-method link, and a redirect to sign-out are not requested", async () => {
        const asked = await run();
        expect(asked.filter((u) => /logout|sign_out|logoff/i.test(u))).toEqual([]);
        expect(asked).not.toContain("https://shop.test/posts/7");
    });
    it("ordinary links, query addresses included, are still checked", async () => {
        const asked = await run();
        expect(asked).toEqual(expect.arrayContaining(["https://shop.test/index.php?route=product/category&path=20", "https://shop.test/posts/8", "https://shop.test/go"]));
    });
});

describe("a health check through a journey keeps a server error of a submission on the page it ends on", () => {
    it("a POST answered 500 stays; a POST refused with 422 is the journey's own", () => {
        const rt = loadHealthRuntime();
        const on: Record<string, Array<(x: unknown) => void>> = {};
        const page = { url: () => "https://shop.test/checkout", on: (e: string, f: (x: unknown) => void) => (on[e] ??= []).push(f), mainFrame: () => null } as unknown as Page;
        const health = rt.installHealthCollector(page, "https://shop.test");
        const answer = (u: string, status: number) => ({ url: () => u, status: () => status, frame: () => null, request: () => ({ resourceType: () => "fetch", method: () => "POST" }) });
        on.response?.forEach((f) => f(answer("https://shop.test/api/coupons", 500)));
        on.response?.forEach((f) => f(answer("https://shop.test/api/coupons/check", 422)));
        rt.healthOnlyPage(health, "/checkout");
        expect(health.failed).toEqual([expect.objectContaining({ method: "POST", status: 500, where: "/api/coupons" })]);
    });
});

/** A search page with one GET form; `fields` are its text fields in order, `onClick` runs when the form is sent. */
function searchPage(o: { url: string; fields: Array<{ visible: boolean }>; onClick?: (emit: (url: string, status: number) => void) => void; markup?: boolean }) {
    const handlers: Record<string, Array<(x: unknown) => void>> = {};
    const emit = (url: string, status: number) => (handlers.response ?? []).forEach((h) => h({ status: () => status, url: () => url, request: () => ({ timing: () => ({ startTime: Date.now() }) }) }));
    const field = (i: number) => {
        const visible = o.fields[i]!.visible;
        return {
            isVisible: async () => visible,
            isEditable: async () => visible,
            // Playwright waits for a hidden field to show, then times out.
            fill: async () => {
                if (!visible) throw new Error("locator.fill: Timeout 5000ms exceeded.");
            },
            press: async () => undefined,
            waitFor: async () => undefined,
        };
    };
    const fields = { count: async () => o.fields.length, nth: (i: number) => field(i), first: () => field(0) };
    const button = { count: async () => 1, click: async () => o.onClick?.(emit) };
    const form = { locator: (sel: string) => (sel.startsWith("button") ? { first: () => button } : fields) };
    let evaluations = 0;
    const page = {
        url: () => o.url,
        on: (k: string, h: (x: unknown) => void) => void (handlers[k] ??= []).push(h),
        off: (k: string, h: (x: unknown) => void) => void (handlers[k] = (handlers[k] ?? []).filter((x) => x !== h)),
        goto: async () => undefined,
        waitForLoadState: async () => undefined,
        waitForTimeout: async () => undefined,
        locator: () => ({ nth: () => form }),
        // 1: the forms; 2: was the page blank before; then each probe's state.
        evaluate: async () => (++evaluations === 1 ? [{ index: 0, method: "get", label: "q", text: true, upload: false }] : evaluations === 2 ? false : { markup: o.markup === true, blank: false }),
    };
    return page as unknown as Page;
}

describe("input handling probes", () => {
    const rt = loadInputRuntime();

    it("a hidden field (a honeypot) before the search box does not stop every probe: the echoed markup is found", async () => {
        const page = searchPage({ url: "https://shop.test/search", fields: [{ visible: false }, { visible: true }], markup: true });
        await expect(rt.inputAssert(page, "safe nolimits")).rejects.toThrow(/shows what you type as page markup/);
    });

    it("a server error from the site's api. subdomain is the form's answer; another site's is not", async () => {
        const fromApi = searchPage({ url: "https://www.shop.test/search", fields: [{ visible: true }], onClick: (emit) => emit("https://api.shop.test/v1/search", 500) });
        await expect(rt.inputAssert(fromApi, "safe nolimits")).rejects.toThrow(/makes the server fail \(HTTP 500\)/);
        const elsewhere = searchPage({ url: "https://www.shop.test/search", fields: [{ visible: true }], onClick: (emit) => emit("https://widgets.other.test/feed", 500) });
        await expect(rt.inputAssert(elsewhere, "safe nolimits")).resolves.toBeUndefined();
    });
});

describe("API contract strings are read as the schema defines them", () => {
    const { contractAssert } = loadContractRuntime();
    const check = (value: string, schema: object) => {
        try {
            contractAssert({ name: value }, { type: "object", properties: { name: { type: "string", ...schema } } });
            return undefined;
        } catch (e) {
            return (e as Error).message;
        }
    };
    it("a Unicode pattern (\\p{L}) matches letters, and still refuses digits", () => {
        expect(check("José", { pattern: "^[\\p{L} '-]+$" })).toBeUndefined();
        expect(check("J0sé", { pattern: "^[\\p{L} '-]+$" })).toMatch(/does not match the documented pattern/);
        // A pattern written for the plain dialect (\- outside a class) is still read.
        expect(check("AB-12", { pattern: "^[A-Z]{2}\\-\\d+$" })).toBeUndefined();
    });
    it("a length counts characters: three emoji fit a maximum of 3, four do not", () => {
        expect(check("😀😀😀", { maxLength: 3 })).toBeUndefined();
        expect(check("😀😀😀😀", { maxLength: 3 })).toMatch(/longer than the documented maximum of 3/);
    });
});

describe("the API amount comparison reads amounts, not counts or ids", () => {
    const spec = TestSpecSchema.parse({
        testId: "WEB-001",
        title: "Cart total",
        kind: "web",
        source: { origin: "browser-agent" },
        steps: [
            { action: "navigate", url: "/cart" },
            { action: "assert", check: "text", locator: { by: "testId", value: "cart-total" }, expected: "$21.00", source: "expected:1" },
        ],
    });
    const read = (body: object) => [{ step: 1, method: "GET", path: "/api/cart", status: 200, body: JSON.stringify(body) }];
    it("a paged answer's totalCount or totalItems, or a priceListId, neither holds nor lacks the amount", () => {
        expect(apiOnAmount(spec.steps, "expected:1", read({ totalCount: 2 }))).toBeUndefined();
        expect(apiOnAmount(spec.steps, "expected:1", read({ totalItems: 2100, priceListId: 21 }))).toBeUndefined();
    });
    it("a total, in units or cents, or a discount still does", () => {
        expect(apiOnAmount(spec.steps, "expected:1", read({ totalCount: 2, total: 21 }))).toBe("holds");
        expect(apiOnAmount(spec.steps, "expected:1", read({ discount: 2100 }))).toBe("holds");
        expect(apiOnAmount(spec.steps, "expected:1", read({ totalCount: 2, total: 18 }))).toBe("lacks");
    });
});

describe("security headers", () => {
    const call = (hsts: string) => ({
        status: 200,
        url: "https://shop.test/",
        text: "",
        headers: { "content-security-policy": "default-src 'self'", "x-frame-options": "DENY", "x-content-type-options": "nosniff", "referrer-policy": "no-referrer", "strict-transport-security": hsts },
    });
    it("a quoted HSTS max-age of a year is long enough; a short one is still flagged", async () => {
        expect(await evaluateSecurity("securityHeaders", [call('max-age="31536000"; includeSubDomains')])).toBeUndefined();
        expect(await evaluateSecurity("securityHeaders", [call('max-age="600"')])).toMatch(/lasts under 6 months/);
    });
});
