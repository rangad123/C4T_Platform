import { EventEmitter } from "node:events";
import type { Page } from "playwright";
import { describe, expect, it } from "vitest";
import { documentedApiModels, isDocumentationPath, looksLikeDocumentation } from "../../../src/engine/discovery/docs.js";
import { NetworkInterceptor, normalizeApiPath, redactQuery } from "../../../src/engine/discovery/network.js";
import { generateApiSpecs } from "../../../src/engine/api/test-specs.js";
import { mergeApis } from "../../../src/engine/orchestrator.js";
import { generateLatencySpecs } from "../../../src/engine/performance/latency.js";
import { generateLoadSpecs } from "../../../src/engine/performance/load.js";
import type { ApiEndpointModel } from "../../../src/engine/understanding/app-model.js";

/** Just enough of a Playwright request/response pair for the interceptor. */
function exchange(o: { url: string; method?: string; type?: string; status?: number; body?: unknown; sent?: string; headers?: Record<string, string>; contentType?: string; answerHeaders?: Record<string, string> }) {
    const request = {
        url: () => o.url,
        method: () => o.method ?? "GET",
        resourceType: () => o.type ?? "fetch",
        headers: () => o.headers ?? {},
        allHeaders: async () => o.headers ?? {},
        postData: () => o.sent ?? null,
    };
    const response = {
        url: () => o.url,
        status: () => o.status ?? 200,
        request: () => request,
        headers: () => ({ "content-type": o.contentType ?? (o.body === undefined ? "text/html" : "application/json; charset=utf-8"), ...o.answerHeaders }),
        json: async () => o.body,
    };
    return { request, response };
}

async function watch(onPage: string, calls: Array<Parameters<typeof exchange>[0]>) {
    const page = new EventEmitter();
    const net = new NetworkInterceptor();
    net.attach(page as unknown as Page);
    net.setCurrentPage(onPage);
    for (const c of calls) {
        const { request, response } = exchange(c);
        page.emit("request", request);
        page.emit("response", response);
        await new Promise((r) => setTimeout(r, 0)); // each call finishes before the next starts
    }
    return net;
}

describe("API calls seen while exploring", () => {
    it("templates record ids in paths", () => {
        expect(normalizeApiPath("/api/users/12/orders/5f1d7c2e9b1e8a3d4c6f0a12")).toBe("/api/users/{id}/orders/{id}");
        expect(normalizeApiPath("/api/items/0b8e3c1a-4d2f-4e5a-9b6c-7d8e9f0a1b2c")).toBe("/api/items/{id}");
        expect(normalizeApiPath("/api/v2/users/me")).toBe("/api/v2/users/me");
        expect(normalizeApiPath("/")).toBe("/");
    });

    it("hides short secret names only when they are the whole name", () => {
        expect(redactQuery(new URL("https://a.test/x?code=123&zipcode=9&pin=1&spinner=on"))).toBe("?code=redacted&zipcode=9&pin=redacted&spinner=on");
        expect(redactQuery(new URL("https://a.test/x"))).toBe("");
    });

    it("folds calls into one endpoint per method and template, keeping no secrets", async () => {
        const net = await watch("https://shop.test/account", [
            { url: "https://shop.test/api/users/1?session_id=S1&page=1", body: { id: 1, password: "p", tags: ["a"] }, headers: { authorization: "Bearer abc" } },
            { url: "https://shop.test/api/users/2?sort=name", status: 404 },
            { url: "https://shop.test/api/users/2", method: "PUT", type: "xhr", sent: '{"name":"Ann","card":"4111"}' },
            { url: "https://cdn.other.test/lib.js", type: "script" },
            { url: "https://shop.test/account?_rsc=1x" },
        ]);
        const eps = net.getDiscoveredEndpoints();
        expect(eps.map((e) => `${e.method} ${e.path}`)).toEqual(["GET /api/users/{id}", "PUT /api/users/{id}"]);
        const get = eps[0]!;
        expect(get.statuses).toEqual([200, 404]);
        expect(get.examplePath).toBe("/api/users/1?session_id=redacted&page=1");
        expect(get.queryParams).toEqual(["session_id", "page", "sort"]);
        expect(get.requiresAuth).toBe(true);
        expect(get.usedIn).toEqual(["/account"]);
        expect(get.responseSchema).toEqual({ type: "object", properties: { id: { type: "number" }, password: { type: "string" }, tags: { type: "array", items: { type: "string" } } } });
        const put = eps[1]!;
        expect(put.sampleRequestBody).toEqual({ name: "Ann", card: "[redacted]" });
        expect(put.requiresAuth).toBeUndefined();
        expect(net.getAuthSchemes()).toEqual(["bearer"]);
        expect(net.getExternalHosts()).toEqual(["cdn.other.test"]);
    });
});

describe("API calls answered with an error as well as a success", () => {
    it("keeps the success's example address and shape, so the replayed call expects what the success answered", async () => {
        const net = await watch("https://shop.test/orders", [
            { url: "https://shop.test/api/orders/999", status: 404, body: { error: "Not found" } },
            { url: "https://shop.test/api/orders/12", body: [{ id: 12, total: 3 }] },
            { url: "https://shop.test/api/orders/13", status: 500, body: { error: "boom" } },
        ]);
        const [ep] = net.getDiscoveredEndpoints();
        expect(ep!.examplePath).toBe("/api/orders/12");
        expect(ep!.responseSchema).toMatchObject({ type: "array" });
        const happy = generateApiSpecs([ep!], { allowMutating: false, maxPerEndpoint: 6 }).specs.find((x) => x.tags.includes("happy-path"))!;
        expect(happy.steps.map((x) => (x.action === "request" ? x.path : x.action === "assertResponse" ? `${x.check} ${x.expected}` : x.action))).toEqual(["/api/orders/12", "statusClass 2xx", "jsonType array"]);
    });
});

describe("XHR calls outside /api/", () => {
    it("records an XHR that answers JSON (axios), also a +json kind, and still leaves out one that answers a page", async () => {
        const net = await watch("https://shop.test/billing", [
            { url: "https://shop.test/v1/invoices", type: "xhr", body: [{ id: 1 }] },
            { url: "https://shop.test/rest/users/3", type: "xhr", body: { data: { id: "3" } }, contentType: "application/vnd.api+json" },
            { url: "https://shop.test/partials/menu", type: "xhr" },
        ]);
        const eps = net.getDiscoveredEndpoints();
        expect(eps.map((e) => `${e.method} ${e.path}`)).toEqual(["GET /v1/invoices", "GET /rest/users/{id}"]);
        expect(eps[1]!.responseSchema).toMatchObject({ type: "object" });
    });
});

describe("documentation pages", () => {
    it("knows documentation addresses", () => {
        for (const p of ["/docs", "/docs/intro", "/readme", "/swagger-ui.html", "/test_cases", "/test-cases", "/api_list", "/api", "/api/v1", "/api/docs/"]) expect(isDocumentationPath(p), p).toBe(true);
        for (const p of ["/", "/about", "/api/users", "/products/docs", "/doctor"]) expect(isDocumentationPath(p), p).toBe(false);
    });

    it("only sends test or API documentation to the model", () => {
        expect(looksLikeDocumentation("Test scenario: checkout with an empty cart")).toBe(true);
        expect(looksLikeDocumentation("Our API is fast.")).toBe(false);
        expect(looksLikeDocumentation("Every API endpoint needs a key.")).toBe(true);
    });

    it("turns :id and <id> into templates and keeps concrete addresses as examples", () => {
        const models = documentedApiModels(
            [
                { name: "One order", method: "get", endpoint: "GET /api/orders/:orderId" },
                { name: "One user", method: "DELETE", endpoint: "api/users/<id>", expectedStatus: 204 },
                { name: "Feed", method: "GET", endpoint: "https://shop.test/api/feed?page=2", description: "The feed" },
            ],
            "https://shop.test",
        );
        expect(models.map((m) => [m.method, m.path, m.examplePath, m.statuses, m.summary])).toEqual([
            ["GET", "/api/orders/{orderId}", undefined, [], "One order"],
            ["DELETE", "/api/users/{id}", undefined, [204], "One user"],
            ["GET", "/api/feed", "/api/feed?page=2", [], "The feed"],
        ]);
        expect(models[2]!.queryParams).toEqual(["page"]);
    });
});

describe("GraphQL and hash-routed apps", () => {
    const gql = (operationName: string | undefined, query: string) => ({ url: "http://h.test/graphql", method: "POST", body: { data: {} }, sent: JSON.stringify({ ...(operationName ? { operationName } : {}), query, variables: {} }) });

    it("each GraphQL operation is an endpoint of its own; only queries are made with data changes off", async () => {
        const net = await watch("http://h.test/shop", [
            gql("Products", "query Products { products { id } }"),
            gql("Order", "query Order($id: ID!) { order(id: $id) { total } }"),
            gql("PlaceOrder", "mutation PlaceOrder($cart: ID!) { placeOrder(cart: $cart) { id } }"),
            gql(undefined, "{ viewer { name } }"),
        ]);
        const eps = net.getDiscoveredEndpoints();
        expect(eps.map((e) => [e.method, e.path, e.graphql])).toEqual([
            ["POST", "/graphql", { operation: "Products", kind: "query" }],
            ["POST", "/graphql", { operation: "Order", kind: "query" }],
            ["POST", "/graphql", { operation: "PlaceOrder", kind: "mutation" }],
            ["POST", "/graphql", { operation: "viewer", kind: "query" }],
        ]);
        expect((eps[2]!.sampleRequestBody as { query: string }).query).toContain("mutation PlaceOrder");
        const off = generateApiSpecs(eps, { allowMutating: false, maxPerEndpoint: 6 });
        expect(off.skippedMutating).toBe(1);
        const titled = off.specs.map((t) => t.title);
        expect(titled.some((t) => t.startsWith("POST /graphql Products:"))).toBe(true);
        expect(titled.some((t) => t.includes("PlaceOrder"))).toBe(false);
    });

    it("a persisted query (its name and hash, no document) is an operation of its own; only a GET one is a read (round 10)", async () => {
        const hash = (op: string) => JSON.stringify({ persistedQuery: { version: 1, sha256Hash: `${op}0123456789abcdef` } });
        const net = await watch("http://h.test/shop", [
            { url: `http://h.test/graphql?operationName=Products&variables=%7B%7D&extensions=${encodeURIComponent(hash("p"))}`, body: { data: {} } },
            { url: `http://h.test/graphql?operationName=Order&variables=%7B%7D&extensions=${encodeURIComponent(hash("o"))}`, body: { data: {} } },
            { url: "http://h.test/graphql", method: "POST", body: { data: {} }, sent: JSON.stringify({ operationName: "PlaceOrder", variables: {}, extensions: JSON.parse(hash("m")) }) },
        ]);
        expect(net.getDiscoveredEndpoints().map((e) => [e.method, e.path, e.graphql])).toEqual([
            ["GET", "/graphql", { operation: "Products", kind: "query" }],
            ["GET", "/graphql", { operation: "Order", kind: "query" }],
            ["POST", "/graphql", { operation: "PlaceOrder", kind: "mutation" }],
        ]);
    });

    it("a document that holds a mutation anywhere is not taken as a read", async () => {
        const net = await watch("http://h.test/shop", [gql("Products", "query Products { products { id } } mutation Wipe { wipe }")]);
        expect(net.getDiscoveredEndpoints()[0]!.graphql).toEqual({ operation: "Products", kind: "mutation" });
    });

    it("a search sent as {query: ...} is not GraphQL", async () => {
        const net = await watch("http://h.test/shop", [
            { url: "http://h.test/api/search", method: "POST", body: [], sent: JSON.stringify({ query: "shoes" }) },
            { url: "http://h.test/api/search?query=hats", body: [] },
        ]);
        expect(net.getDiscoveredEndpoints().map((e) => [e.method, e.path, e.graphql])).toEqual([
            ["POST", "/api/search", undefined],
            ["GET", "/api/search", undefined],
        ]);
    });

    it("each view of a hash-routed app lists only the calls made on it", async () => {
        const page = new EventEmitter();
        const net = new NetworkInterceptor();
        net.attach(page as unknown as Page);
        for (const [route, api] of [["#/inbox", "/api/messages"], ["#/billing", "/api/invoices"], ["#/team", "/api/members"]] as const) {
            net.setCurrentPage(`http://h.test/app/${route}`);
            page.emit("response", exchange({ url: `http://h.test${api}`, body: [] }).response);
            await new Promise((r) => setTimeout(r, 0));
        }
        expect(net.getDiscoveredEndpoints().map((e) => [e.path, e.usedIn])).toEqual([
            ["/api/messages", ["/app/#/inbox"]],
            ["/api/invoices", ["/app/#/billing"]],
            ["/api/members", ["/app/#/team"]],
        ]);
    });

    it("a call answered after the crawl moved on belongs to the page that made it", async () => {
        const page = new EventEmitter();
        const net = new NetworkInterceptor();
        net.attach(page as unknown as Page);
        net.setCurrentPage("http://h.test/orders");
        let answer!: (v: unknown) => void;
        const slow = exchange({ url: "http://h.test/api/orders", body: [] }).response;
        page.emit("response", { ...slow, json: () => new Promise((r) => (answer = r)) });
        net.setCurrentPage("http://h.test/team");
        answer([]);
        await new Promise((r) => setTimeout(r, 0));
        expect(net.getDiscoveredEndpoints()[0]!.usedIn).toEqual(["/orders"]);
    });
});

describe("a framework loading its own pages is not an API (round 8)", () => {
    it("leaves out SvelteKit, Nuxt, Gatsby and React Router page data, Next.js server actions and page HTML fetched by script", async () => {
        const net = await watch("https://shop.test/products", [
            { url: "https://shop.test/products/__data.json?x-sveltekit-invalidated=01", body: { type: "data", nodes: [] } },
            { url: "https://shop.test/about/_payload.json?4f2a", body: [{}] },
            { url: "https://shop.test/page-data/about/page-data.json", body: { result: {} } },
            { url: "https://shop.test/products.data?_routes=routes%2Fproducts", contentType: "text/x-script" },
            { url: "https://shop.test/settings", method: "POST", sent: '["Ann"]', headers: { "next-action": "7f3a9c" }, contentType: "text/x-component" },
            // Turbo Drive and hover prefetch fetch the next page's HTML.
            { url: "https://shop.test/orders", headers: { accept: "text/vnd.turbo-stream.html, text/html, application/xhtml+xml" } },
            { url: "https://shop.test/pricing" },
            // Real API calls stay, also one answered with an HTML error page.
            { url: "https://shop.test/api/products", body: [] },
            { url: "https://shop.test/api/cart", method: "POST", status: 502, sent: "{}" },
        ]);
        expect(net.getDiscoveredEndpoints().map((e) => `${e.method} ${e.path}`)).toEqual(["GET /api/products", "POST /api/cart"]);
    });
});

describe("XHR calls that ask for JSON (round 8)", () => {
    it("records an axios write outside /api/ answered with no body, and ties it to the control that sent it", async () => {
        const page = new EventEmitter();
        const net = new NetworkInterceptor();
        net.attach(page as unknown as Page);
        net.setCurrentPage("https://shop.test/orders/12");
        net.beginInteraction("Archive");
        const { request, response } = exchange({ url: "https://shop.test/v1/orders/12/archive", method: "POST", type: "xhr", status: 204, headers: { accept: "application/json, text/plain, */*" }, contentType: "" });
        page.emit("request", request);
        page.emit("response", response);
        await new Promise((r) => setTimeout(r, 0));
        expect(net.endInteraction()).toEqual([{ control: "Archive", method: "POST", path: "/v1/orders/{id}/archive" }]);
        expect(net.getDiscoveredEndpoints().map((e) => [e.method, e.path, e.statuses])).toEqual([["POST", "/v1/orders/{id}/archive", [204]]]);
    });
});

describe("apps routed by a query value (round 8)", () => {
    it("ties each call to the page that made it, not to every page of index.php", async () => {
        const page = new EventEmitter();
        const net = new NetworkInterceptor();
        net.attach(page as unknown as Page);
        for (const [route, api] of [["account/order", "/api/orders"], ["product/category", "/api/products"]] as const) {
            net.setCurrentPage(`http://h.test/index.php?route=${route}`);
            page.emit("response", exchange({ url: `http://h.test${api}`, body: [] }).response);
            await new Promise((r) => setTimeout(r, 0));
        }
        expect(net.getDiscoveredEndpoints().map((e) => [e.path, e.usedIn])).toEqual([
            ["/api/orders", ["/index.php?route=account/order"]],
            ["/api/products", ["/index.php?route=product/category"]],
        ]);
    });
});

describe("a static file fetched by script is not an API (round 10)", () => {
    it("leaves out translation files, a runtime config and icons a file server sends, and keeps API answers", async () => {
        const file = { "accept-ranges": "bytes", "last-modified": "Tue, 22 Dec 2026 10:00:00 GMT", etag: '"5f-18c"' };
        const net = await watch("https://shop.test/account", [
            { url: "https://shop.test/locales/en/translation.json", body: { hello: "Hello" }, answerHeaders: file },
            { url: "https://shop.test/config.json", type: "xhr", body: { apiUrl: "/api" }, answerHeaders: file },
            { url: "https://shop.test/icons/cart.svg", contentType: "image/svg+xml", answerHeaders: file },
            // An API's answers: no file server headers, a download under /api/, an address that names no file.
            { url: "https://shop.test/v1/orders", type: "xhr", body: [], headers: { accept: "application/json" } },
            { url: "https://shop.test/api/invoices/12/invoice.pdf", contentType: "application/pdf", answerHeaders: file },
            { url: "https://shop.test/files/12/download", contentType: "application/pdf", answerHeaders: file },
        ]);
        expect(net.getDiscoveredEndpoints().map((e) => `${e.method} ${e.path}`)).toEqual(["GET /v1/orders", "GET /api/invoices/{id}/invoice.pdf", "GET /files/{id}/download"]);
    });
});

describe("an event stream read with fetch() (round 12)", () => {
    it("is not timed, put under load or given a request test; a POST that streams its answer and a plain call stay", async () => {
        const net = await watch("http://h.test/", [
            { url: "http://h.test/api/live", contentType: "text/event-stream; charset=utf-8" },
            { url: "http://h.test/api/live", status: 401, body: { error: "signed out" } },
            { url: "http://h.test/api/chat", method: "POST", sent: '{"text":"hi"}', contentType: "text/event-stream" },
            { url: "http://h.test/api/items", body: [] },
        ]);
        const seen = net.getDiscoveredEndpoints();
        expect(seen.map((e) => [e.path, e.stream])).toEqual([["/api/live", true], ["/api/chat", undefined], ["/api/items", undefined]]);
        const pathsOf = (specs: Array<{ steps: unknown[] }>) => [...new Set(specs.map((d) => (d.steps[0] as { path: string }).path))];
        expect(pathsOf(generateLatencySpecs(seen, { maxEndpoints: 9 }))).toEqual(["/api/items"]);
        expect(pathsOf(generateLoadSpecs(seen))).toEqual(["/api/items"]);

        // An API document that calls it plain JSON does not hide what was seen.
        const documented = { ...seen[0]!, stream: undefined, source: "openapi", usedIn: [], spec: { tags: [], parameters: [], security: [], responses: [{ status: "200", description: "OK", contentType: "application/json" }] } } as ApiEndpointModel;
        expect(generateLatencySpecs(mergeApis([documented], [], new Set(["http://h.test"])), { maxEndpoints: 9 })).toHaveLength(1);
        expect(generateLatencySpecs(mergeApis([documented], [seen[0]!], new Set(["http://h.test"])), { maxEndpoints: 9 })).toEqual([]);
    });
});

describe("a coupon's code", () => {
    const sent = async (url: string, body: unknown, page = "https://shop.test/cart") => (await watch(page, [{ url, method: "POST", sent: JSON.stringify(body), body: { ok: true } }])).getDiscoveredEndpoints()[0]!;

    it("is kept, so the call that applies it gets a test", async () => {
        const ep = await sent("https://shop.test/api/coupons/apply", { code: "SAVE10", cartId: "c1" });
        expect(ep.sampleRequestBody).toEqual({ code: "SAVE10", cartId: "c1" });
        const happy = generateApiSpecs([ep], { allowMutating: true, maxPerEndpoint: 6 }).specs.find((x) => x.tags.includes("happy-path"));
        expect(happy?.steps[0]).toMatchObject({ action: "request", path: "/api/coupons/apply", body: { code: "SAVE10" } });
        const [get] = (await watch("https://shop.test/cart", [{ url: "https://shop.test/api/promo/check?code=SAVE10", body: { ok: true } }])).getDiscoveredEndpoints();
        expect(get!.examplePath).toBe("/api/promo/check?code=SAVE10");
    });

    it.each([
        ["another address", "https://shop.test/api/cart/apply", { code: "SAVE10" }],
        ["a sign-in address", "https://shop.test/api/auth/coupon", { code: "SAVE10" }],
        ["a verification address", "https://shop.test/api/promo/verify", { code: "A1B2C3" }],
        ["a gift card", "https://shop.test/api/gift-voucher/redeem", { code: "GIFT2027" }],
        ["a phone number beside it", "https://shop.test/api/promo/claim", { phone: "000", code: "A1B2C3" }],
        ["OAuth fields beside it", "https://shop.test/api/promo/claim", { code: "A1B2C3", redirect_uri: "x" }],
        ["a token beside it", "https://shop.test/api/promo/claim", { code: "A1B2C3", data: { token: "t" } }],
        ["only digits", "https://shop.test/api/coupons/apply", { code: "482913" }],
        ["a long random value", "https://shop.test/api/coupons/apply", { code: "4f9aK2mQ8xLw7RtB1cVz0pNs" }],
        ["a signed token", "https://shop.test/api/coupons/apply", { code: "eyJhbGci.eyJzdWIi.c2ln" }],
    ])("stays hidden with %s", async (_why, url, body) => {
        expect((await sent(url, body)).sampleRequestBody).toMatchObject({ code: "[redacted]" });
    });

    it("stays hidden on a sign-in page", async () => {
        for (const page of ["login", "sign-up", "verify", "oauth/callback"]) expect((await sent("https://shop.test/api/coupons/apply", { code: "SAVE10" }, `https://shop.test/${page}`)).sampleRequestBody, page).toEqual({ code: "[redacted]" });
    });
});
