/**
 * The AI triage run (triage/run-routes.ts, triage/run.ts) against a real server and a local fake provider (port 9750; never a real
 * model), on the starting person's own key: only new or changed bugs are analysed, one run per project (a second start is refused, a
 * stale one is taken over), no key gives 422 and a blocked run, an option that is off stores nothing of its kind, a person's severity
 * stays, one failing bug is counted while the rest are done, the starter is told when it finishes, several bugs are analysed at once,
 * and a person can stop a run (what it analysed stays, a bug still being analysed is not stored).
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { loadConfig } from "../../../src/config.js";
import { aiConfigStore } from "../../../src/platform/ai/config.js";
import { withoutCost } from "../../../src/platform/auth/cost-hiding.js";
import { bootstrap, type Platform } from "../../../src/platform/bootstrap.js";
import { NOT_GOING } from "../../../src/platform/triage/run-routes.js";
import { claimRun, CONCURRENCY, RUN_GOING } from "../../../src/platform/triage/run.js";
import { STALE_MESSAGE } from "../../../src/platform/triage/store.js";
import { buildServer } from "../../../src/platform/server.js";
import { startFakeProvider, type FakeProvider } from "../../fixtures/fake-llm-provider.js";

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
        return { status: res.statusCode, text: res.body, body: res.body ? JSON.parse(res.body) : null };
    }
}

let fake: FakeProvider;
let platform: Platform;
let app: App;
let dir: string;
let me: Browser;
let meId = "";

const KEY = { kind: "personal" as const, label: "Mine", provider: "openai-compatible" as const, model: "triage-model", apiKey: "triage-run-key-sentinel" };
const giveKey = async () => {
    const store = aiConfigStore(platform);
    const k = await store.create({ ...KEY, ownerPersonId: meId, baseUrl: `${fake.url}/openai/v1` });
    await store.setChosen(meId, k.id);
    return k.id;
};

beforeAll(async () => {
    for (const k of ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GOOGLE_GENERATIVE_AI_API_KEY", "LLM_API_KEY"]) process.env[k] = "";
    fake = await startFakeProvider(9750);
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "aitp-triage-run-"));
    platform = bootstrap(loadConfig({ DATA_DIR: dir, SCHEDULER_ENABLED: "false", WORKER_EMBEDDED: "false", SECRET_KEY: "triage-run-secret-key-0123456789ab" }));
    app = await buildServer(platform);
    await app.ready();
    me = new Browser(app);
    expect((await me.call("POST", "/api/auth/setup", { email: "owner@example.com", name: "Olga", password: "a fine long password" })).status).toBe(201);
    meId = platform.db.get<{ id: string }>("SELECT id FROM users WHERE email = 'owner@example.com'")!.id;
}, 60_000);

afterAll(async () => {
    await app?.close();
    platform?.db.close();
    await fake?.close();
    fs.rmSync(dir, { recursive: true, force: true });
});

beforeEach(() => fake.reset());

let projects = 0;
const newProject = async (options: Record<string, boolean> = {}) => {
    const r = await me.call("POST", "/api/projects", { name: `Shop bugs ${++projects}`, projectType: "triage", triageSettings: { options } });
    expect(r.status, r.text).toBe(201);
    return r.body.id as string;
};
const newBug = async (pid: string, title: string, over: Record<string, unknown> = {}) => {
    const r = await me.call("POST", `/api/projects/${pid}/triage/bugs`, { title, description: `${title} when paying by card.`, steps: "1. Add an item\n2. Press Pay", ...over });
    expect(r.status, r.text).toBe(201);
    return r.body.id as string;
};
/** A usable analysis citing every given bug (only the analysed one's ref is kept), and an empty comparison. */
const answer = (ids: string[]) => {
    const item = (value: unknown, confidence = 90) => ({ value, rationale: "The report says so.", evidence: ids.map((id) => ({ type: "bug", id, field: "stepsToReproduce", quote: "Press Pay" })), confidence });
    return JSON.stringify({ verdicts: [], SUMMARY: item({ text: "Paying fails." }), SEVERITY: item({ severity: "CRITICAL" }), CLASSIFICATION: item({ category: "FUNCTIONAL" }) });
};
const queueAnswers = (ids: string[], n = 20) => fake.queue("triage-model", ...Array.from({ length: n }, () => ({ text: answer(ids) })));
const start = (pid: string) => me.call("POST", `/api/projects/${pid}/triage/runs`, {});
const finished = async (pid: string) => {
    for (let i = 0; i < 200; i++) {
        const r = await me.call("GET", `/api/projects/${pid}/triage/runs/latest`);
        if (r.body.run && r.body.run.status !== "running") return r.body.run;
        await new Promise((res) => setTimeout(res, 50));
    }
    throw new Error("The run did not finish.");
};
const recs = (bugId: string, kind?: string) =>
    platform.db.all<{ kind: string; state: string; value_json: string }>(`SELECT kind, state, value_json FROM triage_recommendations WHERE bug_id = ?${kind ? " AND kind = ?" : ""}`, ...(kind ? [bugId, kind] : [bugId]));
const bug = (id: string) => platform.db.get<Record<string, unknown>>("SELECT * FROM triage_bugs WHERE id = ?", id)!;
const analyseCalls = () => fake.seen.filter((s) => JSON.stringify(s.body).includes("using only these keys"));
const askedKeys = (call: { body: unknown }) => /using only these keys: ([A-Z_, ]+)\./.exec(JSON.stringify(call.body))![1]!.split(", ");

describe("without a key", () => {
    it("answers 422 with the reason, records a blocked run and calls no model", async () => {
        const pid = await newProject();
        await newBug(pid, "Pay fails");
        const r = await start(pid);
        expect(r.status, r.text).toBe(422);
        const run = platform.db.get<{ status: string; message: string; started_by: string }>("SELECT status, message, started_by FROM triage_runs WHERE project_id = ?", pid)!;
        expect(run).toMatchObject({ status: "blocked", started_by: meId });
        expect(run.message).toBe(r.body.error);
        expect(fake.seen).toHaveLength(0);
    });
});

describe("with the person's own key", () => {
    beforeAll(giveKey);

    it("analyses only new or changed bugs, and tells the starter when it finishes", async () => {
        const pid = await newProject({ duplicates: false });
        const a = await newBug(pid, "Pay fails");
        const b = await newBug(pid, "Receipt missing");
        queueAnswers([a, b]);
        const first = await start(pid);
        expect(first.status, first.text).toBe(202);
        expect(first.body.run).toMatchObject({ status: "running", total: 2 });
        expect(await finished(pid)).toMatchObject({ status: "done", total: 2, done: 2, failed: 0 });
        expect(bug(a)).toMatchObject({ status: "ai_analysed", analysed_hash: bug(a).content_hash, category: "functional", severity: "critical" });
        expect(recs(a, "summary")).toHaveLength(1);
        expect(platform.db.all("SELECT kind FROM notifications WHERE user_id = ? AND kind = 'run_finished' AND project_id = ?", meId, pid)).toHaveLength(1);
        // The bug page carries the plan worked out from the stored analysis.
        const detail = (await me.call("GET", `/api/projects/${pid}/triage/bugs/${a}`)).body;
        expect(detail.plan.missingInfo).toEqual(expect.arrayContaining(["Missing: expected result.", "Missing: actual result."]));
        expect(detail).toMatchObject({ history: { signals: [] }, seenElsewhere: [], suggestedAssignee: null });

        // Only the changed bug goes into the next run; the other keeps its single summary.
        expect((await me.call("PATCH", `/api/projects/${pid}/triage/bugs/${a}`, { actual: "Nothing happens." })).status).toBe(200);
        fake.reset();
        queueAnswers([a, b]);
        expect((await start(pid)).body.run.total).toBe(1);
        expect(await finished(pid)).toMatchObject({ status: "done", total: 1, done: 1 });
        expect(analyseCalls()).toHaveLength(1);
        expect(JSON.stringify(analyseCalls()[0]!.body)).toContain("Nothing happens.");
        expect(recs(b, "summary")).toHaveLength(1);
        expect(recs(a, "summary").map((x) => x.state).sort()).toEqual(["proposed", "superseded"]);
    });

    it("a re-analysis that leaves out a kind clears that kind's earlier AI value", async () => {
        const pid = await newProject({ duplicates: false });
        const a = await newBug(pid, "Pay fails");
        queueAnswers([a]);
        await start(pid);
        expect(await finished(pid)).toMatchObject({ status: "done", done: 1 });
        expect(recs(a, "summary").map((x) => x.state)).toEqual(["proposed"]);
        expect((await me.call("PATCH", `/api/projects/${pid}/triage/bugs/${a}`, { actual: "Nothing happens." })).status).toBe(200);
        fake.reset();
        const noSummary = JSON.parse(answer([a]));
        delete noSummary.SUMMARY;
        fake.queue("triage-model", ...Array.from({ length: 5 }, () => ({ text: JSON.stringify(noSummary) })));
        await start(pid);
        expect(await finished(pid)).toMatchObject({ status: "done", done: 1 });
        expect(recs(a, "summary").map((x) => x.state)).toEqual(["superseded"]);
    });

    it("a re-analysis that leaves out the category clears the category the AI set, never a person's", async () => {
        const pid = await newProject({ duplicates: false });
        const a = await newBug(pid, "Pay fails");
        const b = await newBug(pid, "Receipt missing");
        queueAnswers([a, b]);
        await start(pid);
        expect(await finished(pid)).toMatchObject({ status: "done", done: 2 });
        expect(bug(a).category).toBe("functional");
        expect((await me.call("POST", `/api/projects/${pid}/triage/bugs/${b}/decisions`, { action: "SET_CATEGORY", value: "ui" })).status).toBe(200);
        fake.reset();
        const noCategory = JSON.parse(answer([a, b]));
        delete noCategory.CLASSIFICATION;
        fake.queue("triage-model", ...Array.from({ length: 10 }, () => ({ text: JSON.stringify(noCategory) })));
        expect((await me.call("POST", `/api/projects/${pid}/triage/runs`, { all: true })).status).toBe(202);
        expect(await finished(pid)).toMatchObject({ status: "done", done: 2 });
        // Filed without a category: back to none. The severity the AI gave again stays.
        expect(bug(a)).toMatchObject({ category: null, severity: "critical" });
        expect(JSON.parse(String(bug(a).profile_json)).aiSet.category).toBeUndefined();
        expect(bug(b).category).toBe("ui");
    });

    it("switching an option off keeps the AI values it set before: Re-analyse all clears nothing of that kind", async () => {
        const pid = await newProject({ duplicates: false });
        const a = await newBug(pid, "Pay fails");
        queueAnswers([a]);
        await start(pid);
        expect(await finished(pid)).toMatchObject({ status: "done", done: 1 });
        expect(bug(a)).toMatchObject({ severity: "critical", category: "functional" });
        expect((await me.call("PATCH", `/api/projects/${pid}`, { triageSettings: { options: { severity: false, category: false } } })).status).toBe(200);
        fake.reset();
        queueAnswers([a]);
        expect((await me.call("POST", `/api/projects/${pid}/triage/runs`, { all: true })).status).toBe(202);
        expect(await finished(pid)).toMatchObject({ status: "done", done: 1 });
        expect(bug(a)).toMatchObject({ severity: "critical", category: "functional" });
    });

    it("re-analyses every open bug when asked, already analysed ones too: a person's value stays, a closed bug is left alone", async () => {
        const pid = await newProject({ duplicates: false });
        const a = await newBug(pid, "Pay fails");
        const b = await newBug(pid, "Receipt missing");
        const closed = await newBug(pid, "Old typo");
        queueAnswers([a, b, closed]);
        await start(pid);
        expect(await finished(pid)).toMatchObject({ done: 3 });
        expect((await me.call("POST", `/api/projects/${pid}/triage/bugs/${a}/decisions`, { action: "SET_SEVERITY", value: "low" })).status).toBe(200);
        platform.db.run("UPDATE triage_bugs SET status = 'closed' WHERE id = ?", closed);
        // Nothing is new or changed, so a plain run has nothing to do; re-analysing all takes the two open bugs.
        fake.reset();
        expect((await start(pid)).body.run).toMatchObject({ status: "done", total: 0 });
        queueAnswers([a, b, closed]);
        const again = await me.call("POST", `/api/projects/${pid}/triage/runs`, { all: true });
        expect(again.status, again.text).toBe(202);
        expect(again.body.run).toMatchObject({ status: "running", total: 2 });
        expect(await finished(pid)).toMatchObject({ status: "done", total: 2, done: 2, failed: 0 });
        expect(analyseCalls()).toHaveLength(2);
        expect(bug(a).severity).toBe("low");
        expect(bug(b).severity).toBe("critical");
        expect(recs(b, "summary").map((x) => x.state).sort()).toEqual(["proposed", "superseded"]);
        expect(recs(closed, "summary")).toHaveLength(1);
        expect((await me.call("POST", `/api/projects/${pid}/triage/runs`, { all: "yes" })).status).toBe(400);
    });

    it("re-analysing all takes the bugs longest since their last analysis first, so starting it again carries on with the rest", async () => {
        // Only the duplicate check on: an analysis keeps no suggestion, so the order cannot come from suggestions.
        const pid = await newProject({ description: false, severity: false, priority: false, category: false, rootCause: false, assignment: false });
        const [x, y, z] = [await newBug(pid, "A"), await newBug(pid, "B"), await newBug(pid, "C")];
        queueAnswers([x, y, z]);
        await start(pid);
        await finished(pid);
        expect(platform.db.get<{ c: number }>("SELECT COUNT(*) AS c FROM triage_recommendations WHERE project_id = ?", pid)!.c).toBe(0);
        const analysedAt = (id: string, at: string) => platform.db.run("UPDATE triage_bugs SET updated_at = ? WHERE id = ?", at, id);
        analysedAt(x, "2026-12-03T00:00:00Z");
        analysedAt(y, "2026-12-01T00:00:00Z");
        analysedAt(z, "2026-12-02T00:00:00Z");
        expect((await claimRun(platform.sql, pid, null, { model: "m", all: true })).bugIds).toEqual([y, z, x]);
        platform.db.run("UPDATE triage_runs SET status = 'done' WHERE project_id = ?", pid);
    });

    it("refuses a second start while a run is going", async () => {
        const pid = await newProject({ duplicates: false });
        const a = await newBug(pid, "Pay fails");
        fake.queue("triage-model", { text: answer([a]), delayMs: 1500 });
        expect((await start(pid)).status).toBe(202);
        const again = await start(pid);
        expect(again.status).toBe(409);
        expect(again.body.error).toBe(RUN_GOING);
        expect(await finished(pid)).toMatchObject({ status: "done", done: 1 });
    });

    it("takes over a run with no progress for 10 minutes", async () => {
        const pid = await newProject({ duplicates: false });
        const a = await newBug(pid, "Pay fails");
        const old = new Date(Date.now() - 11 * 60_000).toISOString();
        platform.db.run("INSERT INTO triage_runs (id, project_id, status, total, heartbeat_at, created_at) VALUES ('stale-run', ?, 'running', 3, ?, ?)", pid, old, old);
        queueAnswers([a]);
        expect((await start(pid)).status).toBe(202);
        expect(platform.db.get("SELECT status, message FROM triage_runs WHERE id = 'stale-run'")).toEqual({ status: "failed", message: STALE_MESSAGE });
        expect(await finished(pid)).toMatchObject({ status: "done", done: 1 });
    });

    it("shows a run with no progress for 10 minutes (the server restarted) as stopped, so Run is usable again", async () => {
        const pid = await newProject({ duplicates: false });
        const old = new Date(Date.now() - 60 * 60_000).toISOString();
        platform.db.run("INSERT INTO triage_runs (id, project_id, status, total, heartbeat_at, created_at) VALUES ('restarted-run', ?, 'running', 3, ?, ?)", pid, old, old);
        expect((await me.call("GET", `/api/projects/${pid}/triage/runs/latest`)).body.run).toMatchObject({ id: "restarted-run", status: "failed", message: STALE_MESSAGE });
    });

    it("stores nothing of the kinds whose option is off", async () => {
        const pid = await newProject({ duplicates: false, description: false, severity: false });
        const a = await newBug(pid, "Pay fails");
        queueAnswers([a]);
        await start(pid);
        await finished(pid);
        const kinds = recs(a).map((r) => r.kind);
        expect(kinds).toContain("priority");
        expect(kinds).toContain("classification");
        expect(kinds).not.toContain("summary");
        expect(kinds).not.toContain("severity");
        expect(bug(a).severity).toBeNull();
        // The AI was not asked for them either.
        expect(askedKeys(analyseCalls()[0]!)).toEqual(expect.arrayContaining(["CLASSIFICATION", "PRIORITY"]));
        expect(askedKeys(analyseCalls()[0]!)).not.toContain("SEVERITY");
        expect(askedKeys(analyseCalls()[0]!)).not.toContain("SUMMARY");
    });

    it("keeps a severity a person set, entered with the bug or set as a decision", async () => {
        const pid = await newProject({ duplicates: false });
        const entered = await newBug(pid, "Pay fails", { severity: "low" });
        const decided = await newBug(pid, "Receipt missing");
        const control = await newBug(pid, "Refund fails");
        queueAnswers([entered, decided, control]);
        await start(pid);
        await finished(pid);
        expect(bug(control).severity).toBe("critical");
        expect(bug(entered).severity).toBe("low");
        expect(JSON.parse(recs(entered, "severity")[0]!.value_json)).toEqual({ severity: "critical" });

        // The AI wrote critical on `decided`; a person sets low; a changed text is analysed again and low stays.
        const set = await me.call("POST", `/api/projects/${pid}/triage/bugs/${decided}/decisions`, { action: "SET_SEVERITY", value: "low" });
        expect(set.status, set.text).toBe(200);
        expect((await me.call("PATCH", `/api/projects/${pid}/triage/bugs/${decided}`, { actual: "No email arrives." })).status).toBe(200);
        fake.reset();
        queueAnswers([entered, decided, control]);
        await start(pid);
        expect(await finished(pid)).toMatchObject({ done: 1 });
        expect(bug(decided).severity).toBe("low");
    });

    it("keeps a severity a person accepts while the bug is being analysed again", async () => {
        const pid = await newProject({ duplicates: false });
        const a = await newBug(pid, "Pay fails");
        queueAnswers([a], 1);
        await start(pid);
        await finished(pid);
        expect(bug(a).severity).toBe("critical");
        const rec = platform.db.get<{ id: string }>("SELECT id FROM triage_recommendations WHERE bug_id = ? AND kind = 'severity' AND state = 'proposed'", a)!;
        // Re-analyse all; while the AI answers "low", the person accepts the standing "critical".
        fake.reset();
        let release = () => {};
        const low = JSON.stringify({ SEVERITY: { value: { severity: "LOW" }, rationale: "The report says so.", evidence: [{ type: "bug", id: a, field: "title", quote: "Pay fails" }], confidence: 90 } });
        fake.queue("triage-model", { text: low, waitFor: new Promise<void>((r) => (release = r)) });
        expect((await me.call("POST", `/api/projects/${pid}/triage/runs`, { all: true })).status).toBe(202);
        try {
            await expect.poll(() => fake.seen.length, { timeout: 5000, interval: 20 }).toBe(1);
            const accept = await me.call("POST", `/api/projects/${pid}/triage/bugs/${a}/decisions`, { action: "ACCEPT_RECOMMENDATION", recommendationId: rec.id });
            expect(accept.status, accept.text).toBe(200);
        } finally {
            release();
        }
        expect(await finished(pid)).toMatchObject({ status: "done", done: 1 });
        expect(bug(a).severity).toBe("critical");
    });

    it("does not take a category the AI wrote last time as the one the bug was filed with", async () => {
        const pid = await newProject({ duplicates: false });
        const a = await newBug(pid, "Pay fails");
        const item = (value: unknown, confidence = 90) => ({ value, rationale: "The report says so.", evidence: [{ type: "bug", id: a, field: "title", quote: "Pay fails" }], confidence });
        const answer = (sure: number) => JSON.stringify({ SEVERITY: item({ severity: "LOW" }), CLASSIFICATION: item({ category: "SECURITY" }, sure) });
        fake.queue("triage-model", { text: answer(90) }, { text: answer(30) });
        await start(pid);
        await finished(pid);
        // No category was filed, so the AI's confident one counts for severity: a security defect stays Critical.
        expect(bug(a)).toMatchObject({ category: "security", severity: "critical" });
        // Now the AI is unsure of the category. Read back as "filed as a security defect", the second run would keep it Critical.
        expect((await me.call("PATCH", `/api/projects/${pid}/triage/bugs/${a}`, { actual: "Nothing happens." })).status).toBe(200);
        await start(pid);
        expect(await finished(pid)).toMatchObject({ done: 1 });
        expect(bug(a).severity).toBe("low");
    });

    it("supersedes a proposed match where the re-analysed bug is the candidate, once that bug changed; keeps it on its first analysis", async () => {
        for (const reanalysed of [true, false]) {
            const pid = await newProject();
            const a = await newBug(pid, "Pay fails");
            // Analysed before with other text: the run picks it up as changed.
            if (reanalysed) platform.db.run("UPDATE triage_bugs SET analysed_hash = 'older-text' WHERE id = ?", a);
            const other = await newBug(pid, "Logo blurry", { description: "The logo on the About page is blurry.", steps: "Open About" });
            platform.db.run("UPDATE triage_bugs SET analysed_hash = content_hash, status = 'ai_analysed' WHERE id = ?", other);
            platform.db.run("INSERT INTO triage_matches (id, project_id, bug_id, candidate_id, kind, method, state, created_at) VALUES (?, ?, ?, ?, 'likely', 'system', 'proposed', ?)", `m-cand-${reanalysed}`, pid, other, a, new Date().toISOString());
            queueAnswers([a]);
            expect((await start(pid)).body.run.total).toBe(1);
            expect(await finished(pid)).toMatchObject({ done: 1 });
            expect(platform.db.get("SELECT state FROM triage_matches WHERE id = ?", `m-cand-${reanalysed}`)).toEqual({ state: reanalysed ? "superseded" : "proposed" });
        }
    });

    it("keeps the duplicate check's matches when the analysis after it fails", async () => {
        const pid = await newProject();
        const crash = { actual: "TypeError: Cannot read properties of undefined (reading 'total')" };
        const b = await newBug(pid, "Checkout crashes", crash);
        platform.db.run("UPDATE triage_bugs SET analysed_hash = content_hash, status = 'ai_analysed' WHERE id = ?", b);
        const a = await newBug(pid, "Pay crashes", crash);
        // A project admin: told of new possible duplicates.
        platform.db.run("INSERT INTO user_projects (user_id, project_id, role, created_at, project_admin) VALUES (?, ?, 'editor', ?, 1)", meId, pid, new Date().toISOString());
        fake.queue("triage-model", { text: "not json" }, { text: "still not json" }, { text: "not json either" });
        await start(pid);
        expect(await finished(pid)).toMatchObject({ done: 0, failed: 1 });
        expect(bug(a)).toMatchObject({ status: "new", analysed_hash: null });
        expect(platform.db.all("SELECT state FROM triage_matches WHERE bug_id = ? AND candidate_id = ?", a, b)).toEqual([{ state: "proposed" }]);
        // The new pair is told now: the next analysis finds it already proposed and would not tell it.
        expect(platform.db.all("SELECT 1 FROM notifications WHERE user_id = ? AND kind = 'duplicates' AND project_id = ?", meId, pid)).toHaveLength(1);
    });

    it("does not compare again a pair a person rejected", async () => {
        const pid = await newProject();
        const b = await newBug(pid, "Logo blurry", { description: "The logo on the About page is blurry.", steps: "Open About" });
        platform.db.run("UPDATE triage_bugs SET analysed_hash = content_hash, status = 'ai_analysed' WHERE id = ?", b);
        const a = await newBug(pid, "Pay fails");
        platform.db.run("INSERT INTO triage_matches (id, project_id, bug_id, candidate_id, kind, method, state, created_at) VALUES (?, ?, ?, ?, 'related', 'ai', 'rejected', ?)", `m-rej-${a}`, pid, b, a, new Date().toISOString());
        queueAnswers([a]);
        await start(pid);
        expect(await finished(pid)).toMatchObject({ done: 1 });
        expect(fake.seen.length).toBeGreaterThan(0);
        expect(fake.seen.some((s) => JSON.stringify(s.body).includes(b))).toBe(false);
    });

    it("shows the AI as earlier causes only root causes a person wrote or accepted, not the run's own guesses", async () => {
        const pid = await newProject({ duplicates: false });
        const fixedBug = async (title: string, cause: string, byRun: boolean, accepted = false) => {
            const id = await newBug(pid, title, { category: "functional" });
            platform.db.run("UPDATE triage_bugs SET status = 'fixed', root_cause = ?, profile_json = ?, analysed_hash = content_hash WHERE id = ?", cause, byRun ? JSON.stringify({ aiSet: { rootCause: cause } }) : null, id);
            if (accepted)
                platform.db.run("INSERT INTO triage_decisions (id, project_id, bug_id, action, from_value, created_at) VALUES (?, ?, ?, 'ACCEPT_RECOMMENDATION', 'root_cause', ?)", `d-${id}`, pid, id, new Date().toISOString());
        };
        await fixedBug("Old one", "cause-guessed", true);
        await fixedBug("Old two", "cause-accepted", true, true);
        await fixedBug("Old three", "cause-typed", false);
        const a = await newBug(pid, "Pay fails", { category: "functional" });
        queueAnswers([a]);
        await start(pid);
        expect(await finished(pid)).toMatchObject({ done: 1 });
        const prompt = JSON.stringify(analyseCalls()[0]!.body);
        expect(prompt).toContain("cause-accepted");
        expect(prompt).toContain("cause-typed");
        expect(prompt).not.toContain("cause-guessed");
    });

    it("Reject puts back the value from before the AI", async () => {
        const pid = await newProject({ duplicates: false });
        const a = await newBug(pid, "Pay fails");
        queueAnswers([a]);
        await start(pid);
        await finished(pid);
        expect(bug(a).severity).toBe("critical");
        const rec = platform.db.get<{ id: string }>("SELECT id FROM triage_recommendations WHERE bug_id = ? AND kind = 'severity' AND state = 'proposed'", a)!;
        const r = await me.call("POST", `/api/projects/${pid}/triage/bugs/${a}/decisions`, { action: "REJECT_RECOMMENDATION", recommendationId: rec.id });
        expect(r.status, r.text).toBe(200);
        expect(bug(a).severity).toBeNull();
        expect(r.body.severity).toBeNull();
    });

    it("counts one failing bug and finishes the rest", async () => {
        const pid = await newProject({ duplicates: false });
        const a = await newBug(pid, "Pay fails");
        const b = await newBug(pid, "Receipt missing");
        // Both bugs are asked at once: one gets two unusable answers, the other a usable one (which bug gets which is up to timing).
        fake.queue("triage-model", { text: "not json" }, { text: "still not json" }, { text: answer([a, b]) });
        await start(pid);
        expect(await finished(pid)).toMatchObject({ status: "done", total: 2, done: 1, failed: 1 });
        const [failedBug, doneBug] = bug(a).status === "new" ? [a, b] : [b, a];
        expect(bug(failedBug)).toMatchObject({ status: "new", analysed_hash: null });
        expect(bug(doneBug).status).toBe("ai_analysed");
    });

    it("shows what a going run is doing: the model, each bug being worked on and its step, and the last problem; afterwards the tokens", async () => {
        const pid = await newProject();
        const a = await newBug(pid, "Pay fails");
        const b = await newBug(pid, "Receipt missing");
        // The first comparison is cut off at its limit; each of the 3 later calls is held open until the test lets it go.
        const release: (() => void)[] = [];
        const held = Array.from({ length: 3 }, () => ({ text: answer([a, b]), waitFor: new Promise<void>((r) => release.push(r)) }));
        fake.queue("triage-model", { text: '{"verdicts":[', finish: "length" }, ...held);
        await start(pid);
        try {
            const latest = async () => (await me.call("GET", `/api/projects/${pid}/triage/runs/latest`)).body.run;
            // Settled once both held calls are open: one bug waits on its comparison, the other (whose comparison was cut off) on its analysis.
            const steps = (r: { live?: { working: { step: string }[] } | null }) => (r.live?.working ?? []).map((w) => w.step).sort().join(",");
            await expect.poll(async () => steps(await latest()), { timeout: 5000, interval: 25 }).toBe("analysing,comparing");
            const going = await latest();
            expect(going).toMatchObject({ status: "running", model: "triage-model" });
            expect(going.live.working.map((w: { ref: string }) => w.ref).sort()).toEqual(["BUG-1", "BUG-2"]);
            expect(going.live.working.map((w: { title: string }) => w.title).sort()).toEqual(["Pay fails", "Receipt missing"]);
            expect(going.live.problem).toBe(`${going.live.working.find((w: { step: string }) => w.step === "analysing").ref}, duplicate check: the answer was cut off at the length limit; the system's matches stand.`);
            expect(JSON.stringify(going)).not.toContain("when paying by card");
            // Two of the held calls answered: one bug is done and leaves the list, the other waits on its analysis (the last held call).
            release[0]!();
            release[1]!();
            await expect.poll(async () => steps(await latest()), { timeout: 5000, interval: 25 }).toBe("analysing");
        } finally {
            for (const r of release) r();
        }
        const done = await finished(pid);
        expect(done).toMatchObject({ status: "done", done: 2, failed: 0, model: "triage-model", live: null });
        expect(done.inputTokens).toBeGreaterThan(0);
        expect(done.outputTokens).toBeGreaterThan(0);
        // Someone who may not see AI usage (a tester) gets the answer without any token count.
        expect(JSON.stringify(withoutCost(done))).not.toMatch(/tokens/i);
    });

    it("says so while the provider is busy and the call is asked again, in plain words", async () => {
        const pid = await newProject({ duplicates: false });
        const a = await newBug(pid, "Pay fails");
        let release = () => {};
        const held = { text: answer([a]), waitFor: new Promise<void>((r) => (release = r)) };
        fake.queue("triage-model", { status: 429, headers: { "retry-after": "0" }, body: { error: { message: "provider-private-detail" } } }, held);
        await start(pid);
        try {
            const latest = async () => (await me.call("GET", `/api/projects/${pid}/triage/runs/latest`)).body.run;
            await expect.poll(async () => (await latest()).live?.problem ?? "", { timeout: 10_000, interval: 25 }).toMatch(/ Trying again\.$/);
            expect(JSON.stringify(await latest())).not.toContain("provider-private-detail");
        } finally {
            release();
        }
        expect(await finished(pid)).toMatchObject({ status: "done", done: 1, failed: 0 });
    });

    it("analyses several bugs at once and counts every one", async () => {
        const pid = await newProject({ duplicates: false });
        const ids: string[] = [];
        for (let i = 0; i < CONCURRENCY + 1; i++) ids.push(await newBug(pid, `Pay fails ${i}`));
        fake.queue("triage-model", ...ids.map(() => ({ text: answer(ids), delayMs: 1500 })));
        await start(pid);
        // One at a time, the second bug would be asked only after the first answer, 1.5 s later.
        expect(CONCURRENCY).toBeGreaterThan(1);
        await expect.poll(() => fake.seen.length, { timeout: 1200, interval: 20 }).toBe(CONCURRENCY);
        expect(await finished(pid)).toMatchObject({ status: "done", total: CONCURRENCY + 1, done: CONCURRENCY + 1, failed: 0 });
        for (const id of ids) expect(bug(id).status).toBe("ai_analysed");
    });

    it("stops when a person asks: what it analysed stays, a bug still being analysed is not stored, and a new run can start", async () => {
        const pid = await newProject({ duplicates: false });
        const ids: string[] = [];
        for (let i = 0; i < 6; i++) ids.push(await newBug(pid, `Pay fails ${i}`));
        // The first four answers come at once, the last two only after the stop.
        fake.queue("triage-model", ...ids.map((_, i) => ({ text: answer(ids), delayMs: i < 4 ? 0 : 1500 })));
        const runId = (await start(pid)).body.run.id as string;
        await expect.poll(() => platform.db.get<{ done: number }>("SELECT done FROM triage_runs WHERE id = ?", runId)!.done, { timeout: 5000, interval: 20 }).toBe(4);
        const stopped = await me.call("POST", `/api/projects/${pid}/triage/runs/${runId}/stop`, {});
        expect(stopped.status, stopped.text).toBe(200);
        expect(stopped.body.run).toMatchObject({ id: runId, status: "stopped", done: 4, total: 6, message: "Stopped by Olga. Analysed 4 of 6 bugs." });
        expect((await me.call("POST", `/api/projects/${pid}/triage/runs/${runId}/stop`, {})).body.error).toBe(NOT_GOING);

        // The two answers that come after the stop are not stored, nothing more is asked, and the starter is told.
        const told = () => platform.db.all<{ title: string; body: string }>("SELECT title, body FROM notifications WHERE user_id = ? AND kind = 'run_finished' AND project_id = ?", meId, pid);
        await expect.poll(told, { timeout: 5000, interval: 50 }).toHaveLength(1);
        expect(told()[0]!.body).toBe("Stopped by Olga. Analysed 4 of 6 bugs.");
        expect(fake.seen).toHaveLength(6);
        expect(platform.db.get("SELECT status, done, failed FROM triage_runs WHERE id = ?", runId)).toEqual({ status: "stopped", done: 4, failed: 0 });
        expect(ids.map((id) => bug(id).status)).toEqual(["ai_analysed", "ai_analysed", "ai_analysed", "ai_analysed", "new", "new"]);

        queueAnswers(ids);
        expect((await start(pid)).body.run).toMatchObject({ status: "running", total: 2 });
        expect(await finished(pid)).toMatchObject({ status: "done", done: 2 });
    });
});
