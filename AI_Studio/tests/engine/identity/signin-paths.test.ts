/**
 * Sign-in forms the unattended sign-in (src/engine/discovery/auth.ts) meets, and a session the crawl renews
 * (src/engine/discovery/crawler.ts relogin): a two-step sign-in (the name first, the password on the next page or shown after
 * "Next"), a header whose "Create account" link comes before "Sign in", a sign-in on another site (single sign-on), and a page the
 * account may not open that shows the sign-in form while the session still works. A local site on a port of its own.
 */
import http from "node:http";
import type { AddressInfo } from "node:net";
import type { Browser } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "../../../src/config.js";
import type { EngineContext } from "../../../src/engine/context.js";
import { login } from "../../../src/engine/discovery/auth.js";
import { BrowserSession, launchChromium } from "../../../src/engine/discovery/browser.js";
import { crawl } from "../../../src/engine/discovery/crawler.js";
import { generateAccessSpecs, surveyAccess } from "../../../src/engine/identity/access.js";

const USER = "ana@example.test";
const PASS = "Right-pass-1";
let BASE = "";
/** The same server under another host name: another site to the browser session. */
let OTHER = "";
let server: http.Server;
let browser: Browser;
const sessions = new Set<string>();
const posts: string[] = [];
let rlLogins = 0;
/** The two-step relogin app: the session ends at the first page after /rl/admin was opened, once. */
let adminSeen = false;
let expired = false;
const acSessions = new Map<string, { who: string; left: number }>();
/** The shop-style app: sign-in lands on its public home page; the session ends at the first page after one was served, once. */
let pubLogins = 0;
let pubServed = false;
let pubExpired = false;

const layout = (title: string, body: string) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${title}</title></head><body>${body}</body></html>`;
const sid = (req: http.IncomingMessage) => /(?:^|;\s*)sid=([^;]+)/.exec(req.headers.cookie ?? "")?.[1];
const signedIn = (req: http.IncomingMessage) => sessions.has(sid(req) ?? "");
const read = (req: http.IncomingMessage): Promise<URLSearchParams> =>
    new Promise((resolve) => {
        let raw = "";
        req.on("data", (c) => (raw += c));
        req.on("end", () => resolve(new URLSearchParams(raw)));
    });
const newSession = () => {
    const id = `s${sessions.size + 1}-${Date.now()}`;
    sessions.add(id);
    return `sid=${id}; Path=/; HttpOnly`;
};

beforeAll(async () => {
    server = http.createServer(async (req, res) => {
        const url = new URL(req.url ?? "/", "http://x");
        const p = url.pathname;
        const html = (s: string, status = 200) => res.writeHead(status, { "content-type": "text/html; charset=utf-8" }).end(s);
        const go = (to: string, cookie?: string) => res.writeHead(303, { location: to, ...(cookie ? { "set-cookie": cookie } : {}) }).end();
        if (req.method === "POST") posts.push(p);

        // Two steps on two pages: the email, then the password page (the name only as a hidden field).
        if (p === "/id/") return html(layout("Shop", signedIn(req) ? `<h1>Your dashboard</h1><a href="/logout">Log out</a>` : `<h1>Shop</h1><a href="/id/login">Sign in</a>`));
        if (p === "/id/login") return html(layout("Sign in", `<h1>Sign in</h1><form method="post" action="/id/login/identifier"><label>Email address <input type="email" name="username" autocomplete="username" required></label><button type="submit">Continue</button></form>`));
        if (p === "/id/login/identifier" && req.method === "POST") return go(`/id/login/password?u=${encodeURIComponent((await read(req)).get("username") ?? "")}`);
        if (p === "/id/login/password") {
            if (req.method === "POST") {
                const f = await read(req);
                if (f.get("username") !== USER || f.get("password") !== PASS) return html(layout("Sign in", `<p role="alert">Wrong password.</p>`), 401);
                return go("/id/home", newSession());
            }
            const u = url.searchParams.get("u") ?? "";
            return html(layout("Sign in", `<h1>Enter your password</h1><p>Signing in as ${u.replace(/[<>&"]/g, "")}</p><form method="post" action="/id/login/password"><input type="hidden" name="username" value="${u.replace(/[<>&"]/g, "")}"><label>Password <input type="password" name="password"></label><button type="submit">Sign in</button></form>`));
        }
        if (p === "/id/home") return signedIn(req) ? html(layout("Home", `<h1>Your dashboard</h1><a href="/logout">Log out</a>`)) : go("/id/login");

        // Two steps on one page: the password field is shown after "Next".
        if (p === "/ip/") return html(layout("Shop", `<h1>Shop</h1><a href="/ip/login">Log in</a>`));
        if (p === "/ip/login") {
            if (req.method === "POST") {
                const f = await read(req);
                if (f.get("username") !== USER || f.get("password") !== PASS) return html(layout("Sign in", `<p role="alert">Wrong password.</p>`), 401);
                return go("/ip/home", newSession());
            }
            return html(
                layout(
                    "Log in",
                    `<h1>Log in</h1><form method="post" action="/ip/login"><label>Email <input type="email" name="username" autocomplete="username"></label>
<button type="button" id="next">Next</button><div id="step2" hidden><label>Password <input type="password" name="password"></label><button type="submit">Log in</button></div></form>
<script>document.getElementById("next").onclick = () => { document.getElementById("step2").hidden = false; document.getElementById("next").hidden = true; };</script>`,
                ),
            );
        }
        if (p === "/ip/home") return signedIn(req) ? html(layout("Home", `<h1>Your dashboard</h1><a href="/logout">Log out</a>`)) : go("/ip/login");

        // "Create account" before "Sign in" in the header.
        if (p === "/ca/") return html(layout("Shop", `<header><a href="/ca/register">Create account</a> <a href="/ca/login">Sign in</a></header><h1>Shop</h1>`));
        if (p === "/ca/register") {
            if (req.method === "POST") return html(layout("Create account", `<p role="alert">Please fill in every field.</p>`), 400);
            return html(layout("Create account", `<h1>Create account</h1><form method="post" action="/ca/register"><label>Full name <input type="text" name="name"></label><label>Email <input type="email" name="email"></label><label>Password <input type="password" name="password"></label><label>Repeat password <input type="password" name="password2"></label><button type="submit">Create account</button></form>`));
        }
        if (p === "/ca/login") {
            if (req.method === "POST") {
                const f = await read(req);
                if (f.get("email") !== USER || f.get("password") !== PASS) return html(layout("Sign in", `<p role="alert">Wrong email or password.</p>`), 401);
                return go("/ca/home", newSession());
            }
            return html(layout("Sign in", `<h1>Sign in</h1><form method="post" action="/ca/login"><label>Email <input type="email" name="email"></label><label>Password <input type="password" name="password"></label><button type="submit">Sign in</button></form>`));
        }
        if (p === "/ca/home") return signedIn(req) ? html(layout("Home", `<h1>Your dashboard</h1><a href="/logout">Log out</a>`)) : go("/ca/login");

        // Single sign-on: the app sends visitors to an identity provider on another site, or links to it.
        if (p === "/sso/") return go(`${OTHER}/idp/authorize?client=shop`);
        if (p === "/sso-link/") return html(layout("Shop", `<h1>Shop</h1><a href="${OTHER}/idp/authorize?client=shop">Sign in</a>`));
        if (p === "/idp/authorize") return html(layout("Identity provider", `<form method="post" action="/idp/login"><input type="email" name="email"><input type="password" name="password"><button type="submit">Sign in</button></form>`));

        // Django style: a page the account may not open shows the sign-in form although the session still works.
        if (p === "/rl/login") {
            if (req.method === "POST") {
                const f = await read(req);
                if (f.get("email") !== USER || f.get("password") !== PASS) return html(layout("Sign in", `<p role="alert">Wrong email or password.</p>`), 401);
                rlLogins++;
                return go("/rl/home", newSession());
            }
            return html(layout("Sign in", `<h1>Sign in</h1><form method="post" action="/rl/login"><label>Email <input type="email" name="email"></label><label>Password <input type="password" name="password"></label><button type="submit">Sign in</button></form>`));
        }
        if (p === "/rl/admin") {
            adminSeen = true;
            return go("/rl/login?next=/rl/admin");
        }
        if (p.startsWith("/rl/")) {
            if (p.startsWith("/rl/p") && adminSeen && !expired && signedIn(req)) {
                expired = true;
                sessions.delete(sid(req)!);
            }
            if (!signedIn(req)) return go(`/rl/login?next=${encodeURIComponent(p)}`);
            if (p === "/rl/home") return html(layout("Home", `<h1>Home</h1><a href="/rl/logout">Log out</a> <a href="/rl/admin">Staff area</a> <a href="/rl/p1">Page 1</a> <a href="/rl/p2">Page 2</a> <a href="/rl/p3">Page 3</a> <a href="/rl/p4">Page 4</a>`));
            return html(layout(`Page ${p.slice(5)}`, `<h1>Page ${p.slice(5)}</h1><a href="/rl/home">Home</a>`));
        }
        // Shop style: the sign-in lands on the public home page, which opens without a password field signed out too.
        if (p === "/pub/login") {
            if (req.method === "POST") {
                const f = await read(req);
                if (f.get("email") !== USER || f.get("password") !== PASS) return html(layout("Sign in", `<p role="alert">Wrong email or password.</p>`), 401);
                pubLogins++;
                return go("/pub/", newSession());
            }
            return html(layout("Sign in", `<h1>Sign in</h1><form method="post" action="/pub/login"><label>Email <input type="email" name="email"></label><label>Password <input type="password" name="password"></label><button type="submit">Sign in</button></form>`));
        }
        if (p === "/pub/" || p === "/pub") return html(layout("Shop", signedIn(req) ? `<h1>Shop</h1><a href="/pub/logout">Log out</a> <a href="/pub/p1">Page 1</a> <a href="/pub/p2">Page 2</a> <a href="/pub/p3">Page 3</a> <a href="/pub/p4">Page 4</a>` : `<h1>Shop</h1><a href="/pub/login">Sign in</a>`));
        if (p.startsWith("/pub/p")) {
            if (pubServed && !pubExpired && signedIn(req)) {
                pubExpired = true;
                sessions.delete(sid(req)!);
            }
            if (!signedIn(req)) return go(`/pub/login?next=${encodeURIComponent(p)}`);
            pubServed = true;
            return html(layout(`Page ${p.slice(6)}`, `<h1>Page ${p.slice(6)}</h1><a href="/pub/">Shop</a>`));
        }
        // Two accounts; the editor's session lasts for two pages after the home page, then the sign-in form comes back.
        if (p === "/ac/login") {
            if (req.method === "POST") {
                const f = await read(req);
                const who = f.get("password") === PASS ? (f.get("email") === "admin@example.test" ? "admin" : f.get("email") === "editor@example.test" ? "editor" : "") : "";
                if (!who) return html(layout("Sign in", `<p role="alert">Wrong email or password.</p>`), 401);
                const id = `${who}-${Date.now()}-${Math.random()}`;
                acSessions.set(id, { who, left: who === "editor" ? 2 : 1_000 });
                return go("/ac/home", `sid=${id}; Path=/; HttpOnly`);
            }
            return html(layout("Sign in", `<h1>Sign in</h1><form method="post" action="/ac/login"><label>Email <input type="email" name="email"></label><label>Password <input type="password" name="password"></label><button type="submit">Sign in</button></form>`));
        }
        if (p.startsWith("/ac/")) {
            const s = acSessions.get(sid(req) ?? "");
            if (s && p !== "/ac/home" && s.left-- <= 0) acSessions.delete(sid(req)!);
            if (!acSessions.has(sid(req) ?? "")) return go("/ac/login");
            const pages: Record<string, string> = { "/ac/reports": "Monthly reports", "/ac/news": "Company news", "/ac/team": "Team directory", "/ac/admin-users": "User management" };
            if (p === "/ac/home") return html(layout("Home", `<h1>Workspace</h1>${Object.keys(pages).map((k) => `<a href="${k}">${pages[k]}</a>`).join(" ")}`));
            if (p === "/ac/admin-users" && s!.who !== "admin") return html(layout("Not allowed", `<h1>Not allowed</h1>`), 403);
            if (pages[p]) return html(layout(pages[p]!, `<h1>${pages[p]}</h1><a href="/ac/home">Workspace</a>`));
        }
        res.writeHead(404).end();
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const port = (server.address() as AddressInfo).port;
    BASE = `http://127.0.0.1:${port}`;
    OTHER = `http://localhost:${port}`;
    browser = await launchChromium(true);
}, 30_000);

afterAll(async () => {
    await browser?.close();
    await new Promise((r) => server?.close(r));
});

const context = (events: string[]): EngineContext => ({ config: loadConfig({}), emit: (e: { message: string }) => events.push(e.message), llm: null }) as unknown as EngineContext;

async function signIn(start: string) {
    const session = await BrowserSession.launch(browser, { startUrl: start });
    try {
        const r = await login(session, start, { username: USER, password: PASS });
        return { r, url: session.page.url() };
    } finally {
        await session.close();
    }
}

describe("the unattended sign-in", () => {
    it("signs in when the password page comes after the email page", async () => {
        const { r, url } = await signIn(`${BASE}/id/`);
        expect(r).toMatchObject({ ok: true, loginPath: "/id/login" });
        expect(new URL(url).pathname).toBe("/id/home");
    }, 60_000);

    it("signs in when the password field is shown after Next on the same page", async () => {
        const { r, url } = await signIn(`${BASE}/ip/`);
        expect(r).toMatchObject({ ok: true, loginPath: "/ip/login" });
        expect(new URL(url).pathname).toBe("/ip/home");
    }, 60_000);

    it("opens Sign in, not Create account, and never sends the sign-up form", async () => {
        posts.length = 0;
        const { r } = await signIn(`${BASE}/ca/`);
        expect(r).toMatchObject({ ok: true, loginPath: "/ca/login" });
        expect(posts).not.toContain("/ca/register");
    }, 60_000);

    it("types nothing into another site's sign-in form the app redirects to, and says the sign-in is there", async () => {
        posts.length = 0;
        const { r } = await signIn(`${BASE}/sso/`);
        // A redirect is followed by the browser (the session's route never sees its next hop): the password must not go there.
        expect(posts).not.toContain("/idp/login");
        expect(r.ok).toBe(false);
        expect(r.error).toContain(new URL(OTHER).host);
        expect(r.error).toMatch(/another site/);
    }, 60_000);

    it("says the sign-in is on another site when the Sign in link leads there", async () => {
        const { r } = await signIn(`${BASE}/sso-link/`);
        expect(r.ok).toBe(false);
        expect(r.error).toContain(new URL(OTHER).host);
        expect(r.error).toMatch(/another site/);
    }, 60_000);
});

describe("a wrong password on the app's own sign-in form", () => {
    it("says the sign-in did not succeed, not that it is on another site, when the home page's Log in link led to another site first", async () => {
        // A site of its own (its /login is the fallback address): a marketing home whose "Log in" goes to an accounts site.
        const own = http.createServer((req, res) => {
            const p = new URL(req.url ?? "/", "http://x").pathname;
            if (p === "/") return res.writeHead(200, { "content-type": "text/html" }).end(layout("Home", `<h1>Home</h1><a href="${OTHER}/idp/authorize">Log in</a>`));
            if (p === "/login" && req.method === "POST") return res.writeHead(401, { "content-type": "text/html" }).end(layout("Sign in", `<p role="alert">Wrong email or password.</p><form method="post" action="/login"><input type="email" name="email"><input type="password" name="password"><button type="submit">Sign in</button></form>`));
            if (p === "/login") return res.writeHead(200, { "content-type": "text/html" }).end(layout("Sign in", `<form method="post" action="/login"><label>Email <input type="email" name="email"></label><label>Password <input type="password" name="password"></label><button type="submit">Sign in</button></form>`));
            res.writeHead(404).end();
        });
        await new Promise<void>((r) => own.listen(0, "127.0.0.1", r));
        try {
            const { r } = await signIn(`http://127.0.0.1:${(own.address() as AddressInfo).port}/`);
            expect(r).toMatchObject({ ok: false, loginPath: "/login" });
            expect(r.error).not.toMatch(/another site/);
            expect(r.error).toMatch(/did not succeed/);
        } finally {
            await new Promise((r) => own.close(r));
        }
    }, 60_000);
});

describe("the crawl's renewed session", () => {
    it("does not spend the renewal on a page the account may not open, and renews the session when it really ends", async () => {
        const session = await BrowserSession.launch(browser, { startUrl: BASE });
        const events: string[] = [];
        const creds = { username: USER, password: PASS };
        try {
            const first = await login(session, `${BASE}/rl/home`, creds);
            expect(first.ok).toBe(true);
            rlLogins = 1;
            const r = await crawl(session, context(events), {
                startUrl: `${BASE}/rl/home`,
                maxPages: 12,
                maxDepth: 1,
                maxPerPattern: 6,
                relogin: async () => (await login(session, `${BASE}/rl/home`, creds)).ok,
                signedInUrl: first.landingUrl,
            });
            const titles = r.pages.map((p) => p.title);
            expect(titles).toEqual(expect.arrayContaining(["Page 1", "Page 2", "Page 3", "Page 4"]));
            // One sign-in for the session that really ended (when it did), none for the staff page.
            expect(rlLogins).toBe(expired ? 2 : 1);
            expect(events.filter((e) => e === "Signed in again after the session ended")).toHaveLength(expired ? 1 : 0);
            expect(events.join("\n")).not.toMatch(/explored signed out/);
        } finally {
            await session.close();
        }
    }, 120_000);
});

describe("the crawl's renewed session after a sign-in that lands on a public page", () => {
    it("signs in again when the session ends, though the landing page opens signed out without a password field", async () => {
        const session = await BrowserSession.launch(browser, { startUrl: BASE });
        const events: string[] = [];
        const creds = { username: USER, password: PASS };
        try {
            const first = await login(session, `${BASE}/pub/`, creds);
            expect(first).toMatchObject({ ok: true, landingUrl: `${BASE}/pub/` });
            const r = await crawl(session, context(events), {
                startUrl: `${BASE}/pub/`,
                maxPages: 12,
                maxDepth: 1,
                maxPerPattern: 6,
                relogin: async () => (await login(session, `${BASE}/pub/`, creds)).ok,
                signedInUrl: first.landingUrl,
            });
            expect(pubExpired).toBe(true);
            expect(r.pages.map((p) => p.title)).toEqual(expect.arrayContaining(["Page 1", "Page 2", "Page 3", "Page 4"]));
            expect(pubLogins).toBe(2);
            expect(events.filter((e) => e === "Signed in again after the session ended")).toHaveLength(1);
        } finally {
            await session.close();
        }
    }, 120_000);
});

describe("the access survey's signed-in accounts", () => {
    it("renews an account's session that ends mid-survey, so the pages it missed are not taken for pages closed to it", async () => {
        const events: string[] = [];
        const roles = ["admin", "editor"].map((name) => ({ name, username: `${name}@example.test`, password: PASS }));
        const reach = await surveyAccess(context(events), browser, `${BASE}/ac/home`, roles, { maxPages: 10, maxDepth: 2, perPattern: 4 });
        const editor = reach.find((r) => r.who === "editor")!;
        // Either the editor saw its pages, or its survey says it went on signed out; never a short list taken as the whole truth.
        if (!editor.incomplete) expect(editor.pages.map((p) => p.path)).toEqual(expect.arrayContaining(["/ac/reports", "/ac/news", "/ac/team"]));
        const editorChecks = generateAccessSpecs(reach, { maxSpecs: 20, maxOrdinary: 20 }).filter((s) => s.title.startsWith("“editor” account"));
        expect(editorChecks.map((s) => s.title).filter((t) => /\/ac\/(reports|news|team)$/.test(t))).toEqual([]);
    }, 180_000);
});
