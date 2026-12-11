/**
 * Migration 78 (the HTTP validators of a source, app-intel-store.ts / http-reuse.ts): a database at 77 opens to 78 with its sources kept
 * and no validators (they download as before), the columns match a fresh database, and opening again re-runs nothing.
 */
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { AppIntelStore } from "../../src/platform/knowledge/app-intel-store.js";
import { createDatabaseAtVersion, Db, knownSchemaVersion } from "../../src/platform/db/db.js";

const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aitp-migration78-"));
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));
const at = "2026-11-28T10:00:00.000Z";
const columns = (db: Db, table: string) => db.all(`SELECT name, type, "notnull" AS nn, dflt_value AS d, pk FROM pragma_table_info('${table}') ORDER BY name`);

describe("migration 78", () => {
    it("takes a database at 77 to 78 with its sources kept and no validators", async () => {
        expect(knownSchemaVersion()).toBeGreaterThanOrEqual(78);
        const file = path.join(dir, "at77.db");
        createDatabaseAtVersion(file, 77);
        const raw = new DatabaseSync(file);
        raw.prepare("INSERT INTO users (id, email, name, created_at, role, status) VALUES (?,?,?,?,?,?)").run("u-1", "one@people.example", "One", at, "owner", "active");
        raw.prepare("INSERT INTO projects (id, owner_id, name, created_at, updated_at) VALUES (?,?,?,?,?)").run("p1", "u-1", "p1", at, at);
        raw.prepare("INSERT INTO app_sources (id, project_id, kind, ref, fingerprint, status) VALUES (?,?,?,?,?,?)").run("s1", "p1", "openapi", "https://x.example/openapi.json", "sha256:abc", "processed");
        raw.close();

        const db = new Db(file);
        expect(db.all("SELECT version FROM schema_version WHERE version BETWEEN 77 AND 78 ORDER BY version")).toEqual([{ version: 77 }, { version: 78 }]);
        expect(db.all("SELECT id, fingerprint, etag, last_modified FROM app_sources")).toEqual([{ id: "s1", fingerprint: "sha256:abc", etag: null, last_modified: null }]);
        const fresh = new Db(":memory:");
        expect(columns(db, "app_sources")).toEqual(columns(fresh, "app_sources"));
        fresh.close();
        expect(await new AppIntelStore(db.sql).validators("p1", "openapi", "https://x.example/openapi.json")).toBeNull();
        db.close();

        const again = new Db(file);
        expect(again.all("SELECT version FROM schema_version WHERE version = 78")).toHaveLength(1);
        again.close();
    });
});
