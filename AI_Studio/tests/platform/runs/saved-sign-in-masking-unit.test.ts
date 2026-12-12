/**
 * A job's stored text never holds a saved sign-in's cookie values (review-r2 item 3): the project's own saved session and every test
 * account's ("Signed in by hand") are masked in the job's error and its events, as the passwords are.
 * The engine is a stand-in that fails quoting both cookies; the sign-in check passes without a browser; the job runs through runJob.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";

const PROJECT_COOKIE = "project-session-cookie-7f3a91";
const ACCOUNT_COOKIE = "admin-account-cookie-2b8e44";
const ORIGIN = "http://localhost:6834";

vi.mock("../../../src/engine/orchestrator.js", async (orig) => ({
    ...(await orig<object>()),
    runGeneration: async (ctx: { emit: (e: { stage: string; kind: string; message: string }) => void }) => {
        ctx.emit({ stage: "discovery", kind: "page_said", message: `The page echoed sid=${PROJECT_COOKIE}; admin sid=${ACCOUNT_COOKIE}` });
        throw new Error(`Request failed with Cookie: sid=${PROJECT_COOKIE} (admin: ${ACCOUNT_COOKIE})`);
    },
}));
vi.mock("../../../src/platform/preflight/service.js", async (orig) => ({
    ...(await orig<object>()),
    preflightForJob: async () => ({ version: 1, agentId: null, mode: "generate", checkedAt: new Date().toISOString(), durationMs: 0, where: "server", items: [], readiness: "ready", reducedCoverage: [] }),
}));
// "Still signed in?" passes for every saved sign-in, without opening a browser.
vi.mock("../../../src/engine/auth/storage-state.js", async (orig) => ({ ...(await orig<object>()), checkStillSignedIn: async () => ({ signedIn: true, reason: "signed in" }) }));
vi.mock("playwright", async (orig) => {
    const real = await orig<typeof import("playwright")>();
    return { ...real, chromium: { ...real.chromium, launch: async () => ({ close: async () => undefined }) } };
});

const { loadConfig } = await import("../../../src/config.js");
const { bootstrap } = await import("../../../src/platform/bootstrap.js");
const { runJob } = await import("../../../src/platform/runs/job-runner.js");
const { DEFAULT_JOB_OPTIONS } = await import("../../../src/platform/repo.js");
const { IdentityStore } = await import("../../../src/platform/environments/identity-store.js");
const { MAIN_ACCOUNT, SessionStore } = await import("../../../src/platform/environments/session-store.js");
const { SecretBox } = await import("../../../src/platform/secrets/secrets.js");

const SECRET_KEY = "saved-sign-in-mask-secret-key-0123456789";
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "aitp-signin-mask-"));
for (const k of ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GOOGLE_GENERATIVE_AI_API_KEY", "LLM_API_KEY"]) process.env[k] = "";
const platform = bootstrap(loadConfig({ DATA_DIR: dataDir, API_KEY: "saved-sign-in-mask-key-4d1c", SCHEDULER_ENABLED: "false", WORKER_EMBEDDED: "false", SECRET_KEY }));
afterAll(() => {
    platform.db.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
});

const stateWith = (value: string) => ({ cookies: [{ name: "sid", value, domain: "localhost", path: "/", expires: -1, httpOnly: true, secure: false, sameSite: "Lax" as const }], origins: [] });

describe("a job with saved sign-ins", () => {
    it("stores its error and events with the project's and each account's cookie values masked", async () => {
        const owner = platform.db.get<{ id: string }>("SELECT id FROM users LIMIT 1")!.id;
        const at = new Date().toISOString();
        platform.db.run("INSERT INTO projects (id, owner_id, name, created_at, updated_at) VALUES (?,?,?,?,?)", "p-mask", owner, "Masking", at, at);
        const box = new SecretBox(dataDir, SECRET_KEY);
        new IdentityStore(platform.db, box).set("p-mask", [{ name: "admin", username: "admin@shop.test", password: "admin-password-1" }]);
        const sessions = new SessionStore(platform.db, box);
        sessions.saveSession("p-mask", MAIN_ACCOUNT, { state: stateWith(PROJECT_COOKIE), appUrl: ORIGIN, checkUrl: `${ORIGIN}/account`, how: "browser" });
        sessions.saveSession("p-mask", "admin", { state: stateWith(ACCOUNT_COOKIE), appUrl: ORIGIN, checkUrl: `${ORIGIN}/admin`, how: "browser" });
        const app = platform.repo.createApplication("p-mask", ORIGIN, {});
        const made = await platform.repo.createJob("p-mask", app, { ...DEFAULT_JOB_OPTIONS, mode: "generate", startedBy: { kind: "key" } } as never);
        const job = platform.repo.claimNextJob(60_000, "w-mask")!;
        expect(job.id).toBe(made.id);

        await runJob({ repo: platform.repo, store: platform.store, config: platform.config, llm: platform.llm } as never, job, "w-mask");

        const ended = platform.repo.getJob(job.id)!;
        expect(ended.status).toBe("FAILED");
        expect(ended.error).toContain("Request failed with Cookie");
        const stored = [ended.error ?? "", ...platform.repo.listEvents(job.id).map((e) => JSON.stringify(e))].join("\n");
        expect(stored).toContain("The page echoed");
        expect(stored).not.toContain(PROJECT_COOKIE);
        expect(stored).not.toContain(ACCOUNT_COOKIE);
    }, 60_000);
});
