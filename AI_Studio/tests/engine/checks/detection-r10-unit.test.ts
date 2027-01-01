/**
 * Round 10 detection lane: rule checks that missed a real bug, touched what they must not, cut their own report, or spent their budget
 * on the same form. Expected values come from the intended behaviour. No browser, no AI: the checks' own helpers run against stand-in
 * pages. The stand-in documents hold what Chromium builds for the same HTML (checked once in a real browser).
 */
import type { Page } from "@playwright/test";
import { describe, expect, it } from "vitest";
import { loadHealthRuntime } from "../../../src/engine/health/checks.js";
import { loadInputRuntime } from "../../../src/engine/inputs/checks.js";
import { generateInputSpecs } from "../../../src/engine/inputs/specs.js";

/** A stand-in element: its attributes as Chromium parsed them, in order. */
const element = (attrs: Array<[string, string]>) => ({
    attributes: attrs.map(([name, value]) => ({ name, value })),
    hasAttribute: (n: string) => attrs.some(([k]) => k === n),
    getAttribute: (n: string) => attrs.find(([k]) => k === n)?.[1] ?? null,
});
type El = ReturnType<typeof element>;

/**
 * A search page with one GET form. `after(typed)` is the result page's elements for what was typed; `drawnLate`: the form's field is
 * drawn by the page's script only once its data came (a quiet network or a wait for the field), not at "load".
 */
function searchPage(o: { after?: (typed: string) => El[]; onSend?: (typed: string, emit: (status: number) => void) => void; drawnLate?: boolean; label?: string }) {
    const handlers: Record<string, Array<(x: unknown) => void>> = {};
    const emit = (status: number) => (handlers.response ?? []).forEach((h) => h({ status: () => status, url: () => "https://shop.test/search", request: () => ({ timing: () => ({ startTime: Date.now() }) }) }));
    let typed = "";
    let shown: El[] = [];
    let drawn = !o.drawnLate;
    const sent: string[] = [];
    const field = {
        isVisible: async () => true,
        isEditable: async () => true,
        waitFor: async () => void (drawn = true),
        fill: async (v: string) => void (typed = v),
        press: async () => undefined,
    };
    const fields = { count: async () => (drawn ? 1 : 0), nth: () => field, first: () => field };
    const button = {
        count: async () => 1,
        click: async () => {
            sent.push(typed);
            shown = o.after?.(typed) ?? [];
            o.onSend?.(typed, emit);
        },
    };
    const form = { locator: (sel: string) => (sel.startsWith("button") ? { first: () => button } : fields) };
    let evaluations = 0;
    const document = {
        body: { innerText: "Results" },
        querySelector: (sel: string) => (sel === "[data-aitp-probe][onmouseover]" ? (shown.find((e) => e.hasAttribute("data-aitp-probe") && e.hasAttribute("onmouseover")) ?? null) : null),
        querySelectorAll: (sel: string) => (sel === "[onmouseover]" ? shown.filter((e) => e.hasAttribute("onmouseover")) : []),
    };
    const page = {
        url: () => "https://shop.test/search",
        on: (k: string, h: (x: unknown) => void) => void (handlers[k] ??= []).push(h),
        off: (k: string, h: (x: unknown) => void) => void (handlers[k] = (handlers[k] ?? []).filter((x) => x !== h)),
        goto: async () => void ((shown = []), (drawn = !o.drawnLate)),
        waitForLoadState: async (state: string) => void (state === "networkidle" && (drawn = true)),
        waitForTimeout: async () => undefined,
        locator: () => ({ nth: () => form }),
        evaluate: async (fn: () => unknown) => {
            // 1: the forms; 2: was the page blank before; then each probe's state, read from the stand-in document.
            if (++evaluations === 1) return [{ index: 0, method: "get", label: o.label ?? "q", text: true, upload: false }];
            if (evaluations === 2) return false;
            (globalThis as { document?: unknown }).document = document;
            try {
                return fn();
            } finally {
                delete (globalThis as { document?: unknown }).document;
            }
        },
    };
    return { page: page as unknown as Page, sent };
}

describe("typed markup echoed into a quoted attribute is found", () => {
    const rt = loadInputRuntime();
    // <input name="q" value="<?= $q ?>"> with the marker typed: Chromium ends the value at the marker's first quote, and the marker's
    // handler becomes the input's own attribute.
    const unescaped = (t: string) => (t.includes("data-aitp-probe") ? [element([["name", "q"], ["value", '<i data-aitp-probe='], ['1"', ""], ["onmouseover", "void 0"]])] : [element([["name", "q"], ["value", t]])]);
    // The same page with the value escaped: the whole marker stays inside the attribute.
    const escaped = (t: string) => [element([["name", "q"], ["value", t]])];

    it("a search box that writes what was typed back into its value=\"…\" unescaped is reported as possible cross-site scripting", async () => {
        const { page } = searchPage({ after: unescaped });
        await expect(rt.inputAssert(page, "safe nolimits")).rejects.toThrow(/the form with the “q” field shows what you type as page markup/);
    });
    it("the escaped value passes", async () => {
        const { page } = searchPage({ after: escaped });
        await expect(rt.inputAssert(page, "safe nolimits")).resolves.toBeUndefined();
    });
});

describe("a form the page draws after load is probed every time", () => {
    it("all seven probes are sent, and the server error on the 5,000-character text is found", async () => {
        const { page, sent } = searchPage({ drawnLate: true, onSend: (typed, emit) => typed.length >= 5000 && emit(500) });
        await expect(loadInputRuntime().inputAssert(page, "safe nolimits")).rejects.toThrow(/makes the server fail \(HTTP 500\) when a very long text \(5,000 characters\) is entered/);
        expect(sent).toHaveLength(7);
    });
});

describe("noBrokenLinks never requests a cart link or a link that carries a token", () => {
    const anchors = [
        "https://shop.test/shop/?add-to-cart=12", // WooCommerce
        "https://shop.test/cart/add?id=5&quantity=1", // Shopify
        "https://shop.test/wp-admin/post.php?post=12&action=trash&_wpnonce=ab12cd", // WordPress row action
        "https://shop.test/account/verify?token=9f8e7d", // a one-time confirmation
        "https://shop.test/shop/?orderby=price",
        "https://shop.test/products/12",
    ];
    it("requests only the ordinary links", async () => {
        const asked: string[] = [];
        const answer = (url: string) => ({ status: () => (new URL(url).pathname.startsWith("/aitp-missing-") ? 404 : 200), headers: () => ({}) });
        const el = (href: string) => ({ href, getAttribute: (k: string) => (k === "href" ? href : null) });
        const page = {
            url: () => "https://shop.test/account",
            waitForLoadState: async () => undefined,
            $$eval: async (sel: string, fn: (els: unknown[]) => unknown) => (sel === "a[href]" ? fn(anchors.map(el)) : []),
            evaluate: async () => [],
            request: { head: async (u: string) => (asked.push(u), answer(u)), get: async (u: string) => (asked.push(u), answer(u)) },
        } as unknown as Page;
        await loadHealthRuntime().healthAssert(page, { origin: "https://shop.test", errors: [], failed: [], insecure: [] }, "noBrokenLinks");
        expect([...new Set(asked.filter((u) => !u.includes("/aitp-missing-")))].sort()).toEqual(["https://shop.test/products/12", "https://shop.test/shop/?orderby=price"]);
    });
});

describe("noFailedRequests counts the host the page loads its own scripts from", () => {
    it("the app's stylesheet on its CDN answering 404 is a failed request of the site; another host's is not", async () => {
        const rt = loadHealthRuntime();
        const on: Record<string, Array<(x: unknown) => void>> = {};
        const page = { url: () => "https://shop.test/", on: (e: string, f: (x: unknown) => void) => (on[e] ??= []).push(f), mainFrame: () => null, waitForLoadState: async () => undefined } as unknown as Page;
        const health = rt.installHealthCollector(page, "https://shop.test");
        let html: (s: string) => void = () => undefined;
        const answer = (url: string, status: number, type: string, text?: Promise<string>) => ({ url: () => url, status: () => status, frame: () => null, text: () => text, request: () => ({ resourceType: () => type, method: () => "GET" }) });
        const fire = (r: unknown) => on.response?.forEach((f) => f(r));
        fire(answer("https://shop.test/", 200, "document", new Promise((r) => (html = r))));
        // The failures come before the page's HTML has been read.
        fire(answer("https://d1abc.cloudfront.net/static/app.css", 404, "stylesheet"));
        fire(answer("https://tiles.maps.other.test/x.png", 404, "image"));
        html('<html><head><script src="https://d1abc.cloudfront.net/static/app.js"></script></head></html>');
        const message = await rt.healthAssert(page, health, "noFailedRequests").then(() => "", (e: Error) => e.message);
        expect(message).toBe("Page health check failed: 1 request to this site failed\n- [medium] GET d1abc.cloudfront.net/static/app.css returned HTTP 404");
    });
});

/** The step error the runner keeps: Playwright's "Error: " and the message, cut at 800 characters (validation/runner.ts). */
const KEPT = 800;
const kept = (message: string) => `Error: ${message}`.length <= KEPT;

describe("a long rule-check report is cut at whole lines, never by the runner", () => {
    it("page health: six long script errors keep whole lines and say how many more there are", async () => {
        const text = (i: number) => `TypeError: Cannot read properties of undefined (reading 'price') while rendering the product list widget number ${i} on this page`;
        const errors = [1, 2, 3, 4, 5, 6].map((i) => ({ kind: "Uncaught error", text: text(i), scripts: [`https://shop.test/assets/build/2026-12/vendor-and-application-bundle-${i}.min.js:1:2345`], at: "/" }));
        const health = { origin: "https://shop.test", errors, failed: [], insecure: [], reading: [], ownScript: () => true };
        const page = { waitForLoadState: async () => undefined } as unknown as Page;
        const message = await loadHealthRuntime().healthAssert(page, health as never, "noConsoleErrors").then(() => "", (e: Error) => e.message);
        expect(message).toMatch(/^Page health check failed: 6 JavaScript errors were reported on this page\n/);
        expect(kept(message)).toBe(true);
        const lines = message.split("\n").slice(1);
        const more = /^- \.\.\.and (\d+) more$/.exec(lines.at(-1)!);
        expect(more).not.toBeNull();
        // Every shown problem is one whole error line, and shown + more = 6.
        for (const l of lines.slice(0, -1)) expect(l).toMatch(/^- \[medium\] Uncaught error: TypeError: .* on this page \(at .*bundle-\d\.min\.js:1\)$/);
        expect(lines.length - 1 + Number(more![1])).toBe(6);
    });

    it("input handling: seven server errors keep whole lines and say how many more there are", async () => {
        const { page } = searchPage({ label: "Search products, brands, categories and help articles by name", onSend: (_t, emit) => emit(500) });
        const message = await loadInputRuntime().inputAssert(page, "safe nolimits").then(() => "", (e: Error) => e.message);
        expect(message).toMatch(/^Input handling check failed: 7 problems were found/);
        expect(kept(message)).toBe(true);
        const lines = message.split("\n").slice(1);
        const more = /^- \[low\] \.\.\.and (\d+) more$/.exec(lines.at(-1)!);
        expect(more).not.toBeNull();
        for (const l of lines.slice(0, -1)) expect(l).toMatch(/^- \[high\] the form with the “Search products, brands, categories and help articles by name” field makes the server fail \(HTTP 500\) when .+ (?:is|are) entered$/);
        expect(lines.length - 1 + Number(more![1])).toBe(7);
    });
});

describe("the input check's page budget is not spent on the same form again", () => {
    const BASE = "https://shop.test";
    const header = { purpose: "search", method: "get", action: `${BASE}/search`, fields: [{ type: "search", name: "q", required: false }] };
    const help = { purpose: "search", method: "get", action: `${BASE}/help/search`, fields: [{ type: "search", name: "topic", required: false }] };
    const page = (p: string, forms: unknown[]) => ({ url: BASE + p, path: p, title: p, type: "other", depth: 1, status: 200, headings: [], forms, components: [], links: [], aria: "", text: "", apiCalls: [], revealed: [], consoleErrors: [] });
    const model = {
        origin: BASE,
        authentication: { loggedIn: false, required: false, mechanisms: [] },
        pages: [page("/", [header]), page("/about", [header]), page("/blog", [header]), page("/help", [header, help])],
    } as never;
    const paths = (maxPages: number) => generateInputSpecs(model, { maxPages, allowMutating: false }).map((s) => (s.steps[0]!.action === "navigate" ? s.steps[0]!.url : ""));

    it("the header's search box on every page is probed once; the page with a form of its own still gets its check", () => {
        expect(paths(2)).toEqual(["/", "/help"]);
        expect(paths(10)).toEqual(["/", "/help"]);
    });
});
