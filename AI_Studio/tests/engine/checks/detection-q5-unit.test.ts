/** Quality round 5, detection lane: checks that judged the wrong thing, proven without a browser. */
import { describe, expect, it } from "vitest";
import { HEALTH_HELPER_SOURCE } from "../../../src/engine/health/checks.js";
import { loadLatencyRuntime } from "../../../src/engine/performance/latency.js";

const latency = loadLatencyRuntime();

describe("API speed check", () => {
    it("measures nothing when the request before it was refused (401, 404): a refusal is answered fast whatever the endpoint costs", async () => {
        for (const refused of [401, 403, 404]) {
            let sent = 0;
            const attached: Array<{ name: string; body: string }> = [];
            // Would be far over budget if it were measured.
            await latency.latencyAssert(async () => (sent++, { status: refused }), "p95:1", (name, body) => void attached.push({ name, body }), refused);
            expect(sent).toBe(0);
            expect(attached.map((a) => a.name)).toEqual(["notes"]);
            expect(JSON.parse(attached[0]!.body)[0]).toContain(`HTTP ${refused}`);
        }
    });

    it("still measures after a success, and still stops on 429 and 5xx", async () => {
        let sent = 0;
        await latency.latencyAssert(async () => (sent++, { status: 200 }), "p95:5000 runs:5", undefined, 200);
        expect(sent).toBe(6);
        await expect(latency.latencyAssert(async () => ({ status: 500 }), "", undefined, 500)).rejects.toThrow("HTTP 500");
        // A 429 is noted and passes (owner decision r8-2), but measuring still stops at it.
        let limited = 0;
        await latency.latencyAssert(async () => (limited++, { status: 429 }), "", undefined, 429);
        expect(limited).toBe(1);
    });
});

describe("page health: the page's own site", () => {
    const healthSite = new Function(`${HEALTH_HELPER_SOURCE}\nreturn healthSite;`)() as (u: string) => string;

    it("apps on a shared host are different sites, so another app's links and requests are not this app's", () => {
        for (const host of ["vercel.app", "herokuapp.com", "github.io", "netlify.app", "onrender.com", "web.app"]) {
            expect(healthSite(`https://mine.${host}/x`)).not.toBe(healthSite(`https://theirs.${host}/x`));
            // Its own api. and www. addresses are still the same site.
            expect(healthSite(`https://api.mine.${host}/v1`)).toBe(healthSite(`https://mine.${host}/`));
        }
        expect(healthSite("https://www.mine.vercel.app/")).toBe(healthSite("https://mine.vercel.app/"));
    });

    it("ordinary domains keep their last two labels (three under co.uk)", () => {
        expect(healthSite("https://api.shop.test/")).toBe("shop.test");
        expect(healthSite("https://www.shop.co.uk/")).toBe("shop.co.uk");
    });
});
