/**
 * Bug Triage notifications: the rules R1-R4 (triage/notify-rules.ts) and who notifyTriage tells for each event (triage/notify.ts),
 * on a real in-memory database.
 */
import { describe, expect, it } from "vitest";
import { Db } from "../../../src/platform/db/db.js";
import { NotificationStore } from "../../../src/platform/alerts/notification-store.js";
import { applyRules, recipientsOf, UNREAD_CAP } from "../../../src/platform/triage/notify-rules.js";
import { notifyTriage } from "../../../src/platform/triage/notify.js";

const base = { actorId: null, unreadSame: new Set<string>(), criticalBefore: new Set<string>(), unreadInProject: new Map<string, number>() };

describe("the rules", () => {
    it("R1: never the person who acted", () => {
        expect(applyRules({ ...base, event: "assigned", actorId: "ann", candidates: ["ann", "ben"] })).toEqual({ sent: ["ben"], skipped: [{ userId: "ann", rule: "R1" }] });
    });

    it("R2: no repeat while an identical notice is unread", () => {
        expect(applyRules({ ...base, event: "reopened", candidates: ["ann", "ben"], unreadSame: new Set(["ann"]) }).skipped).toEqual([{ userId: "ann", rule: "R2" }]);
    });

    it("R3: critical once per bug, even after the first was read", () => {
        const r = applyRules({ ...base, event: "critical", candidates: ["ann", "ben"], criticalBefore: new Set(["ann"]) });
        expect(r).toEqual({ sent: ["ben"], skipped: [{ userId: "ann", rule: "R3" }] });
    });

    it("R4: at most 10 unread per person and project, except critical and assigned", () => {
        expect(UNREAD_CAP).toBe(10);
        const unreadInProject = new Map([
            ["ann", 10],
            ["ben", 9],
        ]);
        expect(applyRules({ ...base, event: "duplicates", candidates: ["ann", "ben"], unreadInProject })).toEqual({ sent: ["ben"], skipped: [{ userId: "ann", rule: "R4" }] });
        expect(applyRules({ ...base, event: "assigned", candidates: ["ann"], unreadInProject }).sent).toEqual(["ann"]);
        expect(applyRules({ ...base, event: "critical", candidates: ["ann"], unreadInProject }).sent).toEqual(["ann"]);
    });

    it("names the people of each event", () => {
        const f = { targetUserId: "tia", assigneeId: "ava", retesterId: "rex", approvers: ["amy", "alf"], runStarter: "sam" };
        expect(recipientsOf("assigned", f)).toEqual(["tia"]);
        expect(recipientsOf("retest", f)).toEqual(["tia"]);
        expect(recipientsOf("reopened", f)).toEqual(["ava", "rex"]);
        for (const e of ["critical", "duplicates", "awaiting_review"] as const) expect(recipientsOf(e, f)).toEqual(["amy", "alf"]);
        expect(recipientsOf("run_finished", f)).toEqual(["sam"]);
    });
});

describe("notifyTriage", () => {
    const setup = () => {
        const db = new Db(":memory:");
        const t = "2026-12-01T00:00:00.000Z";
        for (const [id, role] of [
            ["admin", "editor"],
            ["dev", "editor"],
            ["qa", "editor"],
            ["gone", "editor"],
        ]) {
            db.run("INSERT INTO users (id, email, name, created_at, role, status) VALUES (?,?,?,?,?,?)", id, `${id}@example.com`, id, t, role, id === "gone" ? "disabled" : "active");
        }
        db.run("INSERT INTO projects (id, owner_id, name, created_at, updated_at, project_type) VALUES ('p1', 'admin', 'Shop', ?, ?, 'triage')", t, t);
        db.run("INSERT INTO user_projects (user_id, project_id, role, created_at, project_admin) VALUES ('admin', 'p1', 'editor', ?, 1), ('dev', 'p1', 'editor', ?, 0), ('gone', 'p1', 'editor', ?, 1)", t, t, t);
        db.run(
            "INSERT INTO triage_bugs (id, project_id, number, source, title, content_hash, status, severity, assignee_id, retester_id, created_at, updated_at) VALUES ('b1', 'p1', 7, 'manual', 'Checkout fails', 'h', 'assigned', 'critical', 'dev', 'qa', ?, ?)",
            t,
            t,
        );
        return { db, store: new NotificationStore(db.sql) };
    };

    it("tells the assignee, with a link to the bug, and never the person who assigned", async () => {
        const { db, store } = setup();
        await notifyTriage(db.sql, { projectId: "p1", bugId: "b1", event: "assigned", actorId: "admin", targetUserId: "dev" });
        await notifyTriage(db.sql, { projectId: "p1", bugId: "b1", event: "assigned", actorId: "admin", targetUserId: "admin" });
        expect((await store.list("dev", { limit: 5 })).items).toEqual([expect.objectContaining({ kind: "assigned", title: "BUG-7 was assigned to you", body: "Checkout fails", href: "#/projects/p1/triage/b1", projectId: "p1" })]);
        expect(await store.unreadCount("admin")).toBe(0);
    });

    it("tells the assignee and the retester of a reopen, once while unread", async () => {
        const { db, store } = setup();
        await notifyTriage(db.sql, { projectId: "p1", bugId: "b1", event: "reopened", actorId: "admin" });
        await notifyTriage(db.sql, { projectId: "p1", bugId: "b1", event: "reopened", actorId: "admin" });
        expect(await store.unreadCount("dev")).toBe(1);
        expect(await store.unreadCount("qa")).toBe(1);
    });

    it("tells active Project Admins about a critical bug once, and only when it is critical", async () => {
        const { db, store } = setup();
        await notifyTriage(db.sql, { projectId: "p1", bugId: "b1", event: "critical", actorId: null });
        await store.markRead("admin", { all: true });
        await notifyTriage(db.sql, { projectId: "p1", bugId: "b1", event: "critical", actorId: null });
        expect((await store.list("admin", { limit: 5 })).items.map((n) => n.title)).toEqual(["Critical bug BUG-7: Checkout fails"]);
        expect(await store.unreadCount("gone")).toBe(0);
        expect(await store.unreadCount("dev")).toBe(0);

        db.run("UPDATE triage_bugs SET severity = 'low', priority = 'P2' WHERE id = 'b1'");
        db.run("DELETE FROM notifications");
        await notifyTriage(db.sql, { projectId: "p1", bugId: "b1", event: "critical", actorId: null });
        expect(await store.unreadCount("admin")).toBe(0);
    });

    it("tells Project Admins about duplicates where the bug is the candidate of the pair", async () => {
        const { db, store } = setup();
        const t = "2026-12-01T00:00:00.000Z";
        db.run("INSERT INTO triage_bugs (id, project_id, number, source, title, content_hash, status, created_at, updated_at) VALUES ('b2', 'p1', 8, 'manual', 'Checkout broken', 'h2', 'new', ?, ?)", t, t);
        db.run("INSERT INTO triage_matches (id, project_id, bug_id, candidate_id, kind, method, state, created_at) VALUES ('m1', 'p1', 'b2', 'b1', 'likely', 'system', 'proposed', ?)", t);
        await notifyTriage(db.sql, { projectId: "p1", bugId: "b1", event: "duplicates", actorId: null });
        expect(await store.unreadCount("admin")).toBe(1);
    });

    it("tells the run's starter when the run finishes, even when named as the actor", async () => {
        const { db, store } = setup();
        db.run("INSERT INTO triage_runs (id, project_id, status, total, done, failed, started_by, created_at) VALUES ('r1', 'p1', 'done', 3, 3, 0, 'dev', ?)", "2026-12-01T00:00:00.000Z");
        await notifyTriage(db.sql, { projectId: "p1", runId: "r1", event: "run_finished", actorId: "dev" });
        expect((await store.list("dev", { limit: 5 })).items).toEqual([expect.objectContaining({ title: "AI triage finished in Shop", body: "3 bugs analysed.", href: "#/projects/p1" })]);
    });

    it("never throws, even when the tables are gone", async () => {
        const { db } = setup();
        db.run("DROP TABLE notifications");
        await expect(notifyTriage(db.sql, { projectId: "p1", bugId: "b1", event: "assigned", actorId: null, targetUserId: "dev" })).resolves.toBeUndefined();
    });
});
