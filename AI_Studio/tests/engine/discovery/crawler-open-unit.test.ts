/**
 * What exploring may click beyond menus and tabs (owner decisions 2 and 3, 2026-12-18): create buttons, to read the dialog they open, and
 * the first row or card of a list, to reach its detail page. While it does, every write and every sign-out or payment address is refused.
 * The clicks themselves are in the browser tier (tests/engine/discovery/crawler-hidden-reach.test.ts).
 */
import type { Page, Route } from "playwright";
import { describe, expect, it } from "vitest";
import { exploreSafeInteractions, isCreateName, refuseWrites, watchSockets } from "../../../src/engine/discovery/crawler.js";

function fakeRoute(method: string, url: string, fail = false) {
    const done: string[] = [];
    const settle = (what: string) => (done.push(what), fail ? Promise.reject(new Error("Route is already handled!")) : Promise.resolve());
    const route = { request: () => ({ method: () => method, url: () => url }), abort: () => settle("abort"), fallback: () => settle("fallback"), continue: () => settle("continue") } as unknown as Route;
    return { route, done };
}

describe("create buttons exploring opens", () => {
    it("opens New, Add and Create buttons, not actions that only start with those words", () => {
        for (const name of ["New project", "+ New", "Add member", "+ Add", "Create invoice", "New"]) expect(isCreateName(name), name).toBe(true);
        for (const name of ["Add to cart", "Add to wishlist", "Newsletter", "Created by me", "Renew plan", "Addresses", "Edit", "Delete"]) expect(isCreateName(name), name).toBe(false);
    });
});

describe("the crawl page's route while a create button or a row is clicked", () => {
    it("lets reads through to the session's own route and refuses every write", async () => {
        const run = async (method: string, url: string) => {
            const r = fakeRoute(method, url);
            await refuseWrites(r.route);
            return r.done;
        };
        expect(await run("GET", "http://app/api/projects")).toEqual(["fallback"]);
        expect(await run("HEAD", "http://app/projects/17")).toEqual(["fallback"]);
        for (const m of ["POST", "PUT", "PATCH", "DELETE"]) expect(await run(m, "http://app/api/projects"), m).toEqual(["abort"]);
    });

    it("refuses sign-out and payment addresses even as reads", async () => {
        for (const url of ["http://app/logout", "http://app/account/sign-out", "http://app/pay?invoice=3", "http://app/orders/7/pay-now"]) {
            const r = fakeRoute("GET", url);
            await refuseWrites(r.route);
            expect(r.done, url).toEqual(["abort"]);
        }
    });

    it("refuses a request it cannot read and never rejects", async () => {
        const unreadable = { request: () => ({ method: () => "GET", url: () => "not an address" }), abort: () => Promise.reject(new Error("closed")), fallback: () => Promise.resolve() } as unknown as Route;
        await expect(refuseWrites(unreadable)).resolves.toBeUndefined();
        const handled = fakeRoute("GET", "http://app/x", true);
        await expect(refuseWrites(handled.route)).resolves.toBeUndefined();
    });
});

/**
 * A crawl page with nothing to open but its create buttons, that logs the route, the clicks, the pages closed and the loads. A click may
 * open a popup (`popup`), as window.open does.
 */
function crawlPage(creates: string[], popup = false) {
    const log: string[] = [];
    const on: Record<string, Array<(x: unknown) => void>> = {};
    let url = "";
    const pages: unknown[] = [];
    const context = { route: async () => void log.push("context route"), unroute: async () => void log.push("context unroute"), pages: () => pages };
    const nothing = { elementHandles: async () => [], count: async () => 0, first: () => nothing, isVisible: async () => false, evaluateAll: async () => [] };
    const click = (name: unknown) => async () => {
        log.push(`click ${String(name)}`);
        if (popup) pages.push({ close: async () => void log.push("popup closed") });
    };
    const page = {
        url: () => url,
        context: () => context,
        on: (e: string, f: (x: unknown) => void) => void (on[e] ??= []).push(f),
        locator: () => nothing,
        getByRole: (_r: string, o: { name: unknown; exact?: boolean }) => (o.exact ? { first: () => ({ click: click(o.name) }) } : { evaluateAll: async () => creates.map((name) => ({ name, skip: false })), first: () => nothing }),
        evaluate: async () => [],
        title: async () => "",
        waitForTimeout: async () => undefined,
        waitForLoadState: async () => undefined,
        keyboard: { press: async () => undefined },
        mouse: { move: async () => undefined },
        goto: async (u: string) => void log.push(`load ${new URL(u).pathname}`),
        route: async () => void log.push("page route"),
        unroute: async () => void log.push("page unroute"),
    };
    pages.push(page);
    const socket = () => {
        const closers: Array<() => void> = [];
        on.websocket?.forEach((f) => f({ on: (_e: string, c: () => void) => void closers.push(c) }));
        return () => closers.forEach((c) => c());
    };
    const explore = (at: string, probed: Set<string>) => ((url = at), exploreSafeInteractions(page as unknown as Page, at, [], [], probed, false));
    return { page: page as unknown as Page, log, socket, explore };
}

describe("the write block around exploring's create and row clicks", () => {
    it("covers every page of the browser context, closes a popup a click opened, and loads the page again before writes are allowed", async () => {
        const p = crawlPage(["New invoice"], true);
        await p.explore("http://app.test/invoices", new Set());
        expect(p.log).toEqual(["context route", "click New invoice", "popup closed", "load /invoices", "context unroute"]);
    });

    it("clicks once per kind of page: the second invoice page is not clicked again", async () => {
        const p = crawlPage(["New note"]);
        const probed = new Set<string>();
        await p.explore("http://app.test/invoices/17", probed);
        p.log.length = 0;
        await p.explore("http://app.test/invoices/18", probed);
        expect(p.log).toEqual([]);
    });

    it("leaves a page with a WebSocket open alone (a click there may write through it), and clicks again once it is closed", async () => {
        const p = crawlPage(["Add item"]);
        watchSockets(p.page);
        const close = p.socket();
        await p.explore("http://app.test/cart", new Set());
        expect(p.log).toEqual([]);
        close();
        await p.explore("http://app.test/cart", new Set());
        expect(p.log).toContain("click Add item");
    });
});
