/** Which pages of an explored app are checked (a11y/specs.ts selectKeyPages: accessibility, health, visual, performance, Localization). */
import { describe, expect, it } from "vitest";
import { selectKeyPages } from "../../../src/engine/a11y/specs.js";
import type { AppModel, PageModel, PageType } from "../../../src/engine/understanding/app-model.js";

const page = (path: string, type: PageType, depth = 1): PageModel =>
    ({ url: `http://shop.test${path}`, path, title: path, type, depth, status: 200, headings: [], forms: [], components: [], links: [], aria: "", text: "", apiCalls: [], revealed: [], consoleErrors: [], loadMs: 1 }) as PageModel;
const model = (pages: PageModel[]) => ({ origin: "http://shop.test", pages, authentication: { loggedIn: false } }) as unknown as AppModel;

describe("key pages of an app routed by a query value", () => {
    it("are one per routed page, not one for the whole app", () => {
        const picked = selectKeyPages(
            model([
                page("/", "home", 0),
                page("/index.php?route=checkout/cart", "cart"),
                page("/index.php?route=product/category&path=20", "listing"),
                page("/index.php?route=product/product&product_id=40", "detail"),
                page("/index.php?route=product/product&product_id=41", "detail"),
                page("/index.php?route=information/contact", "form"),
            ]),
            10,
        ).map((k) => k.page.path);
        expect(picked).toEqual(["/", "/index.php?route=checkout/cart", "/index.php?route=information/contact", "/index.php?route=product/category&path=20", "/index.php?route=product/product&product_id=40"]);
    });

    it("still takes one page of a list however its query changes (page numbers, search terms)", () => {
        const picked = selectKeyPages(model([page("/products?page=2", "listing"), page("/products?q=shirt", "listing"), page("/products", "listing")]), 10).map((k) => k.page.path);
        expect(picked).toHaveLength(1);
    });
});

describe("pages whose scripts failed while exploring", () => {
    const failed = (path: string, type: PageType) => ({ ...page(path, type), consoleErrors: ["boom"] });
    const paths = (pages: PageModel[], max: number) => selectKeyPages(model(pages), max).map((k) => k.page.path);
    const shop = [page("/", "home", 0), page("/login", "login"), failed("/reports", "other"), failed("/stock", "other"), failed("/prices", "other"), page("/about", "other")];

    it("are all checked when there is room, past the limit for their type", () => {
        expect(paths(shop, 10).sort()).toEqual(["/", "/login", "/prices", "/reports", "/stock"]);
    });

    it("never push out another type of page, and one template stays one page", () => {
        expect(paths(shop, 3).sort()).toEqual(["/", "/login", "/prices"]);
        expect(paths(shop, 4)).toHaveLength(4);
        expect(paths([failed("/item/1", "detail"), failed("/item/2", "detail")], 10)).toEqual(["/item/1"]);
    });
});
