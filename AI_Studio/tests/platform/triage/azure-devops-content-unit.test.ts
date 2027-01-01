/**
 * Azure DevOps content (src/platform/azure-devops/mapping.ts, writeback.ts), pure: a realistic Bug becomes the triage engine's input
 * (HTML to text, repro sections, severity and priority), and the write-back keeps people in control: the original text stays verbatim,
 * an empty field is not filled, existing tags and links are kept, State/Severity/Priority are never touched, and bug text cannot inject
 * HTML into the description or the comment.
 */
import { describe, expect, it } from "vitest";
import { ADO_PRIORITY, ADO_SEVERITY, BUG_FIELDS, htmlToText, originalPart, ORIGINAL_REPORT, ORIGINAL_STEPS, originalTitle, toBugInput } from "../../../src/platform/azure-devops/mapping.js";
import { ADO_STATUS_FIELD, type AdoWorkItem } from "../../../src/platform/azure-devops/types.js";
import { AI_SET_MIN_CONFIDENCE, commentMarkdown, planUpdate, statusOps, type PlanInput } from "../../../src/platform/azure-devops/writeback.js";
import type { AnalyseResult } from "../../../src/platform/triage/analyse.js";
import { extractFacts } from "../../../src/platform/triage/extract.js";
import type { BugRewrite } from "../../../src/platform/triage/rewrite.js";
import { PRIORITIES, SEVERITIES } from "../../../src/platform/triage/types.js";

const API = "https://dev.azure.com/acme/0f1e/_apis/wit/workItems";
const DESCRIPTION =
    "<div>When I press <b>Pay</b> on the cart page nothing happens &amp; the order is lost.</div><ul><li>Cart has 2 items</li><li>Price &lt; &#36;50&nbsp;total</li></ul><ol><li>first</li><li>second</li></ol>";
const REPRO = "<div>1. Open the cart</div><div>2. Press Pay</div><div><b>Expected result:</b></div><div>The order is placed.</div><div>Actual: Nothing happens.</div>";

function workItem(over: Partial<AdoWorkItem> & { fields?: Record<string, unknown> } = {}): AdoWorkItem {
    const { fields, ...rest } = over;
    return {
        id: 42,
        rev: 3,
        url: `${API}/42`,
        fields: {
            "System.Title": "pay button dont work",
            "System.Description": DESCRIPTION,
            "Microsoft.VSTS.TCM.ReproSteps": REPRO,
            "Microsoft.VSTS.TCM.SystemInfo": "<div>Chrome 120, Windows 11</div>",
            "System.AreaPath": "Shop\\Web\\Checkout",
            "Microsoft.VSTS.Common.Severity": "2 - High",
            "Microsoft.VSTS.Common.Priority": 1,
            "System.State": "Active",
            "System.CreatedDate": "2026-12-01T10:00:00Z",
            "System.Tags": "customer; Sprint 4",
            ...fields,
        },
        relations: [{ rel: "System.LinkTypes.Duplicate-Reverse", url: `${API}/7` }],
        ...rest,
    };
}

describe("toBugInput", () => {
    it("maps a realistic Bug: HTML to text with lists and entities, repro sections, severity, priority, area, state", () => {
        const b = toBugInput(workItem());
        expect(b).toMatchObject({
            id: "42",
            number: 42,
            title: "pay button dont work",
            steps: "1. Open the cart\n2. Press Pay",
            expected: "The order is placed.",
            actual: "Nothing happens.",
            environment: "Chrome 120, Windows 11",
            area: "Checkout",
            severity: "high",
            priority: "P0",
            status: "new",
            duplicateOf: "7",
            createdAt: "2026-12-01T10:00:00Z",
            category: null,
        });
        expect(b.description).toBe("When I press Pay on the cart page nothing happens & the order is lost.\n- Cart has 2 items\n- Price < $50 total\n1. first\n2. second");
    });

    it("maps the other states, severities and priorities, and empty fields to null", () => {
        const of = (fields: Record<string, unknown>) => toBugInput(workItem({ fields, relations: [] }));
        expect(of({ "System.State": "Resolved" }).status).toBe("fixed");
        expect(of({ "System.State": "Closed" }).status).toBe("closed");
        expect(of({ "System.State": "Removed" }).status).toBe("not_a_bug");
        expect(of({ "Microsoft.VSTS.Common.Severity": "1 - Critical", "Microsoft.VSTS.Common.Priority": 4 })).toMatchObject({ severity: "critical", priority: "P3" });
        expect(of({ "System.Description": "<div><br></div>", "Microsoft.VSTS.TCM.ReproSteps": undefined, "Microsoft.VSTS.Common.Severity": undefined })).toMatchObject({
            description: null,
            steps: null,
            expected: null,
            actual: null,
            severity: null,
            duplicateOf: null,
        });
    });

    it("redacts secrets and personal data before the text can reach a model", () => {
        const b = toBugInput(workItem({ fields: { "System.Description": "<p>Contact jane.doe@example.com, token=abcd1234efgh</p>" } }));
        expect(b.description).not.toContain("jane.doe@example.com");
        expect(b.description).not.toContain("abcd1234efgh");
    });

    it("lists the fields it reads for getWorkItems", () => {
        for (const f of ["System.Title", "System.Description", "Microsoft.VSTS.TCM.ReproSteps", "Microsoft.VSTS.TCM.SystemInfo", "Microsoft.VSTS.Common.Severity"]) {
            expect(BUG_FIELDS).toContain(f);
        }
    });

    it("decodes numeric entities and drops scripts", () => {
        expect(htmlToText("<p>a&#x27;b&#39;c</p><script>alert(1)</script><p>d</p>")).toBe("a'b'c\nd");
    });
});

// ─── write-back ─────────────────────────────────────────────────────────────────────────────────────────────

function analysis(over: Partial<AnalyseResult> = {}, missingInfo = true): AnalyseResult {
    const bug = toBugInput(workItem());
    const profile = extractFacts(missingInfo ? { ...bug, environment: null } : bug);
    return {
        profile,
        matches: [
            { candidateId: "7", kind: "exact", method: "system", confidence: 95, signals: ["Same steps: open cart"], explanation: "" },
            { candidateId: "9", kind: "related", method: "ai", confidence: 70, signals: [], explanation: "Same cart page." },
            { candidateId: "11", kind: "independent", method: "system", confidence: 10, signals: [], explanation: "" },
        ],
        recommendations: [
            { kind: "summary", value: { text: "Paying does nothing." }, rationale: "r", evidence: [], confidence: 80, model: "m", promptVersion: "p" },
            { kind: "missing_info", value: { items: missingInfo ? ["Console output"] : [] }, rationale: "r", evidence: [], confidence: 80, model: "m", promptVersion: "p" },
            { kind: "severity", value: { severity: "high" }, rationale: "A main feature fails.", evidence: [], confidence: 80, model: null, promptVersion: null },
            { kind: "priority", value: { priority: "P1" }, rationale: "Many users.", evidence: [], confidence: 75, model: null, promptVersion: null },
            { kind: "investigation", value: { steps: ["Check the pay click handler."] }, rationale: "r", evidence: [], confidence: 70, model: "m", promptVersion: "p" },
        ],
        severity: "high",
        priority: "P1",
        category: "functional",
        rootCause: null,
        aiConfidence: 80,
        ...over,
    };
}

const rewrite: BugRewrite = {
    title: "Pressing Pay on the cart page does nothing",
    description: "When I press Pay on the cart page, nothing happens.\n- Cart has 2 items",
    steps: "1. Open the cart.\n2. Press Pay.",
    expected: "The order is placed.",
    actual: "Nothing happens.",
    notes: ["The rewritten description added \"Chrome\", which the report does not say; the original is kept."],
};

function plan(over: Partial<PlanInput> = {}) {
    const input: PlanInput = {
        item: workItem(),
        analysis: analysis(),
        rewrite,
        candidates: new Map([
            ["7", { id: 7, title: "Pay does nothing" }],
            ["9", { id: 9, title: "Cart page slow" }],
            ["11", { id: 11, title: "Logo blurry" }],
        ]),
        api: { webUrl: (id) => `https://dev.azure.com/acme/Shop/_workitems/edit/${id}` },
        statusField: null,
        model: "scripted-model",
        ...over,
    };
    return { input, out: planUpdate(input) };
}
const opAt = (ops: { path: string; value?: unknown }[], path: string) => ops.find((o) => o.path === path)?.value as string | undefined;

describe("planUpdate", () => {
    it("leaves the rev test to the client and never touches State, Severity or Priority", () => {
        const { out } = plan();
        expect(out.ops.filter((o) => o.op === "test")).toEqual([]);
        for (const o of out.ops) expect(o.path).not.toMatch(/System\.State|Severity|Priority/);
    });

    it("keeps the original description and repro steps verbatim under the improved ones", () => {
        const { out } = plan();
        const description = opAt(out.ops, "/fields/System.Description")!;
        expect(description).toContain("<li>Cart has 2 items</li>");
        expect(description).toContain("<hr><p><strong>Original report (as submitted)</strong></p>" + DESCRIPTION);
        expect(description.indexOf("When I press Pay")).toBeLessThan(description.indexOf("<hr>"));
        const steps = opAt(out.ops, "/fields/Microsoft.VSTS.TCM.ReproSteps")!;
        expect(steps).toMatch(/Steps to reproduce.*<ol><li>Open the cart\.<\/li><li>Press Pay\.<\/li><\/ol>.*Expected result.*Actual result/);
        // The reporter's title is kept just above the original steps (the Bug form's main text), where a re-triage reads it.
        expect(steps.endsWith("<hr><p><strong>Original title (as submitted)</strong></p><p>pay button dont work</p><p><strong>Original steps (as submitted)</strong></p>" + REPRO)).toBe(true);
        expect(opAt(out.ops, "/fields/System.Title")).toBe(rewrite.title);
    });

    it("keeps the reporter's title in the description when the repro steps are empty, and replaces no title it cannot keep", () => {
        const noSteps = plan({ item: workItem({ fields: { "Microsoft.VSTS.TCM.ReproSteps": "" } }) }).out;
        expect(opAt(noSteps.ops, "/fields/System.Title")).toBe(rewrite.title);
        expect(opAt(noSteps.ops, "/fields/System.Description")).toContain("<hr><p><strong>Original title (as submitted)</strong></p><p>pay button dont work</p><p><strong>Original report (as submitted)</strong></p>" + DESCRIPTION);
        // Only the title was reworded: the original steps get the reporter's title above them, nothing else.
        const titleOnly = plan({ rewrite: { ...rewrite, description: null, steps: null, expected: null, actual: null } }).out;
        expect(opAt(titleOnly.ops, "/fields/Microsoft.VSTS.TCM.ReproSteps")).toBe("<p><strong>Original title (as submitted)</strong></p><p>pay button dont work</p><p><strong>Original steps (as submitted)</strong></p>" + REPRO);
        expect(opAt(titleOnly.ops, "/fields/System.Description")).toBeUndefined();
        const nowhere = plan({ item: workItem({ fields: { "System.Description": "", "Microsoft.VSTS.TCM.ReproSteps": "<div></div>" } }) }).out;
        expect(opAt(nowhere.ops, "/fields/System.Title")).toBeUndefined();
        expect(nowhere.comment).not.toContain("Original title");
    });

    it("never fills a field the original left empty", () => {
        const { out } = plan({ item: workItem({ fields: { "System.Description": "", "Microsoft.VSTS.TCM.ReproSteps": "<div></div>" } }) });
        expect(opAt(out.ops, "/fields/System.Description")).toBeUndefined();
        expect(opAt(out.ops, "/fields/Microsoft.VSTS.TCM.ReproSteps")).toBeUndefined();
    });

    it("keeps existing tags and adds its own once; marks Needs Information when information is missing", () => {
        const { out } = plan({ item: workItem({ fields: { "System.Tags": "customer; AI Triaged; AI Triage: Processing" } }) });
        expect(out.status).toBe("Needs Information");
        expect(opAt(out.ops, "/fields/System.Tags")).toBe("customer; AI Triaged; AI: Possible Duplicate; AI: Needs Information; AI Triage: Needs Information");
        expect(out.comment).toMatch(/\*\*Missing information\*\*\n- Environment[^\n]*\n- Console output/);
    });

    it("is Triaged when nothing is missing, and writes the status field when the connection has one", () => {
        const { out } = plan({ analysis: analysis({}, false), statusField: ADO_STATUS_FIELD });
        expect(out.status).toBe("Triaged");
        expect(opAt(out.ops, `/fields/${ADO_STATUS_FIELD}`)).toBe("Triaged");
        expect(opAt(out.ops, "/fields/System.Tags")).toBe("customer; Sprint 4; AI Triaged; AI: Possible Duplicate");
    });

    it("links exact, likely and related matches once, with kind and confidence, and not an item already linked", () => {
        const { out } = plan();
        // 7 is already linked (Duplicate Of), 11 is independent: only 9 is linked.
        expect(out.linked).toEqual([9]);
        const links = out.ops.filter((o) => o.path === "/relations/-");
        expect(links).toEqual([{ op: "add", path: "/relations/-", value: { rel: "System.LinkTypes.Related", url: `${API}/9`, attributes: { comment: "AI triage: related (70%)" } } }]);
        const fresh = plan({ item: workItem({ relations: [] }) }).out;
        expect(fresh.linked).toEqual([7, 9]);
        expect(JSON.stringify(fresh.ops)).toContain("AI triage: exact duplicate (95%)");
    });

    it("writes the comment: summary, improvements with the original title, duplicates, suggestions, next action, notes, human decision", () => {
        const { out } = plan();
        const c = out.comment;
        expect(c).toContain("**Summary**\nPaying does nothing.");
        expect(c).toContain('Original title: "pay button dont work"');
        expect(c).toContain("[#7 Pay does nothing](https://dev.azure.com/acme/Shop/_workitems/edit/7): exact duplicate, confidence 95%");
        expect(c).toContain("Why: Same cart page.");
        expect(c).not.toContain("Logo blurry");
        expect(c).toMatch(/Severity: High \(confidence 80%\)\. A main feature fails\./);
        expect(c).toMatch(/Priority: P1 \(confidence 75%\)/);
        expect(c).toMatch(/Category: Functional/);
        expect(c).toContain("- Check the pay click handler.");
        expect(c).toContain('added "Chrome"');
        expect(c).toMatch(/A person decides/);
    });

    it("escapes HTML from the bug and the rewrite in the description and the comment", () => {
        const evil = '<img src=x onerror="alert(1)">';
        const { out } = plan({
            item: workItem({ fields: { "System.Title": `Pay ${evil}` } }),
            rewrite: { ...rewrite, title: null, description: `Pay fails ${evil}` },
            candidates: new Map([["9", { id: 9, title: `Cart ${evil}` }]]),
        });
        const description = opAt(out.ops, "/fields/System.Description")!;
        expect(description).toContain("&lt;img src=x onerror=&quot;alert(1)&quot;&gt;");
        expect(description.split("<hr>")[0]).not.toContain("<img");
        expect(out.comment).not.toContain("<img");
        expect(out.comment).toContain("&lt;img");
        expect(commentMarkdown(plan().input, "Triaged")).not.toContain("<");
    });

    it("statusOps writes only the status (the client adds the rev test)", () => {
        const item = workItem();
        expect(statusOps("Processing", item, ADO_STATUS_FIELD)).toEqual([{ op: "add", path: `/fields/${ADO_STATUS_FIELD}`, value: "Processing" }]);
        expect(statusOps("Failed", workItem({ fields: { "System.Tags": "x; AI Triage: Processing" } }), null)).toEqual([{ op: "add", path: "/fields/System.Tags", value: "x; AI Triage: Failed" }]);
    });
});

describe("the comment's text", () => {
    it("shows quotes and apostrophes as written, and still escapes HTML", () => {
        const said = `The AI's view: "Pay" fails <script>alert(1)</script> & more`;
        const a = analysis();
        const c = plan({ analysis: { ...a, recommendations: [{ ...a.recommendations[0]!, value: { text: said } }, ...a.recommendations.slice(1)] } }).out.comment;
        expect(c).toContain(`The AI's view: "Pay" fails &lt;script&gt;alert\\(1\\)&lt;/script&gt; &amp; more`);
        expect(c).not.toMatch(/&#39;|&quot;|<script/);
    });

    it("suggests an effort from the AI's estimate in the comment only, never in a field", () => {
        const a = analysis();
        const withHours = (hours: unknown) => ({ ...a, recommendations: a.recommendations.map((r) => (r.kind === "investigation" ? { ...r, value: { ...r.value, hours } } : r)) });
        const { out } = plan({ analysis: withHours(3.6), setFields: true });
        expect(out.comment).toContain("- Suggested effort: about 4 hours (AI estimate)");
        for (const o of out.ops) expect(o.path).not.toMatch(/Scheduling|Effort|Estimate|RemainingWork/);
        expect(plan({ analysis: withHours(0.4) }).out.comment).toContain("about 1 hour (AI estimate)");
        expect(plan().out.comment).not.toContain("Suggested effort");
    });
});

describe("letting the AI set Severity and Priority", () => {
    // Filed Medium / 3; the AI suggests High (severity) and P1 (= 2), each with the confidence given.
    const filed = () => workItem({ fields: { "Microsoft.VSTS.Common.Severity": "3 - Medium", "Microsoft.VSTS.Common.Priority": 3 } });
    const sure = (severity: number, priority: number, model: string | null = "m") => {
        const a = analysis();
        return { ...a, recommendations: a.recommendations.map((r) => (r.kind === "severity" ? { ...r, model, confidence: severity } : r.kind === "priority" ? { ...r, model, confidence: priority } : r)) };
    };
    const SEV = "/fields/Microsoft.VSTS.Common.Severity";
    const PRI = "/fields/Microsoft.VSTS.Common.Priority";

    it("maps back to Azure DevOps' exact values: severity strings and priority 1 to 4", () => {
        for (const sev of SEVERITIES) expect(toBugInput(workItem({ fields: { "Microsoft.VSTS.Common.Severity": ADO_SEVERITY[sev] } })).severity).toBe(sev);
        for (const p of PRIORITIES) expect(toBugInput(workItem({ fields: { "Microsoft.VSTS.Common.Priority": ADO_PRIORITY[p] } })).priority).toBe(p);
        expect([ADO_SEVERITY.high, ADO_PRIORITY.P0, ADO_PRIORITY.P3]).toEqual(["2 - High", 1, 4]);
    });

    it("is off unless the connection allows it: then nothing but suggestions", () => {
        const { out } = plan({ item: filed(), analysis: sure(95, 95) });
        expect([opAt(out.ops, SEV), opAt(out.ops, PRI)]).toEqual([undefined, undefined]);
        expect(out.comment).toMatch(/A person decides on severity, priority/);
    });

    it("sets a field only at 80% or more, says the old value in the comment, and never sets State", () => {
        expect(AI_SET_MIN_CONFIDENCE).toBe(80);
        const { out } = plan({ item: filed(), analysis: sure(80, 79), setFields: true });
        expect(opAt(out.ops, SEV)).toBe("2 - High");
        expect(opAt(out.ops, PRI)).toBeUndefined();
        expect(out.comment).toContain("- Severity: 3 - Medium → 2 - High (set by the AI, 80%)");
        expect(out.comment).toContain("- Priority: P1 (confidence 79%)");
        expect(out.comment).toContain("set by the AI” was changed on the work item");
        const both = plan({ item: filed(), analysis: sure(90, 90), setFields: true }).out;
        expect(both.ops.find((o) => o.path === PRI)?.value).toBe(2);
        expect(both.comment).toContain("- Priority: 3 → 2 (set by the AI, 90%)");
        for (const o of both.ops) expect(o.path).not.toMatch(/System\.State/);
    });

    it("never sets a value the triage rules decided, however sure", () => {
        const { out } = plan({ item: filed(), analysis: sure(95, 95, null), setFields: true });
        expect([opAt(out.ops, SEV), opAt(out.ops, PRI)]).toEqual([undefined, undefined]);
        expect(out.comment).toContain("- Severity: High (confidence 95%)");
    });

    it("leaves a field that already has the value, or that the work item does not have", () => {
        // workItem() is filed High / 1; the AI suggests High: no change. Priority 1 → P1 (2) would change.
        const same = plan({ analysis: sure(90, 90), setFields: true }).out;
        expect(opAt(same.ops, SEV)).toBeUndefined();
        expect(same.ops.find((o) => o.path === PRI)?.value).toBe(2);
        const none = plan({ item: workItem({ fields: { "Microsoft.VSTS.Common.Severity": undefined, "Microsoft.VSTS.Common.Priority": undefined } }), analysis: sure(90, 90), setFields: true }).out;
        expect([opAt(none.ops, SEV), opAt(none.ops, PRI)]).toEqual([undefined, undefined]);
    });

    it("a person's change made while the AI worked wins: that field is left alone, the other is still set", () => {
        const analysedItem = filed();
        const edited = workItem({ rev: 4, fields: { ...analysedItem.fields, "Microsoft.VSTS.Common.Severity": "1 - Critical" } });
        const { out } = plan({ item: edited, analysedItem, analysis: sure(90, 90), setFields: true });
        expect(opAt(out.ops, SEV)).toBeUndefined();
        expect(out.ops.find((o) => o.path === PRI)?.value).toBe(2);
        expect(out.comment).toContain("- Severity: High (confidence 90%)");
    });
});

describe("a Bug triaged before", () => {
    // What the first triage wrote: our wording above, the report as submitted below.
    const first = planUpdate(plan().input);
    const triaged = workItem({
        fields: {
            "System.Title": rewrite.title,
            "System.Description": first.ops.find((o) => o.path === "/fields/System.Description")!.value,
            "Microsoft.VSTS.TCM.ReproSteps": first.ops.find((o) => o.path === "/fields/Microsoft.VSTS.TCM.ReproSteps")!.value,
            "System.Tags": "customer; AI Triaged; AI Triage: Needs Information",
        },
    });

    it("is read as the report as submitted only, never our own wording", () => {
        expect(toBugInput(triaged)).toMatchObject({ description: toBugInput(workItem()).description, steps: "1. Open the cart\n2. Press Pay", expected: "The order is placed." });
        expect(toBugInput(triaged).description).not.toContain("When I press Pay on the cart page, nothing happens.");
        // The title too: the reporter's, kept by the first triage, not our clearer one.
        expect(toBugInput(triaged).title).toBe("pay button dont work");
    });

    it("keeps the reporter's title through a second triage and a person's later edit of the title", () => {
        const edited = workItem({ fields: { ...triaged.fields, "System.Title": "Pay broken (checked by Ann)" } });
        expect(toBugInput(edited).title).toBe("pay button dont work");
        const { out } = plan({ item: edited, rewrite: { ...rewrite, steps: "1. Open the cart.\n2. Press Pay now." } });
        expect(opAt(out.ops, "/fields/System.Title")).toBeUndefined();
        const steps = opAt(out.ops, "/fields/Microsoft.VSTS.TCM.ReproSteps")!;
        expect(steps.split("Original title (as submitted)")).toHaveLength(2);
        expect(originalTitle(steps, ORIGINAL_STEPS)).toBe("pay button dont work");
    });

    it("replaces only our part: the original is kept once, under one heading", () => {
        const { out } = plan({ item: triaged, rewrite: { ...rewrite, description: "Pressing Pay does nothing.\n- Cart has 2 items" } });
        const description = opAt(out.ops, "/fields/System.Description")!;
        expect(description).toBe("<p>Pressing Pay does nothing.</p><ul><li>Cart has 2 items</li></ul><hr><p><strong>Original report (as submitted)</strong></p>" + DESCRIPTION);
        const steps = opAt(out.ops, "/fields/Microsoft.VSTS.TCM.ReproSteps")!;
        expect(steps.split("Original steps (as submitted)")).toHaveLength(2);
        expect(steps.endsWith(REPRO)).toBe(true);
    });

    it("does not reword the title again, and the comment does not call our title the original", () => {
        const { out } = plan({ item: triaged, rewrite: { ...rewrite, title: "Pay does nothing on the cart page" } });
        expect(opAt(out.ops, "/fields/System.Title")).toBeUndefined();
        expect(out.comment).not.toContain("Original title");
    });

    it("finds our heading after Azure DevOps' editor changed its markup", () => {
        expect(originalPart(`<div>ours</div><hr/><div><b>${ORIGINAL_REPORT}</b></div><div>theirs</div>`, ORIGINAL_REPORT)).toBe("<div>theirs</div>");
        expect(originalPart("<div>no heading</div>", ORIGINAL_REPORT)).toBe("<div>no heading</div>");
    });
});
