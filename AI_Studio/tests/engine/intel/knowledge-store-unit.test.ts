/**
 * Shared page knowledge (platform/knowledge/store.ts, engine/memory/knowledge.ts): a crawl's pages accumulate across runs, a later crawl
 * gets them back in the KnownPages / KnownApis wire shape, a change to one page touches only that page, stale rows reach the engine with
 * their probes due again, a refresh marks exactly the page asked for, and "Forget what we learned" clears it. Expected values come from
 * DESIGN.md §2–§5, not from a run of the code.
 */
import { describe, expect, it } from "vitest";
import { DETECTOR, freshnessOf, localeOf, NOT_SEEN_DAYS } from "../../../src/engine/memory/knowledge.js";
import { pageFingerprint } from "../../../src/engine/memory/distill.js";
import { MAX_REUSES } from "../../../src/engine/memory/probe-reuse.js";
import { Db } from "../../../src/platform/db/db.js";
import { accessContextOf, KnowledgeStore, MAX_ROWS_PER_PROJECT } from "../../../src/platform/knowledge/store.js";
import { forgetMemory } from "../../../src/platform/knowledge/memory-store.js";
import { api, model, ORIGIN, page } from "../../fixtures/knowledge-model.js";

const at = "2026-11-20T10:00:00.000Z";

function setup() {
    const db = new Db(":memory:");
    db.run("INSERT INTO users (id, email, name, created_at, role, status) VALUES (?,?,?,?,?,?)", "u-1", "one@people.example", "One", at, "owner", "active");
    for (const p of ["p1", "p2"]) db.run("INSERT INTO projects (id, owner_id, name, created_at, updated_at) VALUES (?,?,?,?,?)", p, "u-1", p, at, at);
    db.run("INSERT INTO applications (id, project_id, url, origin, config_json, created_at) VALUES (?,?,?,?,?,?)", "a1", "p1", `${ORIGIN}/`, ORIGIN, "{}", at);
    const job = (id: string, createdAt: string) =>
        db.run("INSERT INTO generation_jobs (id, project_id, application_id, status, options_json, progress_json, counters_json, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?)", id, "p1", "a1", "COMPLETED", "{}", "{}", "{}", createdAt, createdAt);
    let clock = new Date("2026-11-21T09:00:00.000Z");
    const store = new KnowledgeStore(db.sql, () => clock);
    return { db, store, job, tick: (iso: string) => (clock = new Date(iso)) };
}

const V = "visitor" as const;
const rec = (store: KnowledgeStore, m: ReturnType<typeof model>, jobId = "j1", access: "visitor" | `main:${string}` = V) => store.recordCrawl("p1", m, { jobId, access, secrets: [] });
const key = (path: string) => `${ORIGIN}${path}`;

describe("shared page knowledge: record and reuse", () => {
    it("gives a later crawl the recorded pages with their probes, fingerprints and navigation edge, shallowest first", async () => {
        const { store, job } = setup();
        job("j1", "2026-11-21T08:00:00.000Z");
        const cart = page("/cart", { interactions: [{ control: "Load more", method: "GET", path: "/api/cart/items" }] });
        const m = model([page("/"), cart], { apis: [api("GET", "/api/cart/items"), api("GET", "/api/promo", { usedIn: ["/cart"] }), api("GET", "/api/doc", { source: "openapi" })] });
        expect(await rec(store, m)).toEqual({ added: 2, validated: 0, changed: 0, gone: 0 });
        const known = await store.knownPages("p1", ORIGIN, V);
        expect(known?.origin).toBe(ORIGIN);
        expect(known?.pages.map((p) => p.url)).toEqual([key("/"), key("/cart")]);
        const k = known!.pages[1]!;
        expect(k.fp).toBe(pageFingerprint(cart));
        expect(k.probedAt).toBe(at);
        expect(k.reuses).toBe(0);
        expect(k.probes.menus).toEqual([{ name: "Main", items: ["Shop", "Cart"] }]);
        expect(k.probes.revealed).toEqual(["menu item on /cart"]);
        // KnownPage.apis keeps its meaning: what the page's probes made it call.
        expect(k.apis.map((a) => a.path)).toEqual(["/api/cart/items"]);
        expect(k.via).toEqual({ from: "/", label: "Go to /cart" });
        // KnownApis: every captured endpoint the pages caused, never the OpenAPI operations.
        expect((await store.knownApis("p1", ORIGIN, V))?.apis.map((a) => a.path).sort()).toEqual(["/api/cart/items", "/api/promo"]);
        // The same model saved again by the same job (saveModel runs 2-3 times) only confirms.
        expect(await rec(store, m)).toEqual({ added: 0, validated: 2, changed: 0, gone: 0 });
    });

    it("keeps pages a smaller crawl did not visit, and a change to one page leaves the others' fingerprints, probes and change date alone", async () => {
        const { store, tick } = setup();
        await rec(store, model([page("/"), page("/cart"), page("/checkout"), page("/help")]));
        const before = await store.pages("p1");
        tick("2026-11-22T09:00:00.000Z");
        const changed = page("/checkout", { headings: ["Pay now"], probedAt: "2026-11-22T08:59:00.000Z", menus: [{ name: "Pay", items: ["Card"] }] });
        expect(await rec(store, model([page("/"), page("/cart"), changed]), "j2")).toEqual({ added: 0, validated: 2, changed: 1, gone: 0 });
        const after = new Map((await store.pages("p1")).map((r) => [r.pageKey, r]));
        const was = new Map(before.map((r) => [r.pageKey, r]));
        expect(after.size).toBe(4);
        // /help was not in the crawl: untouched.
        expect(after.get(key("/help"))).toEqual(was.get(key("/help")));
        for (const p of ["/", "/cart"]) {
            const r = after.get(key(p))!;
            expect(r.validatedAt).toBe("2026-11-22T09:00:00.000Z");
            expect(r.fp).toBe(was.get(key(p))!.fp);
            expect(r.probes).toEqual(was.get(key(p))!.probes);
            expect(r.changedAt).toBeUndefined();
        }
        const c = after.get(key("/checkout"))!;
        expect(c.changedAt).toBe("2026-11-22T09:00:00.000Z");
        expect(c.firstSeenAt).toBe("2026-11-21T09:00:00.000Z");
        expect(c.fp).toBe(pageFingerprint(changed));
        expect(c.probes?.menus).toEqual([{ name: "Pay", items: ["Card"] }]);
    });

    it("marks a page that no longer opens on its own row only, and leaves it out of the crawl's start pages", async () => {
        const { store } = setup();
        await rec(store, model([page("/"), page("/old")]));
        expect(await rec(store, model([page("/"), page("/old", { status: 404, type: "error", headings: ["Not found"] })]), "j2")).toMatchObject({ gone: 1, validated: 1 });
        const rows = new Map((await store.pages("p1")).map((r) => [r.pageKey, r]));
        expect(rows.get(key("/old"))?.staleReason).toBe("no longer opens (HTTP 404)");
        expect(rows.get(key("/"))?.staleReason).toBeUndefined();
        expect((await store.knownPages("p1", ORIGIN, V))?.pages.map((p) => p.url)).toEqual([key("/")]);
    });

    it("keeps a 401/403 as an access boundary for that access context, with no page content", async () => {
        const { store } = setup();
        await rec(store, model([page("/"), page("/admin", { status: 403, title: "Forbidden", headings: ["You may not"], links: [{ text: "x", href: `${ORIGIN}/admin/users` }] })]));
        const row = (await store.pages("p1")).find((r) => r.pageKey === key("/admin"))!;
        expect(row.staleReason).toBe("refused for this sign-in (HTTP 403)");
        expect(row.structure).toEqual({ title: "", headings: [], forms: [], components: [], links: [] });
        expect(row.title).toBe("");
        expect(row.probes).toBeUndefined();
        expect((await store.counts("p1")).staleBy.refused).toBe(1);
        expect((await store.knownPages("p1", ORIGIN, V))?.pages.map((p) => p.url)).toEqual([key("/")]);
    });

    it("refreshes exactly the page asked for: its probes are due again until a crawl really probes it", async () => {
        const { store, tick } = setup();
        await rec(store, model([page("/"), page("/cart"), page("/help")]));
        expect(await store.refresh("p1", { pageKey: key("/cart") }, "refresh asked")).toBe(1);
        const reuses = async () => Object.fromEntries((await store.knownPages("p1", ORIGIN, V))!.pages.map((p) => [new URL(p.url).pathname, p.reuses]));
        expect(await reuses()).toEqual({ "/": 0, "/cart": MAX_REUSES, "/help": 0 });
        // A crawl that took the earlier results for /cart (reusedFrom) does not clear it...
        tick("2026-11-22T09:00:00.000Z");
        await rec(store, model([page("/cart", { reusedFrom: { at }, reuses: 1 })]), "j2");
        expect((await reuses())["/cart"]).toBe(MAX_REUSES);
        // ...nor one that did not probe it at all (a captcha page: no probe results)...
        await rec(store, model([page("/cart", { probedAt: undefined })]), "j3");
        expect((await reuses())["/cart"]).toBe(MAX_REUSES);
        // ...one that really probed it does.
        await rec(store, model([page("/cart", { probedAt: "2026-11-22T09:00:00.000Z" })]), "j4");
        expect((await reuses())["/cart"]).toBe(0);
        expect(await store.refresh("p1", {}, "refresh asked")).toBe(3);
        expect(await store.refresh("p2", {}, "refresh asked")).toBe(0);
    });

    it("gives the API agent the union over earlier crawls, more than the latest one captured", async () => {
        const { store } = setup();
        await rec(store, model([page("/"), page("/orders")], { apis: [api("GET", "/api/orders", { usedIn: ["/orders"] }), api("GET", "/api/me", { usedIn: ["/"] })] }));
        await rec(store, model([page("/")], { apis: [api("GET", "/api/me", { usedIn: ["/"] })] }), "j2");
        expect((await store.knownApis("p1", ORIGIN, V))?.apis.map((a) => `${a.method} ${a.path}`).sort()).toEqual(["GET /api/me", "GET /api/orders"]);
    });

    it("serves stale rows as due for probing: another page reader version, or not seen for NOT_SEEN_DAYS", async () => {
        const { db, store, tick } = setup();
        await rec(store, model([page("/"), page("/old-reader")]));
        // As if the page reader changed after this row was written.
        db.run("UPDATE page_knowledge SET detector = ? WHERE page_key = ?", DETECTOR - 1, key("/old-reader"));
        const rows = async () => Object.fromEntries((await store.knownPages("p1", ORIGIN, V))!.pages.map((p) => [new URL(p.url).pathname, p.reuses]));
        expect(await rows()).toEqual({ "/": 0, "/old-reader": MAX_REUSES });
        tick(new Date(Date.parse("2026-11-21T09:00:00.000Z") + (NOT_SEEN_DAYS + 1) * 86_400_000).toISOString());
        expect(await rows()).toEqual({ "/": MAX_REUSES, "/old-reader": MAX_REUSES });
        expect(await store.knownApis("p1", ORIGIN, V)).toBeUndefined();
        expect((await store.counts("p1")).fresh).toBe(0);
    });

    it("keeps nothing from a crawl without page understanding: the rows a full reader wrote stay as they were", async () => {
        const { store, tick } = setup();
        await rec(store, model([page("/"), page("/cart")]));
        const before = await store.pages("p1");
        tick("2026-11-22T09:00:00.000Z");
        // What a crawl with page understanding off reads: no reader version, fewer fields, no probes.
        const thin = (path: string) => page(path, { discovery: undefined, probedAt: undefined, menus: [], revealed: [], components: [] });
        expect(await rec(store, model([thin("/"), thin("/cart"), thin("/new")]), "j2")).toEqual({ added: 0, validated: 0, changed: 0, gone: 0 });
        expect(await store.pages("p1")).toEqual(before);
    });

    it("counts the project's pages, the same whoever asks: a page seen signed in and as a visitor is one page", async () => {
        const { store, tick } = setup();
        await rec(store, model([page("/"), page("/cart")]), "j1");
        tick("2026-11-22T09:00:00.000Z");
        await rec(store, model([page("/"), page("/cart", { headings: ["New cart"] })]), "j2", accessContextOf("p1", { signedIn: true, username: "alice" }));
        expect(await store.counts("p1")).toMatchObject({ pages: 2, routes: 2, fresh: 2, stale: 0, signedIn: 2, visitor: 2, updatedAt: "2026-11-22T09:00:00.000Z", updatedByJob: "j2" });
        expect(await store.counts("p2")).toMatchObject({ pages: 0, fresh: 0, stale: 0, updatedAt: null, updatedByJob: null });
        expect(await store.any("p1")).toBe(true);
        expect(await store.any("p2")).toBe(false);
    });

    it("keeps at most MAX_ROWS_PER_PROJECT rows, dropping the least recently confirmed", async () => {
        const { store, tick } = setup();
        await rec(store, model(Array.from({ length: MAX_ROWS_PER_PROJECT }, (_, i) => page(`/p${i}`))));
        tick("2026-11-22T09:00:00.000Z");
        await rec(store, model([page("/p7"), page("/new")]), "j2");
        const keys = (await store.pages("p1")).map((r) => r.pageKey);
        expect(keys).toHaveLength(MAX_ROWS_PER_PROJECT);
        expect(keys).toContain(key("/new"));
        expect(keys).toContain(key("/p7"));
    });

    it("never drops a page the same crawl just recorded, even when that crawl alone is over the cap", async () => {
        const { store } = setup();
        await rec(store, model(Array.from({ length: MAX_ROWS_PER_PROJECT + 1 }, (_, i) => page(`/p${i}`))));
        expect(await store.pages("p1")).toHaveLength(MAX_ROWS_PER_PROJECT + 1);
    });

    it("is cleared by Forget what we learned, for that project only", async () => {
        const { db, store } = setup();
        await rec(store, model([page("/")]));
        await store.recordCrawl("p2", model([page("/")]), { jobId: "j9", access: V, secrets: [] });
        expect(forgetMemory(db, "p1")).toBeGreaterThan(0);
        expect(await store.pages("p1")).toEqual([]);
        expect(await store.pages("p2")).toHaveLength(1);
    });

    it("never throws while recording: a failure is a warning", async () => {
        const { store } = setup();
        const r = await store.recordCrawl("no-such-project", model([page("/")]), { jobId: "j1", access: V, secrets: [] });
        expect(r.warning).toMatch(/could not be kept/);
    });
});

describe("knowledge identity and freshness helpers", () => {
    it("names the access context without the username", () => {
        const alice = accessContextOf("p1", { signedIn: true, username: "alice" });
        expect(alice).toMatch(/^main:[0-9a-f]{12}$/);
        expect(alice).not.toContain("alice");
        expect(accessContextOf("p1", { signedIn: true, username: "bob" })).not.toBe(alice);
        expect(accessContextOf("p2", { signedIn: true, username: "alice" })).not.toBe(alice);
        expect(accessContextOf("p1", { signedIn: true, savedSession: true })).toBe("main:saved");
        expect(accessContextOf("p1", { signedIn: false, username: "alice" })).toBe("visitor");
    });

    it("reads the locale from the first path segment only", () => {
        expect(localeOf("/de/shop")).toBe("de");
        expect(localeOf("/en-GB/")).toBe("en-GB");
        expect(localeOf("/shop/de")).toBe("");
        expect(localeOf("/")).toBe("");
        expect(localeOf("/api")).toBe("");
    });

    it("says why a row is stale", () => {
        const now = new Date("2026-11-21T09:00:00.000Z");
        const ok = { detector: DETECTOR, validatedAt: "2026-11-20T09:00:00.000Z", status: 200 };
        expect(freshnessOf(ok, now)).toEqual({ fresh: true });
        expect(freshnessOf({ ...ok, staleReason: "refresh asked on 2026-11-20" }, now)).toEqual({ fresh: false, kind: "refresh", reason: "refresh asked on 2026-11-20" });
        expect(freshnessOf({ ...ok, status: 500 }, now)).toEqual({ fresh: false, kind: "gone", reason: "no longer opens (HTTP 500)" });
        expect(freshnessOf({ ...ok, status: 403 }, now)).toEqual({ fresh: false, kind: "refused", reason: "refused for this sign-in (HTTP 403)" });
        // A refresh asked on a refused page: it is still refused.
        expect(freshnessOf({ ...ok, status: 401, staleReason: "refresh asked on 2026-11-20" }, now)).toMatchObject({ kind: "refused" });
        expect(freshnessOf({ ...ok, detector: 1 }, now)).toMatchObject({ fresh: false, kind: "detector" });
        expect(freshnessOf({ ...ok, validatedAt: "2026-10-01T09:00:00.000Z" }, now)).toEqual({ fresh: false, kind: "notSeen", reason: `not seen for more than ${NOT_SEEN_DAYS} days` });
    });
});
