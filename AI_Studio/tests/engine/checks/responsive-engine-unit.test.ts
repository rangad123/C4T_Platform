/** PF3: breakpoint arithmetic, the viewport list and the browser detection that follows the runner's chosen browser (no browser started). */
import { afterEach, describe, expect, it } from "vitest";
import { useChromium } from "../../../src/engine/discovery/browser.js";
import { edgesOf, FALLBACK_EDGES, probeEdges, rankEdges } from "../../../src/engine/responsive/breakpoints.js";
import type { RawIssue } from "../../../src/engine/responsive/detect.js";
import { layoutFindings, ledElsewhere, resolveViewports, type Occurrence } from "../../../src/engine/responsive/index.js";
import { parseAgentSettings } from "../../../src/platform/testing-agents/agents.js";
import { detectBrowsers, RESPONSIVE_VIEWPORT_IDS, SIZE_VARIANT_IDS, variantFits, VARIANTS } from "../../../src/engine/validation/variants.js";

describe("breakpoint discovery", () => {
    it("reads min/max-width and range syntax, em at 16px, max-width X as a new layout from X+1", () => {
        expect(edgesOf(["(min-width: 768px)", "screen and (max-width: 767.98px)", "(width >= 64em)", "(width < 640px)", "(400px < width)", "(max-width: 50rem)"])).toEqual([768, 768.98, 1024, 640, 401, 801]);
        expect(edgesOf(["(min-height: 600px)", "print", "(orientation: landscape)"])).toEqual([]);
    });
    it("clusters edges within 4px, drops out-of-range ones, keeps the six most used, ascending", () => {
        expect(rankEdges([768, 768, 768.98, 767, 1024, 1024, 100, 3000])).toEqual([768, 1024]);
        expect(rankEdges([1, 2, 3])).toEqual([]);
        expect(rankEdges([300, 400, 500, 600, 700, 800, 900, 900])).toHaveLength(6);
        expect(rankEdges([300, 400, 500, 600, 700, 800, 900, 900])).toContain(900);
    });
    it("probes only edges not already within 8px of a checked size", () => {
        expect(probeEdges([768, 900, 1030], [390, 768, 1024])).toEqual([900]);
        expect(FALLBACK_EDGES).toContain(768);
    });
});

describe("the viewport set", () => {
    it("has the eight sizes of the brief, smallest first, with real emulation", () => {
        const vps = resolveViewports(undefined);
        expect(vps.map((v) => `${v.id} ${v.width}x${v.height}`)).toEqual(["mobile-s 320x568", "mobile-m 390x844", "mobile-l 430x932", "tablet-p 768x1024", "tablet-l 1024x768", "laptop 1280x800", "desktop-1440 1440x900", "wide 1920x1080"]);
        expect(vps.filter((v) => v.isMobile && v.hasTouch).map((v) => v.id)).toEqual(["mobile-s", "mobile-m", "mobile-l", "tablet-p", "tablet-l"]);
        expect(vps.find((v) => v.id === "mobile-m")!.userAgent).toMatch(/Mobile/);
        expect(resolveViewports(["wide", "bogus", "phone-375", "wide"]).map((v) => v.id)).toEqual(["phone-375", "wide"]);
        expect(SIZE_VARIANT_IDS).toEqual([...RESPONSIVE_VIEWPORT_IDS, "phone-375", "tablet-768"]);
    });
    it("re-runs test scripts only on one phone and one tablet size (and the earlier sizes)", () => {
        const spec = { kind: "web", type: "functional", steps: [{ action: "navigate", url: "/" }], tags: [] } as never;
        expect(variantFits("mobile-m", spec).fits).toBe(true);
        expect(variantFits("tablet-p", spec).fits).toBe(true);
        expect(variantFits("phone-375", spec).fits).toBe(true);
        expect(variantFits("wide", spec)).toMatchObject({ fits: false, reason: expect.stringContaining("layout checks") });
        expect(VARIANTS["desktop-1440"].viewport).toEqual({ width: 1440, height: 900 });
    });
});

describe("Responsive UI settings", () => {
    it("save every size id (the eight viewports and the two earlier ones) and refuse an unknown one", () => {
        expect(parseAgentSettings("responsive-ui", { variants: [...SIZE_VARIANT_IDS] })).toEqual({ variants: [...SIZE_VARIANT_IDS] });
        expect(() => parseAgentSettings("responsive-ui", { variants: ["mobile-s", "huge-phone"] })).toThrow();
    });
});

describe("browser detection follows the browser the run will launch (root cause)", () => {
    afterEach(() => {
        useChromium({});
        delete process.env.INSTALLED_BROWSERS_OVERRIDE;
    });
    it("the override still wins (tests simulate a Chromium-only machine)", () => {
        process.env.INSTALLED_BROWSERS_OVERRIDE = "chromium";
        useChromium({ executablePath: "/nonexistent/chrome" });
        expect(detectBrowsers()).toEqual({ chromium: true, firefox: false, webkit: false });
    });
});

describe("one finding per defect across pages", () => {
    const at = (path: string, vp: string, width: number, issue: Partial<RawIssue>): Occurrence => ({
        path,
        url: `http://app.test${path}`,
        vp: { id: vp, width, height: 800 },
        issue: { kind: "clipped-text", name: '"Sign in" link', severity: "medium", confidence: "high", detail: "cut", ...issue } as RawIssue,
        steps: [],
        evidence: [],
    });
    it("the same element with the same defect on several pages is one finding that lists the other pages", () => {
        const fs = layoutFindings([at("/", "mobile-s", 320, { selector: "header a.login" }), at("/shop", "mobile-s", 320, { selector: "header a.login" }), at("/shop", "mobile-m", 390, { selector: "header a.login" }), at("/cart", "mobile-m", 390, { selector: "header a.login" })]);
        expect(fs).toHaveLength(1);
        expect(fs[0]).toMatchObject({ path: "/", alsoOn: [{ path: "/cart", viewports: ["mobile-m"] }, { path: "/shop", viewports: ["mobile-s", "mobile-m"] }] });
        expect(fs[0]!.observed).toContain("on 2 other pages too: /cart, /shop");
    });
    it("another element, or a defect with no element, stays per page", () => {
        expect(layoutFindings([at("/", "mobile-s", 320, { selector: "header a.login" }), at("/shop", "mobile-s", 320, { selector: "header a.login", name: '"Basket" link' })])).toHaveLength(2);
        const pageWide = layoutFindings([at("/", "mobile-s", 320, { kind: "overflow-x", name: "the page" }), at("/shop", "mobile-s", 320, { kind: "overflow-x", name: "the page" })]);
        expect(pageWide.map((f) => f.path)).toEqual(["/", "/shop"]);
        expect(pageWide.every((f) => !f.alsoOn)).toBe(true);
    });
});

describe("a page that sends the browser elsewhere", () => {
    const landedAt = (url: string, password: boolean) => ({ url: () => url, locator: () => ({ count: async () => (password ? 1 : 0) }) }) as never;
    it("is not measured: neither a sign-in page nor another page (a checkout sent back to the cart) is this page's layout", async () => {
        expect(await ledElsewhere(landedAt("https://shop.test/login?next=/account", true), "https://shop.test/account")).toBe("Opening it led to the sign-in page /login instead, so its own layout was not checked.");
        const cart = await ledElsewhere(landedAt("https://shop.test/cart", false), "https://shop.test/checkout");
        expect(cart).toContain("led to /cart instead");
        expect(cart).toContain("reachable only through a journey");
    });
    it("is measured when it stays: a trailing slash, or the home page moving to /en", async () => {
        expect(await ledElsewhere(landedAt("https://shop.test/checkout/?step=1", false), "https://shop.test/checkout")).toBeUndefined();
        expect(await ledElsewhere(landedAt("https://shop.test/en", false), "https://shop.test/")).toBeUndefined();
    });
    it("is measured when it moves to a page under it; the home page sent to sign in is not the home page", async () => {
        expect(await ledElsewhere(landedAt("https://docs.test/docs/intro", false), "https://docs.test/docs")).toBeUndefined();
        expect(await ledElsewhere(landedAt("https://app.test/login?next=/", true), "https://app.test/")).toContain("sign-in page /login");
        expect(await ledElsewhere(landedAt("https://app.test/dashboard", false), "https://app.test/")).toContain("led to /dashboard instead");
    });
    it("is measured when it only moves to a locale version of the same page", async () => {
        expect(await ledElsewhere(landedAt("https://shop.test/en/products", false), "https://shop.test/products")).toBeUndefined();
        expect(await ledElsewhere(landedAt("https://shop.test/de-DE/products/", false), "https://shop.test/products")).toBeUndefined();
        expect(await ledElsewhere(landedAt("https://shop.test/fr/products", false), "https://shop.test/en/products")).toBeUndefined();
        // Another page under a locale is still another page, and a short page name is not a locale.
        expect(await ledElsewhere(landedAt("https://shop.test/en/cart", false), "https://shop.test/checkout")).toContain("led to /en/cart instead");
        expect(await ledElsewhere(landedAt("https://shop.test/", false), "https://shop.test/faq")).toContain("led to / instead");
        expect(await ledElsewhere(landedAt("https://shop.test/en", false), "https://shop.test/products")).toContain("led to /en instead");
    });
});
