/**
 * "Signed in by hand" under a test account: runs use it. Before a run the account's saved sign-in is checked like the project's (one that
 * no longer works stops the run); a usable one goes with the run to its own address only, is written to the run folder as
 * TEST_<NAME>_STORAGE_STATE, and the checks that sign in as the account start from it instead of typing the password. A typed password
 * goes only to the application's own address.
 */
import { createHmac } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Browser } from "playwright";
import { afterAll, describe, expect, it } from "vitest";
import { prepareRunExtras } from "../../../src/engine/auth/run-session.js";
import type { EngineContext } from "../../../src/engine/context.js";
import type { ExecutionBatch, ExecutionEnv, ScriptExecutor } from "../../../src/engine/frameworks/types.js";
import { playwrightGenerator } from "../../../src/engine/generators/playwright.js";
import { ACCESS_HELPER_SOURCE } from "../../../src/engine/identity/access.js";
import { roleAccount, signedInPageSteps, signInFailure, type LoginForm } from "../../../src/engine/identity/signed-in.js";
import { generateSignedInPerformanceSpecs } from "../../../src/engine/performance/specs.js";
import { TestSpecSchema } from "../../../src/engine/spec/schema.js";
import { Db } from "../../../src/platform/db/db.js";
import { prepareJobSignIn, signInAgainMessage, signsInByItself } from "../../../src/platform/environments/hard-signin-service.js";
import { IdentityStore } from "../../../src/platform/environments/identity-store.js";
import { SessionStore } from "../../../src/platform/environments/session-store.js";
import { Repo } from "../../../src/platform/repo.js";
import { SecretBox } from "../../../src/platform/secrets/secrets.js";
import { accessHelper, fakeBrowser } from "../../helpers/identity-fake-browser.js";
import { recordValues } from "../../../src/engine/identity/access.js";

const ORIGIN = "http://localhost:6833";
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "aitp-account-session-"));
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));
const STATE = { cookies: [{ name: "sid", value: "admin-session-cookie-1234", domain: "localhost", path: "/", expires: -1, httpOnly: true, secure: false, sameSite: "Lax" as const }], origins: [] };

describe("before a run: a test account's saved sign-in", () => {
    const db = new Db(path.join(tmp, "job.sqlite"));
    const secrets = new SecretBox(tmp, "x".repeat(32));
    const repo = new Repo(db, secrets);
    repo.ensureDefaultUser();
    const config = { dataDir: tmp, SECRET_KEY: "x".repeat(32) };
    afterAll(() => db.close());
    const project = (name: string) => {
        const projectId = String(repo.createProject({ name }).id);
        new IdentityStore(db, secrets).set(projectId, [
            { name: "admin", username: "admin@shop.test", password: "admin-password-1" },
            { name: "viewer", username: "viewer@shop.test", password: "viewer-password-1" },
        ]);
        new SessionStore(db, secrets).saveSession(projectId, "admin", { state: STATE, appUrl: ORIGIN, checkUrl: `${ORIGIN}/admin`, how: "browser" });
        return projectId;
    };
    /** A browser whose check page answers `status`; 0: the page cannot be opened at all. */
    const browserAnswering = (status: number) => async () =>
        ({
            newContext: async () => ({
                newPage: async () => ({ goto: async () => (status ? { status: () => status } : Promise.reject(new Error("no page here"))), waitForLoadState: async () => undefined }),
                close: async () => undefined,
            }),
            close: async () => undefined,
        }) as unknown as Browser;
    const ctxOf = () => {
        const events: Array<{ kind: string; message: string }> = [];
        return { events, ctx: { emit: (e: { kind: string; message: string }) => events.push(e) } as unknown as EngineContext };
    };

    it("is checked first, and one that no longer works stops the run before anything runs", async () => {
        const projectId = project("Expired admin");
        const { ctx } = ctxOf();
        const out = await prepareJobSignIn(ctx, db, config, projectId, ORIGIN, { launch: browserAnswering(401) });
        expect(out.stop).toBe(signInAgainMessage("admin", "The page answered HTTP 401."));
        expect(new SessionStore(db, secrets).publicSession(projectId, "admin")!.state).toBe("expired");
    });

    it("goes with the run to the checks that sign in as that account, only on the account's own address", async () => {
        const projectId = project("Admin by hand");
        const { ctx, events } = ctxOf();
        const seen: ExecutionEnv[] = [];
        ctx.executor = { name: "fake", execute: async (_a, _b, env) => (seen.push(env), []) } as ScriptExecutor;
        const out = await prepareJobSignIn(ctx, db, config, projectId, ORIGIN, { launch: browserAnswering(0) });
        expect(out.stop).toBeUndefined();
        expect(Object.keys(out.accountSessions ?? {})).toEqual(["admin"]);
        expect(JSON.parse(out.accountSessions!.admin!)).toMatchObject({ cookies: [{ name: "sid" }], checkUrl: `${ORIGIN}/admin` });
        expect(events.map((e) => e.kind)).toContain("sign_in_unchecked");
        const roles = [
            { name: "admin", username: "admin@shop.test", password: "admin-password-1" },
            { name: "viewer", username: "viewer@shop.test", password: "viewer-password-1" },
        ];
        const batch = { scratchDir: tmp, scripts: [{ path: "a.spec.ts", content: "x" }] } as unknown as ExecutionBatch;
        await ctx.executor!.execute("playwright", batch, { run: { baseUrl: ORIGIN, headless: true, roles } } as ExecutionEnv, { workers: 1 });
        await ctx.executor!.execute("playwright", batch, { run: { baseUrl: "https://other.example", headless: true, roles } } as ExecutionEnv, { workers: 1 });
        expect(seen[0]!.run.roles!.map((r) => [r.name, Boolean(r.storageState)])).toEqual([["admin", true], ["viewer", false]]);
        expect(seen[1]!.run.roles!.every((r) => !r.storageState)).toBe(true);
    });

    it("is never used by an environment run", async () => {
        const projectId = project("Env run");
        const { ctx } = ctxOf();
        const out = await prepareJobSignIn(ctx, db, config, projectId, ORIGIN, { launch: browserAnswering(401), mailOnly: true });
        expect(out).toEqual({});
    });
});

describe("the run folder", () => {
    it("holds an account's saved sign-in for the run only, named by TEST_<NAME>_STORAGE_STATE, and only for the run's own address", async () => {
        const dir = fs.mkdtempSync(path.join(tmp, "run-"));
        const own = JSON.stringify({ ...STATE, checkUrl: `${ORIGIN}/admin` });
        const elsewhere = JSON.stringify({ ...STATE, checkUrl: "https://other.example/admin" });
        const extras = await prepareRunExtras(dir, [{ content: "x" }], undefined, undefined, { baseUrl: ORIGIN, roles: [{ name: "shop-admin", storageState: own }, { name: "viewer", storageState: elsewhere }, { name: "plain" }] });
        expect(Object.keys(extras.env)).toEqual(["TEST_SHOP_ADMIN_STORAGE_STATE"]);
        const file = extras.env.TEST_SHOP_ADMIN_STORAGE_STATE!;
        expect(JSON.parse(fs.readFileSync(file, "utf8"))).toEqual({ cookies: STATE.cookies, origins: [] });
        // readable by the run's own user only (Windows has no such mode bits)
        if (process.platform !== "win32") expect(fs.statSync(file).mode & 0o777).toBe(0o600);
        expect(extras.secrets).toContain("admin-session-cookie-1234");
        await extras.end();
        expect(fs.existsSync(file)).toBe(false);
    });
});

describe("the checks in a script", () => {
    const note = (id: number, title: string) => ({ id, title, body: `Body of ${title}` });
    const OWNER = JSON.stringify(note(1, "Owner tax plan 2026"));
    const cfg = { api: true, as: "boss", of: "owner", path: "/api/notes/1", pattern: "/api/notes/{}", sev: "high", page: "/notes/1", evidence: recordValues(note(1, "Owner tax plan 2026")).map((v) => ({ key: v.key, length: v.length, mask: v.mask })) };

    it("start as an account signed in by hand from its saved sign-in, typing no password", async () => {
        process.env.TEST_OWNER_USERNAME = "owner@app.test";
        process.env.TEST_OWNER_PASSWORD = "pw-owner";
        // "boss" signs in only by hand (single sign-on): no user name or password for the script to type.
        process.env.TEST_BOSS_STORAGE_STATE = path.join(tmp, "boss.json");
        const f = fakeBrowser({ answer: (c) => (c.who === "owner" ? { status: 200, body: OWNER } : { status: 403, body: "" }), savedAs: (file) => (file.endsWith("boss.json") ? "boss" : "anonymous") });
        const r = await accessHelper.accessAssert(f.page, "http://app.test", JSON.stringify(cfg)).then(() => "passed", (e: Error) => e.message);
        expect(r).toBe("passed");
        expect(f.calls.map((c) => c.who)).toEqual(["owner", "boss"]);
        expect(f.options.map((o) => o.storageState)).toEqual([undefined, path.join(tmp, "boss.json")]);
    });

    it("type a password only on the application's own address", async () => {
        process.env.TEST_ROAMER_USERNAME = "roamer@app.test";
        process.env.TEST_ROAMER_PASSWORD = "pw-roamer-secret";
        const { accessSignIn } = new Function("totpCode", "createHmac", "IGNORE_HTTPS_ERRORS", "riskyFs", "guardedContext", `${ACCESS_HELPER_SOURCE}\nreturn { accessSignIn };`)(() => "000000", createHmac, false, fs, async () => undefined) as { accessSignIn: (p: unknown, base: string, role: string) => Promise<void> };
        const typed: string[] = [];
        const loc = (): Record<string, unknown> => {
            const self: Record<string, unknown> = { count: async () => 1, first: () => self, or: () => self, locator: () => self, getByRole: () => self, isVisible: async () => false, fill: async (v: string) => void typed.push(v), click: async () => undefined, press: async () => undefined };
            return self;
        };
        // The app's sign-in link leads to another site's form.
        const page = { goto: async () => null, waitForLoadState: async () => undefined, waitForTimeout: async () => undefined, locator: loc, getByRole: loc, url: () => "https://login.elsewhere.test/form" };
        await expect(accessSignIn(page, "https://app.test", "roamer")).rejects.toThrow(/is on https:\/\/login\.elsewhere\.test, not on the application's own address \(https:\/\/app\.test\), so the password was not typed there/);
        expect(typed).toEqual([]);
    });
});

describe("signed-in speed, visual and accessibility checks of an account signed in by hand", () => {
    const form: LoginForm = { path: "/login", userCss: "#user", passwordCss: "#pass" };
    const account = { ...roleAccount("shop-admin", false), savedSignIn: true };

    it("open the page with the account's saved sign-in instead of signing in, and say so when it no longer works", () => {
        const steps = signedInPageSteps(account, form, "/reports", [{ action: "assert", check: "pageSpeed", description: "" }]);
        expect(steps.map((s) => s.action)).toEqual(["navigate", "assert", "assert"]);
        expect(JSON.stringify(steps)).not.toContain("credentials");
        const [draft] = generateSignedInPerformanceSpecs({ form, gated: new Set(["/reports"]), accounts: [{ account, pages: [{ path: "/reports", name: "Reports", priority: "medium" }] }] }, {});
        const spec = TestSpecSchema.parse({ ...draft, testId: "PERF-001" });
        const script = playwrightGenerator.render(spec, { baseUrl: ORIGIN }).content;
        expect(script).toContain('test.use({ storageState: process.env.TEST_SHOP_ADMIN_STORAGE_STATE || undefined, trace: "off" });');
        // It never also gets the project's own saved sign-in.
        expect(signsInByItself(script)).toBe(true);
        const why = signInFailure(spec, { status: "failed", steps: [{ index: 0, title: "", status: "passed" }, { index: 1, title: "", status: "failed", error: "visible" }] } as never);
        expect(why).toMatch(/^Could not start signed in as shop-admin: a sign-in form was shown, so its saved sign-in no longer works/);
    });
});
