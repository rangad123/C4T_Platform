/**
 * Seen elsewhere (triage/crossproject.ts): the same defect in another Bug Triage project of the same organisation the person can see.
 * Another organisation never; a project the person cannot see never; a project without an organisation is never compared.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { Db } from "../../../src/platform/db/db.js";
import { seenElsewhere } from "../../../src/platform/triage/crossproject.js";
import { extractFacts } from "../../../src/platform/triage/extract.js";
import { TriageStore } from "../../../src/platform/triage/store.js";

const T0 = new Date().toISOString();
const CRASH = { title: "Checkout crashes", actual: "TypeError: Cannot read properties of undefined (reading 'total')\n    at Cart.sum (cart.js:10:5)", steps: "1. Open /checkout\n2. Press Pay" };
const db = new Db(":memory:");
const store = new TriageStore(db.sql);
const ids: Record<string, string> = {};

beforeAll(async () => {
    db.run("INSERT INTO users (id, email, name, created_at, role, status) VALUES ('u', 'u@people.example', 'U', ?, 'owner', 'active')", T0);
    for (const o of ["acme", "globex"]) db.run("INSERT INTO organizations (id, name, synced_at) VALUES (?, ?, ?)", o, o, T0);
    const project = (id: string, org: string | null, type = "triage") =>
        db.run("INSERT INTO projects (id, owner_id, name, created_at, updated_at, project_type, organization_id) VALUES (?,?,?,?,?,?,?)", id, "u", `Project ${id}`, T0, T0, type, org);
    project("mine", "acme");
    project("sister", "acme");
    project("hidden", "acme");
    project("rival", "globex");
    project("loose", null);
    project("loose2", null);
    for (const p of ["mine", "sister", "hidden", "rival", "loose", "loose2"]) ids[p] = await store.create(p, CRASH, "manual", null);
    ids.unrelated = await store.create("sister", { title: "Logo is blurry", actual: "The logo looks soft on retina screens." }, "manual", null);
});

const row = (id: string) => db.get("SELECT * FROM triage_bugs WHERE id = ?", id)!;

describe("seen elsewhere", () => {
    it("lists the same error in another visible project of the same organisation, and nothing else", async () => {
        const seen = await seenElsewhere(db.sql, "mine", row(ids.mine!), new Set(["mine", "sister", "rival"]));
        expect(seen).toEqual([{ projectId: "sister", projectName: "Project sister", bugId: ids.sister, ref: "BUG-1", title: "Checkout crashes", status: "new" }]);
    });

    it("never shows a project of the organisation the person cannot see", async () => {
        const all = await seenElsewhere(db.sql, "mine", row(ids.mine!), null);
        expect(all.map((s) => s.projectId).sort()).toEqual(["hidden", "sister"]);
        expect(await seenElsewhere(db.sql, "mine", row(ids.mine!), new Set(["mine"]))).toEqual([]);
    });

    it("reads the facts an analysis stored while the text is unchanged since, and the text again once it changed", async () => {
        const id = await store.create("sister", { title: "Pay page broken", actual: "It does not work." }, "manual", null);
        db.run("UPDATE triage_bugs SET profile_json = ?, analysed_hash = content_hash WHERE id = ?", JSON.stringify(extractFacts({ id, description: null, expected: null, environment: null, area: null, ...CRASH })), id);
        expect((await seenElsewhere(db.sql, "mine", row(ids.mine!), null)).map((s) => s.bugId)).toContain(id);
        db.run("UPDATE triage_bugs SET analysed_hash = 'older-text' WHERE id = ?", id);
        expect((await seenElsewhere(db.sql, "mine", row(ids.mine!), null)).map((s) => s.bugId)).not.toContain(id);
        db.run("DELETE FROM triage_bugs WHERE id = ?", id);
    });

    it("does not list a bug that only quotes the same bare HTTP status", async () => {
        const save = await store.create("mine", { title: "Saving the profile fails", actual: "500 Internal Server Error" }, "manual", null);
        const coupon = await store.create("sister", { title: "Applying a coupon fails", actual: "500 Internal Server Error" }, "manual", null);
        expect((await seenElsewhere(db.sql, "mine", row(save), null)).map((s) => s.bugId)).not.toContain(coupon);
        db.run("DELETE FROM triage_bugs WHERE id IN (?, ?)", save, coupon);
    });

    it("never compares a project without an organisation", async () => {
        expect(await seenElsewhere(db.sql, "loose", row(ids.loose!), null)).toEqual([]);
    });
});
