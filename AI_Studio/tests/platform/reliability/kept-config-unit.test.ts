/**
 * A new application row (a CI run that brings its own sign-in, an import) keeps what the project was set up with: the phone app, the API
 * address and "How much to explore". Before, a CI run with credentials dropped the phone app, so the nightly schedule and every deploy run
 * left the phone tests out as "not runnable here".
 *
 *   node scripts/with-lock.mjs q5 -- npx vitest run -c vitest.fast.config.ts tests/platform/reliability/kept-config-unit.test.ts
 */
import { describe, expect, it } from "vitest";
import { LEVELS } from "../../../src/engine/levels.js";
import { keptApplicationConfig } from "../../../src/platform/projects/kept-config.js";

const latest = { apiBaseUrl: "https://api.shop.test", mobile: { appPackage: "com.shop.app" }, level: LEVELS[LEVELS.length - 1], maxPages: 7, openApiUrl: "https://old.test/openapi.json" };

describe("keptApplicationConfig", () => {
    it("keeps the phone app, the API address and the level of the latest application", () => {
        const kept = keptApplicationConfig(latest) as Record<string, any>;
        expect(kept.mobile).toEqual({ appPackage: "com.shop.app" });
        expect(kept.apiBaseUrl).toBe("https://api.shop.test");
        expect(kept.level).toBe(latest.level);
    });
    it("takes a new API address or phone app over the old one", () => {
        const kept = keptApplicationConfig(latest, { apiBaseUrl: "https://api2.shop.test", mobile: { appPackage: "com.shop.two" } }) as Record<string, any>;
        expect(kept.apiBaseUrl).toBe("https://api2.shop.test");
        expect(kept.mobile).toEqual({ appPackage: "com.shop.two" });
    });
    it("a project with no earlier application has none of them", () => {
        const kept = keptApplicationConfig(undefined) as Record<string, any>;
        expect(kept.mobile).toBeUndefined();
        expect(kept.apiBaseUrl).toBeUndefined();
        expect(kept.level).toBeUndefined();
    });
});
