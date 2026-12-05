/**
 * In-app notifications (notification-store.ts): a person reads and marks only their own rows, and keeps at most 200.
 */
import { describe, expect, it } from "vitest";
import { Db } from "../src/platform/db.js";
import { NotificationStore, NOTIFICATIONS_KEPT } from "../src/platform/notification-store.js";

const fresh = () => new NotificationStore(new Db(":memory:").sql);

describe("NotificationStore", () => {
    it("lists a person's own rows, newest first, with their unread count", async () => {
        const s = fresh();
        await s.add({ userId: "ann", kind: "assigned", title: "First", href: "#/a" });
        await s.add({ userId: "ann", kind: "retest", title: "Second", body: "Retest it" });
        await s.add({ userId: "ben", kind: "assigned", title: "Ben's" });
        const { items, unread } = await s.list("ann", { limit: 20 });
        expect(items.map((n) => n.title)).toEqual(["Second", "First"]);
        expect(items[0]).toMatchObject({ kind: "retest", body: "Retest it", href: null, readAt: null, projectId: null });
        expect(unread).toBe(2);
        expect((await s.list("ann", { limit: 1 })).items.map((n) => n.title)).toEqual(["Second"]);
    });

    it("marks only the person's own rows read: another person's id is ignored", async () => {
        const s = fresh();
        const mine = await s.add({ userId: "ann", kind: "assigned", title: "Mine" });
        await s.add({ userId: "ann", kind: "assigned", title: "Also mine" });
        const theirs = await s.add({ userId: "ben", kind: "assigned", title: "Ben's" });
        expect(await s.markRead("ann", { ids: [mine, theirs] })).toBe(1);
        expect(await s.unreadCount("ben")).toBe(1);
        expect((await s.list("ann", { unreadOnly: true, limit: 20 })).items.map((n) => n.title)).toEqual(["Also mine"]);
        expect(await s.markRead("ann", { all: true })).toBe(0);
        expect(await s.unreadCount("ben")).toBe(1);
    });

    it("keeps the newest 200 rows per person and deletes the oldest", async () => {
        const s = fresh();
        for (let i = 1; i <= NOTIFICATIONS_KEPT + 3; i++) await s.add({ userId: "ann", kind: "assigned", title: `N${i}` });
        await s.add({ userId: "ben", kind: "assigned", title: "Ben's" });
        const all = (await s.list("ann", { limit: 1000 })).items;
        expect(NOTIFICATIONS_KEPT).toBe(200);
        expect(all).toHaveLength(200);
        expect(all[0]!.title).toBe("N203");
        expect(all.at(-1)!.title).toBe("N4");
        expect(await s.unreadCount("ben")).toBe(1);
    });
});
