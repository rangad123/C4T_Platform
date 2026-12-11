/**
 * The browser and screen-size results of one test: evidence whose file retention removed is not offered (its link would answer 410).
 * A real database, no browser.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { loadConfig } from "../../../src/config.js";
import { bootstrap } from "../../../src/platform/bootstrap.js";
import { addVariantExecution, compatibilityFor } from "../../../src/platform/runs/variants-store.js";
import { TestSpecSchema } from "../../../src/engine/spec/schema.js";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aitp-variants-store-"));
const platform = bootstrap(loadConfig({ DATA_DIR: dir, SCHEDULER_ENABLED: "false", WORKER_EMBEDDED: "false" } as never));
afterAll(() => {
    platform.db.close();
    fs.rmSync(dir, { recursive: true, force: true });
});

describe("compatibilityFor", () => {
    it("lists a failed variant's screenshot until retention removes its file", () => {
        const { repo } = platform;
        const pid = repo.createProject({ name: "Variants shop" }).id as string;
        const spec = TestSpecSchema.parse({ testId: "WEB-001", title: "Home opens", kind: "web", steps: [{ action: "navigate", url: "/" }] });
        const testId = repo.insertTest({ projectId: pid, suiteId: repo.getOrCreateSuite(pid, "Shop", "shop"), jobId: null, spec, framework: "playwright", validationStatus: "VALIDATED" });
        const executionId = addVariantExecution(repo.db, { testId, scriptId: null, jobId: null, variant: "firefox", status: "failed", durationMs: 10, startedAt: new Date().toISOString(), steps: [] });
        const shot = repo.addArtifact({ projectId: pid, testId, executionId, kind: "screenshot", path: `${pid}/shot.png`, size: 10 });
        expect(compatibilityFor(repo.db, testId).firefox!.artifacts).toEqual([{ id: shot, kind: "screenshot" }]);
        repo.db.run("UPDATE artifacts SET pruned_at = ? WHERE id = ?", new Date().toISOString(), shot);
        expect(compatibilityFor(repo.db, testId).firefox!.artifacts).toEqual([]);
    });
});
