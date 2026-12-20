/**
 * Requirements-driven generation: document extraction (txt/md/docx/pdf), requirement parsing with
 * and without a model, requirement-aware planning, and coverage. No network, no real LLM: the
 * planner path uses AI SDK's MockLanguageModelV3 through the real structured-output parsing.
 */
import { generateText, Output } from "ai";
import { MockLanguageModelV3 } from "ai/test";
import { strToU8, zipSync } from "fflate";
import { describe, expect, it } from "vitest";
import { loadConfig } from "../../../src/config.js";
import type { EngineContext, EngineEvent } from "../../../src/engine/context.js";
import { unavailableLlmClient, type LlmClient } from "../../../src/engine/llm/provider.js";
import { PlanSchema, planScenarios, requirementsCoverage } from "../../../src/engine/planning/planner.js";
import { toSpec } from "../../../src/engine/web/author.js";
import { extractDocumentText, MAX_READERS, READERS_BUSY, RequirementsDocumentError } from "../../../src/engine/requirements/extract.js";
import { parseRequirements, parseRequirementsDeterministic, storedRequirementsText, type Requirement } from "../../../src/engine/requirements/parse.js";
import type { AppModel } from "../../../src/engine/understanding/app-model.js";

const MD = `# DemoShop requirements

## 1. Authentication
- REQ-1: A registered user shall be able to log in with email and password.
- REQ-2: Login with a wrong password must show an error message.

## 2. Catalogue
- REQ-3: Users can search products by name.
- REQ-4: The site should respond within 200 ms.
`;

/** Minimal .docx: the three parts mammoth needs, zipped with fflate. */
function makeDocx(paragraphs: string[]): Buffer {
    const body = paragraphs.map((p) => `<w:p><w:r><w:t xml:space="preserve">${p}</w:t></w:r></w:p>`).join("");
    return Buffer.from(
        zipSync({
            "[Content_Types].xml": strToU8(
                `<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>`,
            ),
            "_rels/.rels": strToU8(
                `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>`,
            ),
            "word/document.xml": strToU8(
                `<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${body}</w:body></w:document>`,
            ),
        }),
    );
}

/** Minimal valid PDF with one text line per entry; xref offsets computed so strict readers accept it. */
function makePdf(lines: string[]): Buffer {
    const esc = (s: string) => s.replace(/[\\()]/g, (c) => `\\${c}`);
    const text = lines.map((l, i) => `${i === 0 ? "" : "0 -18 Td "}(${esc(l)}) Tj`).join(" ");
    const stream = `BT /F1 12 Tf 72 720 Td ${text} ET`;
    const objects = [
        "<< /Type /Catalog /Pages 2 0 R >>",
        "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
        "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
        `<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}\nendstream`,
        "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    ];
    let pdf = "%PDF-1.4\n";
    const offsets: number[] = [];
    objects.forEach((o, i) => {
        offsets.push(Buffer.byteLength(pdf));
        pdf += `${i + 1} 0 obj\n${o}\nendobj\n`;
    });
    const xref = Buffer.byteLength(pdf);
    pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("")}`;
    pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
    return Buffer.from(pdf, "latin1");
}

const ctxWith = (llm: LlmClient): EngineContext => ({ config: loadConfig({}), llm, emit: () => undefined });

describe("document extraction", () => {
    it("reads txt and md as text", async () => {
        expect(await extractDocumentText({ name: "r.md", data: Buffer.from(MD) })).toContain("REQ-3: Users can search products by name.");
        expect(await extractDocumentText({ name: "r.txt", data: Buffer.from("REQ-9 The cart shall keep items.") })).toContain("REQ-9");
    });

    it("reads .docx", async () => {
        const text = await extractDocumentText({ name: "r.docx", data: makeDocx(["REQ-1: Users shall log in.", "REQ-2: Errors must be shown."]) });
        expect(text).toContain("REQ-1: Users shall log in.");
        expect(text).toContain("REQ-2: Errors must be shown.");
    });

    it("reads .pdf", async () => {
        const text = await extractDocumentText({ name: "r.pdf", data: makePdf(["REQ-1: Users shall log in.", "REQ-2: Search shall find products."]) });
        expect(text).toContain("REQ-1: Users shall log in.");
        expect(text).toContain("REQ-2: Search shall find products.");
    });

    it("reads at most MAX_READERS documents at once, says so for one more, and reads again once they are done", async () => {
        const pdf = makePdf(["REQ-1: Users shall log in."]);
        const runs = Array.from({ length: MAX_READERS + 1 }, () => extractDocumentText({ name: "r.pdf", data: pdf }).then(() => "read", (e: Error) => e.message));
        const got = await Promise.all(runs);
        expect(got.filter((g) => g === "read")).toHaveLength(MAX_READERS);
        expect(got.at(-1)).toBe(READERS_BUSY);
        await expect(extractDocumentText({ name: "r.pdf", data: pdf })).resolves.toContain("REQ-1");
    });

    it("rejects unsupported types", async () => {
        await expect(extractDocumentText({ name: "r.exe", data: Buffer.from("x") })).rejects.toBeInstanceOf(RequirementsDocumentError);
    });
});

describe("requirement parsing", () => {
    it("keeps the document's own ids, with sections", () => {
        const reqs = parseRequirementsDeterministic(MD);
        expect(reqs.map((r) => r.id)).toEqual(["REQ-1", "REQ-2", "REQ-3", "REQ-4"]);
        expect(reqs[0]!.section).toMatch(/Authentication/);
    });

    it("assigns unique ids when list numbering would collide across sections", () => {
        const reqs = parseRequirementsDeterministic("## Login\n1. Users can log in.\n2. Wrong password shows an error.\n\n## Search\n1. Users can search products.\n");
        expect(new Set(reqs.map((r) => r.id)).size).toBe(reqs.length);
        expect(reqs).toHaveLength(3);
    });

    it("keeps numbered refs written as \"1.2: text\", as the project's own requirements reach an exploration (agent-inputs.ts)", () => {
        const reqs = parseRequirementsDeterministic("Requirements\n\n1.1: Visitors can see the product list.\n1.2: The cart needs a signed-in customer.\n2.10: Signing out ends the session.");
        expect(reqs.map((r) => [r.id, r.text])).toEqual([["1.1", "Visitors can see the product list."], ["1.2", "The cart needs a signed-in customer."], ["2.10", "Signing out ends the session."]]);
    });

    it("a document's introduction about itself is not a requirement (the practice store's REQUIREMENTS.md header, a5)", () => {
        const doc = "# Store — Requirements\n\nVersion: 1.0\n\nThis document states how the Store must behave. Each requirement has an id and sits on one line.\n\n## 1 General\n\n1.1 Every page must show the banner at the top.\n";
        expect(parseRequirementsDeterministic(doc).map((r) => [r.id, r.text])).toEqual([["1.1", "Every page must show the banner at the top."]]);
        // A requirement that only mentions a document is kept.
        expect(parseRequirementsDeterministic("The invoice document must show the total.").map((r) => r.text)).toEqual(["The invoice document must show the total."]);
    });

    it("reads the project's stored requirements as they are: their references are the ids, and no AI reads them again (P2-#9)", async () => {
        const text = storedRequirementsText([
            { ref: "1.2", title: "Pay by card", description: "Visa and\nMastercard.", acceptanceCriteria: "- Declined cards say why\n2. A receipt is emailed", priority: "high" },
            { ref: "REQ-7", title: "Sign out", description: "", acceptanceCriteria: "" },
        ]);
        let asked = 0;
        const llm = { modelName: "scripted", object: async () => void asked++ } as unknown as LlmClient;
        const reqs = await parseRequirements(ctxWith(llm), text);
        expect(asked).toBe(0);
        expect(reqs).toEqual([
            { id: "1.2", title: "Pay by card", description: "Visa and Mastercard.", priority: "high", acceptanceCriteria: ["Declined cards say why", "A receipt is emailed"], text: "Pay by card: Visa and Mastercard. Acceptance criteria: Declined cards say why; A receipt is emailed", kind: expect.any(String) },
            { id: "REQ-7", title: "Sign out", text: "Sign out", kind: expect.any(String) },
        ]);
        expect(parseRequirementsDeterministic(text)).toEqual(reqs);
    });

    it("falls back to the deterministic result when no model is configured", async () => {
        const reqs = await parseRequirements(ctxWith(unavailableLlmClient("no key")), MD);
        expect(reqs.map((r) => r.id)).toEqual(["REQ-1", "REQ-2", "REQ-3", "REQ-4"]);
    });
});

// oracles-9: a requirement counts as covered, and a test is linked to it, only through an expected result that cites it (and, for the
// test, a check recorded for that expected result).
describe("coverage and links come from cited expected results", () => {
    const signIn = {
        scenarioId: "S-001", title: "Sign in", description: "Sign in", category: "Auth", type: "functional" as const, priority: "high" as const, startPath: "/login",
        preconditions: [], requiresAuth: false, requiredData: [], requirements: ["1.1", "1.4"],
        expectedResults: ["The dashboard opens (requirement 1.1)", "The account menu shows the user's name"],
    };
    const reqs = [{ id: "1.1", text: "A user signs in with email and password." }, { id: "1.4", text: "An account is locked for 15 minutes after 5 failed sign-ins." }] as Requirement[];

    it("a requirement only listed by a scenario is not covered", () => {
        expect(requirementsCoverage(reqs, [signIn])).toEqual({ covered: ["1.1"], uncovered: [{ id: "1.4", text: reqs[1]!.text }] });
    });

    it("the saved test is linked to the requirements its recorded checks cite", () => {
        const steps = [
            { action: "navigate" as const, url: "/login", description: "Open the sign-in page" },
            { action: "assert" as const, check: "url" as const, expected: "/dashboard", source: "expected:1", description: "The dashboard opens" },
        ];
        expect(toSpec(signIn, { status: "complete", steps, testData: {}, explanation: "" }, "WEB-001").source.requirements).toEqual(["1.1"]);
        expect(toSpec(signIn, { status: "complete", steps: steps.slice(0, 1), testData: {}, explanation: "" }, "WEB-001").source).not.toHaveProperty("requirements");
    });
});

describe("requirement-aware planning", () => {
    const model: AppModel = {
        url: "http://shop.test", origin: "http://shop.test", siteType: "ecommerce", purpose: "Outdoor gear shop", features: ["login", "search"],
        pages: [], navigation: [], apis: [], journeys: [], externalDependencies: [], documentedTestCases: [],
        authentication: { required: true, loginPath: "/login", mechanisms: ["form"], loggedIn: true },
        stats: { pagesVisited: 0, pagesSkipped: 0, apisFound: 0, durationMs: 0 },
    };
    const reqs: Requirement[] = parseRequirementsDeterministic(MD);

    it("puts requirements in the prompt, keeps only real ids, and reports coverage", async () => {
        let prompt = "";
        const scenario = (title: string, requirements: string[]) => ({
            title, description: title, category: "Auth", type: "functional", priority: "high", startPath: "/login",
            preconditions: [], expectedResults: requirements.map((r) => `Something visible (requirement ${r})`), requiresAuth: false, requiredData: [], requirements,
        });
        const mock = new MockLanguageModelV3({
            doGenerate: async (options) => {
                prompt += JSON.stringify(options.prompt);
                const out = { scenarios: [scenario("Login succeeds", ["REQ-1"]), scenario("Login fails with a wrong password", ["REQ-2", "REQ-99"]), scenario("Search by name", ["REQ-3"])] };
                return {
                    content: [{ type: "text" as const, text: JSON.stringify(out) }],
                    finishReason: { unified: "stop" as const, raw: "stop" },
                    usage: { inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 1, text: 1, reasoning: 0 } },
                    warnings: [],
                };
            },
        });
        const llm: LlmClient = {
            modelName: "mock",
            model: mock,
            usage: { inputTokens: 0, outputTokens: 0 },
            object: async ({ system, prompt: p, schema }) => (await generateText({ model: mock, system, prompt: p, output: Output.object({ schema }) })).output as never,
            text: async () => "",
        };

        const scenarios = await planScenarios(ctxWith(llm), model, { maxScenarios: 10, hasCredentials: true, requirements: reqs });
        expect(prompt).toContain("[REQ-3]");
        expect(prompt).toContain("Requirements to cover");
        // the invented REQ-99 is dropped, real ids kept
        expect(scenarios[1]!.requirements).toEqual(["REQ-2"]);

        const coverage = requirementsCoverage(reqs, scenarios);
        expect(coverage.covered).toEqual(["REQ-1", "REQ-2", "REQ-3"]);
        expect(coverage.uncovered.map((u) => u.id)).toEqual(["REQ-4"]);
    });

    it("written cases: a requirement no planned case covers gets cases from the requirements writer, marked unchecked (P2-#7)", async () => {
        const scenario = (title: string, requirements: string[]) => ({ title, description: title, category: "Auth", startPath: "/login", expectedResults: requirements.map((r) => `The account page shows (requirement ${r})`), requirements });
        const asked: string[] = [];
        const llm = {
            modelName: "scripted",
            usage: { inputTokens: 0, outputTokens: 0 },
            text: async () => "",
            object: async ({ system, prompt }: { system: string; prompt: string }) => {
                if (!system.startsWith("You write test cases")) return PlanSchema.parse({ scenarios: [scenario("Login succeeds", ["REQ-1"]), scenario("Wrong password shows an error", ["REQ-2"]), scenario("Search by name", ["REQ-3"])] });
                const refs = [...prompt.matchAll(/^Reference: (\S+)$/gm)].map((m) => m[1]!);
                asked.push(...refs);
                return { cases: refs.map((ref) => ({ requirement: ref, title: `Check ${ref}`, priority: "low", type: "manual", steps: [{ action: "Time the home page", expected: "It shows within 200 ms" }] })) };
            },
        } as unknown as LlmClient;
        const events: EngineEvent[] = [];
        const ctx: EngineContext = { config: loadConfig({}), llm, emit: (e) => void events.push(e) };
        const scenarios = await planScenarios(ctx, model, { maxScenarios: 10, hasCredentials: true, requirements: reqs, writtenCases: true });
        expect(asked).toEqual(["REQ-4"]);
        // The plan stays what the screens support; the written case is an event of its own.
        expect(scenarios.flatMap((s) => s.requirements)).not.toContain("REQ-4");
        expect(events.filter((e) => e.kind === "scenario_planned").at(-1)).toMatchObject({ message: "S-004 [requirement/low] Check REQ-4", data: { requirement: "REQ-4", type: "manual", unchecked: true } });

        asked.length = 0;
        await planScenarios(ctx, model, { maxScenarios: 10, hasCredentials: true, requirements: reqs });
        expect(asked).toEqual([]);
    });
});
