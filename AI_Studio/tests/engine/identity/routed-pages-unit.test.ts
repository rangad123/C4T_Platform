/**
 * Apps whose pages differ by their hash route (/#/basket, /#/administration: Angular, Vue and React hash routers) or by a routing value in
 * the query (index.php?route=account/order): the access survey and the signed-in checks see each of those pages, not one page "/".
 */
import { describe, expect, it } from "vitest";
import { routePath } from "../../../src/engine/discovery/network.js";
import { sameSiteLanding } from "../../../src/engine/discovery/start-url.js";
import { generateAccessSpecs, reachedPages, type Reach } from "../../../src/engine/identity/access.js";
import { modelCandidates, needsSignIn } from "../../../src/engine/identity/signed-in.js";
import type { AppModel, PageModel, PageType } from "../../../src/engine/understanding/app-model.js";

const page = (path: string, type: PageType, heading: string, controls: string[] = []): PageModel => ({
    url: `http://shop.test${path}`,
    path,
    title: heading,
    type,
    depth: 1,
    status: 200,
    headings: [heading],
    forms: [],
    components: controls.map((name) => ({ role: "button", name, locatorHint: `getByRole("button", { name: ${JSON.stringify(name)} })` })),
    links: [],
    aria: "",
    text: "",
    apiCalls: [],
    revealed: [],
    consoleErrors: [],
    loadMs: 10,
});

describe("which page an address shows", () => {
    it("keeps the hash route and a routing value, and drops what only fills the page", () => {
        expect(routePath("http://shop.test/#/administration")).toBe("/#/administration");
        expect(routePath("/#/search?q=apple")).toBe("/#/search");
        expect(routePath("/index.php?route=account/order&user_token=8f2a91c0")).toBe("/index.php?route=account/order");
        expect(routePath("/products?page=2&sort=price")).toBe("/products");
        expect(routePath("/orders/42?tab=items#reviews")).toBe("/orders/42?tab=items");
    });

    it("an exploration asked to start on a hash route still starts there after the site moved it to https", () => {
        expect(sameSiteLanding("http://shop.test/#/dashboard", "https://shop.test/")).toBe("https://shop.test/#/dashboard");
    });
});

describe("the access survey on a hash-routed app", () => {
    const visitor = [page("/", "home", "All Products"), page("/#/search", "search", "Search Results"), page("/#/login", "login", "Login")];
    const admin = [...visitor.filter((p) => p.type !== "login"), page("/#/basket", "cart", "Your Basket"), page("/#/administration", "other", "Administration", ["Delete user"])];

    it("keeps every view the account reached, with its heading and controls", () => {
        const r = reachedPages(admin);
        expect(r.pages.map((p) => p.path)).toEqual(["/", "/#/search", "/#/basket", "/#/administration"]);
        expect(r.controls).toEqual([{ path: "/#/administration", names: ["Delete user"] }]);
    });

    it("checks that a visitor cannot open the admin's administration view", () => {
        const reach: Reach[] = [
            { who: "anonymous", ...reachedPages(visitor) },
            { who: "admin", ...reachedPages(admin) },
        ];
        const paths = generateAccessSpecs(reach).map((s) => JSON.parse(String(s.steps.find((x) => x.action === "assert")!.expected)).path);
        expect(paths).toContain("/#/administration");
    });
});

describe("signed-in checks on a hash-routed or query-routed app", () => {
    const model = (pages: PageModel[], loginPath: string): AppModel =>
        ({ url: "http://shop.test/", origin: "http://shop.test", pages, navigation: [], apis: [], authentication: { required: true, loginPath, mechanisms: ["form"], loggedIn: true } }) as unknown as AppModel;

    it("offers each view as a candidate, not one page '/'", () => {
        const pages = [page("/", "home", "All Products"), page("/#/basket", "cart", "Your Basket"), page("/#/order-history", "account", "Order History"), page("/#/privacy-security", "account", "Privacy and Security"), page("/#/login", "login", "Login")];
        const got = modelCandidates(model(pages, "/#/login"), "/#/login").map((k) => k.page.path);
        expect(got).toEqual(expect.arrayContaining(["/", "/#/basket", "/#/order-history", "/#/privacy-security"]));
    });

    it("keeps the home page a candidate when the sign-in is a hash route of it", () => {
        const pages = [page("/", "home", "All Products"), page("/#/login", "login", "Login")];
        expect(modelCandidates(model(pages, "/#/login"), "/#/login").map((k) => k.page.path)).toContain("/");
    });

    it("offers each page of a query-routed app", () => {
        const pages = [page("/index.php?route=common/home", "home", "Your Store"), page("/index.php?route=account/order", "account", "Order History"), page("/index.php?route=account/wishlist", "account", "My Wish List")];
        const got = modelCandidates(model(pages, "/index.php?route=account/login"), "/index.php?route=account/login").map((k) => k.page.path);
        expect(got).toHaveLength(3);
    });

    it("counts a view that shows the sign-in form in place as needing a sign-in: it is not the sign-in page itself", () => {
        expect(needsSignIn("/#/basket", "/#/login", { status: 200, finalPath: "/#/basket", hasPasswordField: true, text: "Please sign in" })).toBe(true);
        expect(needsSignIn("/index.php?route=account/order", "/index.php?route=account/login", { status: 200, finalPath: "/index.php?route=account/order", hasPasswordField: true, text: "Returning Customer" })).toBe(true);
        expect(needsSignIn("/#/login", "/#/login", { status: 200, finalPath: "/#/login", hasPasswordField: true, text: "Login" })).toBe(false);
    });
});
