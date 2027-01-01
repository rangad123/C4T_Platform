/**
 * A site that answers many addresses with one document (its outage or maintenance page, a block page) has not shown those pages. Live:
 * www.mozilla.org answered 25 of 60 addresses with "www.mozilla.org is temporarily unavailable" at HTTP 200, and the crawl kept them as
 * pages and picked one as a key page to check. Exploring keeps them as error pages and says so once.
 */
import { describe, expect, it } from "vitest";
import type { EngineContext, EngineEvent } from "../../../src/engine/context.js";
import type { BrowserSession } from "../../../src/engine/discovery/browser.js";
import { crawl } from "../../../src/engine/discovery/crawler.js";
import { selectKeyPages } from "../../../src/engine/a11y/specs.js";
import type { AppModel } from "../../../src/engine/understanding/app-model.js";

/** `to`: the address redirects there. */
type Site = Record<string, { title: string; text: string; to?: string }>;

/** A browser page over a made-up site: every address answers 200 with its title and text, read by the page's scripts from a stand-in document. */
function sitePage(site: Site, opened: string[] = []) {
    let url = "about:blank";
    const at = () => {
        const u = new URL(url);
        return site[u.pathname + u.search] ?? { title: "Not Found", text: "" };
    };
    const nothing: Record<string, unknown> = {};
    for (const k of ["elementHandles", "evaluateAll"]) nothing[k] = async () => [];
    for (const k of ["count"]) nothing[k] = async () => 0;
    for (const k of ["isVisible"]) nothing[k] = async () => false;
    for (const k of ["first", "nth", "and", "filter", "locator", "or"]) nothing[k] = () => nothing;
    nothing.ariaSnapshot = async () => Promise.reject(new Error("no accessibility tree here"));
    const g = globalThis as { document?: unknown };
    const page = {
        url: () => url,
        on: () => undefined,
        off: () => undefined,
        goto: async (to: string) => {
            const moved = site[new URL(to).pathname + new URL(to).search]?.to;
            url = moved ? new URL(moved, to).href : to;
            opened.push(new URL(to).pathname);
            return { status: () => (at().text ? 200 : 404) };
        },
        reload: async () => ({ status: () => 200 }),
        title: async () => at().title,
        // The page's scripts run against a document that has only a title and a body text.
        evaluate: async (fn: (arg: unknown) => unknown, arg: unknown) => {
            const before = g.document;
            g.document = { title: at().title, URL: url, body: { innerText: at().text }, forms: [], querySelector: () => null, querySelectorAll: () => [], getElementById: () => null };
            try {
                return await fn(arg);
            } finally {
                g.document = before;
            }
        },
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

function siteSession(site: Site, opened: string[] = []) {
    return {
        page: sitePage(site, opened),
        context: { request: { get: async () => Promise.reject(new Error("no sitemap")) }, newPage: async () => sitePage(site) },
        network: { setCurrentPage: () => undefined, getDiscoveredEndpoints: () => [], beginInteraction: () => undefined, endInteraction: () => [] },
        lostReason: () => undefined,
    } as unknown as BrowserSession;
}

const ctx = (events: EngineEvent[]) => ({ emit: (e: EngineEvent) => events.push(e) }) as unknown as EngineContext;

async function crawlOf(site: Site, opened: string[] = []) {
    const events: EngineEvent[] = [];
    const seeds = Object.keys(site).filter((p) => p !== "/");
    const r = await crawl(siteSession(site, opened), ctx(events), { startUrl: "http://app.test/", seedUrls: seeds.map((p) => `http://app.test${p}`), maxPages: 20, maxDepth: 1, maxPerPattern: 5 });
    const typeOf = (path: string) => {
        const p = r.pages.find((x) => x.path === path);
        expect(p, `${path} was read`).toBeDefined();
        return p!.type;
    };
    return { r, events, typeOf };
}

const OUTAGE = { title: "www.mozilla.org is temporarily unavailable", text: "www.mozilla.org is temporarily unavailable. We're working to fix the problem. Please check back soon." };

describe("one document at many addresses", () => {
    it("is the site's outage page: those pages are error pages, none is a key page, and the crawl says so", async () => {
        const site: Site = {
            "/": { title: "Mozilla", text: "Mozilla: internet for people, not profit. Firefox Monitor About" },
            "/about": { title: "About Mozilla", text: "About Mozilla. Our mission is to keep the internet open." },
            "/about/history": OUTAGE,
            "/firefox": OUTAGE,
            "/foundation/trademarks/policy": OUTAGE,
        };
        const { r, events, typeOf } = await crawlOf(site);
        for (const p of ["/about/history", "/firefox", "/foundation/trademarks/policy"]) expect(typeOf(p)).toBe("error");
        expect(typeOf("/")).not.toBe("error");
        expect(typeOf("/about")).not.toBe("error");

        const model = { origin: "http://app.test", pages: r.pages, authentication: { loggedIn: false } } as unknown as AppModel;
        expect(selectKeyPages(model, 10).map((k) => k.page.path).sort()).toEqual(["/", "/about"]);

        const warned = events.filter((e) => e.level === "warn" && /same page/.test(e.message));
        expect(warned).toHaveLength(1);
        expect(warned[0]!.message).toContain("www.mozilla.org is temporarily unavailable");
        expect(warned[0]!.message).toContain("3 different addresses");
    });

    it("keeps Home when dead links show it too: only the other addresses are error pages, and the crawl says Home was kept", async () => {
        const home = { title: "Shop", text: "Shop. New arrivals. Blue shirt. Red shirt." };
        const { r, events, typeOf } = await crawlOf({ "/": home, "/careers": home, "/press": home, "/products": { title: "Products", text: "Products. Blue shirt 20." } });
        expect(typeOf("/")).not.toBe("error");
        for (const p of ["/careers", "/press"]) expect(typeOf(p)).toBe("error");
        const model = { origin: "http://app.test", pages: r.pages, authentication: { loggedIn: false } } as unknown as AppModel;
        expect(selectKeyPages(model, 10).map((k) => k.page.path).sort()).toEqual(["/", "/products"]);
        const warned = events.filter((e) => e.level === "warn" && /same page/.test(e.message));
        expect(warned).toHaveLength(1);
        expect(warned[0]!.message).toContain("3 different addresses (/, /careers, /press)");
        expect(warned[0]!.message).toContain("only / was kept for the checks");
        expect(warned[0]!.message).not.toContain("these pages were not checked");
    });

    it("leaves two addresses of one page alone, and the same page with a sort or search value", async () => {
        const home = { title: "Shop", text: "Shop. New arrivals. Blue shirt. Red shirt." };
        const list = { title: "Products", text: "Products. Blue shirt 20. Red shirt 25." };
        const { r, events } = await crawlOf({ "/": home, "/index.html": home, "/products": list, "/products?sort=price": list, "/products?q=shirt": list, "/products?sort=name": list });
        expect(r.pages.length).toBeGreaterThanOrEqual(5);
        expect(r.pages.filter((p) => p.type === "error").map((p) => p.path)).toEqual([]);
        expect(events.filter((e) => /same page/.test(e.message))).toEqual([]);
    });

    it("compares all the text, not only the first part a long menu fills alike on every page", async () => {
        const menu = Array.from({ length: 400 }, (_, i) => `Category ${i}`).join(" ");
        const { r } = await crawlOf({
            "/": { title: "Store", text: `${menu} Welcome` },
            "/a": { title: "Store", text: `${menu} Shoes` },
            "/b": { title: "Store", text: `${menu} Hats` },
            "/c": { title: "Store", text: `${menu} Bags` },
        });
        expect(r.pages.filter((p) => p.type === "error").map((p) => p.path)).toEqual([]);
    });
});

describe("an address the crawl already read through a redirect", () => {
    it("is not opened and read again", async () => {
        const opened: string[] = [];
        const profile = { title: "Your profile", text: "Your profile. Name: Ann." };
        const { r } = await crawlOf({ "/": { title: "Shop", text: "Shop. Account" }, "/account": { ...profile, to: "/account/profile" }, "/account/profile": profile }, opened);
        expect(r.pages.map((p) => p.path)).toEqual(["/", "/account/profile"]);
        expect(opened.filter((p) => p === "/account/profile")).toEqual([]);
    });
});
