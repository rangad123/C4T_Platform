/**
 * The application analysis on the platform: every source turned into a fragment, merged, rules carried forward, a version stored only
 * when something changed. Scripted model (no provider), in-memory database, a local object store (fast tier).
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { z } from "zod";
import type { LlmClient } from "../../../src/engine/llm/provider.js";
import type { AppModel as UnderstandingModel, PageModel } from "../../../src/engine/understanding/app-model.js";
import { AppAnalysis, redactFragment, sourceReuseOn, type AnalysisInputs } from "../../../src/platform/knowledge/app-analysis.js";
import { merge } from "../../../src/engine/intel/merge.js";
import { AppModelSchema } from "../../../src/engine/intel/model.js";
import { fragmentFromExploration } from "../../../src/engine/intel/from-exploration.js";
import { AppIntelStore } from "../../../src/platform/knowledge/app-intel-store.js";
import { Db } from "../../../src/platform/db/db.js";
import { createObjectStore, type ObjectStore } from "../../../src/platform/storage/object-store.js";
import { deleteProject } from "../../../src/platform/projects/folders.js";

const at = "2026-11-16T09:00:00.000Z";
const SECRET = "abcd1234secretvalue";
const dirs: string[] = [];
afterAll(() => dirs.forEach((d) => fs.rmSync(d, { recursive: true, force: true })));

/** A model double: for every document it is shown, one rule per line that says "must", quoting that line; it fails on "FAILNOW". */
function scripted(): LlmClient & { prompts: string[] } {
    const prompts: string[] = [];
    return {
        modelName: "scripted",
        prompts,
        async object<T extends z.ZodTypeAny>(args: { prompt: string; schema: T }): Promise<z.infer<T>> {
            prompts.push(args.prompt);
            if (args.prompt.includes("FAILNOW")) throw new Error("The provider did not answer.");
            const known = [...args.prompt.matchAll(/^([\w-]+): (.+)$/gm)].filter((m) => args.prompt.indexOf("<known-workflows>") >= 0 && m.index! < args.prompt.indexOf("</known-workflows>"));
            const rules = [];
            for (const d of args.prompt.matchAll(/<document ref="([^"]+)">\n([\s\S]*?)\n<\/document>/g)) {
                for (const l of d[2]!.split("\n")) {
                    const m = /^(\d+)\| (.*)$/.exec(l);
                    if (!m || !/must/.test(m[2]!)) continue;
                    const workflows = known.filter((k) => m[2]!.toLowerCase().includes(k[2]!.toLowerCase())).map((k) => k[1]!);
                    rules.push({ kind: "constraint", description: m[2]!.slice(0, 100), expected: m[2]!, doc: d[1], lines: [Number(m[1])], quote: m[2]!, confidence: 0.8, workflows });
                }
            }
            return args.schema.parse({ rules, workflows: [], roles: [], transitions: [] });
        },
    } as unknown as LlmClient & { prompts: string[] };
}

const page = (p: string, purpose: string): PageModel =>
    ({ url: `https://shop.test${p}`, path: p, title: p, type: "other", purpose, depth: 0, status: 200, headings: [], forms: [], components: [], links: [], aria: "", text: "", apiCalls: [], revealed: [], consoleErrors: [], discovery: 2 }) as unknown as PageModel;

const understanding = (pages: PageModel[]): UnderstandingModel =>
    ({
        url: "https://shop.test",
        origin: "https://shop.test",
        siteType: "ecommerce",
        purpose: "A shop",
        features: [],
        pages,
        navigation: [],
        apis: [{ method: "POST", path: "/api/cart/items", origin: "https://shop.test", statuses: [200], queryParams: [], source: "network", usedIn: ["/cart"] }],
        authentication: { required: false, mechanisms: [], loggedIn: false },
        journeys: [{ name: "Checkout", description: "Buy", steps: ["Open the cart", "Pay"], priority: "high", pages: ["/cart"], requiresAuth: false }],
        externalDependencies: [],
        documentedTestCases: [],
        stats: { pagesVisited: pages.length, pagesSkipped: 0, apisFound: 1, durationMs: 1 },
    }) as unknown as UnderstandingModel;

const OPENAPI = {
    openapi: "3.0.0",
    info: { title: "Shop", version: "1" },
    paths: { "/api/orders/{id}": { get: { responses: { "200": { description: "The order" }, "404": { description: `No such order. Use token=${SECRET}` } } } } },
};

/** The cart page also shows a control whose name carries a secret: what the crawl saw is stored only after redaction. */
const PAGES = [
    { ...page("/cart", "Shows the cart; a quantity must be between 1 and 10"), components: [{ role: "button", name: `Copy api_key=${SECRET}`, locatorHint: "" }] } as PageModel,
    page("/orders", "Lists orders that must be paid within 7 days"),
];

function inputs(over: Partial<AnalysisInputs> = {}): AnalysisInputs {
    return {
        exploration: { ref: "https://shop.test", model: understanding(PAGES) },
        openapi: { ref: "https://shop.test/openapi.json", read: async () => JSON.stringify(OPENAPI) },
        requirements: [{ ref: "REQ-1", title: "Cart size", description: "A cart must hold at most 50 lines.", acceptanceCriteria: "" }],
        tests: { cases: [{ ref: "TC-001", title: "Checkout", steps: [{ action: "Open the cart", expected: "The checkout total must show." }] }], scripts: [] },
        repositories: [],
        ...over,
    };
}

let db: Db;
let objects: ObjectStore;
let intel: AppIntelStore;
let analysis: AppAnalysis;
const PID = "p1";

beforeEach(() => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aitp-analysis-"));
    dirs.push(dir);
    db = new Db(":memory:");
    db.run("INSERT INTO users (id, email, name, created_at, role, status) VALUES (?,?,?,?,?,?)", "u-1", "one@people.example", "One", at, "owner", "active");
    db.run("INSERT INTO projects (id, owner_id, name, created_at, updated_at) VALUES (?,?,?,?,?)", PID, "u-1", "Shop", at, at);
    objects = createObjectStore({ artifactsDir: dir });
    intel = new AppIntelStore(db.sql, () => at);
    analysis = new AppAnalysis({ sql: db.sql, store: objects, now: () => at });
});

const fragmentKeys = async () => (await objects.list(`${PID}/intel/`)).map((o) => o.key);

describe("a first analysis", () => {
    it("stores one version from every source, with unverified rules from the documents, tests and pages", async () => {
        const llm = scripted();
        const r = await analysis.run(PID, inputs(), { llm });
        expect(r).toMatchObject({ changed: true, version: 1 });
        const v = (await intel.latest(PID))!;
        expect(v.model.pages.map((p) => p.path).sort()).toEqual(["/cart", "/orders"]);
        expect(v.model.endpoints.map((e) => `${e.origin} ${e.method} ${e.path}`).sort()).toEqual(["documented GET /api/orders/{id}", "observed POST /api/cart/items"]);
        expect(v.appVersion).toEqual({ source: "unversioned", label: "", analysedAt: at });
        const rules = await intel.rules(PID);
        expect(rules.map((x) => x.expected).sort()).toEqual(
            ["A cart must hold at most 50 lines.", "Expected after step 1: The checkout total must show.", "Purpose: Lists orders that must be paid within 7 days", "Purpose: Shows the cart; a quantity must be between 1 and 10"].sort(),
        );
        expect(new Set(rules.map((x) => x.status))).toEqual(new Set(["unverified"]));
        const sources = await intel.sources(PID);
        expect(sources.every((s) => s.status === "processed" && s.fingerprint && s.modelVersionId === v.id)).toBe(true);
        expect(sources.map((s) => s.kind).sort()).toEqual(["exploration", "exploration", "existing_tests", "openapi", "requirements"].sort());
    });

    it("offers the workflows other sources found, so a rule can be linked to one", async () => {
        const llm = scripted();
        await analysis.run(PID, inputs({ requirements: [{ ref: "REQ-2", title: "Pay", description: "Checkout must take a card.", acceptanceCriteria: "" }] }), { llm });
        expect(llm.prompts.find((p) => p.includes("REQ-2"))).toMatch(/<known-workflows>[\s\S]*journey-1-checkout: Checkout/);
        const rule = (await intel.rules(PID)).find((x) => x.expected.includes("take a card"))!;
        expect(rule.workflows).toEqual(["journey-1-checkout"]);
    });

    it("links an unchanged requirement again when the next exploration's journeys come in another order (r9 workflows-1)", async () => {
        const req = [{ ref: "REQ-2", title: "Pay", description: "Checkout must take a card.", acceptanceCriteria: "" }];
        await analysis.run(PID, inputs({ requirements: req }), { llm: scripted() });
        const before = (await intel.rules(PID)).find((x) => x.expected.includes("take a card"))!;
        await intel.decide(PID, before.id, "confirmed", "u-1");
        // The next exploration found one more journey, listed first: the checkout journey's id is journey-2-checkout now.
        const model = understanding(PAGES);
        model.journeys = [{ name: "Browse the catalogue", description: "Look", steps: ["Open the shop"], priority: "medium", pages: ["/orders"], requiresAuth: false }, ...model.journeys];
        const llm = scripted();
        await analysis.run(PID, inputs({ requirements: req, exploration: { ref: "https://shop.test", model } }), { llm });
        expect(llm.prompts.some((p) => p.includes("REQ-2"))).toBe(true);
        const after = (await intel.rules(PID)).find((x) => x.id === before.id)!;
        expect(after).toMatchObject({ status: "confirmed", workflows: ["journey-2-checkout"] });
        const checkout = (await intel.latest(PID))!.model.workflows.find((w) => w.name === "Checkout")!;
        expect(checkout).toMatchObject({ id: "journey-2-checkout", sourceType: "requirement" });
    });
});

describe("analysing again", () => {
    it("with nothing changed stores no version and makes no AI call", async () => {
        await analysis.run(PID, inputs(), { llm: scripted() });
        const llm = scripted();
        const r = await analysis.run(PID, inputs(), { llm });
        expect(r).toMatchObject({ changed: false, version: null });
        expect(llm.prompts).toEqual([]);
        expect((await intel.versions(PID)).length).toBe(1);
    });

    it("with source reuse off (LLM_SOURCE_REUSE) reads every unchanged source again, pages too", async () => {
        const first = scripted();
        await analysis.run(PID, inputs(), { llm: first });
        expect(sourceReuseOn({ LLM_SOURCE_REUSE: "off" })).toBe(false);
        expect(sourceReuseOn({})).toBe(true);
        const llm = scripted();
        await new AppAnalysis({ sql: db.sql, store: objects, now: () => at, sourceReuse: sourceReuseOn({ LLM_SOURCE_REUSE: "off" }) }).run(PID, inputs(), { llm });
        expect(llm.prompts.length).toBeGreaterThan(0);
        expect([...llm.prompts].sort()).toEqual([...first.prompts].sort());
    });

    it("re-reads only the source that changed, and carries every decision and every other source's rules", async () => {
        await analysis.run(PID, inputs(), { llm: scripted() });
        const pageRule = (await intel.rules(PID)).find((x) => x.expected.includes("between 1 and 10"))!;
        await intel.decide(PID, pageRule.id, "confirmed", "u-1");
        const llm = scripted();
        const r = await analysis.run(PID, inputs({ requirements: [{ ref: "REQ-1", title: "Cart size", description: "A cart must hold at most 60 lines.", acceptanceCriteria: "" }] }), { llm });
        expect(r).toMatchObject({ changed: true, version: 2 });
        expect(llm.prompts).toHaveLength(1);
        expect(llm.prompts[0]).toContain("REQ-1");
        const rules = await intel.rules(PID);
        expect(rules.find((x) => x.id === pageRule.id)).toMatchObject({ status: "confirmed", decidedBy: "u-1" });
        expect(rules.find((x) => x.id === pageRule.id)!.evidenceGone).toBeUndefined();
        expect(rules.filter((x) => x.evidenceGone).map((x) => x.expected)).toEqual(["A cart must hold at most 50 lines."]);
        expect(rules.find((x) => x.expected === "A cart must hold at most 60 lines.")!.status).toBe("unverified");
    });

    it("a requirement the model reads again and words differently keeps its decision; the edited one does not", async () => {
        // The requirements are one source: editing REQ-1 re-reads REQ-2 too, and the model words REQ-2's rule another way this time.
        const two = (one: string) => [
            { ref: "REQ-1", title: "Cart size", description: one, acceptanceCriteria: "" },
            { ref: "REQ-2", title: "Pay", description: "Checkout must take a card or a voucher.", acceptanceCriteria: "" },
        ];
        await analysis.run(PID, inputs({ requirements: two("A cart must hold at most 50 lines.") }), { llm: scripted() });
        const pay = (await intel.rules(PID)).find((x) => x.expected.includes("card"))!;
        const size = (await intel.rules(PID)).find((x) => x.expected.includes("50 lines"))!;
        await intel.decide(PID, pay.id, "confirmed", "u-1");
        await intel.decide(PID, size.id, "rejected", "u-1");
        const base = scripted();
        const rewording = {
            ...base,
            object: (async (args: { prompt: string; schema: z.ZodTypeAny }) => {
                const a = (await base.object(args as never)) as { rules: Array<{ kind: string; expected: string; description: string }> };
                return { ...a, rules: a.rules.map((r) => (r.expected.includes("card") ? { ...r, kind: "workflow", description: "Paying", expected: "At checkout the customer must pay with a card or a voucher." } : r)) };
            }) as LlmClient["object"],
        } as LlmClient;
        await analysis.run(PID, inputs({ requirements: two("A cart must hold at most 50 lines (wording edited).") }), { llm: rewording });
        const rules = await intel.rules(PID);
        // REQ-2 did not change: the same rule, still confirmed, found again (no "evidence gone"); the new wording is shown beside it.
        expect(rules.find((x) => x.id === pay.id)).toMatchObject({ status: "confirmed", decidedBy: "u-1", rewordedExpected: "At checkout the customer must pay with a card or a voucher." });
        expect(rules.find((x) => x.id === pay.id)!.evidenceGone).toBeUndefined();
        // REQ-1 changed: its old rule keeps the decision with its evidence gone; what was read from the edited text is a new unverified rule.
        expect(rules.find((x) => x.id === size.id)).toMatchObject({ status: "rejected", evidenceGone: { version: 2, at } });
        expect(rules.filter((x) => x.expected.includes("wording edited")).map((x) => x.status)).toEqual(["unverified"]);
    });

    it("a rule the model leaves out when reading an unchanged requirement again keeps its decision and its evidence", async () => {
        const two = (one: string) => [
            { ref: "REQ-1", title: "Cart size", description: one, acceptanceCriteria: "" },
            { ref: "REQ-2", title: "Pay", description: "Checkout must take a card or a voucher.", acceptanceCriteria: "" },
        ];
        await analysis.run(PID, inputs({ requirements: two("A cart must hold at most 50 lines.") }), { llm: scripted() });
        const pay = (await intel.rules(PID)).find((x) => x.expected.includes("card"))!;
        await intel.decide(PID, pay.id, "confirmed", "u-1");
        const base = scripted();
        const forgetful = {
            ...base,
            object: (async (args: { prompt: string; schema: z.ZodTypeAny }) => {
                const a = (await base.object(args as never)) as { rules: Array<{ expected: string }> };
                return { ...a, rules: a.rules.filter((r) => !r.expected.includes("card")) };
            }) as LlmClient["object"],
        } as LlmClient;
        await analysis.run(PID, inputs({ requirements: two("A cart must hold at most 50 lines (wording edited).") }), { llm: forgetful });
        const after = (await intel.rules(PID)).find((x) => x.id === pay.id)!;
        expect(after).toMatchObject({ status: "confirmed", decidedBy: "u-1", expected: pay.expected });
        expect(after.evidenceGone).toBeUndefined();
        // The same reading of a requirement that is gone leaves the rule with its evidence gone.
        await analysis.run(PID, inputs({ requirements: two("A cart must hold at most 50 lines (wording edited).").slice(0, 1) }), { llm: forgetful });
        expect((await intel.rule(PID, pay.id))!.evidenceGone).toEqual({ version: 3, at });
    });

    it("sends only the pages that changed, and keeps the rules of the pages that did not", async () => {
        await analysis.run(PID, inputs(), { llm: scripted() });
        const llm = scripted();
        const pages = [PAGES[0]!, page("/orders", "Lists orders that must be paid within 14 days")];
        await analysis.run(PID, inputs({ exploration: { ref: "https://shop.test", model: understanding(pages) } }), { llm });
        expect(llm.prompts).toHaveLength(1);
        expect(llm.prompts[0]).toContain("page:/orders");
        expect(llm.prompts[0]).not.toContain("page:/cart");
        const rules = await intel.rules(PID);
        expect(rules.find((x) => x.expected.includes("between 1 and 10"))!.evidenceGone).toBeUndefined();
        expect(rules.find((x) => x.expected.includes("within 7 days"))!.evidenceGone).toEqual({ version: 2, at });
    });

    it("marks a failed AI call on its source with a sentence and keeps what the other sources and the last good read found", async () => {
        await analysis.run(PID, inputs(), { llm: scripted() });
        const r = await analysis.run(PID, inputs({ requirements: [{ ref: "REQ-1", title: "Cart size", description: "FAILNOW: a cart must hold at most 60 lines.", acceptanceCriteria: "" }] }), { llm: scripted() });
        expect(r.failed).toEqual([expect.objectContaining({ kind: "requirements" })]);
        const req = (await intel.sources(PID)).find((s) => s.kind === "requirements")!;
        expect(req.status).toBe("failed");
        expect(req.error).toMatch(/failed: The provider did not answer\./);
        const v = (await intel.latest(PID))!;
        expect(v.model.missingContext.map((m) => m.text).join("\n")).toMatch(/requirements document .* could not be used/);
        expect((await intel.rules(PID)).filter((x) => x.evidenceGone)).toEqual([]);
        // Retried next time, because what was read last is not what is there now.
        const llm = scripted();
        await analysis.run(PID, inputs({ requirements: [{ ref: "REQ-1", title: "Cart size", description: "A cart must hold at most 60 lines.", acceptanceCriteria: "" }] }), { llm });
        expect(llm.prompts).toHaveLength(1);
        expect((await intel.sources(PID)).find((s) => s.kind === "requirements")!.status).toBe("processed");
    });

    it("a requirements part that fails keeps the other parts' new rules and the last reading's rules of its own (bench-seeded-1)", async () => {
        // 45 requirements: the first 40 are read in one part, the last 5 in another.
        const reqs = (n: (i: number) => number, fail = "") =>
            Array.from({ length: 45 }, (_, i) => ({ ref: `REQ-${i + 1}`, title: "Cart size", description: `${i === 44 ? fail : ""}A cart ${i + 1} must hold at most ${n(i)} lines.`, acceptanceCriteria: "" }));
        await analysis.run(PID, inputs({ requirements: reqs(() => 50) }), { llm: scripted() });
        const r = await analysis.run(PID, inputs({ requirements: reqs((i) => (i === 0 ? 60 : 50), "FAILNOW ") }), { llm: scripted() });
        expect(r.failed).toEqual([{ kind: "requirements", ref: expect.any(String), error: expect.stringMatching(/^Reading part 2 of 2 with AI failed: The provider did not answer\. What the other parts state is kept\.$/) }]);
        const rules = (await intel.rules(PID)).filter((x) => x.sourceType === "requirement");
        // The changed requirement of the part that was read has its new rule; those of the failed part keep theirs, not marked.
        expect(rules.map((x) => x.expected)).toContain("A cart 1 must hold at most 60 lines.");
        expect(rules.filter((x) => /A cart (4[1-5]) must/.test(x.expected))).toHaveLength(5);
        expect(rules.filter((x) => x.evidenceGone && /A cart (4[1-5]) must/.test(x.expected))).toEqual([]);
        expect((await intel.sources(PID)).find((s) => s.kind === "requirements")!.status).toBe("failed");
    });
});

describe("without an AI key", () => {
    it("still builds the structure, says why rules are missing, and makes no call", async () => {
        const r = await analysis.run(PID, inputs(), { noAi: "You have no AI key." });
        expect(r).toMatchObject({ changed: true, version: 1 });
        const v = (await intel.latest(PID))!;
        expect(v.model.pages).toHaveLength(2);
        expect(v.model.endpoints).toHaveLength(2);
        expect(v.model.missingContext.map((m) => m.text)).toContain("Rules were not read from documents, tests or pages: You have no AI key.");
        expect(await intel.rules(PID)).toEqual([]);
        expect((await intel.sources(PID)).filter((s) => s.kind === "requirements").map((s) => s.status)).toEqual(["connected"]);
        expect((await analysis.run(PID, inputs(), { noAi: "You have no AI key." })).changed).toBe(false);
    });
});

describe("after a run that reads nothing with AI (a fixed-rule agent)", () => {
    const readme = (commit: string, text: string) => ({ ref: "https://git.test/shop.git", commit, read: async () => ({ artefacts: [{ kind: "requirements" as const, ref: `README.md@${commit}`, path: "README.md", text }], skipped: [], notes: [] }) });
    const seen = (orders: string) => ({ ref: "https://shop.test", model: understanding([PAGES[0]!, page("/orders", orders)]) });
    const REQ = (text: string) => [{ ref: "REQ-1", title: "Cart size", description: text, acceptanceCriteria: "" }];

    it("keeps every rule read before, warns of nothing, and the next AI run reads what is new", async () => {
        await analysis.run(PID, inputs({ repositories: [readme("c1", "An order must be paid.")] }), { llm: scripted() });
        const before = await intel.rules(PID);
        // The application, a requirement and a repository file changed; the run only saw the pages.
        const newer = inputs({ exploration: seen("Lists orders that must be paid within 14 days"), requirements: REQ("A cart must hold at most 60 lines."), repositories: [readme("c2", "An order must be paid in full.")] });
        const r = await analysis.run(PID, newer, { leaveAi: true });
        expect(r).toMatchObject({ changed: true, failed: [], rules: { evidenceGone: 0 } });
        const after = await intel.rules(PID);
        expect(after.map((x) => x.expected).sort()).toEqual(before.map((x) => x.expected).sort());
        expect(after.filter((x) => x.evidenceGone)).toEqual([]);
        const v = (await intel.latest(PID))!;
        expect(v.model.pages.find((p) => p.path === "/orders")).toBeTruthy();
        expect(v.model.workflows.map((w) => w.name)).toContain("Checkout");
        expect(v.model.missingContext.map((m) => m.text).join()).not.toMatch(/AI key|not read/);
        expect((await analysis.run(PID, newer, { leaveAi: true })).changed).toBe(false);

        const llm = scripted();
        await analysis.run(PID, newer, { llm });
        const text = llm.prompts.join("\n");
        for (const fresh of ["within 14 days", "at most 60 lines", "paid in full"]) expect(text).toContain(fresh);
        expect((await intel.rules(PID)).filter((x) => !x.evidenceGone).map((x) => x.expected)).toEqual(expect.arrayContaining(["A cart must hold at most 60 lines.", "An order must be paid in full.", "Purpose: Lists orders that must be paid within 14 days", "Purpose: Shows the cart; a quantity must be between 1 and 10"]));
    });

    it("as the project's first run, leaves every page for the first AI run", async () => {
        await analysis.run(PID, inputs(), { leaveAi: true });
        expect((await intel.latest(PID))!.model.missingContext.map((m) => m.text).join()).not.toMatch(/AI key|not read/);
        const llm = scripted();
        await analysis.run(PID, inputs(), { llm });
        expect(llm.prompts.join("\n")).toContain("page:/cart");
        expect((await intel.rules(PID)).map((x) => x.expected)).toContain("Purpose: Shows the cart; a quantity must be between 1 and 10");
    });
});

describe("repositories", () => {
    const artefacts = (commit: string, readme: string) => ({
        ref: "https://git.test/shop.git",
        commit,
        read: async () => ({
            artefacts: [
                { kind: "requirements" as const, ref: `README.md@${commit}`, path: "README.md", text: readme },
                { kind: "openapi" as const, ref: `api/openapi.json@${commit}`, path: "api/openapi.json", text: JSON.stringify(OPENAPI) },
            ],
            skipped: [],
            notes: [],
        }),
    });

    it("read every artefact through the redaction before extraction and storage, each as its own source", async () => {
        const llm = scripted();
        await analysis.run(PID, inputs({ repositories: [artefacts("c1", `# Shop\nAn order must be paid. Admin password: ${SECRET}\napi_key=${SECRET}`)] }), { llm });
        expect(llm.prompts.join("\n")).not.toContain(SECRET);
        const sources = await intel.sources(PID);
        expect(sources.filter((s) => s.ref.endsWith("@c1")).map((s) => `${s.kind} ${s.ref}`).sort()).toEqual(["openapi api/openapi.json@c1", "requirements README.md@c1"]);
        expect(sources.find((s) => s.kind === "repository")).toMatchObject({ ref: "https://git.test/shop.git", status: "processed" });
        expect((await intel.rules(PID)).some((x) => x.sourceRef.startsWith("README.md"))).toBe(true);
    });

    it("are not read again while the commit is the same, and a new commit re-reads only artefacts whose text changed", async () => {
        const first = artefacts("c1", "# Shop\nAn order must be paid.");
        await analysis.run(PID, inputs({ repositories: [first] }), { llm: scripted() });
        let reads = 0;
        const same = { ...first, read: async () => (reads++, first.read()) };
        expect((await analysis.run(PID, inputs({ repositories: [same] }), { llm: scripted() })).changed).toBe(false);
        expect(reads).toBe(0);
        const llm = scripted();
        await analysis.run(PID, inputs({ repositories: [artefacts("c2", "# Shop\nAn order must be paid.")] }), { llm });
        expect(llm.prompts).toEqual([]);
        expect((await intel.sources(PID)).filter((s) => s.ref.includes("@")).map((s) => s.ref).sort()).toEqual(["README.md@c2", "api/openapi.json@c2"]);
    });
});

describe("stored fragments", () => {
    it("never hold a secret, and neither does the stored model", async () => {
        await analysis.run(PID, inputs(), { llm: scripted() });
        for (const key of await fragmentKeys()) expect((await objects.getBytes(key)).toString("utf8"), key).not.toContain(SECRET);
        expect(JSON.stringify((await intel.latest(PID))!.model)).not.toContain(SECRET);
        expect(JSON.stringify((await intel.latest(PID))!.model)).toContain(`"name":"Copy [hidden]"`);
    });

    it("keep the ids of the workflows the exploration found, however long, so merging keeps every journey and links to it", () => {
        const wf = (id: string, name: string) => ({ id, name, steps: [{ order: 0, action: name }], sourceType: "inferred", evidence: [{ kind: "page", ref: "/" }] });
        const ids = ["journey-1-sign-in-to-the-shop", "journey-2-browse-products-and-add-to-cart", "journey-5-cancel-an-unshipped-order-now", "journey-7-track-order-history-and-reorder-items"];
        const f = {
            source: { kind: "exploration", ref: "http://127.0.0.1:1", fingerprint: "f", status: "processed", processedAt: at },
            model: AppModelSchema.parse({ workflows: ids.map((id, i) => wf(id, `Journey ${i}`)) }),
            rules: [{ ref: "R-1", kind: "constraint", description: "d", expected: "Cart keeps items", sourceType: "inferred", sourceRef: "x", evidence: [{ kind: "page", ref: "/" }], explicitness: "inferred", confidence: 0.5, workflows: [ids[1]!] }],
            notes: [],
        };
        const red = redactFragment(f as never, ["Password1!"]);
        expect(red.model.workflows.map((w) => w.id)).toEqual(ids);
        expect(red.rules[0]!.workflows).toEqual([ids[1]]);
        expect(merge(undefined, [red]).model.workflows).toHaveLength(4);
    });

    it("still hide a project secret, and a secret-shaped value, that a journey's name brings into its id", () => {
        const model = { url: "http://shop.test/", origin: "http://shop.test", siteType: "", purpose: "", features: [], pages: [], navigation: [], apis: [], authentication: { required: false, mechanisms: [], loggedIn: false }, externalDependencies: [], documentedTestCases: [], stats: { pagesVisited: 0, pagesSkipped: 0, apisFound: 0, durationMs: 0 } };
        const journeys = [
            { name: `Sign in with ${SECRET}`, description: "", steps: ["a"], priority: "high", pages: [], requiresAuth: false },
            { name: "Reset with token 9f8e7d6c5b4a39281706f5e4d3c2b1a0ffeeddcc", description: "", steps: ["b"], priority: "high", pages: [], requiresAuth: false },
            { name: "Log in as Hunter2-Pass", description: "", steps: ["c"], priority: "high", pages: [], requiresAuth: false },
        ];
        const red = redactFragment(fragmentFromExploration({ model: { ...model, journeys } as never, ref: "x", now: at }), [SECRET, "Hunter2-Pass"]);
        const text = JSON.stringify(red.model.workflows).toLowerCase();
        expect(text).not.toContain(SECRET);
        expect(text).not.toContain("9f8e7d6c5b4a39281706f5e4d3c2b1a0ffeeddcc");
        expect(text).not.toContain("hunter2");
        expect(new Set(red.model.workflows.map((w) => w.id)).size).toBe(3);
    });

    it("go with their source and with their project", async () => {
        await analysis.run(PID, inputs(), { llm: scripted() });
        expect((await fragmentKeys()).length).toBe(5);
        await analysis.run(PID, inputs({ openapi: undefined }), { llm: scripted() });
        expect((await intel.sources(PID)).some((s) => s.kind === "openapi")).toBe(false);
        expect((await fragmentKeys()).length).toBe(4);
        await deleteProject(db, objects, PID);
        expect(await fragmentKeys()).toEqual([]);
    });
});

describe("gathering a project's inputs", () => {
    it("reads the latest exploration, the saved OpenAPI address, active requirements, written cases and test scripts", async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aitp-analysis-gather-"));
        dirs.push(dir);
        const { bootstrap } = await import("../../../src/platform/bootstrap.js");
        const { loadConfig } = await import("../../../src/config.js");
        const { RequirementStore } = await import("../../../src/platform/cases/requirement-store.js");
        const { ManualCaseStore } = await import("../../../src/platform/cases/manual-case-store.js");
        const { AgentInputsStore } = await import("../../../src/platform/testing-agents/inputs-store.js");
        const { secretBoxOf } = await import("../../../src/platform/ai/config.js");
        const { gatherAnalysisInputs } = await import("../../../src/platform/knowledge/app-analysis.js");
        const p = bootstrap(loadConfig({ DATA_DIR: dir, SCHEDULER_ENABLED: "false", WORKER_EMBEDDED: "false", SECRET_KEY: "app-analysis-secret-key-0123456789abcdef" }));
        try {
            const owner = p.db.get<{ id: string }>("SELECT id FROM users LIMIT 1")!.id;
            p.db.run("INSERT INTO projects (id, owner_id, name, created_at, updated_at) VALUES (?,?,?,?,?)", "gp", owner, "Gather", at, at);
            // A saved sign-in whose password a person also typed into a requirement and a case: it never reaches a prompt or storage.
            const appId = p.repo.createApplication("gp", "https://shop.test", {}, { username: "qa.user", password: "sunflower99" } as never);
            p.repo.setAppModel(appId, understanding(PAGES));
            new AgentInputsStore(p.db, secretBoxOf(p.config)).save("gp", { site: "https://shop.test", openApiUrl: "https://shop.test/openapi.json" });
            const reqs = new RequirementStore(p.sql);
            await reqs.create("gp", { title: "Cart size", description: "A cart must hold at most 50 lines." }, "typed");
            await reqs.create("gp", { title: "Sign in", description: "Signing in as qa.user with sunflower99 must open the dashboard." }, "typed");
            await reqs.create("gp", { title: "Old rule", description: "Coupons must stack.", status: "retired" }, "typed");
            const { ManualCaseInputSchema } = await import("../../../src/engine/manual/cases.js");
            new ManualCaseStore(p.db).createCase("gp", ManualCaseInputSchema.parse({ title: "Checkout", steps: [{ action: "Open the cart", expected: "The total must show." }] }));
            // Written by the AI from a requirement (linked as generated): not a source.
            const gen = new ManualCaseStore(p.db).addGenerated("gp", [ManualCaseInputSchema.parse({ title: "AI case", steps: [{ action: "Pay", expected: "The receipt must show." }] })]).created[0]!;
            const req1 = (await reqs.list("gp"))[0]!;
            await reqs.link("gp", req1.id, { automated: [], manual: [gen.id] }, "generated");
            // Scripts: one a person wrote, one an exploration wrote.
            const { TestSpecSchema } = await import("../../../src/engine/spec/schema.js");
            const suite = p.repo.getOrCreateSuite("gp", "Main", "main");
            const spec = (key: string, origin: string, expected: string) =>
                TestSpecSchema.parse({ testId: key, title: key, kind: "web", category: "General", steps: [{ action: "navigate", url: "/cart" }], expectedResults: [expected], source: { origin } });
            p.repo.insertTest({ projectId: "gp", suiteId: suite, jobId: null, spec: spec("WEB-001", "manual", "The basket must keep its lines."), framework: "playwright", validationStatus: "PENDING" });
            p.repo.insertTest({ projectId: "gp", suiteId: suite, jobId: null, spec: spec("WEB-002", "exploration", "The order total must show 0.00 after paying."), framework: "playwright", validationStatus: "PENDING" });
            // Written by the AI for a case, saved with a person-looking origin: recognised by who wrote it.
            const { withVersionSource } = await import("../../../src/platform/reviews/store.js");
            withVersionSource("ai", () => p.repo.insertTest({ projectId: "gp", suiteId: suite, jobId: null, spec: spec("WEB-003", "imported", "The account must lock after 3 failed attempts."), framework: "playwright", validationStatus: "PENDING" }));
            const asked: string[] = [];
            const inputs = await gatherAnalysisInputs(p, "gp", { fetchText: async (u) => (asked.push(u), JSON.stringify(OPENAPI)) });
            expect(inputs.exploration).toMatchObject({ ref: "https://shop.test" });
            expect(inputs.requirements.map((r) => r.title)).toEqual(["Cart size", "Sign in"]);
            // Only what a person wrote or imported is read as an existing test; what the AI or an exploration wrote is not read at all.
            expect(inputs.tests.cases).toEqual([expect.objectContaining({ title: "Checkout", steps: [{ action: "Open the cart", expected: "The total must show." }] })]);
            expect(inputs.tests.scripts.map((x) => x.key)).toEqual(["WEB-001"]);
            expect(inputs.repositories).toEqual([]);
            expect(inputs.secrets).toContain("sunflower99");
            const llm = scripted();
            const r = await new AppAnalysis({ sql: p.sql, store: p.store, now: () => at }).run("gp", inputs, { llm });
            expect(llm.prompts.join("\n")).not.toContain("sunflower99");
            for (const o of await p.store.list("gp/intel/")) expect((await p.store.getBytes(o.key)).toString("utf8"), o.key).not.toContain("sunflower99");
            expect(asked).toEqual(["https://shop.test/openapi.json"]);
            expect(r).toMatchObject({ changed: true, version: 1, failed: [] });
            const expectations = (await new AppIntelStore(p.sql).rules("gp")).map((x) => x.expected).join("\n");
            expect(expectations).toContain("The basket must keep its lines.");
            expect(expectations).not.toContain("0.00 after paying");
            expect(expectations).not.toContain("receipt");
            expect(expectations).not.toContain("lock after 3 failed");
            expect(expectations).not.toContain("sunflower99");
            // oracles-6: the AI's cases stay the AI's when their requirement is deleted or the generated link removed.
            const [genA, genB] = new ManualCaseStore(p.db).addGenerated("gp", [ManualCaseInputSchema.parse({ title: "AI case A", steps: [{ action: "Add 51 lines", expected: "Refused with 'Cart full (max 50)'" }] }), ManualCaseInputSchema.parse({ title: "AI case B", steps: [{ action: "Sign in", expected: "The dashboard opens." }] })]).created;
            const [cartSize, signIn] = await reqs.list("gp");
            await reqs.link("gp", cartSize!.id, { automated: [], manual: [genA!.id] }, "generated");
            await reqs.link("gp", signIn!.id, { automated: [], manual: [genB!.id] }, "generated");
            await reqs.remove("gp", cartSize!.id);
            await reqs.unlink("gp", signIn!.id, genB!.id);
            expect((await gatherAnalysisInputs(p, "gp", { fetchText: async () => JSON.stringify(OPENAPI) })).tests.cases.map((c) => c.title)).toEqual(["Checkout"]);
        } finally {
            p.db.close();
        }
    }, 60_000);

    it("refuses an OpenAPI document over the size cap with a sentence", async () => {
        const { fetchOpenApi, OPENAPI_LIMITS } = await import("../../../src/platform/knowledge/app-analysis.js");
        const big = (async () => new Response("x".repeat(OPENAPI_LIMITS.bytes + 1))) as unknown as typeof fetch;
        await expect(fetchOpenApi("https://shop.test/openapi.json", big)).rejects.toThrow(/larger than 2 MB/);
        const missing = (async () => new Response("no", { status: 404 })) as unknown as typeof fetch;
        await expect(fetchOpenApi("https://shop.test/openapi.json", missing)).rejects.toThrow(/answered 404/);
    });
});

describe("stopping an analysis", () => {
    it("does not wait for an AI call in flight, and keeps nothing of the run", async () => {
        let calls = 0;
        const never = { modelName: "slow", object: () => (calls++, new Promise(() => undefined)) } as unknown as LlmClient;
        const stop = new AbortController();
        const run = analysis.run(PID, inputs(), { llm: never, signal: stop.signal });
        for (let i = 0; i < 100 && calls === 0; i++) await new Promise((r) => setTimeout(r, 5));
        expect(calls).toBe(1);
        stop.abort();
        await expect(run).rejects.toThrow("The reading was stopped before it finished.");
        expect(calls).toBe(1);
        expect(await intel.latest(PID)).toBeUndefined();
    });
});

describe("storing an analysis", () => {
    it("keeps the version and its rules together: a fault leaves neither, and the next analysis stores both", async () => {
        const spy = vi.spyOn(AppIntelStore.prototype, "saveCarried").mockRejectedValueOnce(new Error("database is locked"));
        await expect(analysis.run(PID, inputs(), { llm: scripted() })).rejects.toThrow(/locked/);
        spy.mockRestore();
        expect(await intel.latest(PID)).toBeUndefined();
        const again = await analysis.run(PID, inputs(), { llm: scripted() });
        expect(again).toMatchObject({ changed: true, version: 1 });
        expect((await intel.rules(PID)).length).toBeGreaterThan(0);
    });

    it("stops during a repository read that does not answer", async () => {
        const stop = new AbortController();
        const run = analysis.run(PID, inputs({ repositories: [{ ref: "https://git.test/r.git", commit: "a".repeat(40), read: () => new Promise(() => undefined) }] }), { llm: scripted(), signal: stop.signal });
        setTimeout(() => stop.abort(), 30);
        await expect(run).rejects.toThrow("The reading was stopped before it finished.");
        expect(await intel.latest(PID)).toBeUndefined();
    });
});
