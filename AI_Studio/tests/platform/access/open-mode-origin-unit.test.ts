/**
 * An open platform (no API_KEY, nobody signed up) is for the person at this computer. A web page opened in the same browser must not
 * be able to read or change it, so another site's Origin gets no CORS grant and no answer; the page itself, scripts without an Origin
 * and a platform with a key keep working.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "../../../src/config.js";
import { bootstrap, type Platform } from "../../../src/platform/bootstrap.js";
import { buildServer } from "../../../src/platform/server.js";

type App = Awaited<ReturnType<typeof buildServer>>;
const dirs: string[] = [];
const boot = async (env: Record<string, string>): Promise<{ app: App; platform: Platform }> => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aitp-open-origin-"));
    dirs.push(dir);
    for (const k of ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GOOGLE_GENERATIVE_AI_API_KEY", "LLM_API_KEY"]) process.env[k] = "";
    const platform = bootstrap(loadConfig({ DATA_DIR: dir, SECRET_KEY: "open-origin-secret-key-0123456789", SCHEDULER_ENABLED: "false", WORKER_EMBEDDED: "false", ...env }));
    const app = await buildServer(platform);
    await app.ready();
    return { app, platform };
};

let open: { app: App; platform: Platform };
let keyed: { app: App; platform: Platform };
beforeAll(async () => {
    open = await boot({});
    keyed = await boot({ API_KEY: "open-origin-key-5d1c8e" });
});
afterAll(async () => {
    for (const x of [open, keyed]) {
        await x?.app.close();
        x?.platform.db.close();
    }
    for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
});

const EVIL = { origin: "https://evil.example", host: "localhost:4000" };

describe("an open platform and another site's Origin", () => {
    it("gives no CORS grant to another site", async () => {
        const pre = await open.app.inject({ method: "OPTIONS", url: "/api/projects", headers: { ...EVIL, "access-control-request-method": "GET" } });
        expect(pre.headers["access-control-allow-origin"]).toBeUndefined();
        const read = await open.app.inject({ method: "GET", url: "/api/projects", headers: EVIL });
        expect(read.headers["access-control-allow-origin"]).toBeUndefined();
    });

    it("refuses a read and a change that come from another site", async () => {
        expect((await open.app.inject({ method: "GET", url: "/api/projects", headers: EVIL })).statusCode).toBe(403);
        const make = await open.app.inject({ method: "POST", url: "/api/projects", headers: EVIL, payload: { name: "From elsewhere" } });
        expect(make.statusCode).toBe(403);
        expect((await open.app.inject({ method: "GET", url: "/api/projects", headers: { "x-api-key": "" } })).statusCode).toBe(200);
    });

    it("still answers the platform's own page, and a script that sends no Origin", async () => {
        expect((await open.app.inject({ method: "GET", url: "/api/projects", headers: { origin: "http://localhost:4000", host: "localhost:4000" } })).statusCode).toBe(200);
        expect((await open.app.inject({ method: "GET", url: "/api/projects" })).statusCode).toBe(200);
    });

    it("refuses a page on another name that was pointed at this computer (DNS rebinding), and keeps localhost, an IP address and [::1]", async () => {
        // The rebound page is the same site to the browser: a read carries no Origin, a change carries its own matching Origin.
        const rebound = { host: "rebind.attacker.example:4000" };
        expect((await open.app.inject({ method: "GET", url: "/api/projects", headers: rebound })).statusCode).toBe(403);
        const make = await open.app.inject({ method: "POST", url: "/api/projects", headers: { ...rebound, origin: "http://rebind.attacker.example:4000" }, payload: { name: "Rebound" } });
        expect(make.statusCode).toBe(403);
        for (const host of ["localhost:4000", "127.0.0.1:4000", "[::1]:4000", "192.168.1.20:4000", "app.localhost:4000"]) {
            expect((await open.app.inject({ method: "GET", url: "/api/projects", headers: { host } })).statusCode, host).toBe(200);
        }
        // a platform with an access key answers on any name, as the key is the credential
        expect((await keyed.app.inject({ method: "GET", url: "/api/projects", headers: { ...rebound, "x-api-key": "open-origin-key-5d1c8e" } })).statusCode).toBe(200);
    });

    it("leaves a platform with an access key as it was", async () => {
        const res = await keyed.app.inject({ method: "GET", url: "/api/projects", headers: { ...EVIL, "x-api-key": "open-origin-key-5d1c8e" } });
        expect(res.statusCode).toBe(200);
    });
});
