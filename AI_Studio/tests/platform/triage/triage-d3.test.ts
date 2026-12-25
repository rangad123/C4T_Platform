/**
 * Round 9, owner decisions on Bug Triage duplicates (lane d3): each test fails before its change.
 *  - r8-5: two bugs that share only a component (an area, or a path segment such as a locale "en") are not related; the component still
 *    counts next to other facts, and the AI may drop a related pair it calls a different defect (not one a person linked).
 *  - r8-6: the possible-duplicates count (tile and insight) counts open bugs only.
 *  - r9-8: with the duplicates option off, no duplicate count shows: dashboard tiles, insights, tabs and the report workbook.
 * Scripted LlmClient, in-memory databases; screens rendered to HTML.
 */
import { fileURLToPath } from "node:url";
import { createElement, type FunctionComponent } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { LlmClient } from "../../../src/engine/llm/provider.js";

// The embedding model loads but fails on every text (similar.ts then ranks by keywords), so nothing is downloaded.
vi.mock("@huggingface/transformers", () => ({
    pipeline: async () => async () => {
        throw new Error("embedding failed");
    },
}));
import { readSheet } from "../../../src/engine/manual/xlsx-read.js";
import { Db } from "../../../src/platform/db/db.js";
import { mergeAiVerdicts } from "../../../src/platform/triage/ai-merge.js";
import { analyseBug, matchFactsOf, type TriageBugInput } from "../../../src/platform/triage/analyse.js";
import { buildTriageReport } from "../../../src/platform/triage/report.js";
import { scoreDeterministic, type Verdict } from "../../../src/platform/triage/score.js";
import { TriageStore } from "../../../src/platform/triage/store.js";
import { DEFAULT_TRIAGE_SETTINGS, type TriageSettings } from "../../../src/platform/triage/types.js";

const T0 = new Date().toISOString();
function bug(over: Partial<TriageBugInput> & { id: string; number: number }): TriageBugInput {
    return {
        title: "Pay button does nothing",
        description: null,
        steps: null,
        expected: null,
        actual: null,
        environment: null,
        area: null,
        category: null,
        severity: null,
        priority: null,
        status: "new",
        rootCause: null,
        duplicateOf: null,
        createdAt: T0,
        ...over,
    };
}
const settings = (duplicates: boolean): TriageSettings => ({ ...DEFAULT_TRIAGE_SETTINGS, options: { ...DEFAULT_TRIAGE_SETTINGS.options, duplicates } });

describe("r8-5: a shared component alone connects nothing", () => {
    const cart = bug({ id: "a", number: 1, area: "Shop", description: "The total on https://shop.test/en/cart is wrong after a coupon." });
    const avatar = bug({ id: "b", number: 2, area: "Shop", title: "Avatar upload refused", description: "A png on https://shop.test/en/account is refused." });

    it("the same area path, or the same locale segment, is not a related pair", () => {
        expect(matchFactsOf(cart).components).toContain("shop");
        expect(matchFactsOf(cart).components).toContain("en");
        expect(scoreDeterministic(matchFactsOf(cart), matchFactsOf(avatar))).toBeNull();
    });

    it("next to another fact the component still counts", () => {
        const samePage = bug({ ...avatar, description: "A png on https://shop.test/en/cart is refused." });
        const v = scoreDeterministic(matchFactsOf(cart), matchFactsOf(samePage))!;
        expect(v.kind).toBe("related");
        expect(v.signals.map((s) => s.signal)).toEqual(["url", "component"]);
    });

    it("analysis keeps no match for such a pair, so nothing is listed or linked as a possible duplicate", async () => {
        const r = await analyseBug({ bug: avatar, others: [cart], members: [], history: [], settings: settings(true), llm: null });
        expect(r.matches).toEqual([]);
    });

    const related: Verdict = {
        candidateBugId: "rel",
        kind: "related",
        method: "system",
        confidence: 45,
        signals: [{ signal: "url", detail: "https://shop.test/checkout" }],
        explanation: "Related: both reports show the same page.",
    };

    it("the AI may drop a related pair it calls a different defect, but not one a person linked", () => {
        const linked: Verdict = { ...related, candidateBugId: "lnk", signals: [{ signal: "relationship", detail: "marked duplicate on the bug" }] };
        const out = mergeAiVerdicts(
            [related, linked],
            [
                { candidateBugId: "rel", kind: "independent", confidence: 90, explanation: "One is a wrong tax rate, the other a hidden Pay button." },
                { candidateBugId: "lnk", kind: "independent", confidence: 90, explanation: "Different." },
            ],
        );
        expect(out.map((v) => [v.candidateBugId, v.kind])).toEqual([["rel", "independent"]]);
    });

    it("a related pair the AI calls independent is gone from the analysis", async () => {
        const tax = bug({ id: "t", number: 1, title: "Wrong tax rate", description: "Tax on https://shop.test/checkout is 21% instead of 19%." });
        const pay = bug({ id: "p", number: 2, title: "Pay button hidden", description: "On https://shop.test/checkout the Pay button is under the footer." });
        const llm = {
            modelName: "scripted",
            async text(args: { system: string; prompt: string }) {
                if (!args.system.includes('"verdicts"')) return "{}";
                const verdicts = [{ candidateBugId: "t", kind: "INDEPENDENT", confidence: 90, explanation: "A tax rate and a hidden button are different defects.", evidence: [{ type: "bug", id: "t", field: "description", quote: "21% instead of 19%" }] }];
                return JSON.stringify({ verdicts });
            },
        } as unknown as LlmClient;
        const on = settings(true);
        const only = { ...on, options: Object.fromEntries(Object.keys(on.options).map((k) => [k, k === "duplicates"])) } as TriageSettings;
        expect((await analyseBug({ bug: pay, others: [tax], members: [], history: [], settings: only, llm: null })).matches.map((m) => m.kind)).toEqual(["related"]);
        const r = await analyseBug({ bug: pay, others: [tax], members: [], history: [], settings: only, llm });
        expect(r.matches).toEqual([]);
    });
});

/** A triage project with bugs in the given statuses (BUG-1...) and proposed likely pairs between them (by number). */
async function project(statuses: string[], pairs: Array<[number, number]>) {
    const db = new Db(":memory:");
    db.run("INSERT INTO users (id, email, name, created_at, role, status) VALUES ('u', 'u@people.example', 'U', ?, 'owner', 'active')", T0);
    db.run("INSERT INTO projects (id, owner_id, name, created_at, updated_at, project_type) VALUES ('p', 'u', 'Shop bugs', ?, ?, 'triage')", T0, T0);
    const store = new TriageStore(db.sql);
    const ids: string[] = [];
    for (const [i, status] of statuses.entries()) {
        const id = await store.create("p", { title: `Bug ${i + 1}`, description: `Report number ${i + 1}.` }, "manual", null);
        db.run("UPDATE triage_bugs SET status = ? WHERE id = ?", status, id);
        ids.push(id);
    }
    for (const [n, [x, y]] of pairs.entries()) {
        db.run("INSERT INTO triage_matches (id, project_id, bug_id, candidate_id, kind, method, confidence, state, created_at) VALUES (?, 'p', ?, ?, 'likely', 'system', 80, 'proposed', ?)", `m${n}`, ids[x - 1], ids[y - 1], T0);
    }
    return { db, store };
}

describe("r8-6: possible duplicates count open bugs only", () => {
    it("a pair of two closed duplicates counts nothing; a closed bug paired with an open one counts the open one", async () => {
        // BUG-2 and BUG-3 were both accepted as duplicates of BUG-1; their own pair stays proposed and nobody can decide it any more.
        // BUG-4 (new) is paired with BUG-5 (verified).
        const { db, store } = await project(["new", "duplicate", "duplicate", "new", "verified"], [[3, 2], [4, 5]]);
        const s = await store.summary("p");
        expect(s.tiles.duplicates).toBe(1);
        expect(s.insights.duplicates).toBe(1);
        db.close();
    });
});

describe("r9-8: with the duplicates option off, no duplicate count shows", () => {
    // A .tsx screen: the server's tsc (which runs over tests/) cannot read JSX, so the path is a variable.
    const file = fileURLToPath(new URL("../../../web/src/features/triage/TriagePage.tsx", import.meta.url));
    const summary = (duplicates: boolean) => ({
        tiles: { total: 3, critical: 0, high: 0, medium: 0, low: 0, duplicates: 2, awaitingApproval: 0 },
        insights: { fixNow: 0, duplicates: 2, invalid: 0, deferred: 0, awaiting: 0 },
        tabs: { all: 3, triaged: 0, needsReview: 0, duplicates: 2, critical: 0, defer: 0 },
        settings: settings(duplicates),
    });

    it("the dashboard's tiles, insights and tabs", async () => {
        const page = (await import(/* @vite-ignore */ file)) as {
            Tiles: FunctionComponent<{ s: unknown }>;
            Insights: FunctionComponent<{ s: unknown; hrefWith: () => string }>;
            tabsShown: (s: unknown) => Array<{ key: string }>;
        };
        const html = (duplicates: boolean) =>
            renderToStaticMarkup(createElement(page.Tiles, { s: summary(duplicates) })) + renderToStaticMarkup(createElement(page.Insights, { s: summary(duplicates), hrefWith: () => "#" }));
        expect(html(true)).toContain("Possible duplicates");
        expect(html(true)).toContain("2 possible duplicates found");
        expect(html(false)).not.toMatch(/duplicate/i);
        expect(page.tabsShown(summary(true)).map((t) => t.key)).toContain("duplicates");
        expect(page.tabsShown(summary(false)).map((t) => t.key)).not.toContain("duplicates");
    });

    it("the report workbook", async () => {
        const { db } = await project(["new", "new"], [[2, 1]]);
        const rows = async (duplicates: boolean) => readSheet(await buildTriageReport(db.sql, "p", "Shop bugs", 90, duplicates), "Bug triage report").map((r) => r[0]);
        expect(await rows(true)).toContain("Possible duplicates");
        expect(await rows(false)).not.toContain("Possible duplicates");
        db.close();
    });
});
