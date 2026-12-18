/**
 * Migration 88 (Azure DevOps): a connection's switch that lets the AI set Severity and Priority, and whether its process has no Bug type. A
 * database at 87 opens to 88 with an existing connection kept, its switch off and not flagged; both can then be changed; opening again
 * re-runs nothing.
 */
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { AdoStore } from "../../src/platform/azure-devops/store.js";
import { createDatabaseAtVersion, Db } from "../../src/platform/db/db.js";
import { SecretBox } from "../../src/platform/secrets/secrets.js";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aitp-migration88-"));
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

describe("migration 88", () => {
    it("adds the columns; an existing connection keeps its row with the switch off and no flag; both can be set; re-running is safe", async () => {
        const file = path.join(dir, "at87.db");
        createDatabaseAtVersion(file, 87);
        const t = "2026-12-15T10:00:00.000Z";
        const raw = new (createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite")).DatabaseSync(file);
        raw.exec(`INSERT INTO users (id, email, name, created_at) VALUES ('u1', 'a@example.test', 'A', '${t}')`);
        raw.exec(`INSERT INTO projects (id, owner_id, name, created_at, updated_at, project_type) VALUES ('p1', 'u1', 'Bugs', '${t}', '${t}', 'triage')`);
        raw.exec(`INSERT INTO ado_connections (id, project_id, org_url, ado_project, secret_enc, status_field, created_by, created_at, updated_at) VALUES ('c1', 'p1', 'https://dev.azure.com/acme', 'Shop', 'x', 'Custom.AITriageStatus', 'u1', '${t}', '${t}')`);
        raw.close();

        const db = new Db(file);
        expect(db.all("SELECT version FROM schema_version WHERE version = 88")).toHaveLength(1);
        const store = new AdoStore(db.sql, new SecretBox(dir, "migration-88-secret-key-0123456789ab"));
        expect(await store.get("c1")).toMatchObject({ adoProject: "Shop", statusField: "Custom.AITriageStatus", aiSetsFields: false, bugTypeMissing: false });
        await store.setAiSetsFields("c1", true);
        await store.setSetup("c1", null, true);
        expect(await store.get("c1")).toMatchObject({ statusField: null, aiSetsFields: true, bugTypeMissing: true });
        db.close();

        const again = new Db(file);
        expect(again.all("SELECT version FROM schema_version WHERE version = 88")).toHaveLength(1);
        expect(again.get("SELECT ai_sets_fields, bug_type_missing FROM ado_connections WHERE id = 'c1'")).toEqual({ ai_sets_fields: 1, bug_type_missing: 1 });
        again.close();
    });
});
