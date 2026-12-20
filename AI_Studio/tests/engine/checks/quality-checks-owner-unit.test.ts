/**
 * Owner decisions of quality round 3 (2026-12-18), without a browser: the accessibility audit also at a phone's width, visible keyboard
 * focus (WCAG 2.4.7), the pages a journey ends on checked through the journey, and script errors at phone and tablet sizes.
 * The browser halves run in a11y.test.ts and responsive-engine.test.ts.
 */
import type { Page } from "@playwright/test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { a11yPhoneRuntime, runA11yAudit, type A11yViolationLike } from "../../../src/engine/a11y/audit.js";
import { keyboardChecks } from "../../../src/engine/a11y/keyboard.js";
import { checkedPath, JOURNEY_END_TAG, journeyEndA11ySpecs, journeyEndPath, journeyEndRender, journeyEnds, MAX_JOURNEY_END_PAGES, notReachedReason } from "../../../src/engine/a11y/specs.js";
import { renderScript } from "../../../src/engine/generators/index.js";
import { loadHealthRuntime } from "../../../src/engine/health/checks.js";
import { journeyEndHealthSpecs } from "../../../src/engine/health/specs.js";
import { layoutFindings, runResponsiveChecks, scriptError, type Occurrence } from "../../../src/engine/responsive/index.js";
import { TestSpecSchema, type Step, type TestSpec } from "../../../src/engine/spec/schema.js";
import type { ScriptRun } from "../../../src/engine/validation/runner.js";

// axe on a page whose menu button shows only under 700 px: at 1280 px it is display:none, so axe never sees it.
const burger: A11yViolationLike = { id: "button-name", impact: "critical", help: "Buttons must have discernible text", nodes: [{ target: ["button.burger"] }] };
vi.mock("@axe-core/playwright", () => ({
    AxeBuilder: class {
        constructor(private readonly o: { page: Page }) {}
        withTags() {
            return this;
        }
        include() {
            return this;
        }
        async analyze() {
            return { violations: this.o.page.viewportSize()!.width < 700 ? [burger] : [], incomplete: [] };
        }
    },
}));

describe("the accessibility audit also looks at the page at a phone's width", () => {
    const fakePage = () => {
        let size = { width: 1280, height: 800 };
        const page = { viewportSize: () => size, setViewportSize: async (s: typeof size) => void (size = s), waitForLoadState: async () => undefined, evaluate: async () => undefined };
        return page as unknown as Page;
    };

    it("finds a menu button with no name that is shown only on phones, and puts the window back", async () => {
        const page = fakePage();
        await expect(runA11yAudit(page, "serious")).rejects.toThrow("- button-name [critical]: Buttons must have discernible text (1 node: at 390 px: button.burger)");
        expect(page.viewportSize()).toEqual({ width: 1280, height: 800 });
    });

    it("adds only what the phone width shows: an element already found is not repeated, a new one of the same rule is marked", () => {
        const { withPhoneViolations } = a11yPhoneRuntime();
        const desktop: A11yViolationLike[] = [{ id: "image-alt", impact: "serious", help: "Images must have alternative text", nodes: [{ target: ["img.logo"] }] }];
        const phone: A11yViolationLike[] = [{ id: "image-alt", impact: "critical", help: "Images must have alternative text", nodes: [{ target: ["img.logo"] }, { target: ["img.banner"] }] }];
        expect(withPhoneViolations(desktop, phone)).toEqual([{ id: "image-alt", impact: "critical", help: "Images must have alternative text", nodes: [{ target: ["img.logo"] }, { target: ["at 390 px: img.banner"] }] }]);
        expect(withPhoneViolations(desktop, desktop)).toEqual(desktop);
    });
});

describe("visible keyboard focus (WCAG 2.4.7)", () => {
    type Look = Record<string, string>;
    const RING: Look = { outlineStyle: "auto", outlineWidth: "1px" };
    const NONE: Look = { outlineStyle: "none", outlineWidth: "0px" };
    /**
     * A page of elements Tab walks through in order, each as body > div > div > [element, fieldset]. While an element has focus, the part
     * `at` names looks `focused` (the element itself, its sibling fieldset, its parent's ::after or the div two levels up); else plain.
     */
    function tabPage(items: Array<{ id: string; focused: Look; at?: "self" | "sibling" | "parent::after" | "wrapper" }>): Page {
        type Node = { tagName: string; nodeType: 1; id: string; parentElement: Node | null; children: Node[]; [k: string]: unknown };
        const node = (tagName: string, parentElement: Node | null, extra: Record<string, unknown> = {}): Node => {
            const n: Node = { tagName, nodeType: 1, id: "", parentElement, children: [], isConnected: true, shadowRoot: null, closest: () => null, getAnimations: () => [], matches: () => false, ...extra };
            parentElement?.children.push(n);
            return n;
        };
        const body = node("BODY", null);
        const doc = { body, documentElement: { tagName: "HTML" }, activeElement: body as unknown };
        const looks = new Map<Node, { pseudo: string; of: Node; focused: Look }>();
        const els = items.map(({ id, focused, at = "self" }) => {
            const outer = node("DIV", body);
            const wrap = node("DIV", outer);
            const el = node("BUTTON", wrap, { id, getBoundingClientRect: () => ({ left: 0, top: 0, width: 80, height: 24 }), matches: (s: string) => s === ":focus-within" && doc.activeElement === el });
            const sibling = node("FIELDSET", wrap);
            looks.set(at === "sibling" ? sibling : at === "parent::after" ? wrap : at === "wrapper" ? outer : el, { pseudo: at === "parent::after" ? "::after" : "", of: el, focused });
            return el;
        });
        vi.stubGlobal("window", globalThis);
        vi.stubGlobal("document", doc);
        vi.stubGlobal("scrollX", 0);
        vi.stubGlobal("scrollY", 0);
        vi.stubGlobal("CSS", { escape: (s: string) => s });
        vi.stubGlobal("getComputedStyle", (n: Node, pseudo?: string) => {
            const l = looks.get(n);
            return l && l.pseudo === (pseudo ?? "") ? (doc.activeElement === l.of ? l.focused : NONE) : {};
        });
        const move = (by: number) => {
            const i = els.indexOf(doc.activeElement as Node);
            doc.activeElement = els[i < 0 ? (by > 0 ? 0 : els.length - 1) : i + by] ?? body;
        };
        return { evaluate: async (fn: (a?: unknown) => unknown, arg?: unknown) => fn(arg), keyboard: { press: async (k: string) => move(k === "Shift+Tab" ? -1 : 1) } } as unknown as Page;
    }
    afterEach(() => vi.unstubAllGlobals());

    it("names an element that looks the same with focus as without (outline: none), not one with a focus ring", async () => {
        expect(await keyboardChecks(tabPage([{ id: "home", focused: RING }, { id: "buy", focused: NONE }, { id: "email", focused: { ...NONE, boxShadow: "0 0 0 2px blue" } }]))).toEqual([
            { id: "focus-visible", impact: "serious", help: "Keyboard focus is not visible on these elements (WCAG 2.4.7)", nodes: [{ target: ["#buy"] }] },
        ]);
    });

    it("sees a ring drawn on a sibling (Material UI's outlined field), the parent's ::after (its underline) or a wrapper higher up", async () => {
        const underline: Look = { borderBottomColor: "rgb(25, 118, 210)", transform: "scaleX(1)" };
        expect(
            await keyboardChecks(
                tabPage([
                    { id: "name", focused: { borderTopColor: "rgb(25, 118, 210)", borderTopWidth: "2px" }, at: "sibling" },
                    { id: "amount", focused: underline, at: "parent::after" },
                    { id: "search", focused: { boxShadow: "0 0 0 3px rgb(25, 118, 210)" }, at: "wrapper" },
                    { id: "buy", focused: NONE },
                ]),
            ),
        ).toEqual([{ id: "focus-visible", impact: "serious", help: "Keyboard focus is not visible on these elements (WCAG 2.4.7)", nodes: [{ target: ["#buy"] }] }]);
    });

    it("says nothing when every element shows its focus", async () => {
        expect(await keyboardChecks(tabPage([{ id: "home", focused: RING }, { id: "buy", focused: RING }]))).toEqual([]);
    });
});

describe("pages reached only through a journey are checked through it", () => {
    const journey = (testId: string, title: string, steps: unknown[], tags: string[] = []): TestSpec =>
        TestSpecSchema.parse({ testId, title, kind: "web", priority: "high", tags, testData: { qty: "2" }, steps });
    const toCheckout = journey("WEB-001", "Buy a lamp", [
        { action: "navigate", url: "/products" },
        { action: "click", locator: { by: "role", role: "button", name: "Add to cart" } },
        { action: "click", locator: { by: "role", role: "link", name: "Checkout" } },
        { action: "assert", check: "urlPattern", expected: "/checkout[/?#]**" },
        { action: "assert", check: "visible", locator: { by: "text", value: "Pay now" } },
    ]);

    it("the page a journey ends on is the last address it opens or checks, with nothing after that could move on", () => {
        expect(journeyEndPath(toCheckout, "https://shop.test")).toBe("/checkout");
        expect(journeyEndPath(journey("WEB-002", "Order", [{ action: "navigate", url: "https://shop.test/orders/" }]), "https://shop.test")).toBe("/orders");
        // A click after the last address: where it ended is not known.
        expect(journeyEndPath(journey("WEB-003", "Pay", [...toCheckout.steps, { action: "click", locator: { by: "text", value: "Pay now" } }]), "https://shop.test")).toBeUndefined();
        expect(journeyEndPath(journey("WEB-004", "Elsewhere", [{ action: "navigate", url: "https://other.test/x" }]), "https://shop.test")).toBeUndefined();
    });

    it("each page once, never one a check already opened by its address or the home page, at most five", () => {
        const at = (n: number, path: string) => journey(`WEB-1${String(n).padStart(2, "0")}`, `Journey ${n}`, [{ action: "navigate", url: path }]);
        const ends = journeyEnds([toCheckout, at(1, "/checkout"), at(2, "/cart"), at(3, "/"), at(4, "/a"), at(5, "/b"), at(6, "/c"), at(7, "/d"), at(8, "/e")], "https://shop.test", new Set(["/cart"]));
        expect(ends.map((e) => e.path)).toEqual(["/checkout", "/a", "/b", "/c", "/d"]);
        expect(ends).toHaveLength(MAX_JOURNEY_END_PAGES);
        expect(ends[0]!.journey.testId).toBe("WEB-001");
    });

    it("a page whose own check could not reach it comes before pages that only lack a check, and the five slots go to them first", () => {
        const at = (n: number, path: string) => journey(`WEB-2${String(n).padStart(2, "0")}`, `Journey ${n}`, [{ action: "navigate", url: path }]);
        const details = [at(1, "/orders/17"), at(2, "/orders/18"), at(3, "/a"), at(4, "/b"), at(5, "/c"), at(6, "/products/3")];
        // /products/3 was opened by its address (by the crawl): never one of them.
        const ends = journeyEnds([...details, toCheckout], "https://shop.test", new Set(["/products/3"]), new Set(["/checkout"]));
        expect(ends.map((e) => e.path)).toEqual(["/checkout", "/orders/17", "/orders/18", "/a", "/b"]);
    });

    it("the accessibility and health checks run the journey, check they are still on its page, then check it", () => {
        const [end] = journeyEnds([journey("WEB-005", "Admin buys", toCheckout.steps, ["role:admin", "smoke"])], "https://shop.test", new Set());
        const [a11y] = journeyEndA11ySpecs([end!]);
        expect(a11y!.steps.slice(0, 5)).toEqual(toCheckout.steps);
        expect(a11y!.steps.slice(5).map((s) => (s.action === "assert" ? `${s.check} ${s.expected}` : s.action))).toEqual(["wait", "urlPattern /checkout[/?#]**", "a11y serious"]);
        expect(a11y!.title).toBe('Page has no serious+ accessibility violations (/checkout, through "Admin buys")');
        expect(a11y!.tags).toEqual(expect.arrayContaining([JOURNEY_END_TAG, "role:admin"]));
        expect(a11y!.tags).not.toContain("smoke");
        expect(a11y!.testData).toEqual({ qty: "2" });
        expect(checkedPath(a11y!.steps)).toBe("/checkout");
        const [health] = journeyEndHealthSpecs([end!]);
        expect(health!.steps.slice(7).map((s) => (s.action === "assert" ? s.check : s.action))).toEqual(["noConsoleErrors", "noFailedRequests", "noBrokenLinks", "noMixedContent", "pageBasics"]);
    });

    it("a health check through a journey judges only the page it ends on: not the pages before it, nor the journey's own submissions there", () => {
        const rt = loadHealthRuntime();
        let url = "https://shop.test/";
        const on: Record<string, Array<(x: unknown) => void>> = {};
        const page = { url: () => url, on: (e: string, f: (x: unknown) => void) => (on[e] ??= []).push(f), mainFrame: () => null } as unknown as Page;
        const health = rt.installHealthCollector(page, "https://shop.test");
        const emit = (e: string, x: unknown) => on[e]?.forEach((f) => f(x));
        const answer = (u: string, status: number, method: string) => ({ url: () => u, status: () => status, frame: () => null, request: () => ({ resourceType: () => "fetch", method: () => method }) });
        emit("pageerror", { message: "TypeError: the home page broke", stack: "" });
        url = "https://shop.test/checkout";
        emit("pageerror", { message: "TypeError: the checkout broke", stack: "" });
        emit("response", answer("https://shop.test/api/coupons", 422, "POST"));
        emit("response", answer("https://shop.test/api/shipping", 500, "GET"));
        rt.healthOnlyPage(health, "/checkout");
        expect(health.errors).toEqual([expect.objectContaining({ text: "TypeError: the checkout broke" })]);
        expect(health.failed).toEqual([expect.objectContaining({ method: "GET", status: 500 })]);
        // The script does the same right before its first health check.
        const spec = TestSpecSchema.parse({ ...journeyEndHealthSpecs(journeyEnds([toCheckout], "https://shop.test", new Set()))[0]!, testId: "WEB-013" });
        const content = renderScript(spec, "playwright", { baseUrl: "https://shop.test" }).content;
        expect(content).toContain('healthOnlyPage(health, "/checkout");');
        expect(content.indexOf("healthOnlyPage(health,")).toBeLessThan(content.indexOf('healthAssert(page, health, "noConsoleErrors")'));
        expect(spec.description).not.toContain("on the way");
    });

    it("a health check through a journey to a page that answers 404 by design does not report that 404; a 5xx page and a failed fetch there still count (r4-bshop-4)", () => {
        const rt = loadHealthRuntime();
        let url = "https://shop.test/";
        const on: Record<string, Array<(x: unknown) => void>> = {};
        const page = { url: () => url, on: (e: string, f: (x: unknown) => void) => (on[e] ??= []).push(f), mainFrame: () => null } as unknown as Page;
        const emit = (e: string, x: unknown) => on[e]?.forEach((f) => f(x));
        const answer = (u: string, status: number, type: string) => ({ url: () => u, status: () => status, frame: () => null, text: async () => "", request: () => ({ resourceType: () => type, method: () => "GET" }) });
        // WEB-087: "Unknown product shows Product not found" opens /products/p99 twice; the page answers 404 (requirement 2.6).
        const notFound = rt.installHealthCollector(page, "https://shop.test");
        emit("response", answer("https://shop.test/products/p99", 404, "document"));
        url = "https://shop.test/products/p99";
        emit("response", answer("https://shop.test/products/p99", 404, "document"));
        emit("response", answer("https://shop.test/api/products/p99/reviews", 404, "fetch"));
        rt.healthOnlyPage(notFound, "/products/p99");
        expect(notFound.failed).toEqual([expect.objectContaining({ where: "/api/products/p99/reviews", status: 404 })]);
        // The same page answering 500 is still the server's failure.
        on.response = [];
        url = "https://shop.test/products/p99";
        const broken = rt.installHealthCollector(page, "https://shop.test");
        emit("response", answer("https://shop.test/products/p99", 500, "document"));
        rt.healthOnlyPage(broken, "/products/p99");
        expect(broken.failed).toEqual([expect.objectContaining({ where: "/products/p99", status: 500 })]);
    });

    it("two checks through the same sign-up journey each sign up under a run tag of their own, not the journey's", () => {
        const signUp = journey("WEB-006", "Sign up", [
            { action: "navigate", url: "/register" },
            { action: "fill", locator: { by: "label", value: "Email" }, value: "ada.qa7k2m@example.test" },
            { action: "click", locator: { by: "role", role: "button", name: "Create account" } },
            { action: "assert", check: "urlPattern", expected: "/welcome[/?#]**" },
        ]);
        signUp.testData = { email: "ada.qa7k2m@example.test", runTag: "qa7k2m" };
        const ends = journeyEnds([signUp], "https://shop.test", new Set());
        const ctx = { baseUrl: "https://shop.test" };
        const tagOf = (d: ReturnType<typeof journeyEndA11ySpecs>[number], n: string) => {
            const spec = TestSpecSchema.parse({ ...d, testId: n });
            return /ada\.(qa[0-9a-z]{4})@example\.test/.exec(renderScript(spec, "playwright", journeyEndRender(ctx, spec)).content)?.[1];
        };
        const a = tagOf(journeyEndA11ySpecs(ends)[0]!, "WEB-011");
        const b = tagOf(journeyEndHealthSpecs(ends)[0]!, "WEB-012");
        expect(a).toBeDefined();
        expect(b).toBeDefined();
        expect(a).not.toBe("qa7k2m");
        expect(b).not.toBe("qa7k2m");
        expect(a).not.toBe(b);
        // A journey that makes nothing keeps the run's own render context.
        expect(journeyEndRender(ctx, toCheckout)).toBe(ctx);
    });

    it("the Responsive UI agent does not replay a journey that makes records (it has no cleanup), and says so", async () => {
        const steps: Step[] = [{ action: "navigate", url: "/signup", description: "Open sign-up" }, { action: "fill", locator: { by: "label", value: "Email" }, value: "ada.qa7k2m@example.test", description: "Email" }];
        // Any window this stub opens fails, so a replay would end in "a browser window could not be opened".
        const browser = { newContext: async () => Promise.reject(new Error("no browser here")) } as never;
        const sink = { saveTextArtifact: async () => "a" } as never;
        const ctx = { config: { HEADLESS: true }, emit: () => undefined, llm: {} } as never;
        const report = await runResponsiveChecks(ctx, { baseUrl: "https://shop.test", paths: [], sink, browser, viewports: ["laptop"], journeys: [{ path: "/welcome", title: "Sign up", testData: { email: "ada.qa7k2m@example.test", runTag: "qa7k2m" }, steps }] });
        expect(report.coverageNotes).toEqual(['Not measured: /welcome, reached only through the journey "Sign up", because the journey creates records and this check could not remove them again.']);
    });

    it("a journey that ends elsewhere this time says where, and does not ask for sign-in details", () => {
        const spec = TestSpecSchema.parse({ ...journeyEndA11ySpecs(journeyEnds([toCheckout], "https://shop.test", new Set()))[0]!, testId: "WEB-010" });
        const run = { testId: "WEB-010", status: "failed", durationMs: 1, failedStepIndex: 6, steps: [{ index: 6, title: "", status: "failed", error: 'Expected pattern: /checkout/\nReceived string: "https://shop.test/cart"' }], artifacts: [], responses: [] } as unknown as ScriptRun;
        expect(notReachedReason(spec, run)).toBe("Not checked: after the journey's steps the browser was on /cart instead of /checkout, so this page was not checked.");
    });
});

describe("script errors at phone and tablet sizes are a finding of the Responsive UI agent", () => {
    const at = (vp: string, width: number, pressed: boolean): Occurrence => ({ path: "/", url: "http://app.test/", vp: { id: vp, width, height: 800 }, issue: scriptError(["TypeError: Cannot read properties of null (reading 'classList')"], pressed), steps: [], evidence: [] });

    it("one finding per page across sizes, with the error's words", () => {
        const [f, ...rest] = layoutFindings([at("mobile-m", 390, true), at("mobile-s", 320, false)]);
        expect(rest).toEqual([]);
        expect(f).toMatchObject({ kind: "script-error", title: "A script fails at this size", viewport: { id: "mobile-s" }, alsoAt: [{ id: "mobile-m" }], severity: "medium", confidence: "high" });
        expect(f!.actual).toBe("At this size the page reported a script error that it does not report at desktop size: TypeError: Cannot read properties of null (reading 'classList').");
        // Desktop never presses the controls: what came after a press is compared with the desktop load only.
        expect(scriptError(["a", "b", "c", "d"], true).detail).toBe("At this size the page reported 4 script errors that it did not report when loaded at desktop size, some while its menu, dropdowns, dialogs or tabs were pressed: a; b; c and 1 more.");
    });

    it("an error seen at one size only may be chance (a load race, a third-party widget): medium confidence", () => {
        const [f] = layoutFindings([at("mobile-m", 390, false)]);
        expect(f).toMatchObject({ kind: "script-error", confidence: "medium" });
    });
});
