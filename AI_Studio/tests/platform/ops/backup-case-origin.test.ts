/**
 * A backup keeps who wrote each case (quality round 3 review, explore-author 8): a case the AI wrote stays 'ai' after a restore, so the
 * analysis does not read it back as stated behaviour. A backup from before slot 89 restores its cases as 'person'. Real database, no model.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { strFromU8, strToU8, unzipSync, zipSync } from "fflate";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "../../../src/config.js";
import { bootstrap, type Platform } from "../../../src/platform/bootstrap.js";
import { ManualCaseStore } from "../../../src/platform/cases/manual-case-store.js";
import { buildBackup, restoreBackup } from "../../../src/platform/retention/backup.js";

let dataDir = "";
let platform: Platform;
beforeAll(() => {
    for (const k of ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GOOGLE_GENERATIVE_AI_API_KEY", "LLM_API_KEY"]) process.env[k] = "";
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "aitp-backup-origin-"));
    platform = bootstrap(loadConfig({ DATA_DIR: dataDir, LLM_PROVIDER: "anthropic" }));
}, 60_000);
afterAll(() => {
    platform?.db.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
});

const originsOf = (projectId: string) =>
    Object.fromEntries(platform.db.all<{ title: string; origin: string }>("SELECT title, origin FROM manual_cases WHERE project_id = ?", projectId).map((r) => [r.title, r.origin]));

describe("case origin in a backup", () => {
    it("a restored project keeps the AI's cases as the AI's", async () => {
        const project = platform.repo.createProject({ name: "Shop" });
        const cases = new ManualCaseStore(platform.db);
        cases.createCase(project.id, { title: "Written by a person", area: "Cart", priority: "high", requirement: "", steps: [], linkedTestIds: [] });
        cases.addGenerated(project.id, [{ title: "Written by the AI", area: "Cart", priority: "medium", requirement: "", steps: [], linkedTestIds: [] }]);
        const { bytes } = await buildBackup(platform, project.id, { evidence: false, maxEvidenceMB: 0 });

        const restored = await restoreBackup(platform, bytes);
        expect(originsOf(restored.project.id)).toEqual({ "Written by a person": "person", "Written by the AI": "ai" });

        // A backup made before cases had an origin.
        const entries = unzipSync(bytes);
        entries["manual-cases.json"] = strToU8(JSON.stringify(JSON.parse(strFromU8(entries["manual-cases.json"]!)).map(({ origin: _, ...c }: { origin: string }) => c)));
        const old = await restoreBackup(platform, zipSync(entries));
        expect(originsOf(old.project.id)).toEqual({ "Written by a person": "person", "Written by the AI": "person" });
    });
});
