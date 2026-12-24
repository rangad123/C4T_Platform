/**
 * Single sign-on callback: a link made by someone else (their own state, their own provider code) must not sign this browser into their
 * account, so the callback needs the cookie the start of the sign-in left in the same browser.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "../../../src/config.js";
import { accessControlOf } from "../../../src/platform/auth/access.js";
import { bootstrap, type Platform } from "../../../src/platform/bootstrap.js";
import { buildServer } from "../../../src/platform/server.js";

type App = Awaited<ReturnType<typeof buildServer>>;
let app: App;
let platform: Platform;
let dir = "";
beforeAll(async () => {
    for (const k of ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GOOGLE_GENERATIVE_AI_API_KEY", "LLM_API_KEY"]) process.env[k] = "";
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "aitp-sso-state-"));
    platform = bootstrap(loadConfig({ DATA_DIR: dir, SECRET_KEY: "sso-state-secret-key-0123456789", API_KEY: "sso-state-key-77aa", SCHEDULER_ENABLED: "false", WORKER_EMBEDDED: "false" }));
    app = await buildServer(platform);
    await app.ready();
});
afterAll(async () => {
    await app?.close();
    platform?.db.close();
    fs.rmSync(dir, { recursive: true, force: true });
});

const pend = (state: string) => accessControlOf(app).users.addPending({ state, nonce: "n", verifier: "v", redirectUri: "http://localhost/api/auth/sso/callback" });
const callback = async (state: string, cookie?: string) => {
    const res = await app.inject({ method: "GET", url: `/api/auth/sso/callback?code=c&state=${state}`, headers: cookie ? { cookie } : {} });
    return decodeURIComponent(String(res.headers.location));
};

describe("the single sign-on callback", () => {
    it("is refused in a browser that did not start the sign-in", async () => {
        pend("state-from-someone-else");
        expect(await callback("state-from-someone-else")).toMatch(/was not started here/);
        pend("state-with-another-cookie");
        expect(await callback("state-with-another-cookie", "aitp_sso=another-state")).toMatch(/was not started here/);
    });

    it("goes on in the browser that started it (and a refused try does not use up the sign-in)", async () => {
        pend("state-of-this-browser");
        expect(await callback("state-of-this-browser")).toMatch(/was not started here/);
        // Past the browser check, this platform has no provider set up, which is the next thing the callback says.
        expect(await callback("state-of-this-browser", "aitp_sso=state-of-this-browser")).toMatch(/not set up/);
    });
});
