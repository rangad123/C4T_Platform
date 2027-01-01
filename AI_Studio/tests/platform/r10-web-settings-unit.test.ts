/**
 * Round 10 (web-settings), server side of two settings screens, on a real platform through inject (nothing outside this computer):
 * - Test accounts (environments/identity-routes.ts): a saved "Signed in by hand" session goes with the account it was saved for. Removing
 *   the account, or giving its name another user name, forgets it, so runs never start signed in as the old person.
 * - A shared integration (issues/shared-integrations-routes.ts): a Change that empties an optional field clears it.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "../../src/config.js";
import { bootstrap, type Platform } from "../../src/platform/bootstrap.js";
import { buildServer } from "../../src/platform/server.js";

const KEY = "r10-web-settings-key-3c9e1a";
let platform: Platform;
let app: Awaited<ReturnType<typeof buildServer>>;
let dir = "";

const call = async (method: string, url: string, payload?: unknown) => {
    const r = await app.inject({ method: method as "GET", url, headers: { "x-api-key": KEY, "x-requested-with": "ai-studio" }, ...(payload !== undefined ? { payload: payload as object } : {}) });
    return { status: r.statusCode, body: r.body && /^[[{]/.test(r.body) ? JSON.parse(r.body) : r.body } as { status: number; body: any };
};

beforeAll(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "aitp-r10-settings-"));
    for (const k of ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GOOGLE_GENERATIVE_AI_API_KEY", "LLM_API_KEY"]) process.env[k] = "";
    platform = bootstrap(loadConfig({ DATA_DIR: dir, SECRET_KEY: "r10-web-settings-secret-0123456789", SCHEDULER_ENABLED: "false", WORKER_EMBEDDED: "false", API_KEY: KEY }));
    app = await buildServer(platform);
    await app.ready();
}, 60_000);

afterAll(async () => {
    await app?.close();
    platform?.db.close();
    fs.rmSync(dir, { recursive: true, force: true });
});

describe("test accounts and their saved sign-ins", () => {
    it("forgets the saved sign-in of an account removed, or whose name now holds another user name", async () => {
        const made = await call("POST", "/api/projects", { name: "Shop" });
        expect(made.status).toBeLessThan(300);
        const id = made.body.id as string;
        const first = await call("PUT", `/api/projects/${id}/roles`, {
            roles: [
                { name: "admin", username: "ann@example.com", password: "pw-admin-1" },
                { name: "user", username: "uma@example.com", password: "pw-user-1" },
                { name: "editor", username: "eve@example.com", password: "pw-editor-1" },
            ],
        });
        expect(first.status).toBe(200);
        // A saved session for each account and for the project's own sign-in (its contents do not matter here).
        for (const account of ["main", "admin", "user", "editor"])
            platform.db.run("INSERT INTO saved_sessions (project_id, account, state_enc, app_url, check_url, saved_at, how) VALUES (?,?,?,?,?,?,?)", id, account, "x", "https://shop.example.com", "https://shop.example.com/", new Date().toISOString(), "browser");

        // admin removed, user unchanged, editor now someone else.
        const next = await call("PUT", `/api/projects/${id}/roles`, { roles: [{ name: "user", username: "uma@example.com" }, { name: "editor", username: "ed@example.com" }] });
        expect(next.status).toBe(200);
        const left = platform.db.all<{ account: string }>("SELECT account FROM saved_sessions WHERE project_id = ? ORDER BY account", id).map((r) => r.account);
        expect(left).toEqual(["main", "user"]);
    });

    it("forgets the main account's saved sign-in when its user name changes, on either page that saves it", async () => {
        const id = platform.repo.createProject({ name: "Main account", platforms: ["web"], testingModes: ["agent"] }).id as string;
        platform.repo.createApplication(id, "https://shop.example.com", {});
        /** Whether the session saved for the main account is still there after this save. */
        const kept = async (page: "sign-in" | "agent-inputs", body: unknown) => {
            platform.db.run("DELETE FROM saved_sessions WHERE project_id = ?", id);
            platform.db.run("INSERT INTO saved_sessions (project_id, account, state_enc, app_url, check_url, saved_at, how) VALUES (?,?,?,?,?,?,?)", id, "main", "x", "https://shop.example.com", "https://shop.example.com/", new Date().toISOString(), "browser");
            expect((await call("PUT", `/api/projects/${id}/${page}`, body)).status).toBe(200);
            return platform.db.all("SELECT account FROM saved_sessions WHERE project_id = ?", id).length === 1;
        };
        expect(await kept("sign-in", { username: "ann@example.com", password: "pw-main-1" })).toBe(true); // the first user name: the session may be theirs
        expect(await kept("sign-in", { username: " ann@example.com ", password: "pw-main-2" })).toBe(true);
        expect(await kept("sign-in", { username: "bea@example.com" })).toBe(false);
        expect(await kept("agent-inputs", { password: "pw-main-3" })).toBe(true);
        expect(await kept("agent-inputs", { username: "cat@example.com" })).toBe(false);
        expect(await kept("sign-in", { clear: ["all"] })).toBe(false);
    });
});

describe("changing a shared integration", () => {
    it("clears an optional field sent empty: a GitHub Enterprise address taken out goes back to github.com", async () => {
        const made = await call("POST", "/api/shared-integrations", { kind: "github", owner: "acme", repo: "shop", token: "gh-token-one", apiUrl: "https://ghe.example.com/api/v3", verify: false, organizationId: null });
        expect(made.status).toBe(201);
        expect(made.body.config.apiUrl).toBe("https://ghe.example.com/api/v3");
        const sid = made.body.id as string;

        // A new address needs the token again, as before.
        expect((await call("PATCH", `/api/shared-integrations/${sid}`, { apiUrl: "" })).status).toBe(400);

        const changed = await call("PATCH", `/api/shared-integrations/${sid}`, { apiUrl: "", token: "gh-token-two" });
        expect(changed.status).toBe(200);
        expect(changed.body.config).toEqual({ owner: "acme", repo: "shop" });
    });
});
