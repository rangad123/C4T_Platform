/**
 * Migration 87: a written test case keeps the test data the AI wrote for it (manual_cases.test_data_json). A database at 86 opens to 87
 * with every case kept and none holding test data; opening again re-runs nothing.
 */
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { createDatabaseAtVersion, Db } from "../../src/platform/db/db.js";
import { ManualCaseStore } from "../../src/platform/cases/manual-case-store.js";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aitp-migration87-"));
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

const at = "2026-12-12T10:00:00.000Z";
const sqlite = () => createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");

describe("migration 87", () => {
    it("adds the column; an existing case keeps its row and has no test data; a new one keeps what it is given; re-running is safe", () => {
        const file = path.join(dir, "cases.db");
        createDatabaseAtVersion(file, 86);
        const raw = new (sqlite().DatabaseSync)(file);
        raw.prepare("INSERT INTO users (id, email, name, created_at) VALUES (?,?,?,?)").run("u1", "a@example.test", "A", at);
        raw.prepare("INSERT INTO projects (id, owner_id, name, created_at, updated_at) VALUES (?,?,?,?,?)").run("p1", "u1", "Shop", at, at);
        raw.prepare("INSERT INTO manual_cases (id, project_id, title, area, priority, steps_json, linked_json, number, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)").run("c1", "p1", "Old case", "General", "high", "[]", "[]", 1, at, at);
        raw.close();

        const db = new Db(file);
        expect(db.all("SELECT version FROM schema_version WHERE version = 87")).toHaveLength(1);
        expect(db.get("SELECT title, test_data_json FROM manual_cases WHERE id = 'c1'")).toEqual({ title: "Old case", test_data_json: null });
        const store = new ManualCaseStore(db);
        expect(store.getCase("p1", "c1")!.testData).toEqual([]);
        const made = store.createCase("p1", { title: "New case", area: "General", priority: "medium", requirement: "", steps: [], linkedTestIds: [], testData: [{ field: "Email", kind: "invalid", value: "a@", missing: false }] });
        expect(store.getCase("p1", made.id)!.testData).toEqual([{ field: "Email", kind: "invalid", value: "a@", missing: false }]);
        // A change that leaves test data out keeps it.
        expect(store.updateCase("p1", made.id, { title: "New case, renamed", area: "General", priority: "medium", requirement: "", steps: [], linkedTestIds: [] })!.testData).toHaveLength(1);
        db.close();

        const again = new Db(file);
        expect(again.all("SELECT version FROM schema_version WHERE version = 87")).toHaveLength(1);
        expect(again.all("SELECT id FROM manual_cases")).toHaveLength(2);
        again.close();
    });
});
