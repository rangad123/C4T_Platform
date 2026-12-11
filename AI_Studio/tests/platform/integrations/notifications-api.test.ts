/**
 * GET /api/notifications and POST /api/notifications/read (alerts/notifications-routes.ts): a signed-in person sees and marks only their own
 * rows; another person's id in `ids` is ignored; open access has an empty list.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "../../../src/config.js";
import { bootstrap, type Platform } from "../../../src/platform/bootstrap.js";
import { NotificationStore } from "../../../src/platform/alerts/notification-store.js";
import { buildServer } from "../../../src/platform/server.js";

type App = Awaited<ReturnType<typeof buildServer>>;

/** Keeps the session cookies and echoes the CSRF cookie on changes, like the web page. */
class Browser {
    jar = new Map<string, string>();
    constructor(private readonly app: App) {}
    async call(method: string, url: string, body?: unknown) {
        const cookie = [...this.jar].map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join("; ");
        const csrf = this.jar.get("aitp_csrf");
        const res = await this.app.inject({
            method: method as "GET",
            url,
            headers: { host: "localhost:80", ...(cookie ? { cookie } : {}), ...(csrf && method !== "GET" ? { "x-csrf-token": csrf, origin: "http://localhost:80" } : {}) },
            ...(body !== undefined ? { payload: body as object } : {}),
        });
        const set = res.headers["set-cookie"];
        for (const c of Array.isArray(set) ? set : set ? [set] : []) {
            const [pair] = c.split(";");
            const i = pair!.indexOf("=");
            this.jar.set(pair!.slice(0, i), decodeURIComponent(pair!.slice(i + 1)));
        }
        return { status: res.statusCode, body: res.body ? JSON.parse(res.body) : null };
    }
}

const dirs: string[] = [];
const apps: App[] = [];
const platforms: Platform[] = [];
const start = async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aitp-notif-"));
    dirs.push(dir);
    const p = bootstrap(loadConfig({ DATA_DIR: dir, SCHEDULER_ENABLED: "false", WORKER_EMBEDDED: "false", SECRET_KEY: "notif-test-secret-key-0123456789" }));
    const app = await buildServer(p);
    await app.ready();
    platforms.push(p);
    apps.push(app);
    return { p, app };
};

let p: Platform;
let olga: Browser;
let olgaId = "";

beforeAll(async () => {
    const s = await start();
    p = s.p;
    olga = new Browser(s.app);
    expect((await olga.call("POST", "/api/auth/setup", { email: "owner@example.com", name: "Olga", password: "a fine long password" })).status).toBe(201);
    olgaId = p.db.get<{ id: string }>("SELECT id FROM users WHERE email = 'owner@example.com'")!.id;
}, 60_000);

afterAll(async () => {
    for (const a of apps) await a.close();
    for (const pl of platforms) pl.db.close();
    for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
});

describe("a person's notifications", () => {
    it("lists only their own rows and marks only their own read", async () => {
        const store = new NotificationStore(p.sql);
        const first = await store.add({ userId: olgaId, kind: "assigned", title: "BUG-1 was assigned to you", href: "#/projects/x/triage/b1" });
        await store.add({ userId: olgaId, kind: "retest", title: "BUG-2 is ready for your retest" });
        const theirs = await store.add({ userId: "someone-else", kind: "assigned", title: "Not for Olga" });

        const list = await olga.call("GET", "/api/notifications?limit=20");
        expect(list.status).toBe(200);
        expect(list.body.unread).toBe(2);
        expect(list.body.items.map((n: { title: string }) => n.title)).toEqual(["BUG-2 is ready for your retest", "BUG-1 was assigned to you"]);

        const read = await olga.call("POST", "/api/notifications/read", { ids: [first, theirs] });
        expect(read).toEqual({ status: 200, body: { unread: 1 } });
        expect(await store.unreadCount("someone-else")).toBe(1);
        expect((await olga.call("GET", "/api/notifications?unread=1")).body.items.map((n: { title: string }) => n.title)).toEqual(["BUG-2 is ready for your retest"]);

        expect((await olga.call("POST", "/api/notifications/read", { all: true })).body).toEqual({ unread: 0 });
        expect(await store.unreadCount("someone-else")).toBe(1);
    });

    it("refuses a bad request with a sentence", async () => {
        expect((await olga.call("POST", "/api/notifications/read", {})).status).toBe(400);
        expect((await olga.call("GET", "/api/notifications?limit=500")).body.error).toBe("limit must be a number from 1 to 50.");
    });

    it("is empty under open access (nobody signed in)", async () => {
        const open = await start();
        await new NotificationStore(open.p.sql).add({ userId: "anyone", kind: "assigned", title: "Hidden" });
        const res = await open.app.inject({ method: "GET", url: "/api/notifications" });
        expect(JSON.parse(res.body)).toEqual({ items: [], unread: 0 });
    });
});
