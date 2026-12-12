/**
 * History signals of one bug (triage/history.ts), within its project and a 90-day window: reopened (rows of one action count once),
 * recurred (a match to a verified or closed bug), a hot area (2+ bugs), a repeated environment (3+ bugs), similar root causes.
 */
import { describe, expect, it } from "vitest";
import { Db } from "../../../src/platform/db/db.js";
import { historySignals, memberHistory, reopenEvents } from "../../../src/platform/triage/history.js";
import { TriageStore } from "../../../src/platform/triage/store.js";

const T0 = new Date().toISOString();
const LONG_AGO = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();

async function setup() {
    const db = new Db(":memory:");
    db.run("INSERT INTO users (id, email, name, created_at, role, status) VALUES ('u', 'u@people.example', 'U', ?, 'owner', 'active')", T0);
    for (const id of ["p1", "p2"]) db.run("INSERT INTO projects (id, owner_id, name, created_at, updated_at, project_type) VALUES (?,?,?,?,?,'triage')", id, "u", id, T0, T0);
    const store = new TriageStore(db.sql);
    const bug = async (pid: string, over: Record<string, string | null> = {}) => {
        const id = await store.create(pid, { title: over.title ?? "Pay fails", area: over.area ?? null, environment: over.environment ?? null, actual: over.actual ?? null }, "manual", null);
        const cols = Object.keys(over).filter((k) => ["status", "root_cause", "created_at", "assignee_id", "category"].includes(k));
        for (const c of cols) db.run(`UPDATE triage_bugs SET ${c} = ? WHERE id = ?`, over[c]!, id);
        return id;
    };
    const row = (id: string) => db.get("SELECT * FROM triage_bugs WHERE id = ?", id)!;
    return { db, store, bug, row };
}

describe("reopen events", () => {
    it("counts rows of one action (seconds apart) once, and separate reopens apart", () => {
        expect(reopenEvents([])).toBe(0);
        expect(reopenEvents(["2026-12-01T10:00:00Z", "2026-12-01T10:00:03Z"])).toBe(1);
        expect(reopenEvents(["2026-12-01T10:00:00Z", "2026-12-02T10:00:00Z", "2026-12-03T10:00:00Z"])).toBe(3);
    });
});

describe("history signals", () => {
    it("names reopens, a recurrence of a verified bug, a hot area, a repeated browser and a similar root cause", async () => {
        const { db, store, bug, row } = await setup();
        const fixed = await bug("p1", { title: "Checkout crashes", area: "Checkout", environment: "Chrome 120 on Windows 11", status: "verified", root_cause: "Cart total is null on empty carts", actual: "TypeError: Cannot read properties of undefined (reading 'total')" });
        await bug("p1", { title: "Coupon ignored", area: "checkout", environment: "Chrome 119 on macOS" });
        const me = await bug("p1", { title: "Pay crashes", area: "Checkout ", environment: "Chrome 121 on Windows 10", actual: "TypeError: Cannot read properties of undefined (reading 'total')" });
        // The same area and browser in another project count for nothing here.
        await bug("p2", { area: "Checkout", environment: "Chrome 120" });
        db.run("INSERT INTO triage_matches (id, project_id, bug_id, candidate_id, kind, method, confidence, state, created_at) VALUES ('m1','p1',?,?,'likely','system',80,'proposed',?)", me, fixed, T0);
        await store.addDecision({ projectId: "p1", bugId: me, action: "REOPEN", note: "Back again", actorId: null });

        const signals = await historySignals(db.sql, "p1", row(me));
        const kinds = signals.map((s) => s.kind);
        expect(kinds).toEqual(["reopened", "recurred", "hot_area", "repeated_environment", "similar_root_cause"]);
        const by = (k: string) => signals.find((s) => s.kind === k)!;
        expect(by("reopened").text).toBe("Reopened once after it was thought fixed.");
        expect(by("recurred").refs).toEqual([{ id: fixed, ref: "BUG-1" }]);
        expect(by("hot_area").text).toContain("3 bugs in the last 90 days");
        expect(by("repeated_environment").text).toMatch(/^Chrome appears in 3 bugs/);
        expect(by("similar_root_cause").text).toContain("Cart total is null on empty carts");
    });

    it("leaves out bugs older than 90 days, a recurrence of a bug still open, and areas with one bug", async () => {
        const { db, bug, row } = await setup();
        await bug("p1", { area: "Search", environment: "Firefox", created_at: LONG_AGO(120) });
        await bug("p1", { area: "Search", environment: "Firefox", created_at: LONG_AGO(100) });
        const open = await bug("p1", { area: "Profile" });
        const me = await bug("p1", { area: "Search", environment: "Firefox 120" });
        db.run("INSERT INTO triage_matches (id, project_id, bug_id, candidate_id, kind, method, confidence, state, created_at) VALUES ('m1','p1',?,?,'exact','system',95,'proposed',?)", me, open, T0);
        expect(await historySignals(db.sql, "p1", row(me))).toEqual([]);
    });

    it("does not call a bug with only the same bare HTTP status a similar cause", async () => {
        const { bug, db, row } = await setup();
        await bug("p1", { title: "Saving the profile fails", area: "Profile", status: "closed", root_cause: "Avatar upload too large", actual: "500 Internal Server Error" });
        const me = await bug("p1", { title: "Applying a coupon fails", area: "Checkout", actual: "500 Internal Server Error" });
        expect(await historySignals(db.sql, "p1", row(me))).toEqual([]);
    });
});

describe("member history", () => {
    it("lists each assigned bug of the project with its category and status", async () => {
        const { db, bug } = await setup();
        await bug("p1", { assignee_id: "ann", category: "ui", status: "closed" });
        await bug("p1", {});
        await bug("p2", { assignee_id: "ben", category: "ui", status: "closed" });
        expect(await memberHistory(db.sql, "p1")).toEqual([{ assigneeId: "ann", category: "ui", status: "closed" }]);
    });
});
