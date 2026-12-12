/**
 * Migration 86: an issue link belongs to the finding it was filed for. A database at 85 opens to 86 with every link kept as it was; a link
 * gets its test's finding only when the test has exactly one (the finding its card already showed it on), the rest stay test-level. A
 * second finding of a test can then get its own link (once per tracker), and a link whose finding is deleted becomes test-level again,
 * which still marks every finding of that test as filed, as before. Opening again re-runs nothing.
 */
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { createDatabaseAtVersion, Db } from "../../src/platform/db/db.js";
import { IntegrationStore } from "../../src/platform/issues/store.js";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aitp-migration86-"));
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

const at = "2026-12-12T10:00:00.000Z";
const sqlite = () => createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");

/** A project with tests t-one (one finding), t-two (two findings) and t-none (none), and a GitHub connection. */
function at85(name: string, links: Array<[id: string, test: string, issue: string]>): string {
    const file = path.join(dir, name);
    createDatabaseAtVersion(file, 85);
    const raw = new (sqlite().DatabaseSync)(file);
    const ins = (sql: string, ...p: Array<string | number | null>) => raw.prepare(sql).run(...p);
    ins("INSERT INTO users (id, email, name, created_at) VALUES (?,?,?,?)", "u1", "a@example.test", "A", at);
    ins("INSERT INTO projects (id, owner_id, name, created_at, updated_at) VALUES (?,?,?,?,?)", "p1", "u1", "Shop", at, at);
    ins("INSERT INTO test_suites (id, project_id, name, slug, created_at) VALUES (?,?,?,?,?)", "s1", "p1", "Cart", "cart", at);
    ins("INSERT INTO integrations (id, project_id, kind, name, config_json, secret_enc, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)", "gh", "p1", "github", "GitHub acme/shop", "{}", "x", at, at);
    for (const t of ["t-one", "t-two", "t-none"]) {
        ins("INSERT INTO test_cases (id, project_id, suite_id, test_key, title, kind, type, priority, validation_status, framework, spec_json, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)", t, "p1", "s1", t, t, "web", "functional", "high", "NEEDS_REVIEW", "playwright", "{}", at, at);
    }
    for (const [id, test] of [["f-one", "t-one"], ["f-two-a", "t-two"], ["f-two-b", "t-two"]]) {
        ins(
            "INSERT INTO candidate_findings (id, project_id, test_id, fingerprint, status, confidence, capture, finding_json, first_seen_at, last_seen_at, created_at, updated_at, state) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)",
            id!,
            "p1",
            test!,
            id!.padEnd(64, "0"),
            "candidate",
            "high",
            "captured",
            "{}",
            at,
            at,
            at,
            at,
            "confirmed",
        );
    }
    for (const [id, test, issue] of links) ins("INSERT INTO issue_links (id, test_case_id, integration_id, provider, external_id, url, title, created_at) VALUES (?,?,?,?,?,?,?,?)", id, test, "gh", "github", issue, `https://github.example/acme/shop/issues/${issue.slice(1)}`, "x", at);
    raw.close();
    return file;
}

const addLink = (db: Db, id: string, test: string, finding: string | null, issue: string) =>
    db.run("INSERT INTO issue_links (id, test_case_id, finding_id, integration_id, provider, external_id, url, title, created_at) VALUES (?,?,?,?,?,?,?,?,?)", id, test, finding, "gh", "github", issue, `https://github.example/acme/shop/issues/${issue.slice(1)}`, "x", at);

describe("migration 86", () => {
    it("keeps every link; only a test's one finding gets its link; a second finding of a test gets its own, once per tracker", () => {
        const file = at85("links.db", [
            ["l-one", "t-one", "#1"],
            ["l-two", "t-two", "#2"],
            ["l-none", "t-none", "#3"],
        ]);
        const db = new Db(file);
        expect(db.all("SELECT version FROM schema_version WHERE version = 86")).toHaveLength(1);
        expect(db.all("SELECT id, test_case_id, finding_id, integration_id, external_id, url FROM issue_links ORDER BY id")).toEqual([
            { id: "l-none", test_case_id: "t-none", finding_id: null, integration_id: "gh", external_id: "#3", url: "https://github.example/acme/shop/issues/3" },
            { id: "l-one", test_case_id: "t-one", finding_id: "f-one", integration_id: "gh", external_id: "#1", url: "https://github.example/acme/shop/issues/1" },
            { id: "l-two", test_case_id: "t-two", finding_id: null, integration_id: "gh", external_id: "#2", url: "https://github.example/acme/shop/issues/2" },
        ]);
        // t-one's second bug is filed on its own; the same finding and tracker twice is refused.
        db.run("INSERT INTO candidate_findings (id, project_id, test_id, fingerprint, status, confidence, capture, finding_json, first_seen_at, last_seen_at, created_at, updated_at, state) VALUES ('f-one-b','p1','t-one',?, 'candidate','high','captured','{}',?,?,?,?,'confirmed')", "b".repeat(64), at, at, at, at);
        addLink(db, "l-one-b", "t-one", "f-one-b", "#4");
        expect(() => addLink(db, "l-one-c", "t-one", "f-one-b", "#5")).toThrow(/UNIQUE/);
        const store = new IntegrationStore(db, {} as never);
        expect(store.linksForFinding("f-one").map((l) => l.externalId)).toEqual(["#1"]);
        expect(store.linksForFinding("f-one-b").map((l) => l.externalId)).toEqual(["#4"]);
        // An ambiguous old link still marks each finding of its test as filed, as before.
        expect(store.linksForFinding("f-two-b", "gh").map((l) => l.externalId)).toEqual(["#2"]);
        db.close();
        // Opening again re-runs nothing.
        const again = new Db(file);
        expect(again.all("SELECT version FROM schema_version WHERE version = 86")).toHaveLength(1);
        expect(again.all("SELECT id FROM issue_links")).toHaveLength(4);
        again.close();
    });

    it("runs on a database with no links", () => {
        const db = new Db(at85("empty.db", []));
        expect(db.all("SELECT version FROM schema_version WHERE version = 86")).toHaveLength(1);
        expect(db.all("SELECT name FROM pragma_table_info('issue_links') WHERE name = 'finding_id'")).toHaveLength(1);
        // A finding's delete finds its links (ON DELETE SET NULL) by index, not by scanning every link.
        expect(db.all("SELECT name FROM pragma_index_info('idx_issue_links_finding_id')")).toEqual([{ name: "finding_id" }]);
        db.close();
    });

    it("a filed finding that is deleted leaves its link test-level: kept, and still marking the test's other findings as filed", () => {
        const db = new Db(at85("deleted.db", []));
        addLink(db, "l-a", "t-two", "f-two-a", "#7");
        addLink(db, "l-b", "t-two", "f-two-b", "#8");
        db.run("INSERT INTO candidate_findings (id, project_id, test_id, fingerprint, status, confidence, capture, finding_json, first_seen_at, last_seen_at, created_at, updated_at, state) VALUES ('f-two-c','p1','t-two',?, 'candidate','high','captured','{}',?,?,?,?,'confirmed')", "c".repeat(64), at, at, at, at);
        const store = new IntegrationStore(db, {} as never);
        expect(store.linksForFinding("f-two-c")).toEqual([]);
        // Both filed findings of one test go (two links of one test and tracker become test-level at once): nothing fails, nothing is lost.
        db.run("DELETE FROM candidate_findings WHERE id IN ('f-two-a', 'f-two-b')");
        expect(db.all("SELECT id, finding_id FROM issue_links ORDER BY id")).toEqual([
            { id: "l-a", finding_id: null },
            { id: "l-b", finding_id: null },
        ]);
        expect(store.linksForFinding("f-two-c", "gh").map((l) => l.externalId).sort()).toEqual(["#7", "#8"]);
        db.close();
    });
});
