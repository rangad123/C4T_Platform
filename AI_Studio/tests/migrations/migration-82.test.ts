/**
 * Migration 82 (Azure DevOps bug triage): a database at 81 opens to 82 with the connection and queue tables, an Azure DevOps project is
 * connected once across all AI Studio projects, a work item is queued once per connection, and deleting the project removes its
 * connections and their queue. Opening again re-runs nothing.
 */
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { createDatabaseAtVersion, Db } from "../../src/platform/db/db.js";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aitp-migration82-"));
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

describe("migration 82", () => {
    it("takes a database at 81 to 82; a work item is queued once; the project's deletion removes both", () => {
        const file = path.join(dir, "at81.db");
        createDatabaseAtVersion(file, 81);
        const t = "2026-12-11T10:00:00.000Z";
        {
            const raw = new (createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite")).DatabaseSync(file);
            raw.exec(`INSERT INTO users (id, email, name, created_at) VALUES ('u1', 'a@example.test', 'A', '${t}')`);
            raw.exec(`INSERT INTO projects (id, owner_id, name, created_at, updated_at, project_type) VALUES ('p1', 'u1', 'Bugs', '${t}', '${t}', 'triage')`);
            raw.exec(`INSERT INTO projects (id, owner_id, name, created_at, updated_at, project_type) VALUES ('p2', 'u1', 'More bugs', '${t}', '${t}', 'triage')`);
            raw.close();
        }
        const db = new Db(file);
        expect(db.all("SELECT version FROM schema_version WHERE version = 82")).toHaveLength(1);
        db.run("INSERT INTO ado_connections (id, project_id, org_url, ado_project, secret_enc, created_by, created_at, updated_at) VALUES ('c1', 'p1', 'https://dev.azure.com/acme', 'Shop', 'x', 'u1', ?, ?)", t, t);
        expect(db.get("SELECT status_field FROM ado_connections WHERE id = 'c1'")).toEqual({ status_field: null });
        // A second AI Studio project on the same Azure DevOps project would triage every Bug twice.
        expect(() => db.run("INSERT INTO ado_connections (id, project_id, org_url, ado_project, secret_enc, created_at, updated_at) VALUES ('c2', 'p2', 'https://dev.azure.com/acme', 'Shop', 'x', ?, ?)", t, t)).toThrow(/UNIQUE/);
        const queue = () => db.run("INSERT INTO ado_triage_items (id, connection_id, work_item_id, next_attempt_at, created_at, updated_at) VALUES (?, 'c1', 42, ?, ?, ?) ON CONFLICT (connection_id, work_item_id) DO NOTHING", `i${Math.random()}`, t, t, t).changes;
        expect(queue()).toBe(1);
        expect(queue()).toBe(0);
        expect(db.get("SELECT status, attempts, attempt_key FROM ado_triage_items")).toEqual({ status: "Pending", attempts: 0, attempt_key: null });
        db.run("DELETE FROM projects WHERE id = 'p1'");
        expect(db.all("SELECT id FROM ado_connections")).toHaveLength(0);
        expect(db.all("SELECT id FROM ado_triage_items")).toHaveLength(0);
        db.close();
        const again = new Db(file);
        expect(again.all("SELECT version FROM schema_version WHERE version = 82")).toHaveLength(1);
        again.close();
    });
});
