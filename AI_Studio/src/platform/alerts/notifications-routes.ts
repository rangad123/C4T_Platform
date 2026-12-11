/**
 * A person's in-app notifications, for the bell in the top bar (notification-store.ts). Own rows only: every query is keyed by the
 * signed-in person. Without a person (open access, the access key) the list is empty.
 *
 *   GET  /api/notifications?unread=1&limit=20   → { items: Notification[], unread }
 *   POST /api/notifications/read {ids?, all?}   → { unread }
 */
import { z } from "zod";
import { userIdOf } from "../auth/access.js";
import { NotificationStore } from "./notification-store.js";
import { parsePlain } from "../projects/routes.js";
import type { RouteCtx } from "../routes/types.js";

const LIMIT = "limit must be a number from 1 to 50.";
const ListQuery = z.object({ unread: z.enum(["0", "1"]).optional(), limit: z.coerce.number({ message: LIMIT }).int(LIMIT).min(1, LIMIT).max(50, LIMIT).default(20) });
const ReadBody = z
    .object({ ids: z.array(z.string().min(1).max(64)).max(200, "Mark at most 200 notifications at once.").optional(), all: z.literal(true).optional() })
    .strict()
    .refine((b) => b.all || b.ids, "Send the ids to mark read, or all: true.");

export function registerNotificationRoutes({ app, p }: RouteCtx): void {
    const store = new NotificationStore(p.sql);

    app.get("/api/notifications", async (req) => {
        const q = parsePlain(ListQuery, req.query);
        const id = userIdOf(req);
        if (!id) return { items: [], unread: 0 };
        return store.list(id, { unreadOnly: q.unread === "1", limit: q.limit });
    });

    app.post("/api/notifications/read", async (req) => {
        const body = parsePlain(ReadBody, req.body);
        const id = userIdOf(req);
        if (!id) return { unread: 0 };
        return { unread: await store.markRead(id, body.all ? { all: true } : { ids: body.ids ?? [] }) };
    });
}
