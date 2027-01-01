/**
 * r4-bps-9 (audit-r4-bps.md): the Practice Store's /broken page got no health check. Its script errors were recorded, but so was an error
 * on every other page: the crawl's own thumbnail adds a style element that the store's Content-Security-Policy (style-src 'self') refuses,
 * and the browser logs that refusal as a console error of the page. Every page then looked "failing", and /broken lost its place among
 * the pages checked first. A page's console errors are now the ones logged while it loaded, before the crawl itself touched it.
 *
 * node scripts/test-run.mjs browser --files tests/engine/discovery/crawler-load-errors.test.ts
 * Ports: fixture site 6768.
 */
import http from "node:http";
import type { Browser } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "../../../src/config.js";
import type { EngineContext } from "../../../src/engine/context.js";
import { BrowserSession, launchChromium } from "../../../src/engine/discovery/browser.js";
import { crawl } from "../../../src/engine/discovery/crawler.js";
import { createThumbnailer } from "../../../src/engine/discovery/thumbnails.js";
import { generateHealthSpecs } from "../../../src/engine/health/specs.js";
import type { AppModel } from "../../../src/engine/understanding/app-model.js";

const PORT = 6768;
const BASE = `http://127.0.0.1:${PORT}`;
const ctx = { config: loadConfig({}), emit: () => undefined, llm: null } as unknown as EngineContext;
const doc = (title: string, body: string) => `<!doctype html><html lang="en"><head><title>${title}</title><script src="/app.js"></script></head><body><h1>${title}</h1>${body}</body></html>`;
const PAGES: Record<string, string> = {
    "/": doc("Shop", '<a href="/about">About</a> <a href="/broken">Broken</a> <a href="/crash">Crash</a> <a href="/logged">Logged</a> <a href="/widget">Widget</a>'),
    "/about": doc("About", '<p>About the shop.</p><input type="password" aria-label="Password">'),
    "/broken": doc("Broken page", '<script src="/broken.js"></script>'),
    "/crash": doc("Crash", '<script src="/crash.js"></script>'),
    "/logged": doc("Logged and thrown", '<script src="/logged.js"></script>'),
    "/widget": doc("Widget", '<script src="/widget.js"></script>'),
};

const SCRIPTS: Record<string, string> = {
    "/app.js": "void 0;",
    "/broken.js": 'console.error("Practice error: deliberate");',
    "/crash.js": 'throw new Error("Practice crash");',
    "/logged.js": 'const e = new Error("Practice crash, logged"); console.error(e); throw e;',
    // Another company's script, added by a snippet: what it throws is not the page's.
    "/widget.js": `const s = document.createElement("script"); s.src = "http://localhost:${PORT}/vendor.js"; document.head.append(s);`,
    "/vendor.js": 'throw new Error("Vendor crash");',
};
const asked: string[] = [];

let site: http.Server;
let browser: Browser;

beforeAll(async () => {
    site = http.createServer((req, res) => {
        const p = new URL(req.url ?? "/", BASE).pathname;
        asked.push(p);
        if (SCRIPTS[p]) return void res.writeHead(200, { "content-type": "text/javascript" }).end(SCRIPTS[p]);
        const body = PAGES[p];
        if (!body) return void res.writeHead(404).end("not found");
        res.writeHead(200, { "content-type": "text/html; charset=utf-8", "content-security-policy": `default-src 'self'; script-src 'self' http://localhost:${PORT}; style-src 'self'` }).end(body);
    });
    await new Promise<void>((r) => site.listen(PORT, "127.0.0.1", () => r()));
    browser = await launchChromium(true);
}, 30_000);
afterAll(async () => {
    await browser?.close();
    await new Promise((r) => site.close(r));
});

describe("console errors of a page", () => {
    it("are the page's own as it loaded, not what the crawl's thumbnail caused, so the failing page is checked first", async () => {
        const session = await BrowserSession.launch(browser, { startUrl: BASE });
        try {
            const thumbnails = createThumbnailer({ save: async () => "id", secrets: ["hunter2-secret"] });
            const { pages } = await crawl(session, ctx, { startUrl: BASE, maxPages: 8, maxDepth: 1, maxPerPattern: 2, thumbnails });
            const errors = Object.fromEntries(pages.map((p) => [p.path, p.consoleErrors]));
            expect(errors["/"]).toEqual([]);
            expect(errors["/about"]).toEqual([]);
            expect(errors["/broken"]).toEqual(["Practice error: deliberate"]);
            expect(errors["/crash"]).toEqual(["Practice crash"]);
            expect(errors["/logged"]).toHaveLength(1);
            expect(asked).toContain("/vendor.js");
            expect(errors["/widget"]).toEqual([]);
            const model = { origin: BASE, url: BASE, pages, authentication: { loggedIn: false } } as unknown as AppModel;
            expect(generateHealthSpecs(model, { maxPages: 1 })[0]?.title).toContain("(/broken)");
        } finally {
            await session.close();
        }
    }, 120_000);
});
