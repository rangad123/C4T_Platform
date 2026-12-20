/**
 * Quality round 3 (security lane): the passive assessment without a browser or network (a fake scope guard). The saved sign-in's session
 * cookie is judged; CORS probes reach a separate API host and send Origin: null; visited addresses get the open-redirect probe; each CORS
 * finding's reproduction is one the client can really follow.
 */
import { describe, expect, it } from "vitest";
import { evaluateSecurity, PROBE_ORIGIN, type SecurityCall } from "../../src/engine/security/checks.js";
import { emptyDiscovery } from "../../src/security/assessment/discover.js";
import { scan } from "../../src/security/assessment/scan.js";
import type { Guard, GuardedAnswer, GuardFetchInit } from "../../src/security/assessment/types.js";
import { fromCheckFailure, normalize } from "../../src/security/findings/normalize.js";

type Sent = { url: string; origin?: string; redirect?: string };
function guardWith(answer: (url: string, init: GuardFetchInit) => Partial<GuardedAnswer> = () => ({})) {
    const sent: Sent[] = [];
    const guard: Guard = {
        requestsSent: () => sent.length,
        refusal: async () => undefined,
        fetch: async (url, init = {}) => {
            sent.push({ url, origin: init.headers?.Origin, redirect: init.redirect });
            return { url, status: 200, headers: { "content-type": "text/html" }, setCookies: [], body: Buffer.from(""), text: "", blockedRedirect: null, ...answer(url, init) };
        },
    };
    return { guard, sent };
}
const opts = { signal: new AbortController().signal, excludedPaths: [] };

describe("the saved sign-in's cookies (security-1)", () => {
    it("a session cookie the saved sign-in holds without HttpOnly or Secure is a finding, never its value; analytics and other hosts' cookies are not", async () => {
        const { guard } = guardWith();
        const cookie = (name: string, more: Record<string, unknown> = {}) => ({ name, value: "secret-value", domain: "shop.test", path: "/", expires: -1, httpOnly: false, secure: false, sameSite: "None" as const, ...more });
        const out = await scan(guard, emptyDiscovery("https://shop.test/"), {
            ...opts,
            savedCookies: [cookie("sessionid"), cookie("_hjSession_123"), cookie("s_sess"), cookie("optimizelySession"), cookie("theme"), cookie("sid", { domain: "sso.other.test" }), cookie("connect.sid", { httpOnly: true, secure: true, sameSite: "Lax" })],
        });
        const drafts = out.results.filter((r) => r.check === "cookieFlags").map((r) => normalize(r)!);
        expect(drafts).toHaveLength(1);
        expect(drafts[0]!.description).toMatch(/^Cookie "sessionid" is missing HttpOnly \(page scripts can read it\), Secure/);
        expect(JSON.stringify(drafts)).not.toContain("secret-value");
        expect(drafts[0]!.evidence.some((e) => /saved sign-in/.test(e.value))).toBe(true);
        // The rule keeps the cookie's name (a name is not a secret): "cookie:sessionid", not "cookie:[hidden]".
        expect(drafts[0]!.rule).toBe("cookie:sessionid");
    });
});

describe("CORS probes (security-7)", () => {
    it("a separate API host the pages called is probed with a made-up origin and with Origin: null; null trusted with credentials is found", async () => {
        const { guard, sent } = guardWith((url, init) =>
            url.startsWith("https://api.shop.test/") && init.headers?.Origin === "null" ? { headers: { "access-control-allow-origin": "null", "access-control-allow-credentials": "true" } } : {},
        );
        const d = emptyDiscovery("https://shop.test/");
        d.apiCalls.push("GET https://api.shop.test/v1/me", "GET /api/x");
        const out = await scan(guard, d, opts);
        const cors = sent.filter((s) => s.origin).map((s) => `${s.url} ${s.origin}`);
        expect(cors).toEqual([`https://shop.test/ ${PROBE_ORIGIN}`, "https://shop.test/ null", `https://api.shop.test/v1/me ${PROBE_ORIGIN}`, "https://api.shop.test/v1/me null", `https://shop.test/api/x ${PROBE_ORIGIN}`, "https://shop.test/api/x null"]);
        const found = out.results.filter((r) => r.check === "corsPolicy").map((r) => normalize(r)!);
        expect(found.map((f) => `${f.rule} ${f.location}`)).toEqual(["null-credentials https://api.shop.test/v1/me"]);
    });

    it("an address that echoes every origin with credentials is one finding, not two", async () => {
        const { guard } = guardWith((_url, init) => ({ headers: { "access-control-allow-origin": init.headers?.Origin ?? "", "access-control-allow-credentials": "true" } }));
        const out = await scan(guard, emptyDiscovery("https://shop.test/"), opts);
        expect(out.results.filter((r) => r.check === "corsPolicy").map((r) => normalize(r)!.rule)).toEqual(["echo-credentials"]);
    });
});

describe("open redirect in the passive assessment (security-8)", () => {
    it("a visited address with a next parameter is probed with both values, redirects not followed; a //host Location is found", async () => {
        const { guard, sent } = guardWith((url) => (url.includes("next=%2F%2Fc4t-probe.invalid") ? { status: 302, headers: { location: "//c4t-probe.invalid/" } } : {}));
        const d = emptyDiscovery("https://shop.test/");
        d.pages.push({ url: "https://shop.test/login?next=%2Fhome", status: 200, title: "Sign in" });
        const out = await scan(guard, d, opts);
        expect(sent.filter((s) => s.url.includes("c4t-probe.invalid"))).toEqual([
            { url: "https://shop.test/login?next=https%3A%2F%2Fc4t-probe.invalid%2F", redirect: "manual" },
            { url: "https://shop.test/login?next=%2F%2Fc4t-probe.invalid%2F", redirect: "manual" },
        ]);
        const found = out.results.filter((r) => r.check === "openRedirect").map((r) => normalize(r)!);
        expect(found.map((f) => f.rule)).toEqual(["redirect:next"]);
    });

    it("a retest sends no open-redirect probe (the finding's address has no query to probe again)", async () => {
        const { guard, sent } = guardWith();
        const d = emptyDiscovery("https://shop.test/");
        d.pages.push({ url: "https://shop.test/login?next=%2Fhome", status: 200, title: "Sign in" });
        await scan(guard, d, { ...opts, only: { urls: ["https://shop.test/login"], categories: ["configuration"] } });
        expect(sent.some((s) => s.url.includes("c4t-probe.invalid"))).toBe(false);
    });
});

describe("CORS reproduction steps (security-11)", () => {
    const repro = async (headers: Record<string, string>, origin = PROBE_ORIGIN) => {
        const c: SecurityCall = { status: 200, url: "https://shop.test/api/x", text: "", headers, sent: { origin } };
        const message = (await evaluateSecurity("corsPolicy", [c]))!;
        return normalize(fromCheckFailure("corsPolicy", message, c)[0]!)!;
    };
    const creds = { "access-control-allow-credentials": "true" };

    it("echo with credentials: a credentialed fetch the browser lets the other site read, as valid code", async () => {
        const d = await repro({ "access-control-allow-origin": PROBE_ORIGIN, ...creds });
        expect(d.rule).toBe("echo-credentials");
        expect(d.reproduction).toContain('fetch("https://shop.test/api/x", { credentials: "include" })');
        expect(d.reproduction).not.toContain("[hidden]");
    });

    it("echo without credentials: a plain fetch (a credentialed one would fail)", async () => {
        const d = await repro({ "access-control-allow-origin": PROBE_ORIGIN });
        expect(d.rule).toBe("echo");
        expect(d.reproduction).toContain('fetch("https://shop.test/api/x").then');
        expect(d.reproduction).not.toContain("credentials");
    });

    it("* with credentials: says the request fails and to read the headers, not that the other site can read it", async () => {
        const d = await repro({ "access-control-allow-origin": "*", ...creds });
        expect(d.rule).toBe("any-origin-credentials");
        expect(d.reproduction).toMatch(/fails with a CORS error/);
        expect(d.reproduction).not.toMatch(/lets the other site read it/);
    });

    it("null with credentials: the fetch runs in a sandboxed frame, which sends Origin: null", async () => {
        const d = await repro({ "access-control-allow-origin": "null", ...creds }, "null");
        expect(d.rule).toBe("null-credentials");
        expect(d.reproduction).toMatch(/sandbox: "allow-scripts", srcdoc: "<script>fetch\(\\"https:\/\/shop\.test\/api\/x\\", \{ credentials: \\"include\\" \}\)/);
    });
});

describe("secrets in addresses (security-12, owner decision 9)", () => {
    const secrets = async (d: ReturnType<typeof emptyDiscovery>) => (await scan(guardWith().guard, d, opts)).results.filter((r) => r.custom?.key === "password-in-address" || r.custom?.key === "credential-in-address").map((r) => normalize(r)!);

    it("a GET form with a password field and an app address with ?token= are two findings; the evidence names parameters, never values", async () => {
        const d = emptyDiscovery("https://shop.test/");
        d.getPasswordForms = ["https://shop.test/login"];
        d.forms.push({ page: "https://shop.test/login", method: "GET", action: "https://shop.test/login", fields: [{ name: "password", type: "password" }] });
        d.apiAnswers.push({ status: 200, headers: {}, text: "", url: "https://shop.test/api/feed?token=abc123secret&page=2" });
        d.pages.push({ url: "https://shop.test/account;jsessionid=SESS99VALUE?tab=1", status: 200, title: "Account" });
        const found = await secrets(d);
        expect(found.map((f) => `${f.severity} ${f.rule} ${f.location}`)).toEqual(["high password-in-address https://shop.test/login", "medium credential-in-address https://shop.test"]);
        const text = JSON.stringify(found);
        expect(text).toContain("token");
        expect(text).toContain("jsessionid");
        expect(text).not.toMatch(/abc123secret|SESS99VALUE/);
        // A retest does not re-read the pages, so a retest must not mark these fixed: their check id is their own, not "other".
        expect(found.every((f) => f.check === "secretsInAddress")).toBe(true);
    });

    it("a form without an explicit GET, a CSRF or paging token, an empty value and a one-time reset link are not findings", async () => {
        const d = emptyDiscovery("https://shop.test/");
        d.forms.push({ page: "https://shop.test/login", method: "GET", action: "", fields: [{ name: "password", type: "password" }] });
        d.pages.push(
            { url: "https://shop.test/list?page_token=xyz987&csrf_token=abcdef12", status: 200, title: "List" },
            { url: "https://shop.test/search?token=", status: 200, title: "Search" },
            { url: "https://shop.test/reset-password?token=onetime12345", status: 200, title: "Reset" },
        );
        expect(await secrets(d)).toEqual([]);
    });

    it("session, sid and auth count only with a value that looks like a secret: a store id, a term or a provider is not one (review 2, finding 7)", async () => {
        const d = emptyDiscovery("https://shop.test/");
        d.pages.push(
            { url: "https://shop.test/store?sid=3", status: 200, title: "Store" },
            { url: "https://shop.test/talks?session=2026-spring", status: 200, title: "Talks" },
            { url: "https://shop.test/login?auth=google", status: 200, title: "Sign in" },
        );
        expect(await secrets(d)).toEqual([]);
        d.pages.push({ url: "https://shop.test/orders?sid=9f2c4e7a1b3d5f60a8c2", status: 200, title: "Orders" });
        const found = await secrets(d);
        expect(found.map((f) => `${f.severity} ${f.rule}`)).toEqual(["medium credential-in-address"]);
        // Only the parameter with the secret-like value is named.
        expect(JSON.stringify(found)).toContain("named like credentials (sid)");
    });
});
