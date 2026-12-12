/**
 * The project's accounts reach an environment only on the project's own site: the same host or another host under the same
 * site (a staging address). Anywhere else the environment needs its own accounts. A deleted environment takes its reset request with it.
 */
import { describe, expect, it } from "vitest";
import { Db } from "../../../src/platform/db/db.js";
import { Repo } from "../../../src/platform/repo.js";
import { SecretBox } from "../../../src/platform/secrets/secrets.js";
import { projectAccountsReach } from "../../../src/platform/environments/run.js";
import { EnvironmentStore } from "../../../src/platform/environments/store.js";
import { ResetHookStore } from "../../../src/platform/environments/test-data-reset-store.js";

describe("which environments get the project's accounts", () => {
    it("sends them to the project's own site and nowhere else", () => {
        expect(projectAccountsReach("https://shop.example.com", { baseUrl: "https://staging.shop.example.com", apiBaseUrl: null })).toBe(true);
        expect(projectAccountsReach("https://shop.example.com", { baseUrl: "https://shop.example.com/eu", apiBaseUrl: null })).toBe(true);
        expect(projectAccountsReach("https://app.example.co.uk", { baseUrl: "https://staging.example.co.uk", apiBaseUrl: null })).toBe(true);
        expect(projectAccountsReach("http://127.0.0.1:3000", { baseUrl: "http://127.0.0.1:4000", apiBaseUrl: null })).toBe(true);
        expect(projectAccountsReach("https://shop.example.com", { baseUrl: "https://shop.example.net", apiBaseUrl: null })).toBe(false);
        expect(projectAccountsReach("https://app.example.co.uk", { baseUrl: "https://other.co.uk", apiBaseUrl: null })).toBe(false);
        // every address of the environment must be on the site, its API address too
        expect(projectAccountsReach("https://shop.example.com", { baseUrl: "https://staging.example.com", apiBaseUrl: "https://api.elsewhere.io" })).toBe(false);
        expect(projectAccountsReach("not an address", { baseUrl: "https://shop.example.com", apiBaseUrl: null })).toBe(false);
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
