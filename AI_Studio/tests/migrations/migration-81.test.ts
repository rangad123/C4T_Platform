/**
 * Migration 81 (filed category, severity and priority of each bug): a database at 80 opens to 81 and each existing bug gets the values
 * it was filed with, as far as the database still tells them: its current values; empty where the AI filled an empty field; the
 * earlier value where a person set one. Opening again re-runs nothing.
 */
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { createDatabaseAtVersion, Db } from "../../src/platform/db/db.js";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aitp-migration81-"));
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

describe("migration 81", () => {
    it("takes a database at 80 to 81 and fills each bug's filed values", () => {
        const file = path.join(dir, "at80.db");
        createDatabaseAtVersion(file, 80);
        const t = "2026-12-01T10:00:00.000Z";
        const later = "2026-12-01T11:00:00.000Z";
        {
            const raw = new (createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite")).DatabaseSync(file);
            raw.exec(`INSERT INTO users (id, email, name, created_at) VALUES ('u1', 'a@example.test', 'A', '${t}')`);
            raw.exec(`INSERT INTO projects (id, owner_id, name, created_at, updated_at, project_type) VALUES ('p1', 'u1', 'Bugs', '${t}', '${t}', 'triage')`);
            const bug = raw.prepare(
                "INSERT INTO triage_bugs (id, project_id, number, source, title, content_hash, profile_json, category, severity, priority, created_at, updated_at) VALUES (?, 'p1', ?, 'import', ?, 'h', ?, ?, ?, ?, ?, ?)",
            );
            const decision = raw.prepare("INSERT INTO triage_decisions (id, project_id, bug_id, action, from_value, to_value, created_at) VALUES (?, 'p1', ?, ?, ?, ?, ?)");
            // Never triaged: filed as it is now.
            bug.run("b1", 1, "Untouched", null, "ui", "low", "P3", t, t);
            // Filed without a severity or priority; the AI filled both, nobody changed them.
            bug.run("b2", 2, "AI filled", JSON.stringify({ aiSet: { severity: "high", priority: "P1" } }), "functional", "high", "P1", t, t);
            // Filed medium / P2; a person set high, then critical, and P0.
            bug.run("b3", 3, "Set twice", null, "functional", "critical", "P0", t, t);
            decision.run("d1", "b3", "SET_SEVERITY", "medium", "high", t);
            decision.run("d2", "b3", "SET_SEVERITY", "high", "critical", later);
            decision.run("d3", "b3", "SET_PRIORITY", "P2", "P0", t);
            // Filed empty; the AI filled the category, then a person set another one.
            bug.run("b4", 4, "AI then person", JSON.stringify({ aiSet: { category: "ui" } }), "security", null, null, t, t);
            decision.run("d4", "b4", "SET_CATEGORY", "ui", "security", t);
            // Filed empty; the AI filled the severity, then a new sheet set it (no decision).
            bug.run("b5", 5, "AI then sheet", JSON.stringify({ aiSet: { severity: "high" } }), null, "low", null, t, t);
            // Production's shape: filed functional / high / P1, a person accepted the AI's category, severity and priority. An accepted
            // suggestion records no earlier value, so the current values stand as filed (exact when the AI agreed, as it did there).
            bug.run("b6", 6, "Accepted", JSON.stringify({ aiSet: {} }), "functional", "high", "P1", t, t);
            for (const [id, kind, to] of [["d5", "classification", "functional"], ["d6", "severity", "high"], ["d7", "priority", "P1"]]) decision.run(id, "b6", "ACCEPT_RECOMMENDATION", kind, to, t);
            raw.close();
        }
        const db = new Db(file);
        expect(db.all("SELECT version FROM schema_version WHERE version = 81")).toHaveLength(1);
        expect(db.all("SELECT id, filed_category, filed_severity, filed_priority, category, severity, priority FROM triage_bugs ORDER BY number")).toEqual([
            { id: "b1", filed_category: "ui", filed_severity: "low", filed_priority: "P3", category: "ui", severity: "low", priority: "P3" },
            { id: "b2", filed_category: "functional", filed_severity: null, filed_priority: null, category: "functional", severity: "high", priority: "P1" },
            { id: "b3", filed_category: "functional", filed_severity: "medium", filed_priority: "P2", category: "functional", severity: "critical", priority: "P0" },
            { id: "b4", filed_category: null, filed_severity: null, filed_priority: null, category: "security", severity: null, priority: null },
            { id: "b5", filed_category: null, filed_severity: "low", filed_priority: null, category: null, severity: "low", priority: null },
            { id: "b6", filed_category: "functional", filed_severity: "high", filed_priority: "P1", category: "functional", severity: "high", priority: "P1" },
        ]);
        db.close();
        const again = new Db(file);
        expect(again.all("SELECT version FROM schema_version WHERE version = 81")).toHaveLength(1);
        again.close();
    });
});
