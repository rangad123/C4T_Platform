/**
 * Round 9, Bug Triage lane: each test fails before its fix.
 *  - Frames of installed packages and of the language (axios, Django, the JDK) are not the app's stack, and a Python traceback's top is
 *    its last frame: such frames alone never make two bugs duplicates.
 *  - An exception that only reports an HTTP status (axios) is that bare status: a 404 and a 500 are different errors.
 *  - Steps, expected and actual results written under their own heading in the description (a Jira export) are not missing.
 *  - Azure DevOps: a numbered "3. Expected: ..." line in the repro steps starts the expected result.
 *  - A severity a person set (or filed) is the one the priority follows, not the AI's lower or higher view of it.
 *  - The bug page reads the facts again when the stored ones were read by older rules.
 *  - An imported bug is kept within the bug API's field lengths, so its edit form can be saved.
 *  - An import says which rows it skipped for having no title.
 *  - The run card says when a run took only part of the bugs.
 * Pure functions, an in-memory database, the real server for the edit, and the run card rendered to HTML.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createElement, type FunctionComponent } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { FastifyRequest } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "../../../src/config.js";
import { toBugInput } from "../../../src/platform/azure-devops/mapping.js";
import type { AdoWorkItem } from "../../../src/platform/azure-devops/types.js";
import { bootstrap, type Platform } from "../../../src/platform/bootstrap.js";
import { Db } from "../../../src/platform/db/db.js";
import { buildServer } from "../../../src/platform/server.js";
import { matchFactsOf, type TriageBugInput } from "../../../src/platform/triage/analyse.js";
import { detailExtras } from "../../../src/platform/triage/detail.js";
import { extractErrorSignature, extractFacts, extractStackFrames } from "../../../src/platform/triage/extract.js";
import { commitImport, previewImport } from "../../../src/platform/triage/import.js";
import { assessPriority, type PriorityFacts } from "../../../src/platform/triage/priority.js";
import { scoreDeterministic } from "../../../src/platform/triage/score.js";
import { TriageStore } from "../../../src/platform/triage/store.js";
import { DEFAULT_TRIAGE_SETTINGS } from "../../../src/platform/triage/types.js";
import type { Run, TriageSummary } from "../../../web/src/features/triage/types.js";

const T0 = new Date().toISOString();
const bug = (id: string, o: Partial<TriageBugInput>): TriageBugInput => ({
    id,
    number: 1,
    title: "A bug",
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
    ...o,
});
const score = (a: TriageBugInput, b: TriageBugInput) => scoreDeterministic(matchFactsOf(a), matchFactsOf(b));
const bytes = (s: string) => new TextEncoder().encode(s);

describe("the app's own stack frames", () => {
    const axios = (status: number) =>
        `AxiosError: Request failed with status code ${status}\n` +
        "    at settle (http://localhost:5173/node_modules/.vite/deps/axios.js?v=1:1204:12)\n" +
        "    at XMLHttpRequest.onloadend (http://localhost:5173/node_modules/.vite/deps/axios.js?v=1:1421:7)\n" +
        "    at Axios.request (http://localhost:5173/node_modules/.vite/deps/axios.js?v=1:2100:41)";

    it("two failed requests through axios on different screens are not duplicates", () => {
        const cart = bug("cart", { title: "Cart total does not load", actual: axios(500) });
        expect(extractStackFrames(cart.actual)).toEqual([]);
        // A 404 and a 500: nothing technical connects them.
        expect(score(cart, bug("photo", { title: "Profile photo upload fails", actual: axios(404) }))).toBeNull();
        // The same status on another screen: only related, as two bugs quoting "500 Internal Server Error" are.
        expect(score(cart, bug("orders", { title: "Orders page empty", actual: axios(500) }))?.kind).toBe("related");
    });

    it("reads a Python traceback from its last frame, without the framework's frames", () => {
        const trace = (...app: string[]) =>
            "Traceback (most recent call last):\n" +
            '  File "/usr/lib/python3.11/site-packages/django/core/handlers/exception.py", line 55, in inner\n' +
            '  File "/usr/lib/python3.11/site-packages/django/core/handlers/base.py", line 197, in _get_response\n' +
            '  File "/usr/lib/python3.11/site-packages/django/views/generic/base.py", line 104, in view\n' +
            app.map((a) => `  File "/srv/app/shop/${a.split(":")[0]}.py", line 12, in ${a.split(":")[1]}\n`).join("") +
            "Server error page shown";
        expect(extractStackFrames(trace("views:checkout", "prices:total"))).toEqual(["total (/srv/app/shop/prices.py)", "checkout (/srv/app/shop/views.py)"]);
        // Django's request handler is in every traceback of the app: it is not the same top of the stack.
        expect(score(bug("a", { actual: trace("views:checkout") }), bug("b", { actual: trace("views:profile") }))).toBeNull();
    });

    it("leaves out the JDK's own frames", () => {
        const trace =
            'java.lang.NumberFormatException: For input string: ""\n' +
            "\tat java.lang.NumberFormatException.forInputString(NumberFormatException.java:67)\n" +
            "\tat java.lang.Integer.parseInt(Integer.java:654)\n" +
            "\tat com.shop.CartService.setQuantity(CartService.java:42)";
        expect(extractStackFrames(trace)).toEqual(["com.shop.CartService.setQuantity (CartService.java)"]);
    });
});

describe("an exception that only reports an HTTP status", () => {
    it("is that status", () => {
        expect(extractErrorSignature("AxiosError: Request failed with status code 404")).toBe("http 404");
        // One that says more keeps its words.
        expect(extractErrorSignature("TypeError: Cannot read properties of undefined (reading 'price')")).toBe("typeerror: cannot read properties of undefined (reading 'price')");
    });
});

describe("parts of the report written in its description", () => {
    const jira = "Paying fails.\n\n*Steps to reproduce:*\n1. Open the cart\n2. Press Pay\n\n*Expected result:* the order is placed\nActual result:\nNothing happens.";
    it("are not missing", () => {
        expect(extractFacts(bug("j", { description: jira, environment: "Chrome 120" })).missingInfo).toEqual([]);
        // The expected and actual results written in the steps count too.
        expect(extractFacts(bug("s", { steps: "1. Open the cart\n2. Press Pay\nExpected: the order is placed\nActual: nothing happens", environment: "Chrome 120" })).missingInfo).toEqual([]);
    });
    it("are still missing when the text only mentions the words, or a heading has nothing under it", () => {
        expect(extractFacts(bug("w", { description: "Expected the total to be 2 but it was 1.", environment: "Chrome 120" })).missingInfo).toEqual(["steps", "expected", "actual"]);
        expect(extractFacts(bug("e", { description: "Steps to reproduce:\n1. Open the cart\nExpected result:\nActual result: n/a", environment: "Chrome 120" })).missingInfo).toEqual(["expected", "actual"]);
    });
});

describe("Azure DevOps repro steps written as a numbered list", () => {
    it("start the expected and actual results at their numbered headings", () => {
        const wi = {
            id: 7,
            rev: 1,
            url: "https://dev.azure.com/o/p/_apis/wit/workItems/7",
            fields: {
                "System.WorkItemType": "Bug",
                "System.Title": "Cart count wrong",
                "Microsoft.VSTS.TCM.ReproSteps": "<ol><li>Open the cart</li><li>Add a mug</li><li>Expected: the cart shows 2</li><li>Actual: the cart shows 1</li></ol>",
            },
        } as unknown as AdoWorkItem;
        expect(toBugInput(wi)).toMatchObject({ steps: "1. Open the cart\n2. Add a mug", expected: "the cart shows 2", actual: "the cart shows 1" });
    });
});

describe("a severity a person set", () => {
    const facts = (over: Partial<PriorityFacts>): PriorityFacts => ({
        bugId: "b1",
        severity: "critical",
        category: "functional",
        missingInfo: [],
        recurrenceCount: 0,
        aiFlags: [],
        aiSeverity: { severity: "medium", confidence: 60 },
        aiPriority: null,
        aiCategory: null,
        aiConfidences: [60],
        human: { severity: "critical", priority: null, category: null },
        ...over,
    });
    it("is the one the priority follows: filed Critical stays P1, though the AI's view of Medium would make it P3", () => {
        const a = assessPriority(facts({}));
        // Critical 60 points: P1. The suggestion still says what the AI's view gives (Medium, 20 points: P3).
        expect(a.effective).toMatchObject({ severity: "critical", priority: "P1" });
        expect(a.recommended).toMatchObject({ severity: "medium", priority: "P3" });
    });
    it("is not raised either: filed Low stays P3 when the AI rates it High", () => {
        expect(assessPriority(facts({ severity: "low", aiSeverity: { severity: "high", confidence: 80 }, human: { severity: "low", priority: null, category: null } })).effective).toMatchObject({ severity: "low", priority: "P3" });
    });
    it("leaves the AI's view in charge when no person set the severity", () => {
        expect(assessPriority(facts({ severity: null, human: { severity: null, priority: null, category: null } })).effective).toMatchObject({ severity: "medium", priority: "P3" });
    });
});

describe("the database parts", () => {
    const setup = () => {
        const db = new Db(":memory:");
        db.run("INSERT INTO users (id, email, name, created_at, role, status) VALUES ('u', 'u@people.example', 'U', ?, 'owner', 'active')", T0);
        db.run("INSERT INTO projects (id, owner_id, name, created_at, updated_at, project_type) VALUES ('p', 'u', 'Shop bugs', ?, ?, 'triage')", T0, T0);
        return { db, store: new TriageStore(db.sql), row: (id: string) => db.get("SELECT * FROM triage_bugs WHERE id = ?", id)! };
    };

    it("the bug page reads the facts again when older rules stored them", async () => {
        const { db, store, row } = setup();
        const id = await store.create("p", { title: "Pay fails", description: "Steps to reproduce:\n1. Open the cart\nExpected result: paid\nActual result: nothing happens", environment: "Chrome 120" }, "manual", null);
        // What a run before this round stored: version 3, which read these headings as missing.
        db.run("UPDATE triage_bugs SET profile_json = ?, analysed_hash = content_hash WHERE id = ?", JSON.stringify({ ...extractFacts(row(id) as never), version: 3, missingInfo: ["steps", "expected", "actual"] }), id);
        const { plan } = await detailExtras(db.sql, {} as FastifyRequest, "p", DEFAULT_TRIAGE_SETTINGS, row(id), { recommendations: [], matches: [] });
        expect(plan.missingInfo).toEqual([]);
        db.close();
    });

    it("an import keeps each field within the length the edit form may save, and says which rows had no title", async () => {
        const { db, row } = setup();
        const file = `Title,Environment,Area\nPay fails,${"Chrome 120 on Windows 11; ".repeat(60)},${"Checkout ".repeat(30)}\n,Firefox,Cart\nRefund fails,Safari,Cart\n`;
        const done = await commitImport(db.sql, "p", "b.csv", bytes(file), previewImport("b.csv", bytes(file)).mapping, null);
        expect(done).toMatchObject({ added: 2, skipped: 1, problems: ["Row 3: no title, so it was skipped."] });
        const stored = row(db.get<{ id: string }>("SELECT id FROM triage_bugs WHERE title = 'Pay fails'")!.id);
        expect(String(stored.environment).length).toBeLessThanOrEqual(1000);
        expect(String(stored.area).length).toBeLessThanOrEqual(200);
        db.close();
    });
});

describe("the edit form of an imported bug with a long environment", () => {
    let dir = "";
    let platform: Platform;
    let app: Awaited<ReturnType<typeof buildServer>>;
    beforeAll(async () => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), "aitp-triage-r9-"));
        platform = bootstrap(loadConfig({ DATA_DIR: dir, SCHEDULER_ENABLED: "false", WORKER_EMBEDDED: "false", SECRET_KEY: "triage-r9-secret-key-0123456789abcd" }));
        app = await buildServer(platform);
        await app.ready();
    }, 60_000);
    afterAll(async () => {
        await app?.close();
        platform?.db.close();
        fs.rmSync(dir, { recursive: true, force: true });
    });

    it("can be saved: the form sends every text field back as it was", async () => {
        const call = (method: string, url: string, payload?: object) =>
            app.inject({ method: method as "GET", url, headers: { "x-requested-with": "ai-studio" }, ...(payload ? { payload } : {}) }).then((r) => ({ status: r.statusCode, body: JSON.parse(r.body || "null") }));
        const made = await call("POST", "/api/projects", { name: "Imported", projectType: "triage" });
        expect(made.status, JSON.stringify(made.body)).toBe(201);
        const pid = made.body.id as string;
        const file = `Title,Environment\nPay fails,${"Chrome 120 on Windows 11; ".repeat(60)}\n`;
        const b64 = Buffer.from(file).toString("base64");
        const preview = await call("POST", `/api/projects/${pid}/triage/import/preview`, { filename: "b.csv", contentBase64: b64 });
        expect((await call("POST", `/api/projects/${pid}/triage/import`, { filename: "b.csv", contentBase64: b64, mapping: preview.body.mapping })).status).toBe(200);
        const list = await call("GET", `/api/projects/${pid}/triage/bugs`);
        const detail = (await call("GET", `/api/projects/${pid}/triage/bugs/${list.body.items[0].id}`)).body;
        const form = Object.fromEntries(["title", "description", "steps", "expected", "actual", "environment", "area", "reporter"].map((k) => [k, detail[k] ?? ""]));
        const saved = await call("PATCH", `/api/projects/${pid}/triage/bugs/${detail.id}`, { ...form, steps: "1. Open the cart\n2. Press Pay" });
        expect(saved.status, JSON.stringify(saved.body)).toBe(200);
        expect(saved.body.steps).toBe("1. Open the cart\n2. Press Pay");
    });
});

describe("the run card", () => {
    it("says when a run took only part of the bugs", async () => {
        // A .tsx screen: the server's tsc (which runs over tests/) cannot read JSX, so the path is a variable.
        const file = fileURLToPath(new URL("../../../web/src/features/triage/RunButton.tsx", import.meta.url));
        const { RunButton } = (await import(/* @vite-ignore */ file)) as { RunButton: FunctionComponent<Record<string, unknown>> };
        const run: Run = {
            id: "r",
            status: "done",
            total: 200,
            done: 200,
            failed: 0,
            message: "Analysing 200 of 350 new or changed bugs. Run again for the rest.",
            startedAt: T0,
            finishedAt: T0,
            startedBy: null,
            model: "m",
            inputTokens: 0,
            outputTokens: 0,
            live: null,
        } as Run;
        const summary = { run, newOrChanged: 150, openBugs: 350, can: { write: true, approve: true, run: true, export: true } } as unknown as TriageSummary;
        expect(renderToStaticMarkup(createElement(RunButton, { projectId: "p", summary, onFinished: () => undefined }))).toContain("Analysing 200 of 350 new or changed bugs. Run again for the rest.");
    });
});
