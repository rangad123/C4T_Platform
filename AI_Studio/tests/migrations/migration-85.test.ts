/**
 * Migration 85: a finding's fingerprint names its check's expected value, and an observed-only finding with no failed request or console
 * error is no longer one per page. A database at 84 opens to 85: a rule-sourced "Not a bug" finding stored with the old check still
 * matches its next sighting, two observed-only bugs on one page stay two findings (the next sighting of each lands on its own), a finding
 * whose test was deleted keeps its fingerprint, and running it again changes nothing. Nothing is merged or deleted.
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { explorationFingerprint, type CandidateFindingInput } from "../../src/engine/explore/finding.js";
import { defectFinding } from "../../src/engine/orchestrator.js";
import { ScenarioSchema } from "../../src/engine/spec/schema.js";
import type { AuthorOutcome } from "../../src/engine/web/author.js";
import { CandidateFindingStore, refingerprintChecks } from "../../src/platform/findings/candidate-finding-store.js";
import { createDatabaseAtVersion, Db } from "../../src/platform/db/db.js";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aitp-migration85-"));
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

const RULE = { ref: "R-SIGNUP", kind: "constraint", description: "Sign-up refuses incomplete details", expected: "An error names what is missing", explicitness: "explicit", status: "unverified", workflows: [] } as never;
const alert = (expected: string) => ({ action: "assert", check: "containsText", locator: { by: "role", role: "alert", value: "" }, expected, source: "R-SIGNUP" });
const notRun = { independence: "not_run" as const, replays: [] };
const scenario = (title: string, startPath: string, expected: string) => ScenarioSchema.parse({ scenarioId: "S-1", title, description: "d", category: "Sign-up", startPath, expectedResults: ["The form is shown", expected] });
const captured = (step: ReturnType<typeof alert>): Extract<AuthorOutcome, { status: "defect" }> => ({ status: "defect", steps: [step as never], testData: {}, explanation: "The account was saved", capture: "captured", capturedCheck: { source: "R-SIGNUP", observed: "" }, evidence: [] });
const observed: Extract<AuthorOutcome, { status: "defect" }> = { status: "defect", steps: [], testData: {}, explanation: "Nothing changed", capture: "observed_only", evidence: [] };
const sighting = (title: string, startPath: string, expected: string, outcome: Extract<AuthorOutcome, { status: "defect" }>) =>
    defectFinding({ scenario: scenario(title, startPath, expected), rules: [RULE], outcome, capture: outcome.capture === "captured" ? "captured" : "observed_only", independence: notRun, stepCount: 1, modelVersion: null }).finding!;

// As stored before 85: the check without its value, and a rule source's fingerprint without the check.
const ruleRow = (startPath = "/signup", expected = "E-mail is required"): CandidateFindingInput => {
    const f = { ...sighting("No e-mail", startPath, "An error is shown (source: R-SIGNUP)", captured(alert(expected))), check: "containsText role:alert" };
    return { ...f, fingerprint: explorationFingerprint({ ...f, check: undefined })! };
};
// As stored by 83 or by a run before 85: an observed-only finding named by its page alone.
const pageOnly = (title: string, expected: string): CandidateFindingInput => ({
    ...sighting(title, "/", expected, observed),
    fingerprint: createHash("sha256").update(JSON.stringify(["exploration", "page /", ""])).digest("hex"),
});

describe("migration 85", () => {
    it("takes a database at 84 to 85: old findings keep matching their next sighting, and nothing is merged or deleted", async () => {
        const file = path.join(dir, "at84.db");
        createDatabaseAtVersion(file, 84);
        const at = "2026-12-11T10:00:00.000Z";
        const rows = {
            a: { f: ruleRow(), test: { id: "ta", title: "No e-mail", steps: [alert("E-mail is required")] }, state: "not_a_bug" },
            b: { f: pageOnly("Search returns nothing", "Results for mug are listed"), test: { id: "tb", title: "Search returns nothing", steps: [] }, state: "confirmed" },
            // Stored before 83 by its title and expected text (findingFingerprint).
            c: { f: sighting("Cart badge does not update", "/", "The badge shows 1", observed), test: { id: "tc", title: "Cart badge does not update", steps: [] }, state: "candidate" },
            // Its test was deleted (test_id set null): it keeps its fingerprint.
            d: { f: { ...ruleRow(), fingerprint: "d".repeat(64) }, test: null, state: "confirmed" },
            // A create-a-record check: the saved test holds {{unique}} (toSpec) where the run had its own value.
            e: { f: ruleRow("/welcome", "Welcome Ravi Turing 1795433813701"), test: { id: "te", title: "Welcome", steps: [alert("Welcome Ravi Turing {{unique}}")] }, state: "not_a_bug" },
        };
        {
            const raw = new (createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite")).DatabaseSync(file);
            raw.exec(`INSERT INTO users (id, email, name, created_at) VALUES ('u1', 'a@example.test', 'A', '${at}')`);
            raw.exec(`INSERT INTO projects (id, owner_id, name, created_at, updated_at) VALUES ('p1', 'u1', 'p1', '${at}', '${at}')`);
            raw.exec(`INSERT INTO test_suites (id, project_id, name, slug, created_at) VALUES ('s1', 'p1', 'Suite', 'suite', '${at}')`);
            const test = raw.prepare("INSERT INTO test_cases (id, project_id, suite_id, test_key, title, kind, type, priority, validation_status, framework, spec_json, created_at, updated_at) VALUES (?, 'p1', 's1', ?, ?, 'web', 'functional', 'high', 'NEEDS_REVIEW', 'playwright', ?, ?, ?)");
            const put = raw.prepare("INSERT INTO candidate_findings (id, project_id, test_id, fingerprint, status, confidence, capture, finding_json, seen_count, first_seen_at, last_seen_at, created_at, updated_at, state) VALUES (?, 'p1', ?, ?, 'candidate', ?, ?, ?, 1, ?, ?, ?, ?, ?)");
            for (const [id, r] of Object.entries(rows)) {
                if (r.test) test.run(r.test.id, `EXP-${id}`, r.test.title, JSON.stringify({ title: r.test.title, steps: r.test.steps }), at, at);
                put.run(id, r.test?.id ?? null, r.f.fingerprint, r.f.confidence, r.f.capture, JSON.stringify(r.f), at, at, at, at, r.state);
            }
            raw.close();
        }
        const db = new Db(file);
        expect(db.all("SELECT version FROM schema_version WHERE version = 85")).toHaveLength(1);
        const got = Object.fromEntries(db.all<{ id: string; fingerprint: string; state: string }>("SELECT id, fingerprint, state FROM candidate_findings ORDER BY id").map((r) => [r.id, r]));
        expect(Object.keys(got)).toEqual(["a", "b", "c", "d", "e"]);
        expect(got.d).toMatchObject({ fingerprint: "d".repeat(64), state: "confirmed" });
        expect(new Set(Object.values(got).map((r) => r.fingerprint)).size).toBe(5);
        expect(JSON.parse(db.get("SELECT finding_json FROM candidate_findings WHERE id = 'a'")!.finding_json)).toMatchObject({ check: "containsText role:alert = E-mail is required", fingerprint: got.a.fingerprint });

        const store = new CandidateFindingStore(db.sql);
        // The next run rewords the scenario; the "Not a bug" verdict holds.
        const again = sighting("Sign-up without e-mail", "/signup", "It says what is missing (source: R-SIGNUP)", captured(alert("E-mail is required")));
        expect(await store.upsert({ projectId: "p1", finding: again })).toMatchObject({ created: false, finding: { id: "a", state: "not_a_bug" } });
        // A run's own value and the saved {{unique}} are one check.
        const welcome = sighting("Welcome", "/welcome", "It greets the new account (source: R-SIGNUP)", captured(alert("Welcome Ravi Turing 1795512345678")));
        expect(await store.upsert({ projectId: "p1", finding: welcome })).toMatchObject({ created: false, finding: { id: "e", state: "not_a_bug" } });
        // Another way of breaking the same rule is another finding.
        expect((await store.upsert({ projectId: "p1", finding: sighting("Short password", "/signup", "It says what is wrong (source: R-SIGNUP)", captured(alert("Password too short"))) })).created).toBe(true);
        // Each observed-only bug's next sighting lands on its own row, never on the other's.
        expect(await store.upsert({ projectId: "p1", finding: sighting("Search returns nothing", "/", "Results for mug are listed", observed) })).toMatchObject({ created: false, finding: { id: "b", state: "confirmed" } });
        expect(await store.upsert({ projectId: "p1", finding: sighting("Cart badge does not update", "/", "The badge shows 1", observed) })).toMatchObject({ created: false, finding: { id: "c", state: "candidate" } });

        // Running it again changes nothing.
        const before = db.all("SELECT id, fingerprint, finding_json FROM candidate_findings ORDER BY id");
        refingerprintChecks(db.raw);
        expect(db.all("SELECT id, fingerprint, finding_json FROM candidate_findings ORDER BY id")).toEqual(before);
        db.close();
        const reopened = new Db(file);
        expect(reopened.all("SELECT version FROM schema_version WHERE version = 85")).toHaveLength(1);
        reopened.close();
    });
});
