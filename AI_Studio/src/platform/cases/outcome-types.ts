/**
 * The outcome of a Test Case Generation project (founder 2026-11-19, PLAN.md "Outcome contract"): what `GET /api/projects/:id/outcome`
 * answers, and what the workbook (src/platform/cases/workbook.ts) is built from. Fixed before wave 2; change it only with the lead.
 */

export type CaseOutcomeRunStatus = "running" | "completed" | "stopped" | "failed";
export type CaseOutcomeType = "automated" | "manual";
export type CaseOutcomePriority = "critical" | "high" | "medium" | "low";

export interface CaseOutcomeRun {
    jobId: string;
    startedAt: string;
    status: CaseOutcomeRunStatus;
    addedPages: number;
    addedCases: number;
    /** Why a failed run stopped (the job's error, as the Runs tab shows it); absent otherwise. */
    reason?: string;
}

export interface CaseOutcomePage {
    path: string;
    url: string;
    title: string;
    purpose: string;
}

/** One node of the tree; `node` is the page path, or the name of a requirement area (SPEC R16), whose `page` is empty. */
export interface CaseOutcomeTreeNode {
    node: string;
    parent: string | null;
    page: string;
    title: string;
    cases: number;
}

export interface CaseOutcomeStep {
    action: string;
    expected: string;
}

/** One value a test case uses (sheet item 31); `missing` when it cannot be known, and then `value` is empty. Same shape as engine/spec/schema.ts CaseData. */
export interface CaseOutcomeData {
    field: string;
    kind: "valid" | "invalid" | "boundary";
    value: string;
    missing: boolean;
}

export interface CaseOutcomeCase {
    /** TC-001… by first appearance across runs, stable; TC-001-2 when it was written later and is much like TC-001. */
    id: string;
    title: string;
    type: CaseOutcomeType;
    priority: CaseOutcomePriority;
    page: string;
    preconditions: string[];
    steps: CaseOutcomeStep[];
    expected: string[];
    /** The requirement reference(s) the case checks, comma-separated (sheet item 33). */
    requirement: string;
    /** Its valid, invalid and boundary test data (sheet item 31). */
    testData?: CaseOutcomeData[];
    /** What the check after generation found missing (cases/outcome.ts caseFlags): no steps, no requirement, unmarked missing data. */
    flags?: string[];
    /** The TC ids of cases that may be this one in other words (case-similarity.ts mayBeSame): a hint, both are kept and counted. */
    maybeSame?: string[];
    /** A case written from the requirements alone (SPEC R16): the requirement-area tree node it hangs on (its page stays empty). */
    area?: string;
    /** The case's own start page, when it is not a page of the tree (`page` is then the nearest page). */
    start?: string;
}

/** `GET /api/projects/:id/outcome?counts=1`: what a Projects row shows, without the test cases themselves (F3 L6). */
export interface CaseOutcomeCounts {
    caseAgent: boolean;
    runs: CaseOutcomeRun[];
    /** By `outcomeCounts`. */
    counts: { cases: number; pages: number; areas: number };
}

export interface CaseOutcome {
    /** False: not a Test Case Generation project; the web keeps today's screens. */
    caseAgent: boolean;
    /** Newest first. */
    runs: CaseOutcomeRun[];
    pages: CaseOutcomePage[];
    tree: CaseOutcomeTreeNode[];
    cases: CaseOutcomeCase[];
    /** Addresses that failed to load (shown once, not as pages). */
    notOpened: number;
    /** The same addresses by path, so a person can check them. */
    notOpenedPaths?: string[];
    /** The understanding's "what is missing" lines, if any: notes for an engineer too (`adviceOf` picks out what a person can act on). */
    missing: string[];
    /** The project's active requirements no test case links to (sheet item 33). */
    uncovered?: Array<{ ref: string; title: string }>;
}

/**
 * The one count rule (SPEC P3.2), used by every screen and the Projects row: pages are the tree's real pages; requirement
 * areas (nodes with no page) group test cases but are counted apart, never as pages.
 */
export const outcomeCounts = (o: Pick<CaseOutcome, "tree" | "cases">): CaseOutcomeCounts["counts"] => ({ cases: o.cases.length, pages: o.tree.filter((n) => n.page).length, areas: o.tree.filter((n) => !n.page).length });

const counted = (n: number, one: string) => `${n} ${n === 1 ? one : `${one}s`}`;

/** The result in one line, on the agent's page, the run's page and the Workspace card: "79 test cases for 40 pages". */
export function casesLine({ cases, pages, areas }: CaseOutcomeCounts["counts"]): string {
    const places = [pages || !areas ? counted(pages, "page") : "", areas ? counted(areas, "requirement area") : ""].filter(Boolean);
    return `${counted(cases, "test case")} for ${places.join(" and ")}`;
}

const numbers = new Intl.Collator("en", { numeric: true });
/** By number, so TC-003-2 is beside TC-003. */
export const byNumber = (a: Pick<CaseOutcomeCase, "id">, b: Pick<CaseOutcomeCase, "id">): number => numbers.compare(a.id, b.id);

/** The mark of a case that may be another one in other words; "" without one. Past `max`, the others are counted. */
export function maybeSameLine({ maybeSame = [] }: Pick<CaseOutcomeCase, "maybeSame">, max = Infinity): string {
    const named = maybeSame.length > max ? [...maybeSame.slice(0, max), `${maybeSame.length - max} more`] : maybeSame;
    return named.length ? `May be the same as ${named.length > 1 ? `${named.slice(0, -1).join(", ")} and ${named.at(-1)}` : named[0]}` : "";
}

/**
 * Pages of one template count as one for coverage (owner 2026-11-29): a path that differs only by a number (/products/1, /orders/1004,
 * /spa/#/notes/2) or by its query (/products?page=2) is covered when any page of it has a test case.
 */
export const templateOf = (n: Pick<CaseOutcomeTreeNode, "node" | "page">): string => (n.page ? n.page.split("?")[0]!.replace(/\/\d+(?=\/|$)/g, "/:id") : n.node);

/**
 * What the understanding's notes (engine/intel/missing-context.ts) mean for this agent's reader: two things they can add, a source or a
 * runner that did not work, and the rest, which only says how the pages were read. A project that has requirements is never told to add them.
 */
export function adviceOf(o: Pick<CaseOutcome, "missing" | "cases" | "uncovered">): { requirements: boolean; api: boolean; broken: string[]; technical: string[] } {
    const noRequirements = (m: string) => m.startsWith("No requirements document:");
    const noApi = (m: string) => m.startsWith("No API description:");
    const broken = (m: string) => / could not be used: /.test(m) || m.startsWith("The pages came from an older runner");
    return {
        requirements: o.missing.some(noRequirements) && !o.uncovered?.length && !o.cases.some((c) => c.requirement.trim()),
        api: o.missing.some(noApi),
        broken: o.missing.filter(broken),
        technical: o.missing.filter((m) => !broken(m) && !noApi(m) && !noRequirements(m)),
    };
}
