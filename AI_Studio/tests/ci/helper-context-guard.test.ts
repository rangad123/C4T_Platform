/**
 * The address guard reaches the browser contexts that helpers open themselves (FIX5, REV-PF finding 1 note): an access check's other
 * account, a speed check's cold loads, the responsive sizes and the vision shrink page. With private addresses refused, such a context
 * never reaches a private address, in the engine (discovery/guard-proxy.ts guardedContext, BLOCK_PRIVATE_TARGETS) and in a generated
 * script (spec/run-address.ts guardedContext, the proxy of the run's config), as the run's own sessions do.
 *
 * Real Chromium against a local server that counts its requests: the server stands in for a private address (it is on localhost).
 * node scripts/with-lock.mjs browser -- npx vitest run tests/ci/helper-context-guard.test.ts
 */
import { createHmac } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { chromium, type Browser } from "playwright";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { GuardProxy, guardedContext } from "../../src/engine/discovery/guard-proxy.js";
import { ACCESS_HELPER_SOURCE } from "../../src/engine/identity/access.js";
import { loadPerfRuntime, PERF_HELPER_SOURCE } from "../../src/engine/performance/checks.js";
import { scriptGuardedContext } from "../helpers/identity-fake-browser.js";

const hits: string[] = [];
const app = http.createServer((req, res) => {
    hits.push(req.url ?? "/");
    res.writeHead(200, { "content-type": "text/html" });
    res.end("<!doctype html><title>t</title><h1>Top secret plans</h1>");
});
let base = "";
let browser: Browser;

beforeAll(async () => {
    await new Promise<void>((r) => app.listen(0, "127.0.0.1", r));
    base = `http://localhost:${(app.address() as AddressInfo).port}`;
    browser = await chromium.launch();
}, 60_000);

afterAll(async () => {
    await browser?.close();
    await new Promise((r) => app.close(r));
});

afterEach(() => {
    delete process.env.BLOCK_PRIVATE_TARGETS;
    hits.length = 0;
});

/** A page of the app opened outside any guard, as the test's own page would be before a helper runs. */
async function openedPage(path: string) {
    const page = await browser.newPage();
    await page.goto(`${base}${path}`);
    hits.length = 0;
    return page;
}

describe("in the engine (BLOCK_PRIVATE_TARGETS)", () => {
    it("a helper's context cannot open a private address while they are refused, and can when they are not", async () => {
        process.env.BLOCK_PRIVATE_TARGETS = "true";
        const guarded = await guardedContext(browser);
        const refused = await (await guarded.newPage()).goto(`${base}/a`);
        expect(refused?.status()).toBe(403);
        await guarded.close();
        expect(hits).toEqual([]);

        delete process.env.BLOCK_PRIVATE_TARGETS;
        const open = await guardedContext(browser);
        expect((await (await open.newPage()).goto(`${base}/b`))?.status()).toBe(200);
        await open.close();
        expect(hits).toEqual(["/b"]);
    }, 60_000);

    it("the speed check's cold loads (live interpreter) do not reach a private address", async () => {
        const page = await openedPage("/speed");
        process.env.BLOCK_PRIVATE_TARGETS = "true";
        await loadPerfRuntime()
            .pageSpeedAssert(page, undefined)
            .catch(() => undefined);
        await page.close();
        expect(hits).toEqual([]);
    }, 60_000);
});

describe("in a generated script (the runner's address guard, which net/test-proxy.ts gives the run's config)", () => {
    let guard: GuardProxy;
    beforeAll(async () => void (guard = await GuardProxy.start()));
    afterAll(async () => await guard?.close());
    const runnerGuard = () => scriptGuardedContext({ server: guard.address, bypass: "<-loopback>" });

    it("the access check's fresh context goes through the guard: the private page is never requested", async () => {
        const { accessAssert } = new Function("totpCode", "createHmac", "IGNORE_HTTPS_ERRORS", "guardedContext", `${ACCESS_HELPER_SOURCE}\nreturn { accessAssert };`)(() => "000000", createHmac, false, runnerGuard()) as { accessAssert: (page: unknown, base: string, spec: string) => Promise<void> };
        const page = await openedPage("/");
        await accessAssert(page, base, JSON.stringify({ as: "anonymous", path: "/admin", marker: "Top secret", by: "admin", sev: "high" }));
        await page.close();
        expect(hits).toEqual([]);
    }, 60_000);

    it("the speed check's cold loads go through the guard too", async () => {
        const { pageSpeedAssert } = new Function("guardedContext", `${PERF_HELPER_SOURCE}\nreturn { pageSpeedAssert };`)(runnerGuard()) as { pageSpeedAssert: (page: unknown, spec?: string) => Promise<void> };
        const page = await openedPage("/speed");
        await pageSpeedAssert(page).catch(() => undefined);
        await page.close();
        expect(hits).toEqual([]);
    }, 60_000);
});
