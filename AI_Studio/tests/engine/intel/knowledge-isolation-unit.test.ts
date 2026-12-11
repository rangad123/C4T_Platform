/**
 * Sensitive data stays out of the shared page knowledge (DESIGN.md §4.3, programme rule 10), through the real write path: a job's
 * RepoSink.saveModel records the crawl under the access context of the project's sign-in. A model carrying the run's password and token,
 * an e-mail address, page text and an admin-only page that only a test account reached is recorded; no column of any row holds a
 * planted value, the admin page or the username, and a signed-out crawl, another account and another project get nothing back.
 */
import { describe, expect, it } from "vitest";
import { Db } from "../../../src/platform/db/db.js";
import { accessContextOf, KnowledgeStore } from "../../../src/platform/knowledge/store.js";
import { DEFAULT_JOB_OPTIONS, Repo } from "../../../src/platform/repo.js";
import { RepoSink } from "../../../src/platform/runs/repo-sink.js";
import { SecretBox } from "../../../src/platform/secrets/secrets.js";
import type { ArtifactStore } from "../../../src/platform/storage/storage.js";
import { api, model, ORIGIN, page } from "../../fixtures/knowledge-model.js";

const PASSWORD = "Sup3rS3cretPass!";
const TOKEN = "tok_live_9f8e7d6c5b4a3210";
const EMAIL = "alice.customer@mail.example";
const USERNAME = "alice-login";

async function recorded() {
    const db = new Db(":memory:");
    const repo = new Repo(db, new SecretBox("", "a-test-secret-key-of-enough-length"));
    const projectId = String(repo.createProject({ name: "Shop" }).id);
    const otherProject = String(repo.createProject({ name: "Other" }).id);
    const appId = repo.createApplication(projectId, `${ORIGIN}/`, {}, { username: USERNAME, password: PASSWORD, apiToken: TOKEN });
    const job = await repo.createJob(projectId, appId, DEFAULT_JOB_OPTIONS);
    const sink = new RepoSink(repo, {} as ArtifactStore, { id: job.id, projectId, applicationId: appId });
    sink.addSecrets([PASSWORD, TOKEN]);
    const search = page("/search", {
        url: `${ORIGIN}/search?q=${encodeURIComponent(PASSWORD)}&token=${TOKEN}`,
        path: `/search?q=${PASSWORD}&token=${TOKEN}`,
        title: `Results for ${EMAIL}`,
        headings: [`Welcome back ${EMAIL}`],
        aria: `- textbox "password" value "${PASSWORD}"`,
        text: `Signed in as ${EMAIL}, your order total is 99.00`,
        links: [{ text: "Again", href: `${ORIGIN}/search?q=${PASSWORD}&token=${TOKEN}` }],
        forms: [{ purpose: "other", fields: [{ type: "password", name: "pw", required: true, validation: { check: "minLength", message: `Too short, ${PASSWORD} is not allowed` } }] }],
        interactions: [{ control: "Load", method: "GET", path: "/api/orders" }],
    });
    const m = model([page("/"), search], {
        authentication: { required: true, loggedIn: true, mechanisms: ["form"] },
        apis: [api("GET", "/api/orders", { examplePath: `/api/orders?email=${EMAIL}&token=${TOKEN}`, sampleRequestBody: { password: PASSWORD, email: EMAIL } })],
        rolePages: [{ ...page("/admin/secret", { title: "Admin console", headings: ["Admin only"] }), reachedBy: ["admin"] }],
        navigation: [{ from: "/", to: "/search", label: `Search ${EMAIL}` }],
    });
    await sink.saveModel(m);
    await sink.writes.flush();
    return { db, projectId, otherProject, store: new KnowledgeStore(db.sql) };
}

describe("shared page knowledge keeps sensitive data out", () => {
    it("stores no planted secret, e-mail, username, page text or admin-only page in any column of any row", async () => {
        const { db, projectId, store } = await recorded();
        const rows = db.all("SELECT * FROM page_knowledge");
        expect(rows.length).toBe(2);
        const all = JSON.stringify(rows);
        for (const planted of [PASSWORD, encodeURIComponent(PASSWORD), TOKEN, EMAIL, USERNAME, "/admin/secret", "Admin only", "visible text", "order total", "aria of"]) expect(all).not.toContain(planted);
        // The structure is still there, masked.
        expect((await store.pages(projectId)).find((r) => r.pageKey.includes("/search"))?.structure.forms).toHaveLength(1);
        expect(db.all("SELECT * FROM knowledge_claims")).toEqual([]);
    });

    it("has no column that could hold a credential, a cookie, storage state or a person", () => {
        const db = new Db(":memory:");
        const names = db.all<{ name: string }>("SELECT name FROM pragma_table_info('page_knowledge')").map((c) => c.name);
        expect(names.filter((n) => /cred|pass|cookie|token|storage|session|secret|user|email|person|owner|aria|text|screenshot|load_ms/i.test(n))).toEqual([]);
    });

    it("serves the rows only to a crawl with the same access context in the same project", async () => {
        const { projectId, otherProject, store } = await recorded();
        const alice = accessContextOf(projectId, { signedIn: true, username: USERNAME });
        expect((await store.knownPages(projectId, ORIGIN, alice))?.pages).toHaveLength(2);
        expect((await store.knownApis(projectId, ORIGIN, alice))?.apis.map((a) => a.path)).toEqual(["/api/orders"]);
        for (const [p, access] of [
            [projectId, "visitor"],
            [projectId, accessContextOf(projectId, { signedIn: true, username: "bob" })],
            [projectId, "main:saved"],
            [otherProject, alice],
            [otherProject, "visitor"],
        ] as const) {
            expect(await store.knownPages(p, ORIGIN, access)).toBeUndefined();
            expect(await store.knownApis(p, ORIGIN, access)).toBeUndefined();
        }
        expect(await store.pages(otherProject)).toEqual([]);
    });

    it("summarises counts only: no headings, probes, endpoints or structure", async () => {
        const { projectId, store } = await recorded();
        const s = await store.counts(projectId);
        expect(s).toMatchObject({ pages: 2, visitor: 0, signedIn: 2 });
        expect(JSON.stringify(s)).not.toMatch(/heading|probe|api|structure|search|Welcome/i);
    });
});
