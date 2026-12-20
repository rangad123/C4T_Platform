/**
 * Open redirect (read-only): which crawled addresses are probed, the spec made from them, and how an answer is judged. The run against
 * real servers (examples/checks-app) is in security-checks.test.ts.
 */
import { describe, expect, it } from "vitest";
import { evaluateSecurity, MAX_REDIRECT_PROBES, SECURITY_FAILURE_PREFIX, type SecurityCall } from "../../../src/engine/security/checks.js";
import { generateSecuritySpecs, parseSecurityReason, redirectProbes } from "../../../src/engine/security/specs.js";
import { fromCheckFailure, normalize } from "../../../src/security/findings/normalize.js";
import { modelFor } from "../../fixtures/checks-app.js";

const call = (over: Partial<SecurityCall> = {}): SecurityCall => ({ status: 200, headers: {}, text: "", url: "http://shop.example/", sent: {}, setCookies: [], ...over });
const message = (calls: SecurityCall[]) => evaluateSecurity("openRedirect", calls);

describe("open redirect probes", () => {
    const PROBE = "https%3A%2F%2Fc4t-probe.invalid%2F";
    // The //host form gets past a "starts with /" guard (security-8).
    const PROBE2 = "%2F%2Fc4t-probe.invalid%2F";
    const links = (...hrefs: string[]) => hrefs.map((href) => ({ text: "x", href }));

    it("probes each redirect-like parameter once per path with both values, on the app's own origin only, keeping the other parameters", () => {
        const m = modelFor("https://shop.example", [
            { path: "/", type: "home", links: links("/login?next=/account&lang=en", "https://shop.example/login?next=/cart", "https://other.example/login?next=/", "/search?q=shoes", "/sso?returnTo=/a&url=/b") },
            { path: "/logout?redirect=/", type: "other" },
        ]);
        expect(redirectProbes(m)).toEqual([
            `/login?next=${PROBE}&lang=en`,
            `/login?next=${PROBE2}&lang=en`,
            `/sso?returnTo=${PROBE}&url=%2Fb`,
            `/sso?returnTo=${PROBE2}&url=%2Fb`,
            `/sso?returnTo=%2Fa&url=${PROBE}`,
            `/sso?returnTo=%2Fa&url=${PROBE2}`,
            `/logout?redirect=${PROBE}`,
            `/logout?redirect=${PROBE2}`,
        ]);
        const many = modelFor("https://shop.example", [{ path: "/", type: "home", links: links(...Array.from({ length: 20 }, (_, i) => `/p${i}?next=/`)) }]);
        expect(redirectProbes(many)).toHaveLength(MAX_REDIRECT_PROBES);
    });

    it("adds one GET-only spec when the crawl found such an address, and none otherwise", () => {
        const plain = generateSecuritySpecs(modelFor("https://shop.example", [{ path: "/", type: "home" }]));
        expect(plain.some((d) => /open redirect/.test(d.title))).toBe(false);
        const d = generateSecuritySpecs(modelFor("https://shop.example", [{ path: "/", type: "home", links: links("/login?next=/account") }])).find((x) => /open redirect/.test(x.title))!;
        expect(d.steps).toEqual([
            { action: "request", method: "GET", path: `/login?next=${PROBE}`, auth: "none", description: `Request /login?next=${PROBE} (read-only)`, headers: undefined },
            { action: "request", method: "GET", path: `/login?next=${PROBE2}`, auth: "none", description: `Request /login?next=${PROBE2} (read-only)`, headers: undefined },
            { action: "assertResponse", check: "openRedirect", expected: undefined, description: "No redirect to the outside address" },
        ]);
    });
});

describe("open redirect judgement", () => {
    it("openRedirect: a 3xx to the probe host is medium, naming the parameter; a redirect to the site's own page is fine", async () => {
        const probed = "http://shop.example/login?next=https%3A%2F%2Fc4t-probe.invalid%2F";
        const hit = await message([call({ url: probed, status: 302, headers: { location: "https://c4t-probe.invalid/" } })]);
        expect(hit).toBe(`${SECURITY_FAILURE_PREFIX} 1 open redirect to an outside site\n- [medium] /login sends visitors to any outside address given in its "next" parameter (it redirected to https://c4t-probe.invalid/), so a link that looks like this site can lead to a fake one. Only redirect to this site's own pages, or check the address against an allow-list.`);
        expect(parseSecurityReason(hit!)).toEqual({ check: "openRedirect", severity: "medium" });
        // as an assessment finding: a configuration problem of that address, with the Location seen
        const [raw] = fromCheckFailure("openRedirect", hit!, call({ url: probed, status: 302, headers: { location: "https://c4t-probe.invalid/" } }));
        expect(normalize(raw!)).toMatchObject({ category: "configuration", severity: "medium", title: 'Open redirect through the "next" parameter', location: "http://shop.example/login" });
        expect(normalize(raw!)!.evidence).toContainEqual(expect.objectContaining({ label: "Location", value: "https://c4t-probe.invalid/" }));
        // a protocol-relative Location reaches the outside host too
        expect(await message([call({ url: probed, status: 301, headers: { location: "//c4t-probe.invalid/x" } })])).toContain("[medium] /login");
        expect(await message([call({ url: probed, status: 302, headers: { location: "/" } })])).toBeUndefined();
        expect(await message([call({ url: probed, status: 200, headers: { location: "https://c4t-probe.invalid/" } })])).toBeUndefined();
    });
});
