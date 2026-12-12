/**
 * P1-#1: a candidate finding is the same finding by stable facts (objective, page, source, the check), never by the model's wording, so a
 * reworded scenario title lands on the stored row and keeps its "Not a bug" verdict. Migration 83: a database at 82 opens to 83, each
 * finding whose stored facts allow it gets the new fingerprint, findings of a project that now share one become one (the strongest
 * verdict stays, a confirmed one over Not a bug, seen counts add up, history kept); the rest keep their old fingerprint, as do
 * observed-only findings with no failed request or console error (their page alone does not make them one). Opening again re-runs nothing.
 */
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { explorationFingerprint, findingFingerprint, type CandidateFindingInput } from "../../src/engine/explore/finding.js";
import { defectFinding } from "../../src/engine/orchestrator.js";
import { ScenarioSchema } from "../../src/engine/spec/schema.js";
import type { AuthorOutcome } from "../../src/engine/web/author.js";
import { CandidateFindingStore } from "../../src/platform/findings/candidate-finding-store.js";
import { createDatabaseAtVersion, Db } from "../../src/platform/db/db.js";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aitp-migration83-"));
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

const RULE = { ref: "R-TOTAL", kind: "constraint", description: "The total is the sum of the lines", expected: "Total = sum of lines", explicitness: "explicit", status: "unverified", workflows: [] } as never;
const scenario = (title: string, expected: string) => ScenarioSchema.parse({ scenarioId: "S-1", title, description: "d", category: "Cart", startPath: "/cart", expectedResults: ["The cart page is shown", expected] });
const total = (source: string) => ({ action: "assert", check: "exactText", locator: { by: "role", role: "status", value: "Total" }, expected: "$25.00", source }) as never;
const outcome = (source: string, evidence: string[] = []): Extract<AuthorOutcome, { status: "defect" }> => ({ status: "defect", steps: [total(source)], testData: {}, explanation: "The total shows $30.00", capture: "captured", capturedCheck: { source, observed: "$30.00" }, evidence });
const notRun = { independence: "not_run" as const, replays: [] };
const fp = (title: string, expected: string, source: string, evidence?: string[]) =>
    defectFinding({ scenario: scenario(title, expected), rules: [RULE], outcome: outcome(source, evidence), capture: "captured", independence: notRun, stepCount: 1, modelVersion: null }).finding!.fingerprint;

describe("a finding's fingerprint", () => {
    it("is the same when the model rewords the scenario and its expected result; another check or page is another finding", () => {
        const a = fp("Cart total", "The total is $25.00 (source: R-TOTAL)", "expected:2");
        expect(fp("Basket adds up", "The basket total reads $25.00 (source: R-TOTAL)", "expected:2")).toBe(a);
        expect(fp("Cart total", "The total is $25.00 (source: R-TOTAL)", "R-TOTAL")).not.toBe(a);
        expect(fp("Cart total", "The total is $25.00 (source: R-TOTAL)", "R-TOTAL")).toBe(fp("Totals", "Sum shown (source: R-TOTAL)", "R-TOTAL"));
        const other = defectFinding({ scenario: { ...scenario("Cart total", "The total is $25.00 (source: R-TOTAL)"), startPath: "/checkout" }, rules: [RULE], outcome: outcome("expected:2"), capture: "captured", independence: notRun, stepCount: 1, modelVersion: null });
        expect(other.finding!.fingerprint).not.toBe(a);
    });

    it("of an observed-only finding is its page and the requests that failed, whatever ids they carry", () => {
        const seen = (title: string, evidence: string[]) =>
            defectFinding({ scenario: scenario(title, "The total is $25.00"), rules: [], outcome: { ...outcome("expected:2", evidence), capture: "observed_only" }, capture: "observed_only", independence: notRun, stepCount: 1, modelVersion: null }).finding!.fingerprint;
        expect(seen("Cart total", ["POST /api/cart/12 answered 500"])).toBe(seen("Sum of cart", ["POST /api/cart/97 answered 502", "GET /api/cart answered 200"]));
        expect(seen("Cart total", ["POST /api/cart/12 answered 500"])).not.toBe(seen("Cart total", ["POST /api/coupon answered 500"]));
    });

    it("of two observed-only bugs on one page with no failed request or console error is not the page alone", () => {
        const seen = (title: string, expected: string) =>
            defectFinding({ scenario: { ...scenario(title, expected), startPath: "/" }, rules: [], outcome: { ...outcome("expected:2"), capture: "observed_only" }, capture: "observed_only", independence: notRun, stepCount: 1, modelVersion: null }).finding!.fingerprint;
        expect(seen("Search returns nothing", "Results for mug are listed")).not.toBe(seen("Cart badge does not update", "The badge shows 1"));
    });

    it("names the checked value: one alert expecting two messages is two findings, a total that depends on the data is one", () => {
        const alert = (expected: string) => ({ action: "assert", check: "containsText", locator: { by: "role", role: "alert", value: "" }, expected, source: "expected:2" }) as never;
        const signup = (title: string, step: never, source = "expected:2") =>
            defectFinding({
                scenario: { ...scenario(title, "An error is shown (source: R-TOTAL)"), startPath: "/signup" },
                rules: [RULE],
                outcome: { ...outcome(source), steps: [{ ...(step as object), source } as never] },
                capture: "captured",
                independence: notRun,
                stepCount: 1,
                modelVersion: null,
            }).finding!.fingerprint;
        expect(signup("No e-mail", alert("E-mail is required"))).not.toBe(signup("Short password", alert("Password too short")));
        // A rule source too: two ways of breaking one rule.
        expect(signup("No e-mail", alert("E-mail is required"), "R-TOTAL")).not.toBe(signup("Short password", alert("Password too short"), "R-TOTAL"));
        expect(fp("Cart total", "The total is $25.00 (source: R-TOTAL)", "expected:2")).toBe(
            defectFinding({ scenario: scenario("Cart total", "The total is $31.50 (source: R-TOTAL)"), rules: [RULE], outcome: { ...outcome("expected:2"), steps: [{ ...(total("expected:2") as object), expected: "$31.50" } as never] }, capture: "captured", independence: notRun, stepCount: 1, modelVersion: null }).finding!.fingerprint,
        );
    });
});

const finding = (o: { objective?: CandidateFindingInput["objective"]; source: string | null; title: string; requests?: string[] }): CandidateFindingInput => ({
    objective: o.objective ?? null,
    actions: { stepCount: 3 },
    expected: { text: `Expected for ${o.title}`, source: o.source },
    observed: "The total shows $30.00",
    evidence: { screenshots: [], requests: o.requests ?? [], console: [] },
    capture: o.source ? "captured" : "observed_only",
    independence: "not_run",
    confidence: o.source ? "medium" : "low",
    fingerprint: findingFingerprint({ source: o.source, expected: `Expected for ${o.title}`, scenario: o.title }),
    modelVersion: null,
    replays: [],
});
const OBJ = { id: "OBJ-0123456789abcdef", kind: "rule" as const, source: "R-TOTAL" };
const LAYOUT_FP = "ab".repeat(32);
const OBJ2 = { id: "OBJ-fedcba9876543210", kind: "workflow" as const, source: "wf-cart" };
const OBJ3 = { id: "OBJ-0011223344556677", kind: "rule" as const, source: "R-SHIP" };
const OBJ4 = { id: "OBJ-8899aabbccddeeff", kind: "workflow" as const, source: "wf-shop" };

describe("migration 83", () => {
    it("takes a database at 82 to 83, merging findings that are now one and keeping the rest", async () => {
        const file = path.join(dir, "at82.db");
        createDatabaseAtVersion(file, 82);
        const t = (h: number) => `2026-12-01T${String(10 + h).padStart(2, "0")}:00:00.000Z`;
        const rows = {
            // Two wordings of one rule finding: a person said Not a bug on the first.
            a: { project: "p1", f: finding({ objective: OBJ, source: "R-TOTAL", title: "Cart total" }), state: "not_a_bug", seen: 2, at: 0 },
            b: { project: "p1", f: finding({ objective: OBJ, source: "R-TOTAL", title: "Basket adds up" }), state: "candidate", seen: 3, at: 1 },
            // The same facts in another project: its own finding.
            c: { project: "p2", f: finding({ objective: OBJ, source: "R-TOTAL", title: "Cart total" }), state: "candidate", seen: 1, at: 2 },
            // Observed only, two ids of one failing request: the confirmed one stays.
            d: { project: "p1", f: finding({ objective: OBJ2, source: null, title: "Cart", requests: ["POST /api/cart/12 answered 500"] }), state: "candidate", seen: 1, at: 3 },
            e: { project: "p1", f: finding({ objective: OBJ2, source: null, title: "Basket", requests: ["POST /api/cart/97 answered 500"] }), state: "confirmed", seen: 4, at: 4 },
            // No objective and no page stored, or an expected-result check without its target stored: they keep their fingerprints.
            f: { project: "p1", f: finding({ source: "R-TOTAL", title: "No page" }), state: "candidate", seen: 1, at: 5 },
            g: { project: "p1", f: finding({ objective: OBJ, source: "expected:2", title: "No check" }), state: "candidate", seen: 1, at: 6 },
            // An older candidate and a later wording that verification reproduced: the engine's verdict is not lost to the older row.
            h: { project: "p1", f: finding({ objective: OBJ3, source: "R-SHIP", title: "Shipping" }), state: "candidate", seen: 1, at: 7 },
            i: { project: "p1", f: finding({ objective: OBJ3, source: "R-SHIP", title: "Delivery charge" }), state: "reproduced", seen: 1, at: 8 },
            // Observed only on one objective with no failed request or console error: two different bugs, never merged.
            j: { project: "p1", f: finding({ objective: OBJ4, source: null, title: "Search returns nothing" }), state: "confirmed", seen: 1, at: 9 },
            k: { project: "p1", f: finding({ objective: OBJ4, source: null, title: "Cart badge does not update" }), state: "not_a_bug", seen: 1, at: 10 },
        };
        {
            const raw = new (createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite")).DatabaseSync(file);
            raw.exec(`INSERT INTO users (id, email, name, created_at) VALUES ('u1', 'a@example.test', 'A', '${t(0)}')`);
            for (const p of ["p1", "p2"]) raw.exec(`INSERT INTO projects (id, owner_id, name, created_at, updated_at) VALUES ('${p}', 'u1', '${p}', '${t(0)}', '${t(0)}')`);
            const put = raw.prepare(
                "INSERT INTO candidate_findings (id, project_id, fingerprint, status, confidence, capture, finding_json, seen_count, first_seen_at, last_seen_at, created_at, updated_at, state) VALUES (?, ?, ?, 'candidate', ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            );
            // A layout dismissal whose stored facts would compute: left as it is.
            put.run("r", "p1", LAYOUT_FP, "medium", "captured", JSON.stringify({ ...rows.a.f, expected: { text: "No overflow", source: "responsive-layout" }, fingerprint: LAYOUT_FP }), 1, t(7), t(7), t(7), t(7), "not_a_bug");
            for (const [id, r] of Object.entries(rows)) put.run(id, r.project, r.f.fingerprint, r.f.confidence, r.f.capture, JSON.stringify(r.f), r.seen, t(r.at), t(r.at + 10), t(r.at), t(r.at), r.state);
            const ev = raw.prepare("INSERT INTO finding_events (id, project_id, finding_id, seq, at, actor, by_kind, from_state, to_state, reason) VALUES (?, 'p1', ?, ?, ?, ?, ?, ?, ?, ?)");
            ev.run("ea1", "a", 1, t(0), "A (u1)", "person", "candidate", "not_a_bug", "Rounding is per line, as agreed.");
            ev.run("eb1", "b", 1, t(1), "Engine", "engine", null, "candidate", null);
            raw.close();
        }
        const db = new Db(file);
        expect(db.all("SELECT version FROM schema_version WHERE version = 83")).toHaveLength(1);
        const got = db.all("SELECT id, project_id, fingerprint, state, seen_count, first_seen_at, last_seen_at FROM candidate_findings ORDER BY id");
        expect(got.map((r) => r.id)).toEqual(["a", "c", "e", "f", "g", "i", "j", "k", "r"]);
        const byId = Object.fromEntries(got.map((r) => [r.id, r]));
        expect(byId.i).toMatchObject({ state: "reproduced", seen_count: 2, first_seen_at: t(7) });
        expect(byId.a).toMatchObject({ state: "not_a_bug", seen_count: 5, first_seen_at: t(0), last_seen_at: t(11) });
        expect(byId.e).toMatchObject({ state: "confirmed", seen_count: 5, first_seen_at: t(3), last_seen_at: t(14) });
        expect(byId.c.fingerprint).toBe(byId.a.fingerprint);
        expect(byId.f.fingerprint).toBe(rows.f.f.fingerprint);
        expect(byId.g.fingerprint).toBe(rows.g.f.fingerprint);
        expect(byId.j).toMatchObject({ state: "confirmed", fingerprint: rows.j.f.fingerprint });
        expect(byId.k).toMatchObject({ state: "not_a_bug", fingerprint: rows.k.f.fingerprint });
        expect(byId.r).toMatchObject({ fingerprint: LAYOUT_FP, state: "not_a_bug", seen_count: 1 });
        expect(JSON.parse(db.get("SELECT finding_json FROM candidate_findings WHERE id = 'a'")!.finding_json).fingerprint).toBe(byId.a.fingerprint);
        // The merged finding's history: its own, then the other's.
        expect(db.all("SELECT id, seq FROM finding_events WHERE finding_id = 'a' ORDER BY seq")).toEqual([{ id: "ea1", seq: 1 }, { id: "eb1", seq: 2 }]);

        // A later run's finding, reworded again, lands on the Not a bug row.
        const next = finding({ objective: OBJ, source: "R-TOTAL", title: "Sum of the basket" });
        const later = await new CandidateFindingStore(db.sql).upsert({ projectId: "p1", finding: { ...next, fingerprint: explorationFingerprint(next as never)! } });
        expect(later).toMatchObject({ created: false, finding: { id: "a", state: "not_a_bug", seenCount: 6 } });
        db.close();

        const again = new Db(file);
        expect(again.all("SELECT version FROM schema_version WHERE version = 83")).toHaveLength(1);
        again.close();
    });

    it("keeps the confirmed finding when it merges with a Not a bug one, with both histories", () => {
        const file = path.join(dir, "confirmed.db");
        createDatabaseAtVersion(file, 82);
        const t = (h: number) => `2026-12-01T${String(10 + h).padStart(2, "0")}:00:00.000Z`;
        const OBJ5 = { id: "OBJ-5555666677778888", kind: "rule" as const, source: "R-TAX" };
        // The Not a bug row was found first; a later wording of the same rule finding was confirmed.
        const nab = finding({ objective: OBJ5, source: "R-TAX", title: "Tax line" });
        const conf = finding({ objective: OBJ5, source: "R-TAX", title: "VAT is added" });
        {
            const raw = new (createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite")).DatabaseSync(file);
            raw.exec(`INSERT INTO users (id, email, name, created_at) VALUES ('u1', 'a@example.test', 'A', '${t(0)}')`);
            raw.exec(`INSERT INTO projects (id, owner_id, name, created_at, updated_at) VALUES ('p1', 'u1', 'p1', '${t(0)}', '${t(0)}')`);
            const put = raw.prepare(
                "INSERT INTO candidate_findings (id, project_id, fingerprint, status, confidence, capture, finding_json, seen_count, first_seen_at, last_seen_at, created_at, updated_at, state) VALUES (?, 'p1', ?, 'candidate', ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            );
            put.run("n", nab.fingerprint, nab.confidence, nab.capture, JSON.stringify(nab), 2, t(0), t(1), t(0), t(0), "not_a_bug");
            put.run("c", conf.fingerprint, conf.confidence, conf.capture, JSON.stringify(conf), 3, t(2), t(3), t(2), t(2), "confirmed");
            const ev = raw.prepare("INSERT INTO finding_events (id, project_id, finding_id, seq, at, actor, by_kind, from_state, to_state, reason) VALUES (?, 'p1', ?, ?, ?, ?, ?, ?, ?, ?)");
            ev.run("en1", "n", 1, t(0), "A (u1)", "person", "candidate", "not_a_bug", "Tax is shown on the invoice only.");
            ev.run("ec1", "c", 1, t(2), "Engine", "engine", "reproduced", "confirmed", null);
            raw.close();
        }
        const db = new Db(file);
        expect(db.all("SELECT id, state, seen_count, first_seen_at, last_seen_at FROM candidate_findings")).toEqual([{ id: "c", state: "confirmed", seen_count: 5, first_seen_at: t(0), last_seen_at: t(3) }]);
        expect(db.all("SELECT id, seq FROM finding_events WHERE finding_id = 'c' ORDER BY seq")).toEqual([{ id: "ec1", seq: 1 }, { id: "en1", seq: 2 }]);
        db.close();
    });
});
