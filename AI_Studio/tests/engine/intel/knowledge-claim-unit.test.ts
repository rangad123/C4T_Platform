/**
 * The discovery claim (DESIGN.md §7): one live explorer per project, origin and sign-in. Two connections to one file play the API
 * process and the worker process. A claim is live only while its holder job is DISCOVERING with an unexpired lease.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { Db } from "../../../src/platform/db/db.js";
import type { AppModel } from "../../../src/engine/understanding/app-model.js";
import { KnowledgeStore } from "../../../src/platform/knowledge/store.js";
import { claimDiscovery, discoveryClaimKey, tryClaim } from "../../../src/platform/knowledge/claim.js";
import { Repo, type JobOptions } from "../../../src/platform/repo.js";
import { SecretBox } from "../../../src/platform/secrets/secrets.js";
import type { EngineEvent } from "../../../src/engine/context.js";

const dirs: string[] = [];
const dbs: Db[] = [];
afterAll(() => {
    for (const d of dbs) d.close();
    for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
});

const OPTIONS = { maxPages: 1, maxDepth: 1, maxScenarios: 1 } as JobOptions;
const KEY = discoveryClaimKey("https://app.example.com", "main:0123456789ab");
const MINUTE = 60_000;

async function setup() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aitp-kclaim-"));
    dirs.push(dir);
    const file = path.join(dir, "t.db");
    const db = new Db(file);
    const other = new Db(file); // the other process
    dbs.push(db, other);
    const repo = new Repo(db, new SecretBox(dir));
    const project = async (name: string) => {
        const projectId = repo.createProject({ name }).id as string;
        const appId = repo.createApplication(projectId, "https://app.example.com/", {});
        return { projectId, job: async () => (await repo.createJob(projectId, appId, OPTIONS)).id };
    };
    const p = await project("Claims");
    /** Puts a job in `status` with its lease ending `leaseIn` ms from now (negative: expired). */
    const set = (jobId: string, status: string, leaseIn = MINUTE) => db.run("UPDATE generation_jobs SET status = ?, lease_until = ? WHERE id = ?", status, Date.now() + leaseIn, jobId);
    const holder = (projectId = p.projectId, key = KEY) => db.get<{ job_id: string }>("SELECT job_id FROM knowledge_claims WHERE project_id = ? AND claim_key = ?", projectId, key)?.job_id;
    return { db, other, repo, project, ...p, set, holder };
}

describe("discoveryClaimKey", () => {
    it("names the site and the sign-in", () => {
        expect(discoveryClaimKey("https://a.example", "visitor")).toBe("discover:web:https://a.example:visitor");
    });
});

describe("tryClaim", () => {
    it("two concurrent claims on a fresh key from two processes: exactly one wins, the other names it", async () => {
        const s = await setup();
        const [a, b] = [await s.job(), await s.job()];
        s.set(a, "DISCOVERING");
        s.set(b, "DISCOVERING");
        const [ra, rb] = await Promise.all([tryClaim(s.db.sql, s.projectId, KEY, a), tryClaim(s.other.sql, s.projectId, KEY, b)]);
        const wins = [ra, rb].filter((r) => r.acquired);
        expect(wins).toHaveLength(1);
        const winner = ra.acquired ? a : b;
        expect([ra, rb].find((r) => !r.acquired)).toEqual({ acquired: false, holderJobId: winner });
        expect(s.holder()).toBe(winner);
    });

    it("the holder claiming again (its next attempt) keeps it", async () => {
        const s = await setup();
        const a = await s.job();
        s.set(a, "DISCOVERING");
        expect(await tryClaim(s.db.sql, s.projectId, KEY, a)).toEqual({ acquired: true });
        expect(await tryClaim(s.other.sql, s.projectId, KEY, a)).toEqual({ acquired: true });
    });

    it("a holder whose lease expired (its worker crashed) is taken over at once; two takeovers at once give one winner", async () => {
        const s = await setup();
        const [crashed, b, c] = [await s.job(), await s.job(), await s.job()];
        s.set(crashed, "DISCOVERING");
        expect((await tryClaim(s.db.sql, s.projectId, KEY, crashed)).acquired).toBe(true);
        s.set(crashed, "DISCOVERING", -1000);
        s.set(b, "DISCOVERING");
        s.set(c, "DISCOVERING");
        const [rb, rc] = await Promise.all([tryClaim(s.db.sql, s.projectId, KEY, b), tryClaim(s.other.sql, s.projectId, KEY, c)]);
        expect([rb, rc].filter((r) => r.acquired)).toHaveLength(1);
        const winner = rb.acquired ? b : c;
        expect([rb, rc].find((r) => !r.acquired)).toEqual({ acquired: false, holderJobId: winner });
        expect(s.holder()).toBe(winner);
        // The crashed job, requeued and started again, now waits for the new holder instead of exploring beside it.
        s.set(crashed, "DISCOVERING");
        expect(await tryClaim(s.db.sql, s.projectId, KEY, crashed)).toEqual({ acquired: false, holderJobId: winner });
    });

    it("a holder with a live lease but past discovery (or finished, failed, cancelled) no longer holds the claim", async () => {
        const s = await setup();
        for (const status of ["ANALYZING", "COMPLETED", "FAILED", "QUEUED"]) {
            const [a, b] = [await s.job(), await s.job()];
            s.db.run("DELETE FROM knowledge_claims");
            s.set(a, "DISCOVERING");
            expect((await tryClaim(s.db.sql, s.projectId, KEY, a)).acquired).toBe(true);
            s.set(a, status);
            expect(await tryClaim(s.other.sql, s.projectId, KEY, b), status).toEqual({ acquired: true });
        }
    });

    it("another sign-in, another origin or another project is a different claim and does not block", async () => {
        const s = await setup();
        const [a, b, c] = [await s.job(), await s.job(), await s.job()];
        const q = await s.project("Other");
        const d = await q.job();
        for (const j of [a, b, c, d]) s.set(j, "DISCOVERING");
        expect((await tryClaim(s.db.sql, s.projectId, KEY, a)).acquired).toBe(true);
        expect((await tryClaim(s.db.sql, s.projectId, discoveryClaimKey("https://app.example.com", "visitor"), b)).acquired).toBe(true);
        expect((await tryClaim(s.db.sql, s.projectId, discoveryClaimKey("https://other.example.com", "main:0123456789ab"), c)).acquired).toBe(true);
        expect((await tryClaim(s.other.sql, q.projectId, KEY, d)).acquired).toBe(true);
        expect(s.holder()).toBe(a);
        expect(s.holder(q.projectId)).toBe(d);
    });

    it("deleting the holder job removes its claim (the FK cascade), and the next job takes the key", async () => {
        const s = await setup();
        const [a, b] = [await s.job(), await s.job()];
        s.set(a, "DISCOVERING");
        s.set(b, "DISCOVERING");
        await tryClaim(s.db.sql, s.projectId, KEY, a);
        s.db.run("DELETE FROM generation_jobs WHERE id = ?", a);
        expect(s.holder()).toBeUndefined();
        expect(await tryClaim(s.other.sql, s.projectId, KEY, b)).toEqual({ acquired: true });
    });
});

describe("claimDiscovery", () => {
    it("a second equivalent discovery waits for the live holder, says so once, then takes the key after the holder's pages are saved", async () => {
        const s = await setup();
        const [h, w] = [await s.job(), await s.job()];
        s.set(h, "DISCOVERING");
        s.set(w, "DISCOVERING");
        expect((await claimDiscovery(s.db.sql, { projectId: s.projectId, key: KEY, jobId: h, signal: new AbortController().signal, emit: () => {} })).waitedMs).toBeLessThan(1000);
        const events: EngineEvent[] = [];
        let done = false;
        const waiting = claimDiscovery(s.other.sql, { projectId: s.projectId, key: KEY, jobId: w, signal: new AbortController().signal, emit: (e) => events.push(e), pollMs: 10 }).finally(() => (done = true));
        await new Promise((r) => setTimeout(r, 80));
        expect(done).toBe(false); // still exploring: the waiter has not started its own crawl
        // The holder ends discovery the way the orchestrator does: its pages are recorded (saveModel), then the phase moves on.
        const store = new KnowledgeStore(s.db.sql);
        const page = { url: "https://app.example.com/orders", path: "/orders", type: "list", title: "Orders", depth: 0, status: 200, discovery: 2, headings: ["Orders"], forms: [], components: [], links: [], apiCalls: [] };
        const model = { origin: "https://app.example.com", pages: [page], apis: [], navigation: [] } as unknown as AppModel;
        expect(await store.recordCrawl(s.projectId, model, { jobId: h, access: "main:0123456789ab", secrets: [] })).toEqual({ added: 1, validated: 0, changed: 0, gone: 0 });
        s.set(h, "ANALYZING");
        const r = await waiting;
        expect(r.waitedFor).toBe(h);
        expect(r.waitedMs).toBeGreaterThanOrEqual(70);
        expect(events.filter((e) => e.kind === "discovery_wait")).toHaveLength(1);
        expect(events[0]?.message).toMatch(/Another run is exploring this site; waiting so its pages are reused/);
        expect(s.holder()).toBe(w);
        // The waiter's known pages are the holder's: it reuses them instead of starting from nothing (KC2 builds the request from this).
        const known = await new KnowledgeStore(s.other.sql).knownPages(s.projectId, "https://app.example.com", "main:0123456789ab");
        expect(known?.pages.map((p) => p.path)).toEqual(["/orders"]);
    });

    it("a free key is taken without waiting or an event", async () => {
        const s = await setup();
        const a = await s.job();
        s.set(a, "DISCOVERING");
        const events: EngineEvent[] = [];
        const r = await claimDiscovery(s.db.sql, { projectId: s.projectId, key: KEY, jobId: a, signal: new AbortController().signal, emit: (e) => events.push(e) });
        expect(r.waitedFor).toBeUndefined();
        expect(events).toEqual([]);
    });

    it("a holder whose worker crashes mid-wait is taken over when its lease runs out", async () => {
        const s = await setup();
        const [h, w] = [await s.job(), await s.job()];
        s.set(h, "DISCOVERING", 60); // no heartbeat will renew it
        s.set(w, "DISCOVERING");
        await tryClaim(s.db.sql, s.projectId, KEY, h);
        const r = await claimDiscovery(s.other.sql, { projectId: s.projectId, key: KEY, jobId: w, signal: AbortSignal.timeout(5000), emit: () => {}, pollMs: 10 });
        expect(r.waitedFor).toBe(h);
        expect(s.holder()).toBe(w);
    });

    it("its own abort (cancel, time limit, lost lease) ends the wait with the signal's reason and takes nothing", async () => {
        const s = await setup();
        const [h, w] = [await s.job(), await s.job()];
        s.set(h, "DISCOVERING");
        s.set(w, "DISCOVERING");
        await tryClaim(s.db.sql, s.projectId, KEY, h);
        const ac = new AbortController();
        const reason = new Error("cancelled by a person");
        setTimeout(() => ac.abort(reason), 40);
        const t0 = Date.now();
        // A long poll: the abort must end the wait at once, not at the next poll.
        await expect(claimDiscovery(s.other.sql, { projectId: s.projectId, key: KEY, jobId: w, signal: ac.signal, emit: () => {}, pollMs: 60_000 })).rejects.toBe(reason);
        expect(Date.now() - t0).toBeLessThan(2000);
        expect(s.holder()).toBe(h);
        const pre = new AbortController();
        pre.abort(reason);
        await expect(claimDiscovery(s.other.sql, { projectId: s.projectId, key: discoveryClaimKey("https://x.example", "visitor"), jobId: w, signal: pre.signal, emit: () => {} })).rejects.toBe(reason);
        expect(s.holder(s.projectId, discoveryClaimKey("https://x.example", "visitor"))).toBeUndefined();
    });
});
