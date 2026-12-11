/**
 * Importing a bug list: the header row found under a junk title row, column names by their aliases, severity / priority / category
 * words turned into ours (unknown ones left empty with a problem line), .xls refused with 415, the row limit, a secret in a
 * description hidden, and a row with a known external reference updating that bug instead of adding one.
 */
import { describe, expect, it } from "vitest";
import { Db } from "../../../src/platform/db/db.js";
import { HttpError } from "../../../src/platform/http/http-error.js";
import { bugOf, commitImport, IMPORT_MAX_ROWS, previewImport, readRows, tableOf, XLS_REFUSED } from "../../../src/platform/triage/import.js";
import { buildXlsx } from "../../../src/shared/xlsx.js";

const csv = (text: string) => new TextEncoder().encode(text);
const refusal = (f: () => unknown): HttpError => {
    try {
        f();
    } catch (e) {
        if (e instanceof HttpError) return e;
        throw e;
    }
    throw new Error("expected a refusal");
};

describe("triage import: reading the file", () => {
    it("finds the header under a title row and maps columns by their aliases", () => {
        const file = csv("Bug export from our tracker,,,,\n,,,,\nIssue Key,Summary,Steps to Reproduce,Browser,Module,Reported by\nSHOP-1,Cart empties,Add then reload,Chrome,Cart,Ann\n");
        const p = previewImport("bugs.csv", file);
        expect(p.headers).toEqual(["Issue Key", "Summary", "Steps to Reproduce", "Browser", "Module", "Reported by"]);
        expect(p.mapping).toMatchObject({ externalRef: 0, title: 1, steps: 2, environment: 3, area: 4, reporter: 5, description: null, severity: null });
        expect(p.total).toBe(1);
        expect(p.sample[0]).toMatchObject({ externalRef: "SHOP-1", title: "Cart empties", steps: "Add then reload", environment: "Chrome", area: "Cart", reporter: "Ann" });
    });

    it("turns tracker words into our severity, priority and category, and leaves unknown ones empty with a problem line", () => {
        const { mapping } = tableOf([["Title", "Severity", "Priority", "Type"]]);
        const cases: Array<[string[], object]> = [
            [["A", "Blocker", "P1", "Crash"], { severity: "critical", priority: "P1", category: "crash" }],
            [["B", "Highest", "High", "UI"], { severity: "critical", priority: "P1", category: "ui" }],
            [["C", "Major", "Lowest", "Usability"], { severity: "high", priority: "P3", category: "ux" }],
            [["D", "minor", "Medium", "app freeze"], { severity: "low", priority: "P2", category: "app_freeze" }],
        ];
        for (const [row, want] of cases) expect(bugOf(row, mapping, 2, [])).toMatchObject(want);
        const problems: string[] = [];
        expect(bugOf(["E", "Sort of bad", "", ""], mapping, 7, problems)).toMatchObject({ severity: null, priority: null, category: null });
        expect(problems).toEqual(['Row 7: "Sort of bad" is not a severity we know, so it was left empty.']);
        expect(bugOf(["", "High", "", ""], mapping, 8, [])).toBeNull();
    });

    it("refuses an old .xls with 415 and the sentence, and any other kind of file with 415", () => {
        const xls = refusal(() => readRows("bugs.xls", csv("x")));
        expect([xls.status, xls.message]).toEqual([415, XLS_REFUSED]);
        expect(refusal(() => readRows("bugs.txt", csv("x"))).status).toBe(415);
    });

    it("refuses more than 5,000 bugs below the header, and a file without a header", () => {
        const many = "Title,Severity\n" + Array.from({ length: IMPORT_MAX_ROWS + 1 }, (_, i) => `Bug ${i},low`).join("\n");
        expect(refusal(() => previewImport("many.csv", csv(many))).message).toMatch(/more than 5,000 bugs/);
        expect(previewImport("ok.csv", csv("Title,Severity\n" + Array.from({ length: IMPORT_MAX_ROWS }, (_, i) => `Bug ${i},low`).join("\n"))).total).toBe(IMPORT_MAX_ROWS);
        expect(refusal(() => previewImport("none.csv", csv("just,some,cells\n1,2,3"))).message).toMatch(/No header row/);
    });

    it("reads the first sheet of an xlsx whatever it is called", () => {
        const xlsx = buildXlsx([{ name: "Defects", rows: [["Report"], ["Bug ID", "Title", "Priority"], ["7", "Login fails", "P0"]] }, { name: "Other", rows: [["x"]] }]);
        expect(previewImport("bugs.xlsx", xlsx)).toMatchObject({ mapping: { externalRef: 0, title: 1, priority: 2 }, total: 1, sample: [{ title: "Login fails", priority: "P0" }] });
    });
});

describe("triage import: adding and updating", () => {
    it("hides a secret in a description and updates the bug with the same external reference instead of adding one", async () => {
        const db = new Db(":memory:");
        const t = new Date().toISOString();
        db.run("INSERT INTO users (id, email, created_at) VALUES ('u', 'u@example.test', ?)", t);
        db.run("INSERT INTO projects (id, owner_id, name, created_at, updated_at, project_type) VALUES ('p', 'u', 'P', ?, ?, 'triage')", t, t);
        const map = (file: string) => previewImport("b.csv", csv(file)).mapping;
        const first = "Key,Title,Description,Severity\nSHOP-1,Cart empties,Fails with password=hunter2secret on login,High\nSHOP-2,Search slow,,Low\n";
        expect(await commitImport(db.sql, "p", "b.csv", csv(first), map(first), null)).toEqual({ added: 2, updated: 0, skipped: 0, problems: [] });
        const stored = db.get<{ description: string }>("SELECT description FROM triage_bugs WHERE external_ref = 'SHOP-1'")!;
        expect(stored.description).not.toContain("hunter2secret");
        const again = "Key,Title,Description,Severity\nSHOP-1,Cart empties after reload,,Critical\nSHOP-2,Search slow,,Low\nSHOP-3,New one,,\n";
        expect(await commitImport(db.sql, "p", "b.csv", csv(again), map(again), null)).toEqual({ added: 1, updated: 1, skipped: 1, problems: [] });
        expect(db.all("SELECT number, external_ref, title, severity, source FROM triage_bugs ORDER BY number")).toEqual([
            { number: 1, external_ref: "SHOP-1", title: "Cart empties after reload", severity: "critical", source: "import" },
            { number: 2, external_ref: "SHOP-2", title: "Search slow", severity: "low", source: "import" },
            { number: 3, external_ref: "SHOP-3", title: "New one", severity: null, source: "import" },
        ]);
        db.close();
    });

    it("keeps a person's triage decision when the same file is imported again, and takes a value the sheet changed", async () => {
        const db = new Db(":memory:");
        const t = new Date().toISOString();
        db.run("INSERT INTO users (id, email, created_at) VALUES ('u', 'u@example.test', ?)", t);
        db.run("INSERT INTO projects (id, owner_id, name, created_at, updated_at, project_type) VALUES ('p', 'u', 'P', ?, ?, 'triage')", t, t);
        const map = (file: string) => previewImport("b.csv", csv(file)).mapping;
        const file = "Key,Title,Severity,Priority\nSHOP-1,Cart empties,High,P2\n";
        await commitImport(db.sql, "p", "b.csv", csv(file), map(file), null);
        db.run("UPDATE triage_bugs SET severity = 'critical', priority = 'P0'"); // a person's decision
        expect(await commitImport(db.sql, "p", "b.csv", csv(file), map(file), null)).toMatchObject({ updated: 0, skipped: 1 });
        expect(db.get("SELECT severity, priority, filed_severity, filed_priority FROM triage_bugs")).toEqual({ severity: "critical", priority: "P0", filed_severity: "high", filed_priority: "P2" });
        const changed = "Key,Title,Severity,Priority\nSHOP-1,Cart empties,Low,P2\n";
        expect(await commitImport(db.sql, "p", "b.csv", csv(changed), map(changed), null)).toMatchObject({ updated: 1 });
        expect(db.get("SELECT severity, priority, filed_severity, filed_priority FROM triage_bugs")).toEqual({ severity: "low", priority: "P0", filed_severity: "low", filed_priority: "P2" });
        db.close();
    });

    it("keeps a bug's text that a later file leaves out or leaves empty", async () => {
        const db = new Db(":memory:");
        const t = new Date().toISOString();
        db.run("INSERT INTO users (id, email, created_at) VALUES ('u', 'u@example.test', ?)", t);
        db.run("INSERT INTO projects (id, owner_id, name, created_at, updated_at, project_type) VALUES ('p', 'u', 'P', ?, ?, 'triage')", t, t);
        const map = (file: string) => previewImport("b.csv", csv(file)).mapping;
        const first = "Key,Title,Description,Steps\nSHOP-1,Cart empties,Happens after reload,1. Add an item\n";
        await commitImport(db.sql, "p", "b.csv", csv(first), map(first), null);
        // A status export without the Description column, and one with the column but no text in it.
        const later = "Key,Title,Severity\nSHOP-1,Cart empties on reload,High\n";
        expect(await commitImport(db.sql, "p", "b.csv", csv(later), map(later), null)).toMatchObject({ updated: 1 });
        const blank = "Key,Title,Description\nSHOP-1,Cart empties on reload,\n";
        await commitImport(db.sql, "p", "b.csv", csv(blank), map(blank), null);
        expect(db.get("SELECT title, description, steps, severity FROM triage_bugs WHERE external_ref = 'SHOP-1'")).toEqual({
            title: "Cart empties on reload",
            description: "Happens after reload",
            steps: "1. Add an item",
            severity: "high",
        });
        db.close();
    });

    it("updates instead of adding again when the reference is a UUID or longer than 120 characters", async () => {
        const db = new Db(":memory:");
        const t = new Date().toISOString();
        db.run("INSERT INTO users (id, email, created_at) VALUES ('u', 'u@example.test', ?)", t);
        db.run("INSERT INTO projects (id, owner_id, name, created_at, updated_at, project_type) VALUES ('p', 'u', 'P', ?, ?, 'triage')", t, t);
        const uuid = "3f2b8c1e-9a4d-4e2f-8b1a-2c3d4e5f6a7b";
        const file = `Key,Title\n${uuid},Cart empties\n${"R".repeat(130)},Search slow\n`;
        const map = previewImport("b.csv", csv(file)).mapping;
        await commitImport(db.sql, "p", "b.csv", csv(file), map, null);
        expect(await commitImport(db.sql, "p", "b.csv", csv(file), map, null)).toMatchObject({ added: 0 });
        expect(db.get("SELECT external_ref FROM triage_bugs WHERE number = 1")).toEqual({ external_ref: uuid });
        db.close();
    });

    it("adds nothing when a row fails part-way, so a retry cannot add the earlier rows twice", async () => {
        const db = new Db(":memory:");
        const t = new Date().toISOString();
        db.run("INSERT INTO users (id, email, created_at) VALUES ('u', 'u@example.test', ?)", t);
        db.run("INSERT INTO projects (id, owner_id, name, created_at, updated_at, project_type) VALUES ('p', 'u', 'P', ?, ?, 'triage')", t, t);
        // The third title is only control characters: it passes the row check, then is emptied when cleaned and refused.
        const file = "Title,Description\nCart empties,x\nSearch slow,y\n\u0001\u0002,z\n";
        await expect(commitImport(db.sql, "p", "b.csv", csv(file), previewImport("b.csv", csv(file)).mapping, null)).rejects.toThrow();
        expect(db.get<{ c: number }>("SELECT COUNT(*) AS c FROM triage_bugs")!.c).toBe(0);
        db.close();
    });
});
