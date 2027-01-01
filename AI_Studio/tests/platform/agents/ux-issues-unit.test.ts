/** The UX agent's problems, one per thing to fix across pages, in plain words (src/platform/agent-outcomes/ux-issues.ts). */
import { describe, expect, it } from "vitest";
import type { UxCheck, UxPage } from "../../../src/platform/agent-outcomes/ux.js";
import { issuesOf, steady, unlistedOf } from "../../../src/platform/agent-outcomes/ux-issues.js";

type Lines = Partial<Record<UxCheck["check"], string[]>>;
/** A page with problems; a line may name its severity ("[high] ..."), medium otherwise. */
const page = (path: string, lines: Lines, state: UxPage["state"] = "problems"): UxPage => ({
    path,
    state,
    note: null,
    run: 2,
    jobId: "j2",
    visual: null,
    checks: Object.entries(lines).map(([check, texts]) => ({
        check: check as UxCheck["check"],
        summary: `${check} said so`,
        advice: "The check's advice.",
        problems: texts.map((t) => {
            const m = /^\[(high|low)\] (.*)$/.exec(t);
            return t.startsWith("...and") ? { severity: null, text: t } : { severity: (m?.[1] ?? "medium") as "medium", text: m?.[2] ?? t };
        }),
    })),
});
const titles = (pages: UxPage[]) => issuesOf(pages).map((i) => i.title);

describe("one problem is one row, whatever number of pages it is on", () => {
    it("the same broken link on 8 pages is one problem with its 8 pages", () => {
        const pages = Array.from({ length: 8 }, (_, i) => page(`/p${i}`, { noBrokenLinks: ["/careers returned HTTP 404"] }));
        const all = issuesOf(pages);
        expect(all).toHaveLength(1);
        expect(all[0]).toMatchObject({ title: "A link leads to a page that does not exist: /careers", seen: ["/careers returned HTTP 404"] });
        expect(all[0]!.pages.map((p) => p.path)).toEqual(pages.map((p) => p.path));
    });

    it("the same script error with other numbers or ids in its text is one problem, each text kept", () => {
        const all = issuesOf([
            page("/a", { noConsoleErrors: ["Uncaught error: Cart 1234 of 7f3b2c1e-1111-4222-8333-123456789abc is empty (at /app.js?v=1:12)"] }),
            page("/b", { noConsoleErrors: ["Uncaught error: Cart 98 of 0a9b8c7d-5555-4666-9777-cba987654321 is empty (at /app.js?v=2:12)"] }),
            // Written in the page itself: its place is the page's own address, which does not make it another error.
            page("/c", { noConsoleErrors: ["Uncaught error: menu is not defined (at /c:40)"] }),
            page("/d", { noConsoleErrors: ["Uncaught error: menu is not defined (at /d:44)"] }),
        ]);
        expect(all.map((i) => [i.pages.length, i.seen.length])).toEqual([[2, 2], [2, 2]]);
    });

    it("keeps apart what is not the same: another script or line, another status, another numbered error", () => {
        expect(titles([page("/a", { noConsoleErrors: ["Uncaught error: x is not defined (at /app.js:12)", "Uncaught error: x is not defined (at /menu.js:3)"] })])).toHaveLength(2);
        expect(titles([page("/a", { noConsoleErrors: ["console.error: Load failed with status 404", "console.error: Load failed with status 500"] })])).toHaveLength(2);
        expect(steady("Minified React error #418")).not.toBe(steady("Minified React error #423"));
        expect(titles([page("/a", { noFailedRequests: ["GET /img/1.png returned HTTP 404", "GET /img/2.png returned HTTP 404"] })])).toHaveLength(2);
    });

    it("one failing address asked for with other record numbers is one problem", () => {
        const all = issuesOf([page("/a", { noFailedRequests: ["[high] GET /api/orders/12?t=1 returned HTTP 500 (3 times)"] }), page("/b", { noFailedRequests: ["[high] GET /api/orders/7?t=22 returned HTTP 500"] })]);
        expect(all.map((i) => [i.title, i.pages.length])).toEqual([["The server fails on something the page asks for: /api/orders/12?t=1", 2]]);
    });

    it("a picture that does not load is not listed again as the request that failed", () => {
        const all = issuesOf([page("/a", { noBrokenLinks: ['Image "Blue mug" (https://shop.test/img/mug.png) did not load'], noFailedRequests: ["GET /img/mug.png returned HTTP 404", "GET /img/cup.png returned HTTP 404"] })]);
        expect(all.map((i) => i.title)).toEqual(["A picture does not load: Blue mug", "The page asks for something that does not exist: /img/cup.png"]);
        expect(all[0]!.seen).toHaveLength(2);
    });
});

describe("what is listed", () => {
    it("the worst first, then the one on most pages; a page a person marked not a bug is left out", () => {
        const title = "The page has no title (the <title> tag is missing or empty)";
        expect(titles([
            page("/a", { pageBasics: [`[low] ${title}`], noBrokenLinks: ["/x returned HTTP 410"] }),
            page("/b", { noConsoleErrors: ["console.error: Oops"], noFailedRequests: ["[high] GET /api failed (net::ERR_CONNECTION_REFUSED)"] }),
            page("/c", { noConsoleErrors: ["console.error: Oops"] }),
            page("/d", { noBrokenLinks: ["/gone returned HTTP 404"] }, "dismissed"),
        ])).toEqual(["Something the page asks for gets no answer: /api", "A script reports an error: Oops", "A link leads to a page that does not exist: /x", "The page has no title"]);
    });

    it("says every line the check writes in plain words, and never drops one it does not know", () => {
        const all = issuesOf([page("/a", {
            noBrokenLinks: ["/old shows a \"not found\" page", "/down returned HTTP 503", "/slow could not be reached", "Something new"],
            noMixedContent: ["http://cdn.test/a.js"],
            noFailedRequests: ["POST /api/x returned HTTP 422", "[high] Script from another host: GET chat.test/w.js failed (net::ERR_FAILED)"],
            pageBasics: ["The page does not declare its language (<html lang> is missing)", "There is no viewport setting, so phones may show a shrunken desktop page", "The page has no main heading (<h1>)", "The page has 3 main headings (<h1>); it should have one"],
            noConsoleErrors: [],
        })]);
        expect(all.map((i) => i.title).sort()).toEqual([
            "A link leads to a page that does not answer: /slow",
            "A link leads to a page that does not exist: /old",
            "A link leads to a page that fails with a server error: /down",
            "A link or picture is broken",
            "A script from another site does not load: chat.test/w.js",
            "A script reports an error",
            "Phones may show a shrunken desktop page",
            "The page does not say which language it is in",
            "The page has more than one main heading",
            "The page has no main heading",
            "The page loads something over an insecure connection: cdn.test/a.js",
            "The server refuses something the page asks for: /api/x",
        ]);
        expect(all.find((i) => i.title === "A link or picture is broken")).toMatchObject({ seen: ["Something new"], fix: "The check's advice." });
    });

    it("counts what a check did not name", () => {
        const pages = [page("/a", { noBrokenLinks: ["/x returned HTTP 404", "...and 3 more"] }), page("/b", { noConsoleErrors: ["console.error: Oops"] })];
        expect(unlistedOf(pages)).toEqual({ count: 3, pages: ["/a"] });
        expect(issuesOf(pages)).toHaveLength(2);
    });
});
