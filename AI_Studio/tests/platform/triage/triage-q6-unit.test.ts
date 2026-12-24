/**
 * Quality round 6, Bug Triage lane: each test fails before its fix.
 *  - Azure DevOps: a write-back that landed though its answer was lost (the comment failed and the work item is tried again, or the
 *    PATCH answer was lost and the client's retry met the new revision) still says which field the AI set and from what.
 *    Real queue, worker and client against the local fake Azure DevOps (fixtures/fake-ado.ts), a scripted LlmClient, an in-memory database.
 *  - The bug page's "missing information" follows an edit made after the analysis, not the facts stored with it.
 *  - "Had a similar cause" on the bug page names only a root cause a person accepted, never one the AI run guessed.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../../../src/config.js";
import type { LlmClient } from "../../../src/engine/llm/provider.js";
import { createAdoClient } from "../../../src/platform/azure-devops/client.js";
import { clearAdoHistory, type AdoDeps } from "../../../src/platform/azure-devops/process.js";
import { AdoStore } from "../../../src/platform/azure-devops/store.js";
import { AdoError, type AdoApi } from "../../../src/platform/azure-devops/types.js";
import { createAdoWorker } from "../../../src/platform/azure-devops/worker.js";
import { usageStoreFor } from "../../../src/platform/ai/usage-store.js";
import { Db } from "../../../src/platform/db/db.js";
import { SecretBox } from "../../../src/platform/secrets/secrets.js";
import { PROMPT_VERSIONS, TRIAGE_PROMPTS } from "../../../src/platform/triage/prompts.js";
import { detailExtras } from "../../../src/platform/triage/detail.js";
import { extractFacts } from "../../../src/platform/triage/extract.js";
import { historySignals } from "../../../src/platform/triage/history.js";
import { bugInputOf, TriageStore } from "../../../src/platform/triage/store.js";
import { DEFAULT_TRIAGE_SETTINGS } from "../../../src/platform/triage/types.js";
import type { FastifyRequest } from "fastify";
import { createFakeAdo, type FakeAdo } from "../../fixtures/fake-ado.js";

const T0 = new Date().toISOString();

/** The AI analysis quotes the title, so its items count: High and P1 at 85% each. Compare and rewrite give nothing. */
const scripted = {
    modelName: "scripted-model",
    model: "scripted-model",
    usage: { inputTokens: 0, outputTokens: 0 },
    async text(args: { system: string; prompt: string }) {
        if (args.system === TRIAGE_PROMPTS.compare[PROMPT_VERSIONS.compare]) return JSON.stringify({ verdicts: [] });
        if (args.system === TRIAGE_PROMPTS.rewrite[PROMPT_VERSIONS.rewrite]) return JSON.stringify({});
        const id = /"bugId":"(\d+)"/.exec(args.prompt)?.[1] ?? "";
        const item = (value: unknown) => ({ value, rationale: "The report says so.", evidence: [{ type: "bug", id, field: "title", quote: "Total wrong" }], confidence: 85 });
        return JSON.stringify({ SUMMARY: item({ text: "The total is wrong." }), CLASSIFICATION: item({ category: "FUNCTIONAL" }), SEVERITY: item({ severity: "HIGH" }), PRIORITY: item({ priority: "P1", factors: [] }) });
    },
    async object() {
        throw new Error("not used");
    },
} as unknown as LlmClient;

describe("Azure DevOps: a field the AI set stays 'set by the AI' when the write-back is tried again", () => {
    let fake: FakeAdo;
    let db: Db;
    let dir: string;
    let store: AdoStore;
    let cid = "";

    beforeAll(async () => {
        vi.spyOn(console, "log").mockImplementation(() => undefined);
        vi.spyOn(console, "warn").mockImplementation(() => undefined);
        fake = await createFakeAdo();
        dir = fs.mkdtempSync(path.join(os.tmpdir(), "aitp-q6-triage-"));
        db = new Db(":memory:");
        db.run("INSERT INTO users (id, email, name, created_at, role, status) VALUES ('u', 'u@people.example', 'U', ?, 'owner', 'active')", T0);
        db.run("INSERT INTO projects (id, owner_id, name, created_at, updated_at, project_type) VALUES ('p', 'u', 'Shop bugs', ?, ?, 'triage')", T0, T0);
        store = new AdoStore(db.sql, new SecretBox(dir, "q6-triage-secret-key-0123456789abcd"));
        cid = (await store.create({ projectId: "p", orgUrl: fake.orgUrl, adoProject: fake.project, pat: fake.pat, createdBy: null })).connection.id;
        await store.setAiSetsFields(cid, true);
    });

    afterAll(async () => {
        await fake?.close();
        db?.close();
        fs.rmSync(dir, { recursive: true, force: true });
        vi.restoreAllMocks();
    });

    const depsWith = (wrap: (api: AdoApi) => AdoApi): AdoDeps => ({
        store,
        usage: usageStoreFor(db, loadConfig({ DATA_DIR: dir })),
        apiFor: (t) => wrap(createAdoClient(t, { sleep: async () => {}, maxAttempts: 1 })),
        ownerMayRun: () => true,
        aiFor: async () => ({ llm: scripted, billing: { owner: "personal", personId: "u" } }),
        settingsFor: async () => DEFAULT_TRIAGE_SETTINGS,
    });
    const seed = (id: number) => fake.seed({ id, fields: { "System.Title": "Total wrong", "System.Description": "<p>The cart total ignores the discount.</p>", "Microsoft.VSTS.Common.Severity": "4 - Low", "Microsoft.VSTS.Common.Priority": 4 } });
    const comment = (id: number) => fake.comments.get(id)?.[0]?.text ?? "";

    it("after the comment failed and the work item was tried again", async () => {
        clearAdoHistory();
        seed(300);
        await store.enqueue(cid, 300);
        let failComment = true;
        const flaky = createAdoWorker(
            depsWith((api) => ({
                ...api,
                async addComment(id, md) {
                    if (failComment) {
                        failComment = false;
                        throw new AdoError("Azure DevOps POST comments answered 503", 503, true);
                    }
                    return api.addComment(id, md);
                },
            })),
        );
        await flaky.runOnce();
        expect(fake.items.get(300)!.fields["Microsoft.VSTS.Common.Severity"]).toBe("2 - High");
        expect(fake.comments.get(300) ?? []).toHaveLength(0);
        db.run("UPDATE ado_triage_items SET next_attempt_at = ? WHERE status = 'Pending'", new Date(0).toISOString());
        await flaky.runOnce();
        expect(comment(300)).toContain("- Severity: 4 - Low → 2 - High (set by the AI, 85%)");
        expect(comment(300)).toContain("- Priority: 4 → 2 (set by the AI, 85%)");
        expect(comment(300)).not.toContain("A person decides on severity, priority");
    });

    it("after the result write landed but its answer was lost (412 on the client's retry)", async () => {
        clearAdoHistory();
        seed(301);
        await store.enqueue(cid, 301);
        let updates = 0;
        const lost = createAdoWorker(
            depsWith((api) => ({
                ...api,
                async updateWorkItem(id, rev, ops) {
                    const r = await api.updateWorkItem(id, rev, ops);
                    // The second write is the result: Azure DevOps saved it, the answer never came, and the retry met the new revision.
                    if (++updates === 2) throw new AdoError("Azure DevOps PATCH answered 412", 412, false);
                    return r;
                },
            })),
        );
        await lost.runOnce();
        expect(fake.items.get(301)!.fields["Microsoft.VSTS.Common.Severity"]).toBe("2 - High");
        expect(comment(301)).toContain("- Severity: 4 - Low → 2 - High (set by the AI, 85%)");
        expect(comment(301)).toContain("- Priority: 4 → 2 (set by the AI, 85%)");
    });
});

describe("the bug page reads the bug as it is now", () => {
    const setup = () => {
        const db = new Db(":memory:");
        db.run("INSERT INTO users (id, email, name, created_at, role, status) VALUES ('u', 'u@people.example', 'U', ?, 'owner', 'active')", T0);
        db.run("INSERT INTO projects (id, owner_id, name, created_at, updated_at, project_type) VALUES ('p', 'u', 'Shop bugs', ?, ?, 'triage')", T0, T0);
        return { db, store: new TriageStore(db.sql), row: (id: string) => db.get("SELECT * FROM triage_bugs WHERE id = ?", id)! };
    };
    /** What a run stores: the facts of the text it analysed, the hash of that text, and the values it wrote (aiSet). */
    const analysed = (db: Db, row: Record<string, unknown>, aiSet: Record<string, unknown> = {}) =>
        db.run("UPDATE triage_bugs SET profile_json = ?, analysed_hash = content_hash WHERE id = ?", JSON.stringify({ ...extractFacts(bugInputOf(row)), aiSet }), row.id as string);

    it("steps added after the analysis are no longer listed as missing", async () => {
        const { db, store, row } = setup();
        const id = await store.create("p", { title: "Pay fails", actual: "Nothing happens.", expected: "The order is placed.", environment: "Chrome 120 on Windows 11" }, "manual", null);
        analysed(db, row(id));
        await store.updateText("p", id, { steps: "1. Open the cart\n2. Press Pay" });
        const { plan } = await detailExtras(db.sql, {} as FastifyRequest, "p", DEFAULT_TRIAGE_SETTINGS, row(id), { recommendations: [], matches: [] });
        expect(plan.missingInfo).not.toContain("Missing: steps to reproduce.");
        db.close();
    });

    it("a root cause the AI run wrote is not shown as an earlier bug's cause; one a person accepted is", async () => {
        const { db, store, row } = setup();
        const guess = "Probably a race in the cart service";
        const other = await store.create("p", { title: "Coupon ignored", area: "Checkout" }, "manual", null);
        db.run("UPDATE triage_bugs SET root_cause = ?, status = 'verified' WHERE id = ?", guess, other);
        analysed(db, row(other), { rootCause: guess });
        const me = await store.create("p", { title: "Total wrong", area: "Checkout" }, "manual", null);
        const similar = async () => (await historySignals(db.sql, "p", row(me))).filter((s) => s.kind === "similar_root_cause");
        expect(await similar()).toEqual([]);
        await store.addDecision({ projectId: "p", bugId: other, action: "ACCEPT_RECOMMENDATION", fromValue: "root_cause", actorId: "u" });
        expect((await similar()).map((s) => s.text)).toEqual([`BUG-1 had a similar cause: ${guess}`]);
        db.close();
    });
});
