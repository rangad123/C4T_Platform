/**
 * What the crawl reaches on a small local site (quality round 2026-12-11, explore-1, -4, -5, -6, -7, -11): fields outside any <form>, a
 * navigation button named "Orders" and a /purchases list, every accordion section, icon-only links, content that loads on scroll, and the
 * app's own pages ahead of a large sitemap of slug addresses.
 *   node scripts/with-lock.mjs browser -- npx vitest run tests/engine/discovery/crawler-reach.test.ts
 */
import http from "node:http";
import type { AddressInfo } from "node:net";
import type { Browser } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "../../../src/config.js";
import type { EngineContext } from "../../../src/engine/context.js";
import { BrowserSession, launchChromium } from "../../../src/engine/discovery/browser.js";
import { crawl, slugPattern, UNSAFE_NAME } from "../../../src/engine/discovery/crawler.js";
import { FORMLESS_ID } from "../../../src/engine/discovery/snapshot.js";

const ctx = { config: loadConfig({}), emit: () => undefined, llm: null } as unknown as EngineContext;
const html = (title: string, body: string) => `<!doctype html><html><head><title>${title}</title></head><body><h1>${title}</h1>${body}</body></html>`;

const accordion = [1, 2, 3, 4]
    .map((n) => `<button aria-expanded="false" onclick="this.setAttribute('aria-expanded','true');this.nextElementSibling.innerHTML='<a href=/acc-${n}>Part ${n}</a>'">Section ${n}</button><div></div>`)
    .join("");
const SITE: Record<string, string> = {
    "/": html(
        "Home",
        `<nav><button onclick="location.href='/orders'">Orders</button><a href="/purchases">Purchases</a><a href="/formless">Profile</a><a href="/account-type">Account</a><a href="/items/3/delete">Remove item</a></nav>${accordion}
        <div style="height:3000px"></div><div id="end"></div>
        <script>addEventListener("scroll", () => { if (innerHeight + scrollY >= document.body.scrollHeight - 5 && !document.getElementById("more")) document.getElementById("end").innerHTML = '<a id="more" href="/item-99">Item 99</a>'; });</script>`,
    ),
    "/formless": html(
        "Profile",
        `<a href="/settings" aria-label="Settings"><svg width="10" height="10"></svg></a><a href="/cart"><img alt="Cart" src="data:image/gif;base64,R0lGODlhAQABAAAAACw="></a>
        <main><label>Email <input type="email" name="email" required></label><label>Age <input type="number" name="age" min="18"></label><button>Update</button></main>`,
    ),
    // A form-less field the app renders only after a choice (a React panel), not one hidden by CSS.
    "/account-type": html(
        "Account",
        `<main><label for="kind">Account type</label><select id="kind" name="kind" onchange="const c = document.getElementById('co'); if (this.value === 'business' && !c) this.insertAdjacentHTML('afterend', '<label id=co>Company name <input name=company></label>'); else if (this.value !== 'business' && c) c.remove();"><option value="personal">Personal</option><option value="business">Business</option></select><label>Email <input type="email" name="email"></label></main>`,
    ),
};
const plain = (path: string) => SITE[path] ?? html(path.slice(1) || "Home", "<p>Plain page.</p><a href='/'>Home</a>");

/** A site whose sitemap lists 40 blog posts with slug addresses, and whose home page links to 5 pages of the app. */
const NAV = ["/account", "/settings", "/admin", "/orders", "/profile"];
const blog = Array.from({ length: 40 }, (_, i) => `/blog/post-number-${i}`);
const BLOG_SITE = (path: string): [string, string] => {
    if (path === "/sitemap.xml") return ["application/xml", `<?xml version="1.0"?><urlset>${blog.map((b) => `<loc>${origin2}${b}</loc>`).join("")}</urlset>`];
    if (path === "/") return ["text/html", html("Home", NAV.map((n) => `<a href="${n}">${n.slice(1)}</a>`).join(" "))];
    return ["text/html", html(path, "<p>Page.</p>")];
};

let server: http.Server;
let server2: http.Server;
let origin = "";
let origin2 = "";
let browser: Browser;

beforeAll(async () => {
    server = http.createServer((req, res) => {
        const path = new URL(req.url ?? "/", "http://x").pathname;
        if (path === "/sitemap.xml" || path === "/robots.txt") return void res.writeHead(404).end();
        res.writeHead(200, { "content-type": "text/html" }).end(plain(path));
    });
    server2 = http.createServer((req, res) => {
        const [type, body] = BLOG_SITE(new URL(req.url ?? "/", "http://x").pathname);
        res.writeHead(req.url === "/robots.txt" ? 404 : 200, { "content-type": type }).end(body);
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    await new Promise<void>((r) => server2.listen(0, "127.0.0.1", r));
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    origin2 = `http://127.0.0.1:${(server2.address() as AddressInfo).port}`;
    browser = await launchChromium(true);
}, 30_000);
afterAll(async () => {
    await browser?.close();
    server?.close();
    server2?.close();
});

describe("the safety words", () => {
    it("refuse actions as whole words, and never a list's name", () => {
        for (const name of ["Delete", "Pay now", "Place order", "Save", "Sign out", "Submit"]) expect(UNSAFE_NAME.test(name), name).toBe(true);
        for (const name of ["Orders", "Payments", "Saved searches", "Sender", "Border colour", "Purchase orders"]) expect(UNSAFE_NAME.test(name), name).toBe(false);
    });
    it("slug addresses share one pattern under their parent", () => {
        expect(slugPattern("http://a.test/blog/how-to-test")).toBe(slugPattern("http://a.test/blog/why-tests-fail"));
        expect(slugPattern("http://a.test/about-us")).toBeUndefined();
        expect(slugPattern("http://a.test/settings/profile")).toBeUndefined();
    });
});

describe("a crawl of a small site", () => {
    it("reaches form-less fields, nav buttons, every accordion section, icon links and content loaded on scroll", async () => {
        const session = await BrowserSession.launch(browser, { startUrl: origin });
        try {
            const r = await crawl(session, ctx, { startUrl: origin, maxPages: 20, maxDepth: 2, maxPerPattern: 3 });
            const paths = r.pages.map((p) => p.path);
            // explore-4: a nav button named "Orders" and a /purchases link are followed; a delete address is not.
            expect(paths).toEqual(expect.arrayContaining(["/orders", "/purchases"]));
            expect(paths).not.toContain("/items/3/delete");
            // explore-5: every accordion section was opened.
            expect(paths).toEqual(expect.arrayContaining(["/acc-1", "/acc-2", "/acc-3", "/acc-4"]));
            // explore-11: a link added when the page is scrolled to the bottom.
            expect(paths).toContain("/item-99");
            const profile = r.pages.find((p) => p.path === "/formless")!;
            // explore-6: icon-only links are read with their label or image text.
            expect(profile.links).toEqual(expect.arrayContaining([{ text: "Settings", href: `${origin}/settings` }, { text: "Cart", href: `${origin}/cart` }]));
            // explore-1: fields outside any <form> are one form, with their constraints and the browser's validation message.
            const form = profile.forms.find((f) => f.id === FORMLESS_ID)!;
            expect(form.fields.map((f) => [f.name, f.type, f.required])).toEqual([
                ["email", "email", true],
                ["age", "number", false],
            ]);
            expect(form.fields[1]!.min).toBe("18");
            expect(form.fields[0]!.validation).toMatchObject({ check: "type", message: expect.any(String) });
            expect(form.fields[0]!.validation!.message.length).toBeGreaterThan(0);
            // explore-1: a form-less field rendered after a choice is found as conditional.
            const account = r.pages.find((p) => p.path === "/account-type")!.forms.find((f) => f.id === FORMLESS_ID)!;
            expect(account.conditional).toContainEqual({ when: "Account type = Business", shows: ["Company name"] });
        } finally {
            await session.close();
        }
    }, 180_000);

    it("visits the app's own pages before a sitemap of 40 blog posts", async () => {
        const session = await BrowserSession.launch(browser, { startUrl: origin2 });
        try {
            const r = await crawl(session, ctx, { startUrl: origin2, maxPages: 20, maxDepth: 2, maxPerPattern: 3 });
            const paths = r.pages.map((p) => p.path);
            expect(paths).toEqual(expect.arrayContaining(NAV));
            // The blog's slugs share a cap: twice the per-pattern cap.
            expect(paths.filter((p) => p.startsWith("/blog/")).length).toBeLessThanOrEqual(6);
        } finally {
            await session.close();
        }
    }, 180_000);
});
