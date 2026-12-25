/**
 * Round 8, Bug Triage lane: each test fails before its fix.
 *  - An edit's history line names the fields that changed, not every field the form sent.
 *  - Problem lines of a CSV import name the row as a spreadsheet shows it, blank lines included.
 *  - Re-analyse all keeps a pair another bug proposed when this bug's text is unchanged (it may simply not have compared with that bug).
 *  - A report that names its browser or system in the text is not missing its environment.
 *  - The Azure DevOps panel says why a work item waits for another attempt.
 * In-memory databases and a scripted LlmClient; the panel is rendered to HTML with its reads answered here.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createElement, type FunctionComponent } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { loadConfig } from "../../../src/config.js";
import type { LlmClient } from "../../../src/engine/llm/provider.js";
import { usageStoreFor } from "../../../src/platform/ai/usage-store.js";
import { Db } from "../../../src/platform/db/db.js";
import { extractFacts } from "../../../src/platform/triage/extract.js";
import { readRows, tableOf } from "../../../src/platform/triage/import.js";
import { PROMPT_VERSIONS, TRIAGE_PROMPTS } from "../../../src/platform/triage/prompts.js";
import { claimRun, runTriage } from "../../../src/platform/triage/run.js";
import { TriageStore } from "../../../src/platform/triage/store.js";
import { DEFAULT_TRIAGE_SETTINGS } from "../../../src/platform/triage/types.js";

/** What each read of a rendered screen gets, by the end of its path. */
const answers = new Map<string, unknown>();
vi.mock("../../../web/src/lib/hooks.js", async (orig) => ({
    ...(await orig<typeof import("../../../web/src/lib/hooks.js")>()),
    useFetch: (p: string | null) => ({ data: p === null ? undefined : [...answers].find(([k]) => p.endsWith(k))?.[1], error: undefined, loading: false, reload: async () => undefined }),
}));

const T0 = new Date().toISOString();
const bytes = (s: string) => new TextEncoder().encode(s);
const text = (o: Record<string, string | null>) => ({ id: "b", title: "Pay fails", description: null, steps: "1. Open the cart\n2. Press Pay", expected: "The order is placed.", actual: "Nothing happens.", environment: null, area: null, ...o });

describe("a CSV import names each row as a spreadsheet shows it", () => {
    it("counts a blank line between bugs", () => {
        // Title (1), A (2), blank (3), B (4).
        expect(tableOf(readRows("bugs.csv", bytes("Title,Severity\nA,High\n\nB,Huge\n"))).lines).toEqual([2, 4]);
    });
    it("counts a title and a blank line above the header", () => {
        expect(tableOf(readRows("bugs.csv", bytes("Sprint 12 bugs\n\nTitle,Severity\nA,Huge\n"))).lines).toEqual([4]);
    });
});

describe("the environment a report names in its text", () => {
    it("is not missing", () => {
        expect(extractFacts(text({ description: "Seen in Chrome 120 on Windows 11." })).missingInfo).not.toContain("environment");
        expect(extractFacts(text({ steps: "1. Open the app on an iPhone 14\n2. Press Pay" })).missingInfo).not.toContain("environment");
    });
    it("is still missing when the text names none (a plain word such as edge or windows is not one)", () => {
        expect(extractFacts(text({ description: "The Pay button sits on the edge of the dialog." })).missingInfo).toContain("environment");
        expect(extractFacts(text({ description: "Two windows open when I press Pay." })).missingInfo).toContain("environment");
        expect(extractFacts(text({})).missingInfo).toContain("environment");
    });
});

describe("Re-analyse all", () => {
    /** Analyses: a summary quoting the title; the comparison finds nothing. */
    const scripted = {
        modelName: "scripted-model",
        model: "scripted-model",
        usage: { inputTokens: 0, outputTokens: 0 },
        async text(args: { system: string; prompt: string }) {
            if (args.system === TRIAGE_PROMPTS.compare[PROMPT_VERSIONS.compare]) return JSON.stringify({ verdicts: [] });
            const id = /"bugId":"([^"]+)"/.exec(args.prompt)?.[1] ?? "";
            return JSON.stringify({ SUMMARY: { value: { text: "Paying fails." }, rationale: "The report says so.", evidence: [{ type: "bug", id, field: "title", quote: "Pay" }], confidence: 80 } });
        },
        async object() {
            throw new Error("not used");
        },
    } as unknown as LlmClient;

    it("keeps a pair another bug proposed when this bug's text did not change", async () => {
        vi.spyOn(console, "warn").mockImplementation(() => undefined);
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aitp-r8-triage-"));
        const db = new Db(":memory:");
        db.run("INSERT INTO users (id, email, name, created_at, role, status) VALUES ('u', 'u@people.example', 'U', ?, 'owner', 'active')", T0);
        db.run("INSERT INTO projects (id, owner_id, name, created_at, updated_at, project_type) VALUES ('p', 'u', 'Shop bugs', ?, ?, 'triage')", T0, T0);
        const store = new TriageStore(db.sql);
        const a = await store.create("p", { title: "Pay fails", description: "Paying by card does nothing." }, "manual", null);
        const b = await store.create("p", { title: "Card payment stuck", description: "The spinner never stops after Pay." }, "manual", null);
        // A was analysed as it is now; B (fixed and verified since) was analysed too, and the AI found A to be its duplicate then.
        db.run("UPDATE triage_bugs SET analysed_hash = content_hash, status = 'ai_analysed' WHERE id = ?", a);
        db.run("UPDATE triage_bugs SET analysed_hash = content_hash, status = 'verified' WHERE id = ?", b);
        db.run("INSERT INTO triage_matches (id, project_id, bug_id, candidate_id, kind, method, confidence, state, created_at) VALUES ('m', 'p', ?, ?, 'likely', 'ai', 80, 'proposed', ?)", b, a, T0);
        const { runId, bugIds } = await claimRun(db.sql, "p", null, { model: "scripted-model", all: true });
        expect(bugIds).toEqual([a]);
        await runTriage({ sql: db.sql, usage: usageStoreFor(db, loadConfig({ DATA_DIR: dir })), llm: scripted, billing: { owner: "personal", personId: "u" }, projectId: "p", runId, startedBy: null, bugIds, settings: DEFAULT_TRIAGE_SETTINGS });
        expect(db.get("SELECT status, done FROM triage_runs WHERE id = ?", runId)).toEqual({ status: "done", done: 1 });
        expect(db.get("SELECT state FROM triage_matches WHERE id = 'm'")).toEqual({ state: "proposed" });
        db.close();
        fs.rmSync(dir, { recursive: true, force: true });
        vi.restoreAllMocks();
    });
});

describe("editing a bug", () => {
    it("names only the fields that changed, though the form sends them all", async () => {
        const db = new Db(":memory:");
        db.run("INSERT INTO users (id, email, name, created_at, role, status) VALUES ('u', 'u@people.example', 'U', ?, 'owner', 'active')", T0);
        db.run("INSERT INTO projects (id, owner_id, name, created_at, updated_at, project_type) VALUES ('p', 'u', 'Shop bugs', ?, ?, 'triage')", T0, T0);
        const store = new TriageStore(db.sql);
        const id = await store.create("p", { title: "Pay fails", description: "Paying by card does nothing.", environment: "Chrome 120" }, "manual", null);
        // What the edit form sends (routes.ts PATCH names these fields in the bug's history): every text field, only the steps changed.
        const form = { title: "Pay fails", description: "Paying by card does nothing.", steps: "1. Open the cart\n2. Press Pay", expected: "", actual: "", environment: "Chrome 120", area: "", reporter: "" };
        expect(await store.updateText("p", id, form)).toEqual(["steps"]);
        expect(await store.updateText("p", id, form)).toEqual([]);
        db.close();
    });
});

describe("the Azure DevOps panel", () => {
    // A .tsx screen: the server's tsc (which runs over tests/) cannot read JSX, so the path is a variable.
    const screen = (p: string) => import(/* @vite-ignore */ fileURLToPath(new URL(`../../../web/src/features/${p}.tsx`, import.meta.url))) as Promise<Record<string, FunctionComponent<Record<string, unknown>>>>;

    it("says why a work item waits for another attempt", async () => {
        const { AzureDevOpsPanel } = await screen("triage/AzureDevOpsPanel");
        const connection = { id: "c1", projectId: "p", orgUrl: "https://dev.azure.com/shop", adoProject: "Shop", statusField: null, aiSetsFields: false, bugTypeMissing: false, createdBy: null, createdAt: T0, updatedAt: T0, webhookUrl: "/api/hooks/azure-devops/c1" };
        answers.set("/azure-devops", { connections: [connection] });
        answers.set("/items", {
            items: [{ id: "i1", connectionId: "c1", workItemId: 42, status: "Pending", attempts: 2, nextAttemptAt: "2026-12-24T10:05:00.000Z", lastError: "Azure DevOps answered 503.", result: null, attemptKey: "k", createdAt: T0, updatedAt: T0, webUrl: "https://dev.azure.com/shop/Shop/_workitems/edit/42" }],
        });
        const html = renderToStaticMarkup(createElement(AzureDevOpsPanel, { id: "p", canEdit: true, canTriage: true }));
        expect(html).toContain("Attempt 2 failed: Azure DevOps answered 503.");
    });
});
