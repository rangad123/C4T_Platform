/**
 * Pages that are a "not found" view, not a page of the app. A single-page app answers every address with its page (200) and shows its own
 * "Page not found" view for a route it does not have; a 404 page inside the site's full layout has the menus' text before its message.
 * Exploring keeps both as error pages, so no test is made for them as if they were pages of the app.
 */
import { describe, expect, it } from "vitest";
import type { EngineContext, EngineEvent } from "../../../src/engine/context.js";
import type { BrowserSession } from "../../../src/engine/discovery/browser.js";
import { crawl, looksLikeErrorPage } from "../../../src/engine/discovery/crawler.js";

type Site = Record<string, { status: number; title: string }>;

/** A browser page over a made-up site: every address answers its status and title; nothing else on the page can be read. */
function sitePage(site: Site, missing: { status: number; title: string }, opened: string[]) {
    let url = "about:blank";
    const at = () => {
        const u = new URL(url);
        const key = u.pathname + u.hash;
        return /aitp-missing-/.test(key) ? missing : (site[key] ?? { status: 404, title: "Not Found" });
    };
    const nothing: Record<string, unknown> = {};
    for (const k of ["elementHandles", "evaluateAll"]) nothing[k] = async () => [];
    for (const k of ["count"]) nothing[k] = async () => 0;
    for (const k of ["isVisible"]) nothing[k] = async () => false;
    for (const k of ["first", "nth", "and", "filter", "locator", "or"]) nothing[k] = () => nothing;
    nothing.ariaSnapshot = async () => Promise.reject(new Error("no accessibility tree here"));
    const page = {
        url: () => url,
        on: () => undefined,
        off: () => undefined,
        goto: async (to: string) => {
            url = to;
            opened.push(new URL(to).pathname + new URL(to).hash);
            return { status: () => at().status };
        },
        reload: async () => ({ status: () => at().status }),
        title: async () => at().title,
        evaluate: async () => Promise.reject(new Error("no page script here")),
        waitForLoadState: async () => undefined,
        waitForTimeout: async () => undefined,
        locator: () => nothing,
        getByRole: () => nothing,
        mainFrame: () => ({ childFrames: () => [] }),
        frames: () => [],
        keyboard: { press: async () => undefined },
        mouse: { move: async () => undefined },
        isClosed: () => false,
        close: async () => undefined,
        context: () => ({ route: async () => undefined, unroute: async () => undefined, pages: () => [page] }),
    };
    return page;
}

function siteSession(site: Site, missing: { status: number; title: string }) {
    const opened: string[] = [];
    const page = sitePage(site, missing, opened);
    const session = {
        page,
        context: { request: { get: async () => Promise.reject(new Error("no sitemap")) }, newPage: async () => sitePage(site, missing, opened) },
        network: { setCurrentPage: () => undefined, getDiscoveredEndpoints: () => [], beginInteraction: () => undefined, endInteraction: () => [] },
        lostReason: () => undefined,
    } as unknown as BrowserSession;
    return { session, opened };
}

const ctx = (events: EngineEvent[] = []) => ({ emit: (e: EngineEvent) => events.push(e) }) as unknown as EngineContext;
/** The type the crawl gave a page; the page must have been read. */
const typeOf = (pages: Array<{ path: string; type: string }>, path: string) => {
    const p = pages.find((x) => x.path === path);
    expect(p, `${path} was read`).toBeDefined();
    return p!.type;
};

describe("a single-page app's own 'not found' view", () => {
    it("is an error page when the site shows the same view for an address it cannot have", async () => {
        const { session } = siteSession({ "/": { status: 200, title: "Shop" }, "/old-offer": { status: 200, title: "Page not found" } }, { status: 200, title: "Page not found" });
        const r = await crawl(session, ctx(), { startUrl: "http://app.test/", seedUrls: ["http://app.test/old-offer"], maxPages: 5, maxDepth: 1, maxPerPattern: 3 });
        expect(typeOf(r.pages, "/old-offer")).toBe("error");
        expect(typeOf(r.pages, "/")).not.toBe("error");
    });

    it("is told the same way on a hash-routed app", async () => {
        const site = { "/": { status: 200, title: "Mail" }, "/#/inbox": { status: 200, title: "Inbox" }, "/#/old-folder": { status: 200, title: "404 - Not Found" } };
        const { session } = siteSession(site, { status: 200, title: "404 - Not Found" });
        const r = await crawl(session, ctx(), { startUrl: "http://app.test/#/inbox", seedUrls: ["http://app.test/#/old-folder"], maxPages: 5, maxDepth: 1, maxPerPattern: 3 });
        expect(typeOf(r.pages, "/#/old-folder")).toBe("error");
        expect(typeOf(r.pages, "/#/inbox")).not.toBe("error");
    });

    it("leaves a page whose title only mentions 404 alone when the site answers a missing address with a real 404", async () => {
        const { session } = siteSession({ "/": { status: 200, title: "Blog" }, "/blog/fixing-404-errors": { status: 200, title: "Fixing 404 errors" } }, { status: 404, title: "Not Found" });
        const r = await crawl(session, ctx(), { startUrl: "http://app.test/", seedUrls: ["http://app.test/blog/fixing-404-errors"], maxPages: 5, maxDepth: 1, maxPerPattern: 3 });
        expect(typeOf(r.pages, "/blog/fixing-404-errors")).not.toBe("error");
    });

    it("asks the site about a missing address once a crawl, not once a page", async () => {
        const site: Site = { "/": { status: 200, title: "Shop" } };
        for (let i = 1; i <= 3; i++) site[`/gone-${i}`] = { status: 200, title: "Page not found" };
        const { session, opened } = siteSession(site, { status: 200, title: "Page not found" });
        const r = await crawl(session, ctx(), { startUrl: "http://app.test/", seedUrls: ["/gone-1", "/gone-2", "/gone-3"].map((p) => `http://app.test${p}`), maxPages: 5, maxDepth: 1, maxPerPattern: 3 });
        expect(r.pages.filter((p) => p.type === "error").map((p) => p.path)).toEqual(["/gone-1", "/gone-2", "/gone-3"]);
        expect(opened.filter((p) => p.includes("aitp-missing-"))).toHaveLength(1);
    });
});

describe("a 404 page inside the site's full layout", () => {
    it("is an error page when its title or main heading says it is missing, though its menus come first", () => {
        const menus = Array.from({ length: 60 }, (_, i) => `Category ${i}`).join(" ");
        expect(looksLikeErrorPage(404, `${menus} Sorry, we could not find that page.`, 40, true)).toBe(true);
        // A host's 404 fallback that serves the working app (saucedemo) still is not one.
        expect(looksLikeErrorPage(404, "Products Sauce Labs Backpack $29.99 Add to cart", 19, false)).toBe(false);
    });
});
