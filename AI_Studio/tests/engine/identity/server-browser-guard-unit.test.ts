/**
 * With BLOCK_PRIVATE_TARGETS on, every browser the platform opens itself goes through the address guard (engine/discovery/guard-proxy.ts),
 * so a redirect or a page's own request cannot reach a private address from the server. Three of them opened a plain context: the
 * visitor survey that finds which pages need a sign-in, the "Still signed in?" check of a saved session and the "Sign in once yourself"
 * window (whose own check sees only the first address of a page, not the redirects the browser follows). No browser is started
 * here: a stand-in records the options the context was asked for (the guard is the proxy it names).
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Browser, BrowserContextOptions } from "playwright";
import { SignInCapture } from "../../../src/engine/auth/capture.js";
import { checkStillSignedIn } from "../../../src/engine/auth/storage-state.js";
import type { EngineContext } from "../../../src/engine/context.js";
import { planSignedIn } from "../../../src/engine/identity/signed-in.js";
import type { AppModel } from "../../../src/engine/understanding/app-model.js";

let asked: Array<BrowserContextOptions | undefined> = [];
const browser = {
    newContext: async (o?: BrowserContextOptions) => (asked.push(o), Promise.reject(new Error("no browser in this test"))),
    newBrowserCDPSession: async () => Promise.reject(new Error("no browser in this test")),
    on: () => undefined,
    removeAllListeners: () => undefined,
    close: async () => undefined,
} as unknown as Browser;

const saved = process.env.BLOCK_PRIVATE_TARGETS;
beforeEach(() => {
    asked = [];
    process.env.BLOCK_PRIVATE_TARGETS = "true";
});
afterEach(() => {
    if (saved === undefined) delete process.env.BLOCK_PRIVATE_TARGETS;
    else process.env.BLOCK_PRIVATE_TARGETS = saved;
});

describe("browsers the platform opens itself, with private targets blocked", () => {
    it("the visitor survey goes through the address guard", async () => {
        const model = { origin: "https://shop.example", authentication: { loginPath: "/login", loggedIn: true, mechanisms: [] }, pages: [], apiEndpoints: [], forms: [] } as unknown as AppModel;
        await planSignedIn({} as EngineContext, browser, { model, defaultAccount: { kind: "project" } as never, roles: [], reach: [] }).catch(() => undefined);
        expect(asked).toHaveLength(1);
        expect(asked[0]?.proxy?.server).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    });

    it("the Still signed in check goes through the address guard", async () => {
        await checkStillSignedIn(browser, { cookies: [], origins: [] } as never, "https://shop.example/account").catch(() => undefined);
        expect(asked).toHaveLength(1);
        expect(asked[0]?.proxy?.server).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    });

    it("the Sign in once yourself window goes through the address guard", async () => {
        const capture = new SignInCapture({ startUrl: "https://shop.example/login", headed: false, guard: async () => undefined, launch: async () => browser });
        capture.start();
        for (let i = 0; i < 100 && capture.state().status === "starting"; i++) await new Promise((r) => setTimeout(r, 20));
        expect(capture.state().status).toBe("failed");
        expect(asked).toHaveLength(1);
        expect(asked[0]?.proxy?.server).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    });
});
