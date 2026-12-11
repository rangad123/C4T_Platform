/**
 * Migration 79 (lookup indexes): a database at 78 opens to 79, and the lookups that scanned whole tables on a large install (a
 * project's runs, an execution's steps and artifacts, a run's artifacts) now search an index; opening again re-runs nothing.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { createDatabaseAtVersion, Db } from "../../src/platform/db/db.js";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aitp-migration79-"));
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));
const plan = (db: Db, sql: string) => db.all<{ detail: string }>(`EXPLAIN QUERY PLAN ${sql}`, "x").map((r) => r.detail).join(" | ");

// The queries as the repo writes them (repo.ts listJobs, listExecutions, listArtifacts).
const LOOKUPS = {
    "a project's runs": "SELECT * FROM generation_jobs WHERE project_id = ? ORDER BY created_at DESC",
    "an execution's steps": "SELECT idx, title, status, error FROM test_execution_steps WHERE execution_id = ? ORDER BY idx",
    "an execution's artifacts": "SELECT id FROM artifacts WHERE execution_id = ? ORDER BY created_at",
    "a run's artifacts": "SELECT id FROM artifacts WHERE job_id = ? ORDER BY created_at",
};

describe("migration 79", () => {
    it("takes a database at 78 to 79, and each lookup searches an index instead of scanning its table", () => {
        const file = path.join(dir, "at78.db");
        createDatabaseAtVersion(file, 78);
        const db = new Db(file);
        expect(db.all("SELECT version FROM schema_version WHERE version = 79")).toHaveLength(1);
        for (const [what, sql] of Object.entries(LOOKUPS)) expect(plan(db, sql), what).toMatch(/SEARCH \S+ USING (COVERING )?INDEX/);
        db.close();
        const again = new Db(file);
        expect(again.all("SELECT version FROM schema_version WHERE version = 79")).toHaveLength(1);
        again.close();
    });
});
