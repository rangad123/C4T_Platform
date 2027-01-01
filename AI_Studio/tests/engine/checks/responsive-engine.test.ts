/**
 * PF3 responsive engine against local fixture pages (tests/fixtures/responsive): each defect page must produce its finding, with the
 * route, the exact viewport and evidence; the clean responsive page must produce none at any of the eight sizes. Infrastructure trouble
 * (no browser window, a page that answers 404) is "not tested" with a reason, never a finding. No AI.
 */
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import type { Browser, Page } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { REPO_ROOT } from "../../../src/config.js";
import { launchChromium } from "../../../src/engine/discovery/browser.js";
import { hiddenOnPurpose, inventory, measure } from "../../../src/engine/responsive/detect.js";
import { MAX_PROBE_PAGES, runResponsiveChecks, shotName, type ResponsiveDeps, type ResponsiveReport } from "../../../src/engine/responsive/index.js";
import { checkForms, checkNavigation, checkTabs } from "../../../src/engine/responsive/interactions.js";
import { TestSpecSchema } from "../../../src/engine/spec/schema.js";
import { RESPONSIVE_VIEWPORT_IDS } from "../../../src/engine/validation/variants.js";

const DIR = path.join(REPO_ROOT, "tests/fixtures/responsive");
let server: http.Server;
let base = "";
let browser: Browser;

beforeAll(async () => {
    server = http.createServer((req, res) => {
        const name = path.basename(new URL(req.url ?? "/", "http://x").pathname);
        const file = path.join(DIR, name === "needs-login.html" ? "clean.html" : name);
        // The signed-in page: only with the saved sign-in's cookie, else the visitor is refused.
        if (name === "account.html" && !/(?:^|;\s*)sid=ok/.test(req.headers.cookie ?? "")) {
            res.writeHead(401, { "content-type": "text/html" }).end("<h1>Please sign in</h1>");
            return;
        }
        // A checkout with an empty cart goes back to the cart: reached only through the journey that fills it.
        if (name === "journey-checkout.html") {
            if (/(?:^|;\s*)cart=1/.test(req.headers.cookie ?? "")) res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(fs.readFileSync(path.join(DIR, "clean.html")));
            else res.writeHead(302, { location: "/journey-cart.html" }).end();
            return;
        }
        // A page that sends a visitor to the sign-in page (AI-5: measured, that would be a false clean result).
        if (name === "needs-login.html" && !/(?:^|;\s*)sid=ok/.test(req.headers.cookie ?? "")) {
            res.writeHead(302, { location: "/login.html?next=%2Fneeds-login.html" }).end();
            return;
        }
        if (!name.endsWith(".html") || !fs.existsSync(file)) {
            res.writeHead(404, { "content-type": "text/html" }).end("<h1>Not found</h1>");
            return;
        }
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(fs.readFileSync(file));
    });
    await new Promise<void>((r) => server.listen(0, "localhost", r));
    base = `http://localhost:${(server.address() as AddressInfo).port}`;
    browser = await launchChromium(true);
}, 60_000);
afterAll(async () => {
    await browser?.close();
    await new Promise((r) => server?.close(r));
});

const ctx = () => ({ config: { HEADLESS: true }, emit: () => undefined, llm: {} }) as never;
function sinkFor() {
    const texts: Array<{ kind: string; name: string; content: string }> = [];
    const images: string[] = [];
    const widths: number[] = [];
    const sink: ResponsiveDeps["sink"] = {
        async saveTextArtifact(kind, name, content) {
            texts.push({ kind, name, content });
        },
        async saveImageArtifact(_kind, name, jpeg) {
            images.push(name);
            widths.push(jpegWidth(jpeg));
            return `art-${images.length}`;
        },
    };
    return { sink, texts, images, widths };
}
/** The width in a JPEG's frame header. */
function jpegWidth(j: Uint8Array): number {
    const b = Buffer.from(j);
    for (let i = 2; i + 9 < b.length; i += 2 + b.readUInt16BE(i + 2)) if (b[i + 1]! >= 0xc0 && b[i + 1]! <= 0xc2) return b.readUInt16BE(i + 7);
    return 0;
}
async function run(page: string, viewports: string[]): Promise<{ report: ResponsiveReport; images: string[]; saved: ResponsiveReport }> {
    const s = sinkFor();
    const report = await runResponsiveChecks(ctx(), { baseUrl: base, paths: [`/${page}`], sink: s.sink, browser, viewports });
    expect(s.texts).toHaveLength(1);
    expect(s.texts[0]).toMatchObject({ kind: "responsive-report", name: "responsive-1.json" });
    return { report, images: s.images, saved: JSON.parse(s.texts[0]!.content) };
}
const kinds = (r: ResponsiveReport) => r.findings.map((f) => f.kind);

describe("responsive engine: defect fixtures", () => {
    it("mobile horizontal overflow: a fixed-width box makes the phone page scroll sideways, not the desktop one", async () => {
        const { report, images } = await run("overflow.html", ["mobile-s", "mobile-m", "laptop"]);
        const f = report.findings.find((x) => x.kind === "overflow-x")!;
        expect(f).toBeDefined();
        expect(f).toMatchObject({ path: "/overflow.html", viewport: { id: "mobile-s", width: 320, height: 568 }, selector: "#promo", severity: "high", confidence: "high" });
        expect(f.alsoAt?.map((v) => v.id)).toEqual(["mobile-m"]);
        expect(f.evidence[0]).toBe(`art-${images.indexOf(shotName("/overflow.html", f.viewport, f.steps.length)) + 1}`);
        for (const key of ["title", "observed", "expected", "actual", "impact", "remediation"] as const) expect(f[key].length).toBeGreaterThan(10);
        expect(report.pages[0]).toMatchObject({ path: "/overflow.html", notTested: [] });
        expect([...report.pages[0]!.tested].sort()).toEqual(["laptop", "mobile-m", "mobile-s"]);
    });

    it("a menu whose button throws says which script error stopped it", async () => {
        const { report } = await run("menu-throws.html", ["mobile-m", "laptop"]);
        const f = report.findings.find((x) => x.kind === "nav-broken")!;
        expect(f.viewport.id).toBe("mobile-m");
        expect(f.actual).toContain("The page reported: TypeError: Cannot read properties of null (reading 'classList')");
    });

    it("a script error at phone sizes only is a finding; one already named by a menu that does not open is not repeated", async () => {
        const { report } = await run("phone-throws.html", ["mobile-m", "laptop"]);
        expect(report.findings.filter((x) => x.kind === "script-error")).toMatchObject([{ path: "/phone-throws.html", viewport: { id: "mobile-m" }, title: "A script fails at this size" }]);
        expect(report.findings.find((x) => x.kind === "script-error")!.actual).toContain("TypeError");
        expect(kinds((await run("menu-throws.html", ["mobile-m", "laptop"])).report)).not.toContain("script-error");
    });

    it("a page reached only through a journey is measured with the state the journey left", async () => {
        const s = sinkFor();
        const { steps } = TestSpecSchema.parse({ testId: "WEB-001", title: "Buy a lamp", kind: "web", steps: [{ action: "navigate", url: "/journey-cart.html" }, { action: "click", locator: { by: "role", role: "button", name: "Add a lamp" } }, { action: "click", locator: { by: "role", role: "link", name: "Checkout" } }] });
        const journey = { path: "/journey-checkout.html", title: "Buy a lamp", testData: {}, steps };
        const report = await runResponsiveChecks(ctx(), { baseUrl: base, paths: [], sink: s.sink, browser, viewports: ["mobile-m", "laptop"], journeys: [journey] });
        expect(report.pages).toMatchObject([{ path: "/journey-checkout.html", notTested: [] }]);
        expect([...report.pages[0]!.tested].sort()).toEqual(["laptop", "mobile-m"]);
        expect(report.coverageNotes).toContain('Measured through a journey: /journey-checkout.html, reached the way the journey "Buy a lamp" reaches it.');
    });

    it("broken navigation at mobile width: desktop links vanish with no menu button", async () => {
        const { report } = await run("nav-broken.html", ["mobile-m", "laptop"]);
        expect(report.findings.find((x) => x.kind === "nav-broken")).toMatchObject({ viewport: { id: "mobile-m", width: 390 }, severity: "high" });
    });

    it("modal overflow: a fixed dialog taller than the phone screen hides its buttons, pictured with the dialog open", async () => {
        const { report, images } = await run("modal.html", ["mobile-m", "laptop"]);
        const f = report.findings.find((x) => x.kind === "modal-overflow")!;
        expect(f).toMatchObject({ viewport: { id: "mobile-m" }, severity: "high" });
        expect(f.steps.some((s) => /Tap "Edit profile"/.test(s))).toBe(true);
        // The picture taken when the dialog was open, not the page as loaded (which shows no dialog).
        expect(f.evidence).toEqual([`art-${images.indexOf(shotName("/modal.html", f.viewport, f.steps.length)) + 1}`]);
        expect(f.evidence[0]).not.toBe(`art-${images.indexOf(shotName("/modal.html", f.viewport, 0)) + 1}`);
    });

    it("modal overflow from a plain button (no dialog marking), with data changes allowed: the dialog is opened and judged; a button that changes data is never pressed", async () => {
        const s = sinkFor();
        const report = await runResponsiveChecks(ctx(), { baseUrl: base, paths: ["/modal-plain.html"], sink: s.sink, browser, viewports: ["mobile-m", "laptop"], pressPlainButtons: true });
        const f = report.findings.find((x) => x.kind === "modal-overflow")!;
        expect(f).toMatchObject({ viewport: { id: "mobile-m" }, severity: "high" });
        expect(f.steps.some((s) => /Tap "Edit profile"/.test(s))).toBe(true);
        expect(report.findings.flatMap((x) => x.steps).some((s) => /Delete/.test(s))).toBe(false);
    });

    it("with data changes off, plain buttons are never pressed, and the report says dialogs behind them were not tried", async () => {
        const { report } = await run("modal-plain.html", ["mobile-m", "laptop"]);
        expect(report.findings.filter((x) => x.kind === "modal-overflow")).toEqual([]);
        expect(report.coverageNotes).toContain("Dialogs behind plain buttons were not tried, because data changes are off for this project.");
    });

    it("tap targets: small icon buttons packed together on a touch screen, not on desktop", async () => {
        const { report } = await run("tap-target.html", ["mobile-m", "laptop"]);
        const f = report.findings.filter((x) => x.kind === "tap-target");
        expect(f).toHaveLength(1);
        expect(f[0]).toMatchObject({ viewport: { id: "mobile-m" }, severity: "medium" });
        expect(f[0]!.actual).toMatch(/^3 control\(s\) are smaller than 24×24px/);
    });

    it("form field covered by a banner: a tap on the field lands on the banner", async () => {
        const { report } = await run("form-unusable.html", ["mobile-m"]);
        expect(report.findings.find((x) => x.kind === "form-unusable")).toMatchObject({ selector: "#email", severity: "high", viewport: { id: "mobile-m" } });
    });

    it("hidden content: a section shown at desktop is gone on the phone with nothing to open it", async () => {
        const { report } = await run("hidden-content.html", ["mobile-m", "laptop"]);
        const f = report.findings.find((x) => x.kind === "hidden-content")!;
        expect(f).toMatchObject({ viewport: { id: "mobile-m" }, severity: "medium" });
        expect(f.actual).toMatch(/heading "Shipping options"/);
    });

    it("image scaling: an image forced out of its proportions", async () => {
        const { report } = await run("image-scaling.html", ["mobile-m"]);
        expect(report.findings.find((x) => x.kind === "image-scaling")).toMatchObject({ selector: "#hero", severity: "medium" });
    });

    it("layout breakpoint defect: a gap between two media queries breaks the layout at exactly 900px", async () => {
        const { report } = await run("breakpoint.html", [...RESPONSIVE_VIEWPORT_IDS]);
        expect(report.breakpoints).toMatchObject({ source: "css", edges: [900] });
        expect(report.breakpoints!.probed).toEqual([900]);
        expect(report.breakpoints!.pages).toEqual(["/breakpoint.html"]);
        expect(kinds(report)).toEqual(["breakpoint-transition"]);
        expect(report.findings[0]).toMatchObject({ viewport: { id: "edge-900", width: 900 }, selector: "#grid" });
    });

    it.each([
        ["offscreen.html", "offscreen", "mobile-m"],
        ["table.html", "table-breaks", "mobile-m"],
        ["clipped-text.html", "clipped-text", "mobile-m"],
        ["fixed-covers.html", "fixed-covers", "mobile-m"],
        ["overlap.html", "overlap", "mobile-m"],
        ["dropdown.html", "offscreen", "mobile-m"],
        ["meta-viewport.html", "meta-viewport", "mobile-m"],
        ["zoom-locked.html", "meta-viewport", "mobile-m"],
        ["small-text.html", "small-text", "mobile-m"],
    ])("%s gives a %s finding at %s", async (page, kind, vp) => {
        const { report } = await run(page, [vp, "laptop"]);
        expect(kinds(report)).toContain(kind);
        expect(report.findings.find((f) => f.kind === kind)!.viewport.id).toBe(vp);
    });
});

/** Opens a fixture page at a size (touch: phone emulation at pixel ratio 3) and hands the page to `fn`. */
async function at<T>(page: string, touch: boolean, fn: (p: Page, url: string) => Promise<T>): Promise<T> {
    const context = await browser.newContext(touch ? { viewport: { width: 390, height: 844 }, deviceScaleFactor: 3, isMobile: true, hasTouch: true } : { viewport: { width: 1280, height: 800 } });
    try {
        const p = await context.newPage();
        const url = `${base}/${page}`;
        await p.goto(url, { waitUntil: "load" });
        return await fn(p, url);
    } finally {
        await context.close();
    }
}

describe("detectors: no false alarms on common layouts", () => {
    it("an image whose file the browser picked (srcset, <picture>) is not called blurred on a dense screen; a plain small image still is", async () => {
        const issues = await at("srcset.html", true, (p) => measure(p, { touch: true }));
        expect(issues.filter((i) => i.kind === "image-scaling").map((i) => i.selector)).toEqual(["#blurred"]);
    });

    it("an SVG picture drawn larger than its own size is not called blurred, nor stretched when it keeps its proportions in a box of another shape; the same size as a bitmap still is", async () => {
        const issues = await at("svg-image.html", true, (p) => measure(p, { touch: true }));
        expect(issues.filter((i) => i.kind === "image-scaling").map((i) => i.selector)).toEqual(["#bitmap"]);
    });

    it("one-character code boxes, a short quantity, a slider, a colour picker and a short select are not narrow fields; a squeezed text field still is", async () => {
        const narrow = (await at("narrow-fields.html", true, (p) => measure(p, { touch: true }))).filter((i) => i.kind === "form-unusable");
        expect(narrow.map((i) => i.selector)).toEqual(["#city"]);
    });

    it("an icon-only menu button with no label or aria attributes (class \"burger\") is the menu button, and it opens the menu", async () => {
        await at("nav-burger.html", true, async (p, url) => {
            expect((await inventory(p)).toggle).toBeDefined();
            expect(await checkNavigation(p, url, ["/a", "/b", "/c"])).toEqual([]);
        });
    });

    it("a small button inside a search field is a small tap target (WCAG 2.5.8); two small icons 30px apart are not", async () => {
        const taps = (await at("tap-clear.html", true, (p) => measure(p, { touch: true }))).filter((i) => i.kind === "tap-target");
        expect(taps).toHaveLength(1);
        expect(taps[0]!.name).toContain("Clear");
        expect((await at("tap-spaced.html", true, (p) => measure(p, { touch: true }))).map((i) => i.kind)).not.toContain("tap-target");
    });

    it("text cut on purpose behind a Read more / Show more control is not clipped text", async () => {
        expect((await at("readmore.html", true, (p) => measure(p, { touch: true }))).map((i) => i.kind)).not.toContain("clipped-text");
        expect((await at("readmore.html", false, (p) => measure(p, { touch: false }))).map((i) => i.kind)).not.toContain("clipped-text");
    });

    it("text cut before a \"Learn more\" link to another page is clipped text", async () => {
        expect((await at("learnmore.html", true, (p) => measure(p, { touch: true }))).map((i) => i.kind)).toContain("clipped-text");
    });

    it("a fixed side navigation or a narrow share bar does not cover the screen; full-width bars still do", async () => {
        expect((await at("sidebar.html", false, (p) => measure(p, { touch: false }))).map((i) => i.kind)).not.toContain("fixed-covers");
        expect((await at("sidebar.html", true, (p) => measure(p, { touch: true }))).map((i) => i.kind)).not.toContain("fixed-covers");
        expect((await at("fixed-covers.html", true, (p) => measure(p, { touch: true }))).map((i) => i.kind)).toContain("fixed-covers");
    });

    it("a closed drawer parked past the right edge is hidden, not cut off; a box across the edge still is", async () => {
        const issues = await at("drawer.html", true, (p) => measure(p, { touch: true }));
        expect(issues.filter((i) => i.kind === "offscreen").map((i) => i.selector)).toEqual(["#peek"]);
    });

    it("React useId ids (with colons): the menu button is pressed and opens the menu, the tab shows its panel", async () => {
        await at("react-ids.html", true, async (p, url) => {
            const toggle = (await inventory(p)).toggle!;
            expect(await p.evaluate((sel) => document.querySelector(sel)?.getAttribute("aria-label"), toggle)).toBe("Open menu");
            expect(await checkNavigation(p, url, ["/a", "/b", "/c"])).toEqual([]);
            expect(await checkTabs(p, url)).toEqual([]);
        });
    });

    it("a field under a fixed cookie banner is not unusable (scrolling moves it out); one under an element in the page still is", async () => {
        expect(await at("cookie-form.html", true, (p) => checkForms(p))).toEqual([]);
        expect((await at("form-unusable.html", true, (p) => checkForms(p))).map((i) => i.kind)).toEqual(["form-unusable"]);
    });

    it("a field inside a closed filter dialog (role=dialog) is hidden on purpose; one hidden with nothing to open it is not", async () => {
        await at("filters-dialog.html", true, async (p) => {
            expect(await hiddenOnPurpose(p, "field:min_price")).toBe(true);
            expect(await hiddenOnPurpose(p, "field:coupon")).toBe(false);
        });
    });

    it("the reported selector matches the culprit alone, even with an identical element chain earlier in the page", async () => {
        await at("deep-twins.html", false, async (p) => {
            const overlap = (await measure(p, { touch: false })).find((i) => i.kind === "overlap")!;
            expect(overlap.name).toBe('"Second"');
            expect(await p.evaluate((sel) => Array.from(document.querySelectorAll(sel)).map((e) => e.textContent), overlap.selector!)).toEqual(["Second"]);
        });
    });
});

describe("responsive engine: no false alarms, honest coverage", () => {
    const session = { cookies: [{ name: "sid", value: "ok", domain: "localhost", path: "/", expires: -1, httpOnly: false, secure: false, sameSite: "Lax" as const }], origins: [] };

    it("a missing meta viewport is one finding for the site, not one per page", async () => {
        const s = sinkFor();
        const report = await runResponsiveChecks(ctx(), { baseUrl: base, paths: ["/meta-viewport.html", "/meta-viewport.html?b"], sink: s.sink, browser, viewports: ["mobile-m"] });
        expect(report.findings.filter((f) => f.kind === "meta-viewport")).toHaveLength(1);
        expect(report.findings.find((f) => f.kind === "meta-viewport")).toMatchObject({ path: "/meta-viewport.html", severity: "high" });
    });

    it("signed-in pages are measured with the run's saved sign-in, and marked as signed in", async () => {
        const s = sinkFor();
        const report = await runResponsiveChecks(ctx(), { baseUrl: base, paths: ["/clean.html"], sink: s.sink, browser, viewports: ["mobile-m"], signedIn: { paths: ["/account.html"], storageState: session } });
        expect(report.pages.find((p) => p.path === "/account.html")).toMatchObject({ signedIn: true, tested: ["mobile-m"], notTested: [] });
        expect(report.findings.find((f) => f.path === "/account.html")).toMatchObject({ kind: "overflow-x", selector: "#orders-strip" });
        // Measured and probed at the breakpoint edges like the visitor's pages, so there is nothing to say about coverage.
        expect(report.coverageNotes).toBeUndefined();
    });

    it("without a saved sign-in the signed-in pages are named as not measured, never a silent gap", async () => {
        const s = sinkFor();
        const report = await runResponsiveChecks(ctx(), { baseUrl: base, paths: ["/clean.html"], sink: s.sink, browser, viewports: ["mobile-m"], signedIn: { paths: ["/account.html", "/orders"] } });
        expect(report.pages.map((p) => p.path)).toEqual(["/clean.html"]);
        expect(report.coverageNotes).toEqual([expect.stringMatching(/^Signed-in pages not measured: 2 key page\(s\) need a sign-in/)]);
        // MM-LIVE B7: it is a saved browser session that is missing, not the project's sign-in details.
        expect(report.coverageNotes![0]).toMatch(/saved browser session or the session the exploration signed in with, and this run has neither/);
        expect(report.coverageNotes![0]).not.toMatch(/no saved sign-in/);
    });

    it(`says breakpoint edges were probed on the first ${MAX_PROBE_PAGES} pages only`, async () => {
        const s = sinkFor();
        const paths = Array.from({ length: MAX_PROBE_PAGES + 1 }, (_, i) => (i ? `/clean.html?${i + 1}` : "/clean.html"));
        const report = await runResponsiveChecks(ctx(), { baseUrl: base, paths, sink: s.sink, browser, viewports: ["laptop"] });
        expect(report.breakpoints!.probed.length).toBeGreaterThan(0);
        expect(report.coverageNotes).toEqual([`Breakpoint edges (${report.breakpoints!.probed.join(", ")}px) were probed on ${MAX_PROBE_PAGES} of the ${MAX_PROBE_PAGES + 1} measured page(s) only.`]);
        expect(report.findings).toEqual([]);
    });

    it("the clean responsive page has no finding at any of the eight sizes, and every size is listed as tested", async () => {
        const { report, saved } = await run("clean.html", [...RESPONSIVE_VIEWPORT_IDS]);
        expect(report.findings).toEqual([]);
        expect([...report.pages[0]!.tested].sort()).toEqual([...RESPONSIVE_VIEWPORT_IDS].sort());
        expect(report.viewports.map((v) => v.id)).toEqual([...RESPONSIVE_VIEWPORT_IDS]);
        expect(Object.keys(report.pages[0]!.shots ?? {}).sort()).toEqual([...RESPONSIVE_VIEWPORT_IDS].sort());
        expect(saved).toEqual(report);
    });

    it("a page that sends the browser to the sign-in page is not tested at any size, never a clean result for the sign-in page", async () => {
        const { report } = await run("needs-login.html", ["mobile-m", "laptop"]);
        expect(report.findings).toEqual([]);
        expect(report.pages[0]!.tested).toEqual([]);
        expect(report.pages[0]!.notTested.map((n) => n.viewport).sort()).toEqual(["laptop", "mobile-m"]);
        expect(report.pages[0]!.notTested[0]!.reason).toMatch(/led to the sign-in page \/login\.html instead/);
        // With a session it opens and is measured as itself.
        const s = sinkFor();
        const signed = await runResponsiveChecks(ctx(), { baseUrl: base, paths: ["/clean.html"], sink: s.sink, browser, viewports: ["mobile-m"], signedIn: { paths: ["/needs-login.html"], storageState: session } });
        expect(signed.pages.find((p) => p.path === "/needs-login.html")).toMatchObject({ signedIn: true, tested: ["mobile-m"], notTested: [] });
    });

    it("pictures are sharp enough to read: a 1920 px page is pictured 1280 px wide, a phone page at its own width", async () => {
        const s = sinkFor();
        await runResponsiveChecks(ctx(), { baseUrl: base, paths: ["/clean.html"], sink: s.sink, browser, viewports: ["mobile-m", "wide"] });
        expect(s.widths.sort((a, b) => a - b)).toEqual([390, 1280]);
    });

    it("a page that answers 404 is not tested, with the reason, and gives no finding", async () => {
        const { report } = await run("missing.html", ["mobile-m"]);
        expect(report.findings).toEqual([]);
        expect(report.pages[0]).toMatchObject({ tested: [], notTested: [{ viewport: "mobile-m", reason: expect.stringContaining("HTTP 404") }] });
    });

    it("a browser that cannot open a window of the size: every pair not tested, never a finding", async () => {
        const broken = { newContext: async () => { throw new Error("browserType.launch: Host system is missing dependencies"); } } as unknown as Browser;
        const s = sinkFor();
        const report = await runResponsiveChecks(ctx(), { baseUrl: base, paths: ["/overflow.html"], sink: s.sink, browser: broken, viewports: ["mobile-s", "laptop"] });
        expect(report.findings).toEqual([]);
        expect(report.pages[0]!.tested).toEqual([]);
        expect(report.pages[0]!.notTested.map((n) => n.viewport).sort()).toEqual(["laptop", "mobile-s"]);
        expect(report.pages[0]!.notTested[0]!.reason).toMatch(/could not be opened: .*missing dependencies/);
    });

    it("keeps the address guard: with private addresses refused, a private page is not opened, measured or pictured", async () => {
        process.env.BLOCK_PRIVATE_TARGETS = "true";
        try {
            const { report, images } = await run("overflow.html", ["mobile-s"]);
            expect(report.findings).toEqual([]);
            expect(report.pages[0]!.tested).toEqual([]);
            expect(report.pages[0]!.notTested[0]!.reason).toMatch(/HTTP 403/);
            expect(images).toEqual([]);
        } finally {
            delete process.env.BLOCK_PRIVATE_TARGETS;
        }
    });
});
