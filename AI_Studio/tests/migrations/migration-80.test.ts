/**
 * Migration 80 (Bug Triage projects): a database at 79 opens to 80, its projects keep every row and read as testing projects with no
 * triage settings, the triage tables exist and cascade with the project, and opening again re-runs nothing.
 */
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { createDatabaseAtVersion, Db } from "../../src/platform/db/db.js";
import { TriageStore } from "../../src/platform/triage/store.js";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aitp-migration80-"));
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

describe("migration 80", () => {
    it("takes a database at 79 to 80; existing projects are testing projects and the triage tables cascade with the project", () => {
        const file = path.join(dir, "at79.db");
        createDatabaseAtVersion(file, 79);
        const t = new Date().toISOString();
        {
            // A project made before slot 80, written at version 79.
            const raw = new (createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite")).DatabaseSync(file);
            raw.exec("INSERT INTO users (id, email, name, created_at) VALUES ('u1', 'a@example.test', 'A', '" + t + "')");
            raw.exec("INSERT INTO projects (id, owner_id, name, created_at, updated_at) VALUES ('p1', 'u1', 'Shop', '" + t + "', '" + t + "')");
            raw.close();
        }
        const db = new Db(file);
        expect(db.all("SELECT version FROM schema_version WHERE version = 80")).toHaveLength(1);
        expect(db.get("SELECT project_type, triage_settings FROM projects WHERE id = 'p1'")).toEqual({ project_type: "testing", triage_settings: null });
        db.run("INSERT INTO triage_bugs (id, project_id, number, source, title, content_hash, created_at, updated_at) VALUES ('b1', 'p1', 1, 'manual', 'Cart empties', 'h', ?, ?)", t, t);
        db.run("INSERT INTO triage_decisions (id, project_id, bug_id, action, created_at) VALUES ('d1', 'p1', 'b1', 'EDIT', ?)", t);
        expect(() => db.run("INSERT INTO triage_bugs (id, project_id, number, source, title, content_hash, created_at, updated_at) VALUES ('b2', 'p1', 1, 'manual', 'Again', 'h', ?, ?)", t, t)).toThrow(/UNIQUE/);
        db.run("DELETE FROM projects WHERE id = 'p1'");
        expect(db.all("SELECT id FROM triage_bugs UNION ALL SELECT id FROM triage_decisions")).toEqual([]);
        db.close();
        const again = new Db(file);
        expect(again.all("SELECT version FROM schema_version WHERE version = 80")).toHaveLength(1);
        again.close();
    });

    it("answers the Duplicates tab of a large project without reading every match for every bug", async () => {
        const db = new Db(":memory:");
        const t = new Date().toISOString();
        db.run("INSERT INTO users (id, email, created_at) VALUES ('u', 'u@example.test', ?)", t);
        db.run("INSERT INTO projects (id, owner_id, name, created_at, updated_at, project_type) VALUES ('p', 'u', 'P', ?, ?, 'triage')", t, t);
        // 3,000 bugs, five matches each: a full scan per bug reads 45 million match rows (seconds, with the server blocked meanwhile).
        const n = 3000;
        db.raw.exec("BEGIN");
        for (let i = 1; i <= n; i++) db.run("INSERT INTO triage_bugs (id, project_id, number, source, title, content_hash, status, created_at, updated_at) VALUES (?, 'p', ?, 'import', ?, 'h', 'in_review', ?, ?)", `b${i}`, i, `Bug ${i}`, t, t);
        for (let i = 1; i <= n; i++) {
            for (let j = 1; j <= 5; j++) {
                db.run("INSERT INTO triage_matches (id, project_id, bug_id, candidate_id, kind, method, state, created_at) VALUES (?, 'p', ?, ?, ?, 'system', 'proposed', ?)", `m${i}-${j}`, `b${i}`, `b${((i + j * 37) % n) + 1}`, j === 1 ? "likely" : "related", t);
            }
        }
        db.raw.exec("COMMIT");
        const started = performance.now();
        const page = await new TriageStore(db.sql).list("p", { tab: "duplicates" });
        expect(page.total).toBe(n);
        expect(performance.now() - started).toBeLessThan(1000);
        db.close();
    });
});
