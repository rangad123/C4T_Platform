/**
 * Migration 89: who wrote a written test case. A database at 88 opens to 89 with a case "Generate test cases" saved (it has a generated
 * requirement link) marked 'ai' and a person's case kept 'person'; new cases get their origin from how they are saved, an edit keeps it;
 * opening again re-runs nothing.
 */
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { ManualCaseInputSchema } from "../../src/engine/manual/cases.js";
import { ManualCaseStore } from "../../src/platform/cases/manual-case-store.js";
import { createDatabaseAtVersion, Db } from "../../src/platform/db/db.js";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aitp-migration89-"));
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

describe("migration 89", () => {
    it("marks cases with a generated link 'ai' and the rest 'person'; addGenerated saves 'ai', a hand-made case and any edit keep theirs", () => {
        const file = path.join(dir, "at88.db");
        createDatabaseAtVersion(file, 88);
        const t = "2026-12-18T10:00:00.000Z";
        const raw = new (createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite")).DatabaseSync(file);
        raw.exec(`INSERT INTO users (id, email, name, created_at) VALUES ('u1', 'a@example.test', 'A', '${t}')`);
        raw.exec(`INSERT INTO projects (id, owner_id, name, created_at, updated_at) VALUES ('p1', 'u1', 'Shop', '${t}', '${t}')`);
        raw.exec(`INSERT INTO requirements (id, project_id, ref, ref_key, title, priority, status, source, created_at, updated_at) VALUES ('r1', 'p1', 'REQ-1', 'req-1', 'Cart size', 'medium', 'active', 'typed', '${t}', '${t}')`);
        for (const id of ["ai1", "me1"]) raw.exec(`INSERT INTO manual_cases (id, project_id, title, area, priority, steps_json, linked_json, created_at, updated_at) VALUES ('${id}', 'p1', '${id}', '', 'medium', '[]', '[]', '${t}', '${t}')`);
        raw.exec(`INSERT INTO requirement_links (id, requirement_id, project_id, manual_case_id, origin, created_at, created_by) VALUES ('l1', 'r1', 'p1', 'ai1', 'generated', '${t}', 'AI generation')`);
        raw.exec(`INSERT INTO requirement_links (id, requirement_id, project_id, manual_case_id, origin, created_at, created_by) VALUES ('l2', 'r1', 'p1', 'me1', 'person', '${t}', 'A')`);
        raw.close();

        const db = new Db(file);
        const origin = (id: string) => db.get<{ origin: string }>("SELECT origin FROM manual_cases WHERE id = ?", id)!.origin;
        expect(db.all("SELECT version FROM schema_version WHERE version = 89")).toHaveLength(1);
        expect([origin("ai1"), origin("me1")]).toEqual(["ai", "person"]);
        const store = new ManualCaseStore(db);
        const input = (title: string) => ManualCaseInputSchema.parse({ title, steps: [{ action: "Open the cart", expected: "The total shows." }] });
        const generated = store.addGenerated("p1", [input("AI written")]).created[0]!;
        const mine = store.createCase("p1", input("Hand written"));
        store.updateCase("p1", generated.id, input("AI written, edited"));
        store.updateCase("p1", mine.id, input("Hand written, edited"));
        expect([origin(generated.id), origin(mine.id)]).toEqual(["ai", "person"]);
        db.close();

        const again = new Db(file);
        expect(again.all("SELECT version FROM schema_version WHERE version = 89")).toHaveLength(1);
        expect(again.get("SELECT origin FROM manual_cases WHERE id = 'ai1'")).toEqual({ origin: "ai" });
        again.close();
    });
});
