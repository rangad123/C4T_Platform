/**
 * Test Case Generation report sections: what the written test cases cover (pages and requirement areas), the scenario mix, the boundary
 * and invalid data they use, traceability to requirements and what nothing covers. The cases are written, not run: there is no pass/fail.
 * Evidence: the tree's pages and the project's requirements (project-level refs); the cases are the merged outcome of this agent's runs.
 */
import type { CaseOutcome, CaseOutcomeCase } from "../../cases/outcome-types.js";
import { adviceOf, outcomeCounts, templateOf } from "../../cases/outcome-types.js";
import { claim, type Claim, type ReportSection } from "../agent-report.js";
import type { EvidenceIndex } from "../evidence.js";
import type { AgentSectionBuilder } from "./index.js";
import { cited, counted, firstLine, ids, listed, pct } from "./util.js";

const PRIORITIES = ["critical", "high", "medium", "low"] as const;
const pageRef = (ev: EvidenceIndex, path: string, title: string) => ev.project({ kind: "page", key: path, label: `Page ${path}${title ? ` (${title})` : ""}` });
const reqRef = (ev: EvidenceIndex, ref: string, title: string) => ev.project({ kind: "requirement", key: ref, label: `Requirement ${ref}: ${title}` });
const where = (c: CaseOutcomeCase) => c.page || c.area || "";
const API_ADVICE = "Add the API description (an OpenAPI document): the agent then sees every operation the API offers, not only the ones the pages called.";
const hasData = (c: CaseOutcomeCase, kind: "invalid" | "boundary") => (c.testData ?? []).some((d) => d.kind === kind);
const linked = (c: CaseOutcomeCase) => Boolean(c.requirement.trim());

/** The tree's nodes whose template no test case covers. */
const uncoveredNodes = (o: CaseOutcome) => {
    const nodes = o.tree.filter((n) => n.node);
    const covered = new Set(nodes.filter((n) => n.cases).map(templateOf));
    return { nodes, covered, empty: nodes.filter((n) => !covered.has(templateOf(n))) };
};

function coverage(o: CaseOutcome, ev: EvidenceIndex): ReportSection {
    const { nodes, covered, empty } = uncoveredNodes(o);
    const groups = new Set(nodes.map(templateOf)).size;
    const refOf = (n: (typeof nodes)[number]) => (n.page ? pageRef(ev, n.page, n.title) : ev.project({ kind: "page", key: n.node, label: `Requirement area ${n.node}` }));
    const once = groups < nodes.length ? " Pages that differ only by a number or a query, like /products/1 and /products/2, count once." : "";
    const claims: Claim[] = [
        ...cited("fact", `${covered.size} of ${counted(groups, "page or requirement area", "pages and requirement areas")} have at least one test case (${pct(covered.size, groups)}%).${once}`, nodes.slice(0, 20).map((n) => refOf(n).id)),
        ...(empty.length ? cited("observation", `No test case covers ${listed(empty.map((n) => n.node), 8)}.`, empty.slice(0, 20).map((n) => refOf(n).id)) : []),
        ...(o.notOpened ? cited("fact", `${counted(o.notOpened, "address", "addresses")} failed to load during exploration, so nothing on them is covered.`, ids(o.runs.map((r) => ev.run(r.jobId, "Run")))) : []),
    ];
    return {
        id: "tcg-coverage",
        kind: "coverage",
        title: "Coverage by page and area",
        claims,
        table: {
            columns: [{ key: "node", label: "Page or area" }, { key: "title", label: "Title" }, { key: "cases", label: "Test cases", align: "right" }],
            rows: [...nodes].sort((a, b) => a.cases - b.cases || a.node.localeCompare(b.node)).map((n) => ({ cells: { node: n.node, title: n.title, cases: n.cases }, evidence: [refOf(n).id], tone: empty.includes(n) ? "warn" : undefined })),
        },
    };
}

function scenarios(o: CaseOutcome, ev: EvidenceIndex): ReportSection {
    const n = (f: (c: CaseOutcomeCase) => boolean) => o.cases.filter(f).length;
    const pagesOf = (cs: CaseOutcomeCase[]) => [...new Set(cs.map(where).filter(Boolean))].slice(0, 20).map((p) => pageRef(ev, p, "").id);
    const manual = n((c) => c.type === "manual");
    const alike = o.cases.filter((c) => c.maybeSame?.length);
    const claims = [
        ...cited(
            "fact",
            `${counted(o.cases.length, "test case")}: ${o.cases.length - manual} to automate, ${manual} manual; by priority ${PRIORITIES.map((p) => `${n((c) => c.priority === p)} ${p}`).join(", ")}.`,
            pagesOf(o.cases),
        ),
        ...(alike.length ? cited("observation", `${alike.length} of them may be the same as another one in other words: ${listed(alike.map((c) => c.id), 8)}. All are kept and counted; the agent's page shows them side by side.`, pagesOf(alike)) : []),
    ];
    return {
        id: "tcg-scenarios",
        kind: "results",
        title: "Scenarios by priority and type",
        claims,
        table: {
            columns: [{ key: "priority", label: "Priority" }, { key: "automated", label: "To automate", align: "right" }, { key: "manual", label: "Manual", align: "right" }],
            rows: PRIORITIES.map((p) => ({ cells: { priority: p, automated: n((c) => c.priority === p && c.type === "automated"), manual: n((c) => c.priority === p && c.type === "manual") } })),
        },
    };
}

function boundaries(o: CaseOutcome, ev: EvidenceIndex): ReportSection {
    const invalid = o.cases.filter((c) => hasData(c, "invalid"));
    const boundary = o.cases.filter((c) => hasData(c, "boundary"));
    const missing = o.cases.filter((c) => (c.testData ?? []).some((d) => d.missing));
    const onlyValid = o.cases.filter((c) => (c.testData ?? []).length && !hasData(c, "invalid") && !hasData(c, "boundary"));
    const refs = (cs: CaseOutcomeCase[]) => [...new Set(cs.map(where).filter(Boolean))].slice(0, 20).map((p) => pageRef(ev, p, "").id);
    const claims: Claim[] = [
        ...cited("fact", `${counted(boundary.length, "test case")} ${boundary.length === 1 ? "uses" : "use"} boundary values and ${invalid.length} ${invalid.length === 1 ? "uses" : "use"} invalid values; ${onlyValid.length} with test data use valid values only.`, refs([...boundary, ...invalid, ...onlyValid])),
        ...(missing.length ? cited("observation", `${counted(missing.length, "test case")} ${missing.length === 1 ? "needs" : "need"} a value nobody could know from the application (marked missing): ${listed(missing.map((c) => c.id), 8)}.`, refs(missing)) : []),
    ];
    return {
        id: "tcg-boundaries",
        kind: "coverage",
        title: "Boundary and invalid data",
        claims,
        table: {
            columns: [{ key: "id", label: "Test case" }, { key: "title", label: "Title" }, { key: "data", label: "Boundary and invalid values" }],
            rows: [...boundary, ...invalid.filter((c) => !boundary.includes(c))].map((c) => ({
                cells: { id: c.id, title: c.title, data: (c.testData ?? []).filter((d) => d.kind !== "valid").map((d) => `${d.field} (${d.kind}): ${d.missing ? "missing" : d.value || "(empty)"}`).join("; ") },
            })),
        },
    };
}

function traceability(o: CaseOutcome, ev: EvidenceIndex): ReportSection | null {
    const uncovered = o.uncovered ?? [];
    const cited_ = [...new Set(o.cases.flatMap((c) => c.requirement.split(/[,;\s]+/).filter(Boolean)))];
    if (!uncovered.length && !cited_.length) return null;
    const unlinked = o.cases.filter((c) => !linked(c));
    const claims: Claim[] = [
        ...cited("fact", `${o.cases.length - unlinked.length} of ${counted(o.cases.length, "test case")} ${o.cases.length - unlinked.length === 1 ? "names the requirement it checks" : "name the requirement they check"}; they cite ${counted(cited_.length, "requirement")}.`, cited_.slice(0, 20).map((r) => reqRef(ev, r, "").id)),
        ...(uncovered.length ? cited("observation", `${counted(uncovered.length, "active requirement")} ${uncovered.length === 1 ? "has" : "have"} no test case: ${listed(uncovered.map((r) => r.ref), 8)}.`, uncovered.slice(0, 20).map((r) => reqRef(ev, r.ref, r.title).id)) : []),
    ];
    return {
        id: "tcg-traceability",
        kind: "coverage",
        title: "Traceability to requirements",
        claims,
        table: uncovered.length
            ? { columns: [{ key: "ref", label: "Requirement" }, { key: "title", label: "Not covered by any test case" }], rows: uncovered.map((r) => ({ cells: { ref: r.ref, title: r.title }, evidence: [reqRef(ev, r.ref, r.title).id], tone: "warn" as const })) }
            : undefined,
    };
}

function gaps(o: CaseOutcome, ev: EvidenceIndex): ReportSection | null {
    const flagged = o.cases.filter((c) => c.flags?.length);
    if (!flagged.length) return null;
    return {
        id: "tcg-case-gaps",
        kind: "findings",
        title: "Test cases that need completing",
        claims: cited("observation", `The check after writing found ${counted(flagged.length, "test case")} incomplete (no steps, no requirement, or test data without a value) or written from a requirement alone, unchecked against any screen.`, [...new Set(flagged.map(where).filter(Boolean))].slice(0, 20).map((p) => pageRef(ev, p, "").id)),
        table: { columns: [{ key: "id", label: "Test case" }, { key: "title", label: "Title" }, { key: "flags", label: "What is missing" }], rows: flagged.map((c) => ({ cells: { id: c.id, title: c.title, flags: c.flags!.join("; ") }, tone: "warn" as const })) },
    };
}

export const testGenerationSections: AgentSectionBuilder<CaseOutcome> = {
    objective: (o) =>
        `Explore the application, build its page tree, and write test cases for each page${o.uncovered?.length || o.cases.some(linked) ? " and requirement" : ""}, with steps, expected results and test data. The cases are written for people and tools to run; this agent does not run them.`,
    sections: (o, ev) => (o.cases.length ? [coverage(o, ev), scenarios(o, ev), boundaries(o, ev), traceability(o, ev), gaps(o, ev)] : [coverage(o, ev)]).filter((s): s is ReportSection => s !== null),
    // Written test cases are not defects: the gaps are in the sections and limitations.
    findings: () => [],
    limitations: (o, ev) => {
        const out: Claim[] = [];
        for (const r of o.runs.filter((x) => x.status === "failed" || x.status === "stopped"))
            out.push(...cited("fact", `The run started ${r.startedAt.slice(0, 16).replace("T", " ")} UTC ${r.status === "failed" ? `stopped early${r.reason ? `: ${firstLine(r.reason)}` : ""}` : "was stopped"}; it added ${counted(r.addedPages, "page")} and ${counted(r.addedCases, "test case")}.`, ids(ev.run(r.jobId, `Run started ${r.startedAt.slice(0, 16).replace("T", " ")} UTC`))));
        if (o.runs.length && !o.cases.length) out.push(...cited("fact", "No test case was written, so nothing is covered yet.", ids(o.runs.map((r) => ev.run(r.jobId, "Run")))));
        // Only what a person can act on: how the pages were read stays on the agent's page, under its technical details.
        const advice = adviceOf(o);
        for (const m of advice.broken) out.push(claim("recommendation", m, [], "rules", "the application model's missing-context notes"));
        if (advice.api) out.push(claim("recommendation", API_ADVICE, [], "rules", "the application model's missing-context notes"));
        // What is absent has nothing to cite: said as advice, never as a bare fact.
        if (o.cases.length && !(o.uncovered?.length || o.cases.some(linked))) out.push(claim("recommendation", "No requirements were given, so the cases cannot be traced to requirements; add the requirements document to trace them.", [], "rules"));
        return out;
    },
    metrics: (o) => {
        const c = outcomeCounts(o);
        return {
            pages: c.pages,
            areas: c.areas,
            cases: c.cases,
            nodesWithoutCases: uncoveredNodes(o).empty.length,
            boundaryCases: o.cases.filter((x) => hasData(x, "boundary")).length,
            invalidCases: o.cases.filter((x) => hasData(x, "invalid")).length,
            linkedCases: o.cases.filter(linked).length,
            uncoveredRequirements: o.uncovered?.length ?? 0,
            incompleteCases: o.cases.filter((x) => x.flags?.length).length,
        };
    },
    verdict: (o) => {
        if (!o.runs.length) return "not-run";
        if (!o.cases.length || o.runs[0]!.status === "failed" || o.runs[0]!.status === "stopped" || o.runs[0]!.status === "running") return "incomplete";
        return o.uncovered?.length || o.cases.some((c) => c.flags?.length) ? "problems-found" : "no-problems-found";
    },
};
