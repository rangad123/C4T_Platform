/**
 * Page checks judged against the page's own site, without a browser: the health runtime (the exact helper generated scripts carry) on a
 * fake Playwright page that emits response / console / pageerror events, and the "Still on <page>" address step as a script renders it.
 */
import type { Page } from "@playwright/test";
import { describe, expect, it } from "vitest";
import { notReachedReason, stayedStep } from "../../../src/engine/a11y/specs.js";
import { renderScript } from "../../../src/engine/generators/index.js";
import { healthCheckOf, loadHealthRuntime, type HealthCheck } from "../../../src/engine/health/checks.js";
import { SETTLE_HELPER_SOURCE } from "../../../src/engine/responsive/settle.js";
import { TestSpecSchema } from "../../../src/engine/spec/schema.js";
import { VISION_HELPER_SOURCE } from "../../../src/engine/vision/capture.js";
import type { ScriptRun } from "../../../src/engine/validation/runner.js";

type Answer = { status: number; location?: string };

/** What the page shows: its broken pictures, its header and menu links, and, per address opened in a tab, its title and first heading. */
type Shown = { brokenImages?: Array<{ src: string; alt: string }>; menuLinks?: string[]; render?: (url: string) => { title: string; h1: string } };

function fakePage(pageUrl: string, links: Record<string, Answer> = {}, shown: Shown = {}) {
    const handlers: Record<string, Array<(x: unknown) => void>> = {};
    const answer = async (url: string) => {
        const a = links[url] ?? { status: 200 };
        return { status: () => a.status, headers: () => (a.location ? { location: a.location } : {}) };
    };
    const render = shown.render ?? (() => ({ title: "Shop", h1: "Welcome" }));
    let at = "";
    const tab = { goto: async (url: string) => void opened.push((at = url)), waitForSelector: async () => undefined, evaluate: async () => render(at), close: async () => undefined };
    const page = {
        mainFrame: () => MAIN,
        on: (event: string, fn: (x: unknown) => void) => void (handlers[event] ??= []).push(fn),
        waitForLoadState: async () => undefined,
        url: () => pageUrl,
        $$eval: async (selector: string) => (selector === "a[href]" ? Object.keys(links).map((href) => ({ raw: new URL(href).pathname, href, method: "get" })) : (shown.menuLinks ?? [])),
        evaluate: async () => shown.brokenImages ?? [],
        context: () => ({ newPage: async () => tab }),
        request: { head: answer, get: answer },
    };
    return { page: page as unknown as Page, emit: (event: string, x: unknown) => handlers[event]?.forEach((fn) => fn(x)) };
}
/** The addresses the last fake page opened in a tab. */
const opened: string[] = [];
const MAIN = { name: "main frame" };
const response = (url: string, status: number, resourceType = "fetch", html = "", frame: object = MAIN) => ({ url: () => url, status: () => status, frame: () => frame, text: async () => html, request: () => ({ method: () => "GET", resourceType: () => resourceType }) });
const consoleError = (text: string, url: string, lineNumber?: number) => ({ type: () => "error", text: () => text, location: () => ({ url, lineNumber }) });
const thrown = (message: string, ...frames: string[]) => ["pageerror", Object.assign(new Error(message), { stack: `TypeError: ${message}\n${frames.map((f) => `    at x (${f})`).join("\n")}` })] as [string, unknown];

/** The check's failure message, or undefined when it passes. */
async function check(collectorOrigin: string, pageUrl: string, name: HealthCheck, events: Array<[string, unknown]>, links?: Record<string, Answer>, shown?: Shown) {
    const rt = loadHealthRuntime();
    const { page, emit } = fakePage(pageUrl, links, shown);
    const health = rt.installHealthCollector(page, collectorOrigin);
    for (const [event, x] of events) emit(event, x);
    return rt.healthAssert(page, health, name).then(
        () => undefined,
        (e: Error) => e.message,
    );
}

describe("health checks judge the page's own site", () => {
    it("count a failed request to the app's api. subdomain and to the www. address the site moved to", async () => {
        const api = await check("https://www.shop.test", "https://www.shop.test/", "noFailedRequests", [["response", response("https://api.shop.test/v1/cart", 500)]]);
        expect(api).toContain("- [high] GET api.shop.test/v1/cart returned HTTP 500");
        // A re-run takes the address the person entered; the site answers from www. over https.
        const moved = await check("http://shop.test", "https://www.shop.test/", "noFailedRequests", [["response", response("https://www.shop.test/api/prices", 500)]]);
        expect(moved).toContain("returned HTTP 500");
        // Another site's failure is not this site's.
        expect(await check("https://www.shop.test", "https://www.shop.test/", "noFailedRequests", [["response", response("https://cdn.other.net/x.js", 500, "script")]])).toBeUndefined();
    });

    it("check links to the www. address the site moved to", async () => {
        const msg = await check("https://shop.test", "https://www.shop.test/", "noBrokenLinks", [], { "https://www.shop.test/missing": { status: 404 } });
        expect(msg).toContain("1 link on this page is broken (checked 1)");
        expect(msg).toContain("/missing returned HTTP 404");
    });

    it("count every port of the app's IP address or localhost as its own site (owner decision r8-3), and another address as another site", async () => {
        expect(await check("http://127.0.0.1:5217", "http://127.0.0.1:5217/", "noFailedRequests", [["response", response("http://127.0.0.2:1/x", 500)]])).toBeUndefined();
        expect(await check("http://localhost:3000", "http://localhost:3000/", "noFailedRequests", [["response", response("http://localhost:3000/x", 500)]])).toContain("HTTP 500");
    });

    it("ignore a background call refused to a visitor (401 / 403), but not a page that answers 401", async () => {
        expect(await check("https://shop.test", "https://shop.test/", "noFailedRequests", [["response", response("https://shop.test/api/user", 401, "fetch")], ["response", response("https://shop.test/api/me", 403, "xhr")]])).toBeUndefined();
        expect(await check("https://shop.test", "https://shop.test/", "noFailedRequests", [["response", response("https://shop.test/account", 401, "document")]])).toContain("- [medium] GET /account returned HTTP 401");
        expect(await check("https://shop.test", "https://shop.test/", "noFailedRequests", [["response", response("https://shop.test/api/cart", 404, "fetch")]])).toContain("HTTP 404");
    });

    it("ignore errors that come from another site's script, and keep the page's own", async () => {
        const youtube = "https://www.youtube.com/s/player/abc/www-widgetapi.vflset/www-widgetapi.js";
        expect(await check("https://www.shop.test", "https://www.shop.test/", "noConsoleErrors", [["console", consoleError("player error", youtube)]])).toBeUndefined();
        expect(await check("https://www.shop.test", "https://www.shop.test/", "noConsoleErrors", [["pageerror", Object.assign(new Error("boom"), { stack: `Error: boom\n    at x (${youtube}:1:2)` })]])).toBeUndefined();
        expect(await check("https://www.shop.test", "https://www.shop.test/", "noConsoleErrors", [["console", consoleError("own error", "https://static.shop.test/app.js")]])).toContain("console.error: own error");
        // The site's own code anywhere in the stack makes it the page's error (its handler called through a library on a CDN).
        const own = await check("https://www.shop.test", "https://www.shop.test/", "noConsoleErrors", [["pageerror", Object.assign(new Error("own boom"), { stack: `Error: own boom\n    at x (https://cdn.jsdelivr.net/npm/lib.js:1:2)\n    at y (https://www.shop.test/app.js:3:4)` })]]);
        expect(own).toContain("Uncaught error: own boom");
    });

    it("count a host the page's HTML loads a <script src> from as the site's (the app's bundle on a CDN), but not a frame's or a widget's", async () => {
        const bundle = "https://acme-static.s3.amazonaws.com/app/main.js";
        const html = `<!doctype html><script src="${bundle}"></script><script src="https://www.googletagmanager.com/gtm.js"></script>`;
        const doc = response("https://app.acme.test/", 200, "document", html);
        const fromBundle: Array<[string, unknown]> = [["response", doc], ["pageerror", Object.assign(new Error("bundle boom"), { stack: `Error: bundle boom\n    at x (${bundle}:1:2)` })], ["console", consoleError("bundle said no", bundle)]];
        const msg = await check("https://app.acme.test", "https://app.acme.test/", "noConsoleErrors", fromBundle);
        expect(msg).toContain("Uncaught error: bundle boom");
        expect(msg).toContain("console.error: bundle said no");
        // A chat widget a snippet adds later, and a script of an embedded frame's HTML, are another site's.
        const widget = "https://widget.chat.test/w.js";
        const frameDoc = response("https://www.youtube.com/embed/x", 200, "document", `<script src="${widget}"></script>`, { name: "frame" });
        expect(await check("https://app.acme.test", "https://app.acme.test/", "noConsoleErrors", [["response", doc], ["response", frameDoc], ["console", consoleError("widget error", widget)]])).toBeUndefined();
    });

    it("count only scripts and styles of such a host: a vendor's pictures and calls are not this site's, and its script is said as another host's", async () => {
        const doc = response("https://shop.test/", 200, "document", '<script src="https://vendor.test/w.js"></script>');
        const fails = (type: string, ...more: Array<[string, unknown]>) => check("https://shop.test", "https://shop.test/", "noFailedRequests", [["response", doc], ["response", response("https://vendor.test/x", 500, type)], ...more]);
        for (const type of ["image", "fetch", "xhr"]) expect(await fails(type), type).toBeUndefined();
        expect(await fails("stylesheet")).toContain("1 request to this site failed\n- [high] GET vendor.test/x returned HTTP 500");
        const script = await fails("script");
        expect(script).toBe("Page health check failed: 1 script from another host did not load\n- [high] Script from another host: GET vendor.test/x returned HTTP 500");
        expect(healthCheckOf(script!)).toBe("noFailedRequests");
        expect(await fails("script", ["response", response("https://shop.test/api", 500)])).toContain("1 request to this site failed and 1 script from another host did not load");
    });

    it("do not list a resource blocked for being insecure again as a failed request; another failure stays", async () => {
        const request = (url: string, errorText = "") => ({ url: () => url, method: () => "GET", resourceType: () => "script", failure: () => ({ errorText }) });
        const events: Array<[string, unknown]> = [
            ["request", request("http://shop.test/old.js")],
            ["requestfailed", request("http://shop.test/old.js", "mixed-content")],
            ["requestfailed", request("https://shop.test/app.js", "net::ERR_CONNECTION_REFUSED")],
        ];
        expect(await check("https://shop.test", "https://shop.test/", "noMixedContent", events)).toContain("- [medium] http://shop.test/old.js");
        expect(await check("https://shop.test", "https://shop.test/", "noFailedRequests", events)).toBe("Page health check failed: 1 request to this site failed\n- [high] GET /app.js failed (net::ERR_CONNECTION_REFUSED)");
    });

    it("follow a link's redirect within the site and judge where it lands", async () => {
        const msg = await check("https://shop.test", "https://shop.test/", "noBrokenLinks", [], {
            "https://shop.test/docs": { status: 301, location: "/en/docs" },
            "https://shop.test/en/docs": { status: 404 },
        });
        expect(msg).toContain("- [medium] /docs returned HTTP 404");
        // A redirect that lands on a page (the sign-in page) is fine.
        expect(await check("https://shop.test", "https://shop.test/", "noBrokenLinks", [], { "https://shop.test/account": { status: 302, location: "/login?next=/account" } })).toBeUndefined();
    });
});

describe("health checks on real-world pages", () => {
    const shop = "https://shop.test";
    const agent = "https://js-agent.newrelic.com/nr-spa-1.2.3.min.js";

    it("report the app's errors on a page with an error-monitoring agent, which wraps its timers and console", async () => {
        const events = [thrown("Cannot read properties of undefined (reading 'total')", "https://shop.test/app.js:1:40", `${agent}:2:900`), ["console", consoleError("Checkout config failed to load", agent)]] as Array<[string, unknown]>;
        const msg = await check(shop, `${shop}/`, "noConsoleErrors", events);
        expect(msg).toContain("2 JavaScript errors were reported on this page");
        expect(msg).toContain("Uncaught error: Cannot read properties of undefined (reading 'total')");
        expect(msg).toContain("console.error: Checkout config failed to load");
        // Thrown inside the agent's own file is the agent's.
        expect(await check(shop, `${shop}/`, "noConsoleErrors", [thrown("agent broke", `${agent}:1:5`)])).toBeUndefined();
        // A tag's error that passes through the agent's wrapper names the tag's host: not the page's.
        expect(await check(shop, `${shop}/`, "noConsoleErrors", [["console", consoleError("Failed to load https://www.googletagmanager.com/gtm.js?id=GTM-X1", agent)]])).toBeUndefined();
    });

    it("say which of the site's scripts and which line an error came from", async () => {
        const msg = await check(shop, `${shop}/`, "noConsoleErrors", [thrown("total is undefined", "https://cdn.jsdelivr.net/npm/lib.js:9:9", "https://shop.test/app.js:1:40"), ["console", consoleError("no basket", "https://static.shop.test/js/cart.js", 11)]]);
        expect(msg).toContain("- [medium] Uncaught error: total is undefined (at /app.js:1)");
        expect(msg).toContain("- [medium] console.error: no basket (at static.shop.test/js/cart.js:12)");
    });

    it("do not count a payment or captcha widget loaded with a <script src> in the HTML as the app's own script, but do count its bundle on a CDN", async () => {
        const html = `<script src="https://js.stripe.com/v3/"></script><script src="https://d111.cloudfront.net/app.js"></script>`;
        const doc = ["response", response(`${shop}/checkout`, 200, "document", html)] as [string, unknown];
        expect(await check(shop, `${shop}/checkout`, "noConsoleErrors", [doc, ["console", consoleError("[PayWidget] Unrecognized integration option: 'locale'", "https://js.stripe.com/v3/")]])).toBeUndefined();
        expect(await check(shop, `${shop}/checkout`, "noConsoleErrors", [doc, thrown("bundle boom", "https://d111.cloudfront.net/app.js:1:2")])).toContain("Uncaught error: bundle boom");
    });

    it("on a single-page app (every address answers 200), report a link to a page that says it was not found", async () => {
        // The app's router knows /spa/ and /spa/about; every other address draws its "Page not found" view.
        const known: Record<string, string> = { "/spa/": "Acme", "/spa/about": "About us" };
        const render = (url: string) => ({ title: "Acme", h1: known[new URL(url).pathname] ?? "Page not found" });
        const links = { [`${shop}/spa/about`]: { status: 200 }, [`${shop}/spa/pricing-2023`]: { status: 200 } };
        const msg = await check(shop, `${shop}/spa/`, "noBrokenLinks", [], links, { render });
        expect(msg).toContain("1 link on this page is broken (checked 2)");
        expect(msg).toContain('- [medium] /spa/pricing-2023 shows a "not found" page');
        expect(msg).not.toContain("/spa/about");
    });

    it("on a single-page app, opens at most 5 links, and leaves the header's links to the home page's check", async () => {
        const render = (url: string) => ({ title: "Acme", h1: new URL(url).pathname === "/spa/" ? "Acme" : "Page not found" });
        const links = Object.fromEntries([...Array.from({ length: 7 }, (_, i) => `${shop}/spa/gone-${i}`), `${shop}/spa/menu-gone`].map((u) => [u, { status: 200 }]));
        opened.length = 0;
        const msg = await check(shop, `${shop}/spa/`, "noBrokenLinks", [], links, { render, menuLinks: [`${shop}/spa/menu-gone#top`] });
        expect(msg).toContain("5 links on this page are broken");
        expect(msg).not.toContain("menu-gone");
        expect(opened.filter((u) => u.includes("/spa/"))).toHaveLength(5);
        // The home page's own check opens the header's links.
        expect(await check(shop, `${shop}/`, "noBrokenLinks", [], { [`${shop}/spa/menu-gone`]: { status: 200 } }, { render, menuLinks: [`${shop}/spa/menu-gone`] })).toContain("menu-gone");
    });
});

describe("the 'Still on <page>' address step", () => {
    const spec = TestSpecSchema.parse({ testId: "WEB-001", title: "a11y /cart", kind: "web", type: "accessibility", steps: [{ action: "navigate", url: "/cart" }, ...stayedStep("/cart"), { action: "assert", check: "a11y" }] });
    const script = renderScript(spec, "playwright", { baseUrl: "https://shop.test" }).content;
    // The address the script checks, evaluated as the script would (a regex literal or a new RegExp call).
    const address = new Function(`return ${/toHaveURL\((.+)\);/.exec(script)![1]}`)() as RegExp;

    it("matches the page's path from its start, not the page named in a sign-in address", () => {
        expect(address.test("https://shop.test/login?redirect=/cart")).toBe(false);
        expect(address.test("https://shop.test/account/cart")).toBe(false);
        // A sign-in page under the page's own path (Django admin, Shopify accounts) is not the page.
        expect(address.test("https://shop.test/cart/login/?next=/cart/")).toBe(false);
        for (const at of ["https://shop.test/cart", "https://www.shop.test/cart/", "https://shop.test/cart?step=2", "https://shop.test/cart#top"]) expect(address.test(at), at).toBe(true);
    });

    it("pauses before reading the address, so an app that moves to its sign-in page after loading is caught", () => {
        expect(script.indexOf("waitForTimeout(")).toBeGreaterThan(script.indexOf("page.goto("));
        expect(script.indexOf("waitForTimeout(")).toBeLessThan(script.indexOf("toHaveURL("));
    });

    it("a check stopped there is 'not checked: needs a sign-in', naming the page", () => {
        const at = spec.steps.findIndex((s) => s.action === "assert" && s.check === "urlPattern");
        const run = { status: "failed", failedStepIndex: at, steps: [{ index: at, title: `${at + 1}. x`, status: "failed", error: "Expected pattern" }] } as unknown as ScriptRun;
        expect(notReachedReason(spec, run)).toMatch(/^Not checked: needs a sign-in\. Opening \/cart as a visitor led to another page/);
    });

    it("a page reached only through a journey names where it led, and does not ask for sign-in details", () => {
        const checkout = TestSpecSchema.parse({ ...spec, steps: [{ action: "navigate", url: "/checkout" }, ...stayedStep("/checkout"), { action: "assert", check: "a11y" }] });
        const at = checkout.steps.findIndex((s) => s.action === "assert" && s.check === "urlPattern");
        const failed = (landed: string) => ({ status: "failed", failedStepIndex: at, steps: [{ index: at, title: `${at + 1}. x`, status: "failed", error: `Error: expect(page).toHaveURL(expected) failed\n\nExpected pattern: /x/\nReceived string:  "${landed}"\nTimeout: 8000ms` }] }) as unknown as ScriptRun;
        const reason = notReachedReason(checkout, failed("https://shop.test/cart"))!;
        expect(reason).toMatch(/^Not checked: /);
        expect(reason).toContain("led to /cart");
        expect(reason).not.toContain("sign-in details");
        // Sent to the sign-in page: the sign-in advice stands.
        expect(notReachedReason(checkout, failed("https://shop.test/login?next=/checkout"))).toMatch(/^Not checked: needs a sign-in\./);
    });
});

describe("accessibility audits and AI screen pictures see the page as a visitor ends up seeing it", () => {
    const script = (check: "a11y" | "looksRight") =>
        renderScript(TestSpecSchema.parse({ testId: "WEB-001", title: "The home page", kind: "web", type: check === "a11y" ? "accessibility" : "visual", steps: [{ action: "navigate", url: "/" }, { action: "assert", check, expected: check === "a11y" ? "serious" : "" }] }), "playwright", { baseUrl: "https://shop.test" }).content;

    it("the AI screen picture is taken after the page was scrolled through and its fades stopped", async () => {
        // The script carries the settle step next to the picture helper (the a11y half runs in a11y.test.ts on /anim and /aos).
        expect(script("looksRight")).toContain(SETTLE_HELPER_SOURCE);
        const calls: string[] = [];
        const page = {
            waitForLoadState: async () => undefined,
            evaluate: async (_fn: unknown, arg?: unknown) => void calls.push(typeof arg === "string" && arg.includes("animation-duration:0s") ? "settle" : "evaluate"),
            viewportSize: () => null,
            screenshot: async () => void calls.push("screenshot"),
            url: () => "https://shop.test/",
            title: async () => "Home",
        };
        const capture = new Function(`${SETTLE_HELPER_SOURCE}\n${VISION_HELPER_SOURCE}\nreturn visionCapture;`)() as (...a: unknown[]) => Promise<void>;
        await capture(page, { attach: async () => undefined, annotations: [] }, 1, "The home page", null);
        expect(calls.indexOf("settle")).toBeGreaterThanOrEqual(0);
        expect(calls.indexOf("settle")).toBeLessThan(calls.indexOf("screenshot"));
    });
});
