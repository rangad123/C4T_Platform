/**
 * What the crawl reaches on a small local site (quality round 3, 2026-12-18, discovery-2, -3, -4, -5, -6, -8, -9, -10, -11, -12): links
 * and fields in shadow DOM, a same-origin iframe, a menu whose entries move by script, forms a tab or dialog renders only once opened, a
 * nav button that swaps the view, a tab named "Order history", a header full of menus before the page's own tab, a 90-link sidebar
 * before the page's button, query-routed pages, read-only lists the safety words used to refuse, API calls per hash route and GraphQL
 * operations. A table row's menu is opened but its entries (Archive) are never clicked. Owner decisions 2 and 3 (2026-12-18): a "New project"
 * button's dialog is read and the first row of a table and the first card of a set are opened, with every write refused meanwhile.
 *   node scripts/with-lock.mjs browser -- npx vitest run tests/engine/discovery/crawler-hidden-reach.test.ts
 */
import http from "node:http";
import type { AddressInfo } from "node:net";
import type { Browser } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "../../../src/config.js";
import type { EngineContext } from "../../../src/engine/context.js";
import { BrowserSession, launchChromium } from "../../../src/engine/discovery/browser.js";
import { crawl, type CrawlResult } from "../../../src/engine/discovery/crawler.js";

const ctx = { config: loadConfig({}), emit: () => undefined, llm: null } as unknown as EngineContext;
const html = (title: string, body: string) => `<!doctype html><html><head><title>${title}</title></head><body><h1>${title}</h1>${body}</body></html>`;

const HOME_LINKS = ["/shadow", "/frames", "/menu", "/tabs", "/modal", "/views", "/big", "/crowded", "/app?page=orders", "/app?page=users", "/app?page=settings", "/app?page=reports", "/app?page=audit", "/catalog-outdoor", "/users/deactivated", "/pay/history", "/projects", "/drafts", "/cards"];
const SITE: Record<string, string> = {
    "/": html("Home", HOME_LINKS.map((p) => `<a href="${p}">${p}</a>`).join(" ")),
    "/shadow": html(
        "Shadow",
        `<app-nav></app-nav><script>customElements.define("app-nav", class extends HTMLElement { constructor() { super(); this.attachShadow({ mode: "open" }).innerHTML = '<nav><a href="/shadow-target">Reports</a></nav><label>Email <input type="email" name="sh" required></label>'; } });</script>`,
    ),
    "/frames": html("Frames", `<iframe src="/inner" title="Admin panel" width="600" height="300"></iframe>`),
    "/inner": html("Inner", `<a href="/frame-target">Frame link</a>`),
    "/menu": html(
        "Menu",
        `<header><button id="acct" aria-haspopup="menu" aria-expanded="false">Account</button></header><main></main>
        <script>
        const b = document.getElementById("acct");
        b.onclick = () => { if (document.getElementById("m")) return; b.setAttribute("aria-expanded","true"); b.insertAdjacentHTML("afterend", '<div role="menu" id="m"><div role="menuitem" tabindex="0" onclick="history.pushState({}, \\'\\', \\'/billing\\'); document.getElementById(\\'m\\').remove()">Billing</div></div>'); };
        addEventListener("keydown", (e) => { if (e.key === "Escape") { document.getElementById("m")?.remove(); b.setAttribute("aria-expanded","false"); } });
        </script>`,
    ),
    "/tabs": html(
        "Settings",
        `<div role="tablist"><button role="tab" aria-selected="true" onclick="panel.innerHTML='<form><label>Display name <input name=displayName></label></form>'">Profile</button><button role="tab" aria-selected="false" onclick="panel.innerHTML='<form><label>Recovery email <input type=email name=recovery required></label></form>'">Security</button><button role="tab" aria-selected="false" onclick="panel.innerHTML='<a href=/order-history-list>All orders</a>'">Order history</button></div><div id="panel"><form><label>Display name <input name="displayName"></label></form></div>`,
    ),
    "/modal": html(
        "Members",
        `<button aria-haspopup="dialog" onclick="if (!document.getElementById('d')) document.body.insertAdjacentHTML('beforeend', '<div id=d role=dialog aria-label=Invite><form><label>Invitee email <input type=email name=invitee required></label></form></div>')">Invite member</button>`,
    ),
    "/views": html("Views", `<nav><button onclick="document.querySelector('main').innerHTML='<a href=/from-view>Quarterly report</a>'">Reports</button></nav><main></main>`),
    "/big": html("Big", `<nav>${Array.from({ length: 90 }, (_, k) => `<a href="/n/${k}">Nav ${k}</a>`).join(" ")}</nav><main><button>Archive record</button></main>`),
    "/crowded": html(
        "Crowded",
        `<header>${Array.from({ length: 8 }, (_, k) => `<button aria-haspopup="menu" aria-expanded="false" onclick="this.setAttribute('aria-expanded','true')">Menu ${k}</button>`).join("")}</header><main><div role="tablist"><button role="tab" aria-selected="true">Overview</button><button role="tab" aria-selected="false" onclick="panel.innerHTML='<a href=/tab-target>Tab target</a>'">Activity</button></div><div id="panel"></div></main>`,
    ),
    // Decisions 2 and 3: the dialog saves a draft when it opens and the row has a Delete button; neither write may reach the server.
    "/projects": html(
        "Projects",
        `<main><button onclick="fetch('/archive', { method: 'POST' }); if (!document.getElementById('np')) document.body.insertAdjacentHTML('beforeend', '<div id=np role=dialog aria-label=\\'New project\\'><form><label>Project name <input name=projectName required></label></form></div>')">New project</button>
        <table><tr><th>Name</th><th></th></tr><tr onclick="location.href='/projects/17'"><td>Apollo</td><td><button onclick="event.stopPropagation(); fetch('/archive', { method: 'POST' })">Delete</button></td></tr></table></main>
        <script>addEventListener("keydown", (e) => { if (e.key === "Escape") document.getElementById("np")?.remove(); });</script>`,
    ),
    // A create button that opens a window, which saves a draft as it loads (refused there too, and the window is closed), and one whose
    // form saves a second later, on a page with no table to click away from it (dropped with the page, loaded again before writes are allowed).
    "/drafts": html("Drafts", `<main><button onclick="window.open('/autopost')">New draft</button> <button onclick="setTimeout(() => fetch('/archive', { method: 'POST' }), 1000)">New note</button></main>`),
    "/autopost": html("Autopost", `<script>fetch('/archive', { method: 'POST' })</script>`),
    "/cards": html("Cards", `<main><div class="cards"><div class="card" onclick="history.pushState({}, '', '/cards/3')">Card three</div><div class="card">Card four</div></div></main>`),
    "/spa": html(
        "Spa",
        `<a href="#/alpha">Alpha</a> <a href="#/beta">Beta</a><div id="out"></div><script>const r = () => fetch("/api/" + (location.hash.slice(2) || "home")).then((x) => x.json()).then((j) => (out.textContent = JSON.stringify(j))); addEventListener("hashchange", r); r();</script>`,
    ),
    // A table row's menu inside the page's content: its entries are actions, never clicked.
    "/menu-row": html(
        "Records",
        `<main><table><tr><td>Record 1</td><td><button id="row" aria-haspopup="menu" aria-expanded="false">More</button></td></tr></table></main>
        <script>
        const b = document.getElementById("row");
        b.onclick = () => { if (document.getElementById("rm")) return; b.setAttribute("aria-expanded","true"); b.insertAdjacentHTML("afterend", '<div role="menu" id="rm"><div role="menuitem" tabindex="0" onclick="fetch(\'/archive\', { method: \'POST\' })">Archive</div></div>'); };
        addEventListener("keydown", (e) => { if (e.key === "Escape") { document.getElementById("rm")?.remove(); b.setAttribute("aria-expanded","false"); } });
        </script>`,
    ),
    "/gql": html(
        "Gql",
        `<script>for (const q of ["query Products { products { id } }", "query Orders { orders { id } }", "mutation AddToCart($id: ID!) { add(id: $id) { ok } }"]) fetch("/graphql", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ query: q, operationName: q.split(/[ (]/)[1] }) });</script>`,
    ),
};

let server: http.Server;
let writes = 0;
let origin = "";
let browser: Browser;
beforeAll(async () => {
    server = http.createServer((req, res) => {
        const path = new URL(req.url ?? "/", "http://x").pathname;
        if (path === "/sitemap.xml" || path === "/robots.txt") return void res.writeHead(404).end();
        if (req.method === "POST" && path === "/archive") writes++;
        if (path.startsWith("/api/") || path === "/graphql") return void res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true }));
        res.writeHead(200, { "content-type": "text/html" }).end(SITE[path] ?? html(path.slice(1) || "Home", "<p>Plain page.</p><a href='/'>Home</a>"));
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    browser = await launchChromium(true);
}, 30_000);
afterAll(async () => {
    await browser?.close();
    server?.close();
});

const crawlFrom = async (start: string, maxPages: number, maxDepth = 2): Promise<{ r: CrawlResult; endpoints: ReturnType<BrowserSession["network"]["getDiscoveredEndpoints"]> }> => {
    const session = await BrowserSession.launch(browser, { startUrl: origin });
    try {
        const r = await crawl(session, ctx, { startUrl: origin + start, maxPages, maxDepth, maxPerPattern: 3 });
        return { r, endpoints: session.network.getDiscoveredEndpoints() };
    } finally {
        await session.close();
    }
};

describe("a crawl of a site that hides its pages", () => {
    it("reaches what menus, tabs, dialogs, shadow DOM, frames and query routes hide", async () => {
        writes = 0;
        // Depth 3: a frame is a page one level below its page (discovery-8), so /frame-target is three levels from the start.
        const { r } = await crawlFrom("/", 80, 3);
        const paths = r.pages.map((p) => p.path);
        const page = (path: string) => r.pages.find((p) => p.path === path)!;
        // discovery-4: a link and a field inside a web component's open shadow root.
        expect(paths).toContain("/shadow-target");
        expect(page("/shadow").forms.flatMap((f) => f.fields.map((x) => x.name))).toContain("sh");
        // discovery-8: a same-origin iframe is a page of its own, and its links are followed.
        expect(paths).toEqual(expect.arrayContaining(["/inner", "/frame-target"]));
        // discovery-5: a menu entry that moves by script, and a nav button that swaps the view.
        expect(paths).toEqual(expect.arrayContaining(["/billing", "/from-view"]));
        // discovery-2: forms a tab or a dialog renders only once opened, marked with what opened them.
        expect(page("/tabs").forms).toContainEqual(expect.objectContaining({ openedBy: "Security", fields: [expect.objectContaining({ name: "recovery", required: true })] }));
        expect(page("/modal").forms).toContainEqual(expect.objectContaining({ openedBy: "Invite member", fields: [expect.objectContaining({ name: "invitee" })] }));
        expect(page("/tabs").forms.filter((f) => !f.openedBy)).toHaveLength(1);
        // discovery-10: a tab named "Order history" is opened; read-only lists are visited.
        expect(paths).toEqual(expect.arrayContaining(["/order-history-list", "/catalog-outdoor", "/users/deactivated", "/pay/history"]));
        // discovery-11: the page's own tab is opened though the header has eight menus.
        expect(paths).toContain("/tab-target");
        // discovery-12: the page's own button is listed though the sidebar has 90 links.
        expect(page("/big").components.map((c) => c.name)).toContain("Archive record");
        // discovery-3: five pages routed by ?page= are five pages, not one capped pattern.
        expect(paths.filter((p) => p.startsWith("/app?page="))).toHaveLength(5);
        // Owner decision 2: a create button's dialog is read; decision 3: the first row and the first card lead to their detail pages.
        expect(page("/projects").forms).toContainEqual(expect.objectContaining({ openedBy: "New project", fields: [expect.objectContaining({ name: "projectName" })] }));
        expect(paths).toEqual(expect.arrayContaining(["/projects/17", "/cards/3"]));
        // The dialog's draft save, the row's Delete, and on /drafts the popup's save and the one a second later never reached the server.
        expect(writes).toBe(0);
    }, 300_000);

    it("does not click the entries of a table row's menu", async () => {
        writes = 0;
        await crawlFrom("/menu-row", 1, 1);
        expect(writes).toBe(0);
    }, 120_000);

    it("ties API calls to their hash route, and keeps GraphQL operations apart", async () => {
        const { r } = await crawlFrom("/spa", 10);
        const calls = (path: string) => r.pages.find((p) => p.path === path)!.apiCalls;
        // discovery-9: each view lists its own call, not every call seen before it.
        expect(calls("/spa#/beta")).toContain("GET /api/beta");
        expect(calls("/spa#/beta")).not.toContain("GET /api/alpha");
        const g = await crawlFrom("/gql", 1, 0);
        // discovery-6: one endpoint per operation.
        expect(g.endpoints.filter((e) => e.path === "/graphql").map((e) => e.graphql)).toEqual(
            expect.arrayContaining([
                { operation: "Products", kind: "query" },
                { operation: "Orders", kind: "query" },
                { operation: "AddToCart", kind: "mutation" },
            ]),
        );
    }, 120_000);
});
