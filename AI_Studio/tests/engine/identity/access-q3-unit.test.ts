/**
 * Quality round 3 (security lane): the access and session checks judge what the app really does. An endpoint every account may call is
 * not "open"; a 200 without the record is not another account's record; analytics cookies are not session fixation; a session kept in
 * browser storage cannot be judged by replaying cookies; cookie flags are the security check's alone.
 */
import { describe, expect, it } from "vitest";
import { ACCESS_API_HELPER_SOURCE, generateApiAccessSpecs, type ApiAccessRow } from "../../../src/engine/identity/access.js";
import { accessHelper, fakeBrowser, setAccounts, type FakeCall } from "../../helpers/identity-fake-browser.js";

const { accessStatusAssert } = new Function(`${ACCESS_API_HELPER_SOURCE}\nreturn { accessStatusAssert };`)() as { accessStatusAssert: (last: unknown, spec: string) => void };
const outcome = (f: () => unknown) => {
    try {
        f();
        return "passed";
    } catch (e) {
        return (e as Error).message;
    }
};

describe("API access: who must be refused", () => {
    it("an account the survey saw answered 2xx on an endpoint gets no refusal check there; one refused keeps its check (security-2)", () => {
        const rows: ApiAccessRow[] = [
            { method: "GET", path: "/api/admin/stats", called: "/api/admin/stats", status: { anonymous: 401, ana: 200, ben: 403 }, signedIn: ["ana", "ben"] },
            { method: "GET", path: "/api/users/me", called: "/api/users/me", status: { anonymous: 401, ana: 200, ben: 200 }, signedIn: ["ana", "ben"] },
            { method: "GET", path: "/api/settings", called: "/api/settings", status: { anonymous: 401, ana: 200, ben: 200 }, signedIn: ["ana", "ben"] },
        ];
        const titles = generateApiAccessSpecs(rows, { maxSpecs: 20 }).map((s) => s.title);
        expect(titles).toContain("“ben” account: cannot call GET /api/admin/stats");
        expect(titles).not.toContain("“ben” account: cannot call GET /api/users/me");
        expect(titles).not.toContain("“ben” account: cannot call GET /api/settings");
        // visitors are still checked on all three
        expect(titles.filter((t) => t.startsWith("Not signed in"))).toHaveLength(3);
    });
});

describe("another account's record through the API (security-3)", () => {
    const spec = JSON.stringify({ as: "ben", path: "/api/notes/42", by: "ana", of: "ana", sev: "high" });
    const call = (text: string) => ({ status: 200, text, json: JSON.parse(text), headers: { "content-type": "application/json" } });

    it("a 200 that does not hold the record (null, {}, an error envelope) is not open", () => {
        for (const text of ["null", "{}", '{"success":false,"error":"Not your note"}']) expect(outcome(() => accessStatusAssert(call(text), spec)), text).toBe("passed");
    });

    it("a 200 holding the record's id is open", () => {
        expect(outcome(() => accessStatusAssert(call('{"id":"42","title":"x"}'), spec))).toMatch(/1 record may be open to another account/);
        expect(outcome(() => accessStatusAssert(call('{"data":{"_id":42}}'), spec))).toMatch(/1 record may be open to another account/);
    });

    it("the signed-in check judges the same way", async () => {
        setAccounts(["ben"]);
        const cfg = JSON.stringify({ api: true, refuse: true, as: "ben", path: "/api/notes/42", by: "ana", of: "ana", sev: "high" });
        const run = (body: string) => accessHelper.accessAssert(fakeBrowser({ answer: () => ({ status: 200, body }) }).page, "http://app.test", cfg).then(() => "passed", (e: Error) => e.message);
        expect(await run("null")).toBe("passed");
        expect(await run('{"success":false}')).toBe("passed");
        expect(await run('{"id":"42"}')).toMatch(/1 record may be open to another account/);
    });
});

describe("session end on sign-out", () => {
    setAccounts(["ana"]);
    const cookie = (name: string, value: string, more: Record<string, unknown> = {}) => ({ name, value, domain: "app.test", path: "/", ...more });
    const signedInOnly = (c: FakeCall) => (c.who === "anonymous" ? { status: 401, body: "{}" } : { status: 200, body: "{}" });
    const assertWith = (spec: Record<string, unknown>, opts: Parameters<typeof fakeBrowser>[0]) => accessHelper.accessAssert(fakeBrowser(opts).page, "http://app.test", JSON.stringify(spec)).then(() => "passed", (e: Error) => e.message);
    const api = { sessionEnd: true, as: "ana", signOut: { api: "/api/logout" }, api: true, path: "/api/me", sev: "high" };

    it("an analytics cookie kept through sign-in is not session fixation when sign-in sets a new HttpOnly cookie (security-4)", async () => {
        const hj = cookie("_hjSession_123", "h-1");
        const aspnet = cookie(".AspNetCore.Identity.Application", "s-1", { httpOnly: true });
        expect(await assertWith(api, { answer: signedInOnly, cookies: (who) => (who === "anonymous" ? [hj] : [hj, aspnet]) })).toBe("passed");
    });

    it("a session that does not answer as signed in reports no fixation: it could not be judged (security-4)", async () => {
        const sid = cookie("sid", "planted", { httpOnly: true });
        const message = await assertWith(api, { answer: () => ({ status: 500, body: "{}" }), cookies: () => [sid] });
        expect(message).toMatch(/did not answer as signed in \(HTTP 500\), so it could not be judged/);
        expect(message).not.toContain("session fixation");
    });

    it("a session the cookies alone do not carry (kept in browser storage) could not be judged, not passed (security-5)", async () => {
        const message = await assertWith(api, { answer: signedInOnly, cookies: (who) => [cookie("theme", who)], replay: () => "anonymous" });
        expect(message).toMatch(/not in a fresh browser given only the session's cookies \(HTTP 401\), so the session is kept in browser storage and it could not be judged/);
    });

    it("the app's own API token is tried with the cookies: one that still works after signing out is a medium finding (security-5, review)", async () => {
        const token = "Bearer t-ana";
        const answer = (c: { who: string; headers?: Record<string, string> }) => (c.headers?.authorization === token || c.who !== "anonymous" ? { status: 200, body: "{}" } : { status: 401, body: "{}" });
        const ownCall = () => ({ url: "http://app.test/api/notes", headers: { authorization: token } });
        // Only the token still works: a stateless token (a JWT) is often valid until it expires, by design.
        const message = await assertWith(api, { answer, ownCall, replay: (owner, signedOut) => (signedOut ? "anonymous" : owner) });
        expect(message).toMatch(/^Access control check failed: 1 session may still work after signing out\n- \[medium\] After the “ana” account signed out, its old API token still opened GET \/api\/me \(HTTP 200\), so the token stays valid until it expires/);
        expect(message).not.toContain("t-ana");
        // The old cookies alone still work too: the check's own severity, as for any cookie session.
        const cookies = await assertWith(api, { answer, ownCall, replay: (owner) => owner });
        expect(cookies).toMatch(/^Access control check failed: 1 session may still work after signing out\n- \[high\] After the “ana” account signed out, its old session cookies still opened GET \/api\/me \(HTTP 200\)/);
    });

    it("a session cookie without HttpOnly is left to the security check's cookie flags, not reported twice (round 3 review)", async () => {
        expect(await assertWith(api, { answer: signedInOnly, cookies: (who) => (who === "anonymous" ? [] : [cookie("sessionid", "secret-v")]) })).toBe("passed");
    });
});
