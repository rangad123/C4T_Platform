/**
 * Bug Triage fact extraction (src/platform/triage/extract.ts), ported from Crowd4Test's triage extract tests: nothing is invented, and
 * error signatures, addresses, endpoints and stack frames are normalised so the same failure compares equal.
 */
import { describe, expect, it } from "vitest";
import {
    extractEndpoints,
    extractErrorSignature,
    extractFacts,
    extractStackFrames,
    extractUrls,
    parseEnvironment,
    type TriageBugText,
} from "../../../src/platform/triage/extract.js";
import { matchFactsOf, type TriageBugInput } from "../../../src/platform/triage/analyse.js";
import { scoreDeterministic } from "../../../src/platform/triage/score.js";

function bug(over: Partial<TriageBugText> = {}): TriageBugText {
    return {
        id: "b1",
        title: "Checkout fails when applying a coupon",
        description: "Applying the coupon SAVE10 on the cart page shows an error and the total is unchanged.",
        steps: "1. Log in as a returning customer\n2. Add any item to the cart\n3. Enter SAVE10 and press Apply",
        expected: "The total drops by 10 percent.",
        actual: 'A red banner says "Something went wrong" and the total is unchanged.',
        environment: null,
        area: null,
        ...over,
    };
}

describe("extractFacts never invents", () => {
    it("leaves the environment empty and flags it when the bug states none", () => {
        const f = extractFacts(bug());
        expect(f.environment).toEqual({ text: null, browser: null, browserVersion: null, os: null, osVersion: null, device: null });
        expect(f.missingInfo).toEqual(["environment"]);
        expect(f.errorSignature).toBeNull();
        expect(f.stackFrames).toEqual([]);
        expect(f.endpoints).toEqual([]);
        expect(f.components).toEqual([]);
    });

    it("flags steps, expected and actual when left empty or as placeholders", () => {
        const f = extractFacts(bug({ steps: "", expected: "N/A", actual: null, description: "-" }));
        expect(f.missingInfo).toEqual(expect.arrayContaining(["steps", "expected", "actual"]));
    });

    it("treats a dash a spreadsheet export puts in an empty cell (hyphen, en or em dash) as not given", () => {
        for (const dash of ["-", "–", "—", "——"]) {
            expect(extractFacts(bug({ environment: dash, steps: dash })).missingInfo).toEqual(expect.arrayContaining(["environment", "steps"]));
            expect(parseEnvironment(dash).text).toBeNull();
        }
    });

    it("does not change the bug", () => {
        const input = bug({ actual: "TypeError: x is not a function" });
        const copy = JSON.parse(JSON.stringify(input));
        extractFacts(input);
        expect(input).toEqual(copy);
    });
});

describe("environment", () => {
    it("reads browser, OS and device out of the one environment text", () => {
        expect(parseEnvironment("Chrome 120.0.6099 on Windows 11")).toMatchObject({
            browser: "Chrome",
            browserVersion: "120.0.6099",
            os: "Windows",
            osVersion: "11",
            device: null,
        });
        expect(parseEnvironment("iPhone 14 Pro, iOS 17.2.1, Safari")).toMatchObject({
            browser: "Safari",
            browserVersion: null,
            os: "iOS",
            osVersion: "17.2.1",
            device: "iPhone 14 Pro",
        });
    });

    it("keeps text it cannot read as stated, so the environment is not missing", () => {
        const f = extractFacts(bug({ environment: "Staging, build 881" }));
        expect(f.environment).toEqual({ text: "Staging, build 881", browser: null, browserVersion: null, os: null, osVersion: null, device: null });
        expect(f.missingInfo).not.toContain("environment");
    });
});

describe("error signature", () => {
    it("normalises a JS exception so ids and numbers do not split duplicates; the property read stays", () => {
        expect(extractErrorSignature("Console shows: Uncaught TypeError: Cannot read properties of undefined (reading 'total') at cart.js:120")).toBe(
            "typeerror: cannot read properties of undefined (reading 'total') at cart.js:#",
        );
        expect(extractErrorSignature("TypeError: Cannot read properties of undefined (reading 'items')")).toBe(
            "typeerror: cannot read properties of undefined (reading 'items')",
        );
    });

    it("collapses order ids and numbers in a Java exception message", () => {
        const a = extractErrorSignature("java.lang.IllegalStateException: Order 48213 not found for user 7f3c9a2b4e1d");
        expect(a).toBe("java.lang.illegalstateexception: order # not found for user <hex>");
        expect(extractErrorSignature("java.lang.IllegalStateException: Order 991 not found for user 0a9b8c7d6e5f")).toBe(a);
    });

    it("reads HTTP failure statuses only when the text says it is a status", () => {
        expect(extractErrorSignature("The save button returns 500 Internal Server Error")).toBe("http 500 internal server error");
        expect(extractErrorSignature("Network tab: status code 404")).toBe("http 404");
        expect(extractErrorSignature("The cart shows 404 items")).toBeNull();
        expect(extractErrorSignature("Price shows 499 instead of 449")).toBeNull();
    });

    it("reads browser and system error codes, not ticket references", () => {
        expect(extractErrorSignature("Page shows ERR_CONNECTION_REFUSED after login")).toBe("err_connection_refused");
        expect(extractErrorSignature("Upload log: ECONNRESET while sending")).toBe("econnreset");
        expect(extractErrorSignature("Same as BUG-2026-00417 and PROJ-1234")).toBeNull();
    });

    it("prefers the actual result over the description", () => {
        const f = extractFacts(
            bug({ description: "Earlier we saw ERR_NETWORK_CHANGED on this page.", actual: "RangeError: Maximum call stack size exceeded" }),
        );
        expect(f.errorSignature).toBe("rangeerror: maximum call stack size exceeded");
    });
});

describe("urls, endpoints, components", () => {
    it("collapses ids in paths and drops query strings", () => {
        expect(extractUrls("Open https://Shop.Example.com/orders/48213/invoice?download=1 and https://shop.example.com/orders/99/invoice.")).toEqual([
            "https://shop.example.com/orders/:id/invoice",
        ]);
    });

    it("takes endpoints only where a method is named", () => {
        expect(extractEndpoints("Network tab: POST /api/v1/cart/clx9k2m3n0000abcd1234efgh/coupons -> 500. Page https://shop.example.com/cart")).toEqual([
            "POST /api/v1/cart/:id/coupons",
        ]);
    });

    it("builds components from the area and path segments only", () => {
        const f = extractFacts(bug({ area: "Checkout", actual: "POST /api/cart/12/coupons failed with HTTP 500" }));
        expect(f.components).toEqual(["checkout", "cart", "coupons"]);
        expect(f.endpoints).toEqual(["POST /api/cart/:id/coupons"]);
    });
});

describe("stack frames", () => {
    it("keeps the top five frames without line numbers or bundle hashes", () => {
        const trace = [
            'TypeError: Cannot read properties of null (reading "id")',
            "    at applyCoupon (https://shop.example.com/static/js/main.3f9a1c2b.js:2:41822)",
            "    at onClick (https://shop.example.com/static/js/main.3f9a1c2b.js:2:39001)",
            "    at HTMLButtonElement.dispatch (https://shop.example.com/static/js/vendor.88aa77bb.js:1:5012)",
            "    at https://shop.example.com/static/js/vendor.88aa77bb.js:1:4800",
            "    at invokeGuarded (react-dom.js:4161:14)",
            "    at batchedUpdates (react-dom.js:9001:7)",
        ].join("\n");
        expect(extractStackFrames(trace)).toEqual([
            "applyCoupon (/static/js/main.<hash>.js)",
            "onClick (/static/js/main.<hash>.js)",
            "HTMLButtonElement.dispatch (/static/js/vendor.<hash>.js)",
            "invokeGuarded (react-dom.js)",
            "batchedUpdates (react-dom.js)",
        ]);
    });

    it("two different crashes in one minified bundle are not exact duplicates", () => {
        const crash = (id: string, page: string, steps: string, col: number) =>
            ({
                ...bug({
                    id,
                    steps,
                    actual: [
                        `Broken on https://shop.example.com/${page}`,
                        "Uncaught TypeError: Cannot read properties of undefined (reading 'price')",
                        `    at https://shop.example.com/static/js/main.3f9a1c2b.js:2:${col}`,
                        `    at a (https://shop.example.com/static/js/main.3f9a1c2b.js:2:${col + 500})`,
                        "    at Object.e (https://shop.example.com/static/js/vendor.88aa77bb.js:1:4800)",
                    ].join("\n"),
                }),
                duplicateOf: null,
            }) as unknown as TriageBugInput;
        const a = crash("a", "cart", "1. Open the cart\n2. Change the quantity of an item", 11873);
        const b = crash("b", "profile", "1. Open the profile\n2. Upload a new photo and save", 20411);
        const fa = extractFacts(a);
        expect(fa.stackFrames).toEqual([]);
        expect(fa.urls).toEqual(["https://shop.example.com/cart"]);
        expect(fa.components).toEqual(["cart"]);
        expect(scoreDeterministic(matchFactsOf(a), matchFactsOf(b))?.kind).not.toBe("EXACT_DUPLICATE");
    });

    it("reads Java and Python frames, from one trace only", () => {
        expect(extractStackFrames("at com.shop.cart.CouponService.apply(CouponService.java:88)\n")).toEqual([
            "com.shop.cart.CouponService.apply (CouponService.java)",
        ]);
        expect(extractStackFrames('Traceback:\n  File "/srv/app/cart/views.py", line 42, in apply_coupon\n')).toEqual([
            "apply_coupon (/srv/app/cart/views.py)",
        ]);
        expect(extractStackFrames("    at applyCoupon (cart.js:10:2)", "    at oldHandler (legacy.js:1:1)")).toEqual(["applyCoupon (cart.js)"]);
        expect(extractStackFrames("Click at the top of the page and wait.")).toEqual([]);
    });
});
