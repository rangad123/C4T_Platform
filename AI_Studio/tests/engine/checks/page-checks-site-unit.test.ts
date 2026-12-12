/**
 * Page checks judged against the page's own site, without a browser: the health runtime (the exact helper generated scripts carry) on a
 * fake Playwright page that emits response / console / pageerror events, and the "Still on <page>" address step as a script renders it.
 */
import type { Page } from "@playwright/test";
import { describe, expect, it } from "vitest";
import { notReachedReason, stayedStep } from "../../../src/engine/a11y/specs.js";
import { renderScript } from "../../../src/engine/generators/index.js";
import { loadHealthRuntime, type HealthCheck } from "../../../src/engine/health/checks.js";
import { TestSpecSchema } from "../../../src/engine/spec/schema.js";
import type { ScriptRun } from "../../../src/engine/validation/runner.js";

type Answer = { status: number; location?: string };

function fakePage(pageUrl: string, links: Record<string, Answer> = {}) {
    const handlers: Record<string, Array<(x: unknown) => void>> = {};
    const answer = async (url: string) => {
        const a = links[url] ?? { status: 200 };
        return { status: () => a.status, headers: () => (a.location ? { location: a.location } : {}) };
    };
    const page = {
        mainFrame: () => MAIN,
        on: (event: string, fn: (x: unknown) => void) => void (handlers[event] ??= []).push(fn),
        waitForLoadState: async () => undefined,
        url: () => pageUrl,
        $$eval: async () => Object.keys(links).map((href) => ({ raw: new URL(href).pathname, href })),
        request: { head: answer, get: answer },
    };
    return { page: page as unknown as Page, emit: (event: string, x: unknown) => handlers[event]?.forEach((fn) => fn(x)) };
}
const MAIN = { name: "main frame" };
const response = (url: string, status: number, resourceType = "fetch", html = "", frame: object = MAIN) => ({ url: () => url, status: () => status, frame: () => frame, text: async () => html, request: () => ({ method: () => "GET", resourceType: () => resourceType }) });
const consoleError = (text: string, url: string) => ({ type: () => "error", text: () => text, location: () => ({ url }) });

/** The check's failure message, or undefined when it passes. */
async function check(collectorOrigin: string, pageUrl: string, name: HealthCheck, events: Array<[string, unknown]>, links?: Record<string, Answer>) {
    const rt = loadHealthRuntime();
    const { page, emit } = fakePage(pageUrl, links);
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

    it("keep IP addresses and localhost to their own port", async () => {
        expect(await check("http://127.0.0.1:5217", "http://127.0.0.1:5217/", "noFailedRequests", [["response", response("http://127.0.0.1:1/x", 500)]])).toBeUndefined();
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
});
