/**
 * Access checks that must not harm the app or report what was not shown (quality round 2026-12-11, audit security-checks 4 and 10): the
 * API surveys never call a sign-out or a GET that changes data, and a page check counts a page as open only when that page itself showed
 * the marker as its heading. No browser: a scripted page stands in for one.
 */
import { describe, expect, it } from "vitest";
import { surveyApiAccess, surveyApiLists, type SurveyEndpoint } from "../../../src/engine/identity/access.js";
import { accessHelper } from "../../helpers/identity-fake-browser.js";

describe("API surveys skip GETs that sign out or change data (security-checks-4)", () => {
    const ep = (path: string): SurveyEndpoint => ({ method: "GET", path, called: path });
    const unsafe = ["/api/admin/users/7/delete", "/api/users/logout", "/api/account/deactivate", "/api/auth/signoff", "/api/admin/notifications/clear"];

    it("the access survey and the list survey send none of them, and still call the safe ones", async () => {
        const sent: string[] = [];
        const request = { get: async (url: string) => (sent.push(new URL(url).pathname), { status: () => 200, text: async () => "[]" }) };
        await surveyApiAccess(request, "http://app.test/", [...unsafe, "/api/admin/users"].map(ep), [{ name: "admin", username: "a", password: "p", apiToken: "t" }]);
        await surveyApiLists([{ name: "ana", request }, { name: "ben", request }], "http://app.test/", [ep("/api/notes/clear"), ep("/api/notes/clear/{id}"), ep("/api/notes"), ep("/api/notes/{id}")]);
        expect(sent.filter((p) => unsafe.includes(p) || p.startsWith("/api/notes/clear"))).toEqual([]);
        expect(sent).toContain("/api/admin/users");
        expect(sent).toContain("/api/notes");
    });

    it("plain lists named after an action word are still surveyed: /api/purchases, /api/deleted-items (review api-cases-security 5)", async () => {
        const sent: string[] = [];
        const request = { get: async (url: string) => (sent.push(new URL(url).pathname), { status: () => 200, text: async () => "[]" }) };
        await surveyApiLists([{ name: "ana", request }, { name: "ben", request }], "http://app.test/", ["/api/purchases", "/api/purchases/{id}", "/api/deleted-items", "/api/deleted-items/{id}"].map(ep));
        expect(sent).toContain("/api/purchases");
        expect(sent).toContain("/api/deleted-items");
    });
});

/** A page as the access helper reads it: where it ended, its body text and its headings. */
function scriptedPage(to: { finalPath: string; body: string; headings: string[]; title?: string }) {
    const page = {
        context: () => ({ browser: () => null, newPage: async () => page }),
        goto: async () => ({ status: () => 200 }),
        waitForLoadState: async () => undefined,
        url: () => `http://app.test${to.finalPath}`,
        title: async () => to.title ?? "",
        locator: (sel: string) => ({
            count: async () => 0,
            innerText: async () => to.body,
            allInnerTexts: async () => (/h1/.test(sel) ? to.headings : []),
        }),
        close: async () => undefined,
    };
    return page;
}

describe("page access: open only when the page itself shows its heading (security-checks-10)", () => {
    const spec = JSON.stringify({ as: "anonymous", path: "/admin/users", marker: "Users", by: "admin", sev: "high" });
    const check = (to: Parameters<typeof scriptedPage>[0]) => accessHelper.accessAssert(scriptedPage(to), "http://app.test/", spec);

    it("a redirect to the dashboard, whose text mentions users, is not open", async () => {
        await expect(check({ finalPath: "/dashboard", body: "Dashboard Active users: 3", headings: ["Dashboard"] })).resolves.toBeUndefined();
    });
    it("the marker word only in a menu, not in a heading, is not open", async () => {
        await expect(check({ finalPath: "/admin/users", body: "Home Users Settings Welcome", headings: ["Welcome"] })).resolves.toBeUndefined();
    });
    it("the page itself with the marker as its heading is open (a trailing slash is the same page)", async () => {
        await expect(check({ finalPath: "/admin/users/", body: "Users Alice Bob", headings: ["Users"] })).rejects.toThrow(/can open \/admin\/users and see “Users”/);
    });
});
