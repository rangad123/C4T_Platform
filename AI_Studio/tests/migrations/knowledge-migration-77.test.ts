/**
 * Migration 77 (shared project knowledge, knowledge-store.ts): a database at 76 opens to 77 with its projects kept and no knowledge yet
 * (runs fall back to the latest model), the tables match a fresh database, rows go with their project and a claim with its job, and
 * opening again re-runs nothing.
 */
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { createDatabaseAtVersion, Db, knownSchemaVersion } from "../../src/platform/db/db.js";

const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aitp-knowledge77-"));
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));
const at = "2026-11-28T10:00:00.000Z";
const columns = (db: Db, table: string) => db.all(`SELECT name, type, "notnull" AS nn, dflt_value AS d, pk FROM pragma_table_info('${table}') ORDER BY name`);

describe("migration 77", () => {
    it("takes a database at 76 to 77 with its projects and no knowledge, and rows go with their project and job", () => {
        expect(knownSchemaVersion()).toBeGreaterThanOrEqual(77);
        const file = path.join(dir, "at76.db");
        createDatabaseAtVersion(file, 76);
        const raw = new DatabaseSync(file);
        raw.prepare("INSERT INTO users (id, email, name, created_at, role, status) VALUES (?,?,?,?,?,?)").run("u-1", "one@people.example", "One", at, "owner", "active");
        for (const p of ["p1", "p2"]) raw.prepare("INSERT INTO projects (id, owner_id, name, created_at, updated_at) VALUES (?,?,?,?,?)").run(p, "u-1", p, at, at);
        raw.close();

        const db = new Db(file);
        expect(db.all("SELECT version FROM schema_version WHERE version BETWEEN 76 AND 77 ORDER BY version")).toEqual([{ version: 76 }, { version: 77 }]);
        expect(db.all("SELECT id FROM projects ORDER BY id")).toEqual([{ id: "p1" }, { id: "p2" }]);
        const fresh = new Db(":memory:");
        for (const t of ["page_knowledge", "knowledge_claims"]) {
            expect(db.all(`SELECT * FROM ${t}`)).toEqual([]);
            expect(columns(db, t)).toEqual(columns(fresh, t));
        }
        fresh.close();

        db.run("INSERT INTO applications (id, project_id, url, origin, config_json, created_at) VALUES (?,?,?,?,?,?)", "a1", "p1", "https://x.example/", "https://x.example", "{}", at);
        db.run("INSERT INTO generation_jobs (id, project_id, application_id, status, options_json, progress_json, counters_json, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?)", "j1", "p1", "a1", "DISCOVERING", "{}", "{}", "{}", at, at);
        const row = (project: string) =>
            db.run(
                "INSERT INTO page_knowledge (project_id, origin, access, page_key, route, detector, page_type, depth, status, fp, ufp, structure_json, first_seen_at, validated_at, size_bytes) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                project, "https://x.example", "visitor", "https://x.example/", "/", 2, "home", 0, 200, "a".repeat(16), "b".repeat(16), "{}", at, at, 2,
            );
        row("p1");
        row("p2");
        expect(db.get<{ locale: string; env: string; apis_json: string; reuses: number }>("SELECT locale, env, apis_json, reuses FROM page_knowledge WHERE project_id = 'p1'")).toEqual({ locale: "", env: "chromium-desktop", apis_json: "[]", reuses: 0 });
        db.run("INSERT INTO knowledge_claims (project_id, claim_key, job_id, claimed_at) VALUES (?,?,?,?)", "p1", "discover:web:https://x.example:visitor", "j1", at);
        // One claim per project and key.
        expect(() => db.run("INSERT INTO knowledge_claims (project_id, claim_key, job_id, claimed_at) VALUES (?,?,?,?)", "p1", "discover:web:https://x.example:visitor", "j1", at)).toThrow();
        db.run("DELETE FROM generation_jobs WHERE id = ?", "j1");
        expect(db.all("SELECT * FROM knowledge_claims")).toEqual([]);
        db.run("DELETE FROM projects WHERE id = ?", "p1");
        expect(db.all("SELECT project_id FROM page_knowledge")).toEqual([{ project_id: "p2" }]);
        db.close();

        const again = new Db(file);
        expect(again.all("SELECT version FROM schema_version WHERE version = 77")).toHaveLength(1);
        expect(again.all("SELECT project_id FROM page_knowledge")).toEqual([{ project_id: "p2" }]);
        again.close();
    });
});
