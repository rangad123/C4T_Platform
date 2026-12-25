/**
 * A backup is a file someone may have edited (backup.ts): what a restore takes from it must not reach paths on this server. A test key
 * becomes the test's file names (scripts, baselines, evidence, the run folder's files), so one with a path in it is refused; the
 * application's phone settings name a file on the computer that made the backup and are never exported, so they never come back either.
 * Real database, no model.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { strFromU8, strToU8, unzipSync, zipSync } from "fflate";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "../../../src/config.js";
import { TestSpecSchema } from "../../../src/engine/spec/schema.js";
import { bootstrap, type Platform } from "../../../src/platform/bootstrap.js";
import { HttpError } from "../../../src/platform/http/http-error.js";
import { buildBackup, restoreBackup } from "../../../src/platform/retention/backup.js";

let dataDir = "";
let platform: Platform;
beforeAll(() => {
    for (const k of ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GOOGLE_GENERATIVE_AI_API_KEY", "LLM_API_KEY"]) process.env[k] = "";
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "aitp-restore-untrusted-"));
    platform = bootstrap(loadConfig({ DATA_DIR: dataDir, LLM_PROVIDER: "anthropic" }));
}, 60_000);
afterAll(() => {
    platform?.db.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
});

const spec = TestSpecSchema.parse({ testId: "WEB-001", title: "Home page", kind: "web", category: "Smoke", priority: "high", steps: [{ action: "navigate", url: "/" }] });

async function backupWithOneTest(): Promise<Record<string, Uint8Array>> {
    const project = platform.repo.createProject({ name: "Shop" });
    platform.repo.createApplication(project.id, "http://127.0.0.1:5932", {});
    const suite = platform.repo.getOrCreateSuite(project.id, "Shop", "shop");
    platform.repo.insertTest({ projectId: project.id, suiteId: suite, jobId: null, spec, framework: "playwright", validationStatus: "PENDING" });
    const { bytes } = await buildBackup(platform, project.id, { evidence: false, maxEvidenceMB: 0 });
    return unzipSync(bytes);
}

const edit = (entries: Record<string, Uint8Array>, name: string, change: (doc: any) => unknown) => {
    entries[name] = strToU8(JSON.stringify(change(JSON.parse(strFromU8(entries[name]!)))));
};

describe("restoring an edited backup", () => {
    it("refuses a test key that is a path, which would become the test's file names on this server", async () => {
        const entries = await backupWithOneTest();
        expect(Object.keys(entries)).toContain("tests.json");
        for (const key of ["../../../../tmp/WEB-001", "WEB-001/../../other", "WEB-001\\..\\x", "..", "a b"]) {
            edit(entries, "tests.json", (tests: Array<{ testKey: string }>) => tests.map((t) => ({ ...t, testKey: key })));
            await expect(restoreBackup(platform, zipSync(entries))).rejects.toMatchObject({ status: 400 } satisfies Partial<HttpError>);
        }
        // A real key still restores.
        edit(entries, "tests.json", (tests: Array<{ testKey: string }>) => tests.map((t) => ({ ...t, testKey: "WEB-001" })));
        const restored = await restoreBackup(platform, zipSync(entries));
        expect(platform.repo.listTests(restored.project.id).map((t) => t.testKey)).toEqual(["WEB-001"]);
    });

    it("leaves out the phone settings, which name a file on the computer that made the backup", async () => {
        const entries = await backupWithOneTest();
        edit(entries, "project.json", (doc: { application: { config: Record<string, unknown> } }) => ({ ...doc, application: { ...doc.application, config: { ...doc.application.config, mobile: { apkPath: "/etc/some-other-app.apk" } } } }));
        const restored = await restoreBackup(platform, zipSync(entries));
        const app = platform.db.get<{ config_json: string }>("SELECT config_json FROM applications WHERE project_id = ?", restored.project.id)!;
        expect(JSON.parse(app.config_json)).not.toHaveProperty("mobile");
    });
});
