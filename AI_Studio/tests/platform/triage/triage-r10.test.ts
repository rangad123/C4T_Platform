/**
 * Round 10, Bug Triage lane: each test fails before its fix.
 *  - An expected result ("Expected: 404", "should return 400") is not the error the bug shows.
 *  - Spring Boot stack lines (with their "~[jar:version]" ends, or a class loader's "app//") are read as stack frames.
 *  - Framework frames (Spring, Tomcat, servlets) are not the app's own, and a wrapped Java exception's signature is its root cause.
 *  - The same TypeError worded by Firefox, Safari or an older Chrome is the same error; Safari's for different properties is not.
 *  - The duplicate check's prompt lets the AI call a related pair a different defect, and such a pair proposed by the other bug is dropped too.
 *  - A Jira export's "Custom field (...)" columns and an Azure DevOps export's System Info and Area Path are recognised.
 *  - A missing part is listed once on the bug page and in the Azure DevOps comment, though the AI names it too.
 * Pure functions, and an in-memory database with a scripted LlmClient for the run.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { loadConfig } from "../../../src/config.js";
import type { LlmClient } from "../../../src/engine/llm/provider.js";
import { missingInformation } from "../../../src/platform/azure-devops/writeback.js";
import { usageStoreFor } from "../../../src/platform/ai/usage-store.js";
import { Db } from "../../../src/platform/db/db.js";
import { matchFactsOf, type AnalyseResult, type TriageBugInput } from "../../../src/platform/triage/analyse.js";
import { extractErrorSignature, extractFacts, extractStackFrames } from "../../../src/platform/triage/extract.js";
import { previewImport } from "../../../src/platform/triage/import.js";
import { PROMPT_VERSIONS, TRIAGE_PROMPTS } from "../../../src/platform/triage/prompts.js";
import { buildPlan } from "../../../src/platform/triage/recommend.js";
import { claimRun, runTriage } from "../../../src/platform/triage/run.js";
import { scoreDeterministic } from "../../../src/platform/triage/score.js";
import { TriageStore } from "../../../src/platform/triage/store.js";
import { DEFAULT_TRIAGE_SETTINGS } from "../../../src/platform/triage/types.js";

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

describe("the expected result is not the error", () => {
    const deleted = "Steps to reproduce:\n1. Delete a product, then open https://shop.example.com/product/123\nExpected result: the page returns 404 Not Found\nActual result: the page still shows the product";

    it("an expected status under its heading in the description is not the bug's error", () => {
        expect(extractErrorSignature(deleted)).toBeNull();
        expect(extractErrorSignature(deleted.replace("still shows the product", "returns 500 Internal Server Error"))).toBe("http 500 internal server error");
    });

    it("so a bug that expects a 404 is not a likely duplicate of one that gets a 404 on the same page", () => {
        const expects = bug("a", { title: "Deleted product still shown", description: deleted });
        const gets = bug("b", { title: "Old product link is dead", actual: "https://shop.example.com/product/77 returns 404 Not Found" });
        expect(score(expects, gets)?.kind).toBe("related");
    });

    it("a status the text says should come is not the one that came", () => {
        expect(extractErrorSignature("Checkout should return 400 for a bad card but returns 500")).toBe("http 500");
        expect(extractErrorSignature("Expected status 422 Unprocessable Entity, got 500 Internal Server Error")).toBe("http 500 internal server error");
        // "should not return" says it did.
        expect(extractErrorSignature("Saving should not return 500 Internal Server Error")).toBe("http 500 internal server error");
    });
});

const springLog = (cause: string, svc: string) => `org.springframework.web.util.NestedServletException: Request processing failed; nested exception is ${cause}
\tat org.springframework.web.servlet.FrameworkServlet.processRequest(FrameworkServlet.java:1014) ~[spring-webmvc-5.3.20.jar:5.3.20]
\tat org.springframework.web.servlet.FrameworkServlet.doPost(FrameworkServlet.java:909) ~[spring-webmvc-5.3.20.jar:5.3.20]
\tat javax.servlet.http.HttpServlet.service(HttpServlet.java:681) ~[tomcat-embed-core-9.0.63.jar:4.0.FR]
\tat org.apache.catalina.core.ApplicationFilterChain.internalDoFilter(ApplicationFilterChain.java:227) ~[tomcat-embed-core-9.0.63.jar:9.0.63]
Caused by: ${cause}
\tat com.acme.shop.${svc}.save(${svc}.java:42) ~[classes/:na]
\tat com.acme.shop.web.OrderController.post(OrderController.java:20) ~[classes/:na]
\t... 50 common frames omitted`;

describe("Java stack traces", () => {
    it("reads Spring Boot's frames, which end in the jar they came from, and a class loader's prefix", () => {
        expect(extractStackFrames(springLog("java.lang.NullPointerException: null", "CartService"))).toEqual(["com.acme.shop.CartService.save (CartService.java)", "com.acme.shop.web.OrderController.post (OrderController.java)"]);
        expect(extractStackFrames("java.lang.IllegalStateException: boom\n\tat app//com.acme.Billing.run(Billing.java:10)")).toEqual(["com.acme.Billing.run (Billing.java)"]);
    });

    it("keeps only the app's frames: Spring and Tomcat are in every request's stack", () => {
        const trace = (svc: string) =>
            `java.lang.IllegalStateException: boom\n\tat com.acme.${svc}.run(${svc}.java:10)\n\tat org.springframework.aop.framework.ReflectiveMethodInvocation.proceed(ReflectiveMethodInvocation.java:186)\n\tat org.springframework.web.servlet.DispatcherServlet.doDispatch(DispatcherServlet.java:1067)\n\tat org.apache.catalina.core.StandardWrapperValve.invoke(StandardWrapperValve.java:197)`;
        expect(extractStackFrames(trace("Billing"))).toEqual(["com.acme.Billing.run (Billing.java)"]);
        const v = score(bug("a", { actual: trace("Billing") }), bug("b", { actual: trace("Shipping") }))!;
        expect(v.signals.map((s) => s.signal)).toEqual(["errorSignature"]);
    });

    it("names a wrapped exception by its root cause, so two different failures behind one wrapper are not one error", () => {
        const orders = springLog('org.postgresql.util.PSQLException: ERROR: duplicate key value violates unique constraint "orders_pkey"', "OrderRepository");
        const users = springLog('org.postgresql.util.PSQLException: ERROR: duplicate key value violates unique constraint "users_email_key"', "UserRepository");
        expect(extractErrorSignature(orders)).toBe("org.postgresql.util.psqlexception: error: duplicate key value violates unique constraint 'orders_pkey'");
        // The app frame they share is the controller, so they stay related at most, never a duplicate.
        expect(score(bug("a", { actual: orders }), bug("b", { actual: users }))?.kind).toBe("related");
    });
});

describe("one TypeError in every browser", () => {
    const chrome = "TypeError: Cannot read properties of undefined (reading 'items')";

    it("Firefox, Safari and an older Chrome word it differently; the signature is the same", () => {
        const want = extractErrorSignature(chrome);
        expect(want).toBe("typeerror: cannot read properties of undefined (reading 'items')");
        expect(extractErrorSignature('TypeError: can\'t access property "items", cart is undefined')).toBe(want);
        expect(extractErrorSignature("TypeError: undefined is not an object (evaluating 'cart.items')")).toBe(want);
        expect(extractErrorSignature("TypeError: Cannot read property 'items' of undefined")).toBe(want);
    });

    it("so the same crash on the same endpoint from Chrome and Firefox is an exact duplicate", () => {
        const a = bug("a", { actual: `POST /api/cart/12 fails: ${chrome}` });
        const b = bug("b", { actual: 'POST /api/cart/98 fails: TypeError: can\'t access property "items", cart is undefined' });
        expect(score(a, b)?.kind).toBe("exact");
    });

    it("Safari's message for two different properties is two errors", () => {
        expect(extractErrorSignature("TypeError: undefined is not an object (evaluating 'cart.items')")).not.toBe(extractErrorSignature("TypeError: undefined is not an object (evaluating 'user.name')"));
    });
});

describe("the AI calling a related pair a different defect", () => {
    it("is a verdict the duplicate check's prompt offers", () => {
        expect(TRIAGE_PROMPTS.compare[PROMPT_VERSIONS.compare]).toContain('"INDEPENDENT"');
    });

    it("drops the pair the other bug proposed, though this bug is unchanged (Re-analyse all)", async () => {
        vi.spyOn(console, "warn").mockImplementation(() => undefined);
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aitp-r10-triage-"));
        const db = new Db(":memory:");
        db.run("INSERT INTO users (id, email, name, created_at, role, status) VALUES ('u', 'u@people.example', 'U', ?, 'owner', 'active')", T0);
        db.run("INSERT INTO projects (id, owner_id, name, created_at, updated_at, project_type) VALUES ('p', 'u', 'Shop bugs', ?, ?, 'triage')", T0, T0);
        const store = new TriageStore(db.sql);
        const a = await store.create("p", { title: "Total wrong", description: "On https://shop.example.com/cart the total adds the tax twice." }, "manual", null);
        const b = await store.create("p", { title: "Blurry logo", description: "On https://shop.example.com/cart the logo is blurry." }, "manual", null);
        db.run("UPDATE triage_bugs SET analysed_hash = content_hash, status = 'ai_analysed'");
        // B's analysis proposed the pair (the same page).
        db.run("INSERT INTO triage_matches (id, project_id, bug_id, candidate_id, kind, method, confidence, state, created_at) VALUES ('m', 'p', ?, ?, 'related', 'system', 30, 'proposed', ?)", b, a, T0);
        const llm = {
            modelName: "scripted-model",
            model: "scripted-model",
            usage: { inputTokens: 0, outputTokens: 0 },
            async text(args: { system: string; prompt: string }) {
                if (args.system === TRIAGE_PROMPTS.compare[PROMPT_VERSIONS.compare]) {
                    const evidence = [{ type: "bug", id: b, field: "description", quote: "the logo is blurry" }];
                    return JSON.stringify({ verdicts: [{ candidateBugId: b, kind: "INDEPENDENT", confidence: 90, explanation: "A wrong total and a blurry logo are different defects.", evidence }] });
                }
                return JSON.stringify({ SUMMARY: { value: { text: "The total is wrong." }, rationale: "The report says so.", evidence: [{ type: "bug", id: a, field: "title", quote: "Total" }], confidence: 80 } });
            },
            async object() {
                throw new Error("not used");
            },
        } as unknown as LlmClient;
        const { runId } = await claimRun(db.sql, "p", null, { model: "scripted-model", all: true });
        await runTriage({ sql: db.sql, usage: usageStoreFor(db, loadConfig({ DATA_DIR: dir })), llm, billing: { owner: "personal", personId: "u" }, projectId: "p", runId, startedBy: null, bugIds: [a], settings: DEFAULT_TRIAGE_SETTINGS });
        expect(db.get("SELECT status, done FROM triage_runs WHERE id = ?", runId)).toEqual({ status: "done", done: 1 });
        expect(db.get("SELECT state FROM triage_matches WHERE id = 'm'")).toEqual({ state: "superseded" });
        db.close();
        fs.rmSync(dir, { recursive: true, force: true });
        vi.restoreAllMocks();
    });
});

describe("importing a tracker's export", () => {
    it("maps a Jira export's custom fields", () => {
        const csv = "Summary,Issue key,Issue id,Custom field (Severity),Custom field (Steps to Reproduce),Custom field (Expected Result),Custom field (Actual Result),Priority\nCart total wrong,SHOP-1,10001,Major,Open cart,Total 10,Total 12,High\n";
        expect(previewImport("export.csv", bytes(csv)).mapping).toMatchObject({ title: 0, externalRef: 1, severity: 3, steps: 4, expected: 5, actual: 6, priority: 7 });
    });
    it("maps an Azure DevOps export's System Info and Area Path", () => {
        const csv = "ID,Work Item Type,Title,State,Area Path,Severity,System Info\n12,Bug,Cart broken,New,Shop\\Cart,2 - High,Chrome 120\n";
        expect(previewImport("ado.csv", bytes(csv)).mapping).toMatchObject({ externalRef: 0, title: 2, area: 4, severity: 5, environment: 6 });
    });
});

describe("a missing part is listed once", () => {
    const profile = extractFacts(bug("a", { title: "Pay fails" }));
    const items = ["Steps to reproduce", "Expected result", "Environment", "Which account was used"];

    it("on the bug page", () => {
        const plan = buildPlan({ profile, recommendations: [{ kind: "missing_info", value: { items }, state: "proposed" }], matches: [] });
        expect(plan.missingInfo).toEqual(["Missing: steps to reproduce.", "Missing: expected result.", "Missing: actual result.", "Missing: environment (browser, OS or device).", "Which account was used"]);
    });

    it("in the Azure DevOps comment", () => {
        const analysis = { profile, recommendations: [{ kind: "missing_info", value: { items }, rationale: null, evidence: [], confidence: 70, model: null, promptVersion: null }] } as unknown as AnalyseResult;
        expect(missingInformation(analysis)).toEqual(["Steps to reproduce", "Expected result", "Actual result", "Environment (browser or device, operating system, version)", "Which account was used"]);
    });
});
