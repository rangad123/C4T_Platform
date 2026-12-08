/**
 * What a triage run reads of a project's past (triage/history.ts): reopens (rows of one action count once), and who fixed which kind of bug.
 */
import { describe, expect, it } from "vitest";
import { Db } from "../src/platform/db.js";
import { memberHistory, reopenEvents } from "../src/platform/triage/history.js";
import { TriageStore } from "../src/platform/triage/store.js";

const T0 = new Date().toISOString();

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
    return { db, store, bug };
}

describe("reopen events", () => {
    it("counts rows of one action (seconds apart) once, and separate reopens apart", () => {
        expect(reopenEvents([])).toBe(0);
        expect(reopenEvents(["2026-12-01T10:00:00Z", "2026-12-01T10:00:03Z"])).toBe(1);
        expect(reopenEvents(["2026-12-01T10:00:00Z", "2026-12-02T10:00:00Z", "2026-12-03T10:00:00Z"])).toBe(3);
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
