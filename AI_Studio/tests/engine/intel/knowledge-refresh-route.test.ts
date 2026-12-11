/**
 * POST /api/projects/:id/knowledge/refresh (knowledge-cache Phase 3, PHASE_3_DESIGN.md §3.2) on a real platform with Crowd4Test sign-ins.
 *
 * - One page key marks that page's rows of every access context, and only those; no key marks every page of the project.
 * - The stale reason is "refresh asked on <date>", with no person in it; the page then reads as stale "because you asked".
 * - It needs ai_studio.tests.generate (a member who may only read gets 403), a non-member gets 404, an unknown page key 404, and an
 *   archived project is refused. It starts no run.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { KnowledgeStore } from "../../../src/platform/knowledge/store.js";
import { DEFAULT_JOB_OPTIONS } from "../../../src/platform/repo.js";
import { model, ORIGIN, page } from "../../fixtures/knowledge-model.js";
import { memberProject, routeWorld, type RouteWorld } from "../../fixtures/knowledge-route-platform.js";

let w: RouteWorld;
let PA: string;
const key = (path: string) => `${ORIGIN}${path}`;

async function seeded(name: string): Promise<string> {
    const id = await memberProject(w, name);
    const { repo } = w.platform;
    const job = (await repo.createJob(id, repo.createApplication(id, ORIGIN, {}), { ...DEFAULT_JOB_OPTIONS, targets: ["web"] })).id;
    repo.setJobStatus(job, "COMPLETED");
    const store = new KnowledgeStore(repo.db.sql);
    await store.recordCrawl(id, model([page("/"), page("/cart")]), { jobId: job, access: "visitor", secrets: [] });
    await store.recordCrawl(id, model([page("/"), page("/account")]), { jobId: job, access: "main:0123456789ab", secrets: [] });
    return id;
}
const reasons = (id: string) => w.platform.db.all<{ page_key: string; access: string; stale_reason: string | null }>("SELECT page_key, access, stale_reason FROM page_knowledge WHERE project_id = ? ORDER BY page_key, access", id);
const refresh = (token: string, id: string, body: unknown) => w.as(token, "POST", `/api/projects/${id}/knowledge/refresh`, body);

beforeAll(async () => {
    w = await routeWorld("aitp-knowledge-refresh-");
    PA = await seeded("Refresh alpha");
}, 60_000);
afterAll(async () => w?.close());

describe("asking for pages to be looked at again", () => {
    it("marks one page's rows of every sign-in and nothing else, with a date and no person", async () => {
        const jobsBefore = w.platform.repo.listJobs(PA).length;
        const r = await refresh("t-usage", PA, { pageKey: key("/") });
        expect(r.status).toBe(200);
        expect(r.body).toEqual({ marked: 2 });
        const rows = reasons(PA);
        const marked = rows.filter((x) => x.stale_reason !== null);
        expect(marked.map((x) => [x.page_key, x.access])).toEqual([
            [key("/"), "main:0123456789ab"],
            [key("/"), "visitor"],
        ]);
        expect(marked[0]!.stale_reason).toMatch(/^refresh asked on \d{4}-\d{2}-\d{2}$/);
        const me = await w.personOf("t-usage");
        for (const x of marked) expect(x.stale_reason).not.toMatch(new RegExp(`${me}|ula|people\\.example`));
        // It starts no run.
        expect(w.platform.repo.listJobs(PA).length).toBe(jobsBefore);
        // The page reads as stale because someone asked.
        const k = (await w.as("t-viewer", "GET", `/api/projects/${PA}/knowledge`)).body;
        expect(k.summary.staleBy.refresh).toBe(1);
        expect(k.pages[0]).toMatchObject({ path: "/", state: "stale", reason: expect.stringMatching(/^refresh asked on /) });
    });

    it("marks every page without a page key", async () => {
        const id = await seeded("Refresh all");
        expect((await refresh("t-usage", id, {})).body).toEqual({ marked: 4 });
        expect(reasons(id).every((x) => x.stale_reason?.startsWith("refresh asked on "))).toBe(true);
    });

    it("is refused for a member who may only read, a non-member, an unknown page and an archived project", async () => {
        const id = await seeded("Refresh refused");
        expect((await refresh("t-viewer", id, { pageKey: key("/") })).status).toBe(403);
        expect((await refresh("t-outsider", id, { pageKey: key("/") })).status).toBe(404);
        const unknown = await refresh("t-usage", id, { pageKey: key("/nowhere") });
        expect(unknown.status).toBe(404);
        expect(unknown.body.error).toBe("This page is not in the project's knowledge.");
        expect((await w.asKey("POST", `/api/projects/${id}/archive`, {})).status).toBe(200);
        expect((await refresh("t-usage", id, {})).status).toBeGreaterThanOrEqual(400);
        expect((await w.asKey("POST", `/api/projects/${id}/knowledge/refresh`, {})).status).toBeGreaterThanOrEqual(400);
        expect(reasons(id).every((x) => x.stale_reason === null)).toBe(true);
    });
});
