/** A small application model for the shared page knowledge tests (knowledge-store-unit, knowledge-isolation-unit). */
import type { ApiEndpointModel, AppModel, PageModel } from "../../src/engine/understanding/app-model.js";

export const ORIGIN = "https://shop.example.com";

export function page(path: string, o: Partial<PageModel> = {}): PageModel {
    return {
        url: `${ORIGIN}${path}`,
        path,
        title: `Page ${path}`,
        type: "content",
        depth: path === "/" ? 0 : 1,
        status: 200,
        headings: [`Heading of ${path}`],
        forms: [],
        components: [{ role: "button", name: `Open ${path}`, locatorHint: `getByRole('button', { name: 'Open ${path}' })` }],
        links: [{ text: "Home", href: `${ORIGIN}/` }],
        aria: `- heading "aria of ${path}"`,
        text: `visible text of ${path}`,
        apiCalls: [],
        revealed: [`menu item on ${path}`],
        consoleErrors: [],
        discovery: 2,
        menus: [{ name: "Main", items: ["Shop", "Cart"] }],
        interactions: [],
        revealedLinks: [],
        probedAt: "2026-11-20T10:00:00.000Z",
        reuses: 0,
        loadMs: 321,
        ...o,
    };
}

export function api(method: string, path: string, o: Partial<ApiEndpointModel> = {}): ApiEndpointModel {
    return { method, path, origin: ORIGIN, statuses: [200], queryParams: [], source: "network", usedIn: [], ...o };
}

export function model(pages: PageModel[], o: Partial<AppModel> = {}): AppModel {
    return {
        url: `${ORIGIN}/`,
        origin: ORIGIN,
        siteType: "ecommerce",
        purpose: "A shop",
        features: [],
        pages,
        navigation: pages.filter((p) => p.path !== "/").map((p) => ({ from: "/", to: p.path, label: `Go to ${p.path}` })),
        apis: [],
        authentication: { required: false, mechanisms: [], loggedIn: false },
        journeys: [],
        externalDependencies: [],
        documentedTestCases: [],
        stats: { pagesVisited: pages.length, pagesSkipped: 0, apisFound: 0, durationMs: 1 },
        ...o,
    };
}
