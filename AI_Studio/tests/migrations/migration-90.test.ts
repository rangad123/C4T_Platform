/**
 * Migration 90: the language and time zone a project's first exploration used (owner 2026-12-18, verify-r3-8). A database at 89 opens to
 * 90 with no value saved; saving a model keeps its exploring browser's locale once (a later exploration elsewhere does not replace it),
 * and a value a browser would refuse is never kept; opening again re-runs nothing.
 */
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import type { AppModel } from "../../src/engine/understanding/app-model.js";
import { createDatabaseAtVersion, Db } from "../../src/platform/db/db.js";
import { SecretBox } from "../../src/platform/secrets/secrets.js";
import { DEFAULT_JOB_OPTIONS, Repo } from "../../src/platform/repo.js";
import { RepoSink } from "../../src/platform/runs/repo-sink.js";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aitp-migration90-"));
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

const model = (browserLocale: unknown) => ({ url: "http://localhost:7801/", origin: "http://localhost:7801", pages: [], browserLocale }) as unknown as AppModel;

describe("migration 90", () => {
    it("keeps the first exploration's language and time zone with the project", async () => {
        const file = path.join(dir, "at89.db");
        createDatabaseAtVersion(file, 89);
        const t = "2026-12-18T10:00:00.000Z";
        const raw = new (createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite")).DatabaseSync(file);
        raw.exec(`INSERT INTO users (id, email, name, created_at) VALUES ('u1', 'a@example.test', 'A', '${t}')`);
        raw.exec(`INSERT INTO projects (id, owner_id, name, created_at, updated_at) VALUES ('p1', 'u1', 'Shop', '${t}', '${t}')`);
        raw.close();

        const db = new Db(file);
        expect(db.all("SELECT version FROM schema_version WHERE version = 90")).toHaveLength(1);
        const repo = new Repo(db, new SecretBox("", "a-test-secret-key-of-enough-length"));
        expect(repo.projectLocale("p1")).toBeUndefined();
        const appId = repo.createApplication("p1", "http://localhost:7801/", {});
        const job = await repo.createJob("p1", appId, { ...DEFAULT_JOB_OPTIONS });
        const sink = new RepoSink(repo, {} as never, { id: job.id, projectId: "p1", applicationId: appId });
        await sink.saveModel(model({ locale: "Europe/Nowhere", timezoneId: "x" }));
        expect(repo.projectLocale("p1")).toBeUndefined();
        await sink.saveModel(model({ locale: "en-IN", timezoneId: "Asia/Kolkata" }));
        await sink.saveModel(model({ locale: "en-US", timezoneId: "UTC" }));
        expect(repo.projectLocale("p1")).toEqual({ locale: "en-IN", timezoneId: "Asia/Kolkata" });
        db.close();

        const again = new Db(file);
        expect(again.all("SELECT version FROM schema_version WHERE version = 90")).toHaveLength(1);
        expect(again.get("SELECT browser_locale, browser_time_zone FROM projects WHERE id = 'p1'")).toEqual({ browser_locale: "en-IN", browser_time_zone: "Asia/Kolkata" });
        again.close();
    });
});
