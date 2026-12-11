/**
 * In-app notifications (the `notifications` table, migration slot 80): what the bell in the top bar lists. Generic: Bug Triage
 * writes them today (triage/notify.ts). A person only ever reads and marks their own rows.
 */
import { randomUUID } from "node:crypto";
import type { Sql } from "../db/sql.js";

/** Rows kept per person; adding one more deletes their oldest. */
export const NOTIFICATIONS_KEPT = 200;

export interface Notification {
    id: string;
    kind: string;
    title: string;
    body: string | null;
    href: string | null;
    projectId: string | null;
    readAt: string | null;
    createdAt: string;
}

export interface NewNotification {
    userId: string;
    projectId?: string | null;
    kind: string;
    title: string;
    body?: string | null;
    href?: string | null;
}

interface Row {
    id: string;
    kind: string;
    title: string;
    body: string | null;
    href: string | null;
    project_id: string | null;
    read_at: string | null;
    created_at: string;
}

// Strictly increasing within this process, so "newest first" and "delete the oldest" stay exact for rows made in the same millisecond.
let lastMs = 0;
const stamp = () => new Date((lastMs = Math.max(Date.now(), lastMs + 1))).toISOString();

const toNotification = (r: Row): Notification => ({ id: r.id, kind: r.kind, title: r.title, body: r.body, href: r.href, projectId: r.project_id, readAt: r.read_at, createdAt: r.created_at });

export class NotificationStore {
    constructor(private readonly sql: Sql) {}

    async add(n: NewNotification): Promise<string> {
        const id = randomUUID();
        await this.sql.run(
            "INSERT INTO notifications (id, user_id, project_id, kind, title, body, href, created_at) VALUES (?,?,?,?,?,?,?,?)",
            id,
            n.userId,
            n.projectId ?? null,
            n.kind,
            n.title,
            n.body ?? null,
            n.href ?? null,
            stamp(),
        );
        await this.sql.run(
            "DELETE FROM notifications WHERE user_id = ? AND id NOT IN (SELECT id FROM notifications WHERE user_id = ? ORDER BY created_at DESC, id DESC LIMIT ?)",
            n.userId,
            n.userId,
            NOTIFICATIONS_KEPT,
        );
        return id;
    }

    async list(userId: string, o: { unreadOnly?: boolean; limit: number }): Promise<{ items: Notification[]; unread: number }> {
        const rows = await this.sql.all<Row>(
            `SELECT id, kind, title, body, href, project_id, read_at, created_at FROM notifications WHERE user_id = ?${o.unreadOnly ? " AND read_at IS NULL" : ""} ORDER BY created_at DESC, id DESC LIMIT ?`,
            userId,
            o.limit,
        );
        return { items: rows.map(toNotification), unread: await this.unreadCount(userId) };
    }

    async unreadCount(userId: string): Promise<number> {
        return Number((await this.sql.get<{ n: number }>("SELECT COUNT(*) AS n FROM notifications WHERE user_id = ? AND read_at IS NULL", userId))?.n ?? 0);
    }

    /** Marks the person's own rows read (the given ids, or all); another person's id is simply not matched. Returns the unread count. */
    async markRead(userId: string, which: { ids: string[] } | { all: true }): Promise<number> {
        const t = new Date().toISOString();
        if ("all" in which) await this.sql.run("UPDATE notifications SET read_at = ? WHERE user_id = ? AND read_at IS NULL", t, userId);
        else if (which.ids.length) {
            await this.sql.run(`UPDATE notifications SET read_at = ? WHERE user_id = ? AND read_at IS NULL AND id IN (${which.ids.map(() => "?").join(",")})`, t, userId, ...which.ids);
        }
        return this.unreadCount(userId);
    }
}
