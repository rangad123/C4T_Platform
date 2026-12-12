/**
 * The project's test accounts reach an environment only at exactly the project's address (scheme, host and port; its API address too): a
 * sibling on a shared host (*.vercel.app) is another customer's site, and a staging host needs its own sign-in. A deleted environment takes
 * its reset request with it.
 */
import { describe, expect, it } from "vitest";
import { Db } from "../../../src/platform/db/db.js";
import { Repo, type JobRow } from "../../../src/platform/repo.js";
import { SecretBox } from "../../../src/platform/secrets/secrets.js";
import { prepareEnvironmentRun } from "../../../src/platform/environments/run.js";
import { EnvironmentStore } from "../../../src/platform/environments/store.js";
import { ResetHookStore } from "../../../src/platform/environments/test-data-reset-store.js";

describe("which environments get the project's test accounts", () => {
    const config = { dataDir: "", SECRET_KEY: "a-test-secret-key-of-enough-length" };
    const roles = [{ name: "admin", username: "admin@shop.example", password: "admin-password-1" }];
    /** Does an environment run at `baseUrl` (and `apiBaseUrl`) get the accounts of a project at `appUrl`? */
    async function reached(appUrl: string, baseUrl: string, apiBaseUrl?: string): Promise<boolean> {
        const db = new Db(":memory:");
        try {
            const secrets = new SecretBox(config.dataDir, config.SECRET_KEY);
            const repo = new Repo(db, secrets);
            const projectId = String(repo.createProject({ name: "P" }).id);
            new EnvironmentStore(db, secrets).create(projectId, { name: "qa", baseUrl, ...(apiBaseUrl ? { apiBaseUrl } : {}), production: false, useProjectAccounts: true, variables: {} });
            const job = { projectId, options: { environment: "qa", testIds: [] } } as unknown as JobRow;
            const prepared = await prepareEnvironmentRun(repo, config, job, { url: appUrl, config: {} }, roles);
            return (prepared.request.roles ?? []).length > 0;
        } finally {
            db.close();
        }
    }

    it("sends them to exactly the project's address", async () => {
        expect(await reached("https://shop.example.com", "https://shop.example.com/eu")).toBe(true);
        expect(await reached("https://shop.example.com", "https://shop.example.com", "https://shop.example.com/api")).toBe(true);
    });

    it("never to another customer's site on a shared host, a sibling host or another port", async () => {
        expect(await reached("https://shop-acme.vercel.app", "https://attacker.vercel.app")).toBe(false);
        expect(await reached("https://shop-acme.herokuapp.com", "https://attacker.herokuapp.com")).toBe(false);
        expect(await reached("https://acme.github.io", "https://attacker.github.io")).toBe(false);
        expect(await reached("https://shop.example.com", "https://staging.shop.example.com")).toBe(false);
        expect(await reached("http://127.0.0.1:3000", "http://127.0.0.1:4000")).toBe(false);
        // every address of the environment counts, its API address too
        expect(await reached("https://shop.example.com", "https://shop.example.com", "https://api.elsewhere.io")).toBe(false);
    });
});

describe("deleting an environment", () => {
    it("removes its reset request, so a new environment of the same name does not inherit it", () => {
        const secrets = new SecretBox("", "a-test-secret-key-of-enough-length");
        const db = new Db(":memory:");
        const projectId = String(new Repo(db, secrets).createProject({ name: "P" }).id);
        const envs = new EnvironmentStore(db, secrets);
        const hooks = new ResetHookStore(db, secrets);
        const v = { name: "qa", baseUrl: "https://qa.shop.example", production: false, useProjectAccounts: false, variables: {} };
        envs.create(projectId, v);
        hooks.save(projectId, "qa", { enabled: true, method: "POST", url: "/test/reset", expectedStatus: 200, headers: [] });
        hooks.save(projectId, "", { enabled: true, method: "POST", url: "/reset", expectedStatus: 200, headers: [] });
        envs.delete(envs.get(projectId, "qa")!);
        envs.create(projectId, { ...v, baseUrl: "https://qa-other.example" });
        expect(hooks.get(projectId, "qa")).toBeUndefined();
        // The project's own reset request stays.
        expect(hooks.get(projectId, "")).toBeDefined();
        db.close();
    });
});
