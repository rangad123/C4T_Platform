/**
 * The Accessibility Testing Agent's outcome (SPEC §3): the issues on each page, by rule and by severity, and how many pages are clean and
 * how many have issues. Computed on read from what its runs saved: their axe audits (tests of type "accessibility", a11y/specs.ts), each
 * one's result and the audit's own message (a11y/audit.ts formatA11yViolations). An audit that fails is a finding by itself: axe's rules
 * are facts, not AI judgement (validation/validator.ts deterministicFinding).
 *
 * An Accessibility agent's run keeps every rule at every impact (audit.ts A11Y_ALL_RULES_PREFIX, in the reason of a passed audit too), so a
 * page that passed the "serious" threshold still lists its moderate and minor issues. Older runs have the failure message only (serious and
 * up, five rules named). What axe could not decide by itself ("needs review") is listed apart as "Needs a person's check": counted on its
 * own, never an issue, never in the rules broken, never a failure. A page whose finding a person marked "not a bug" (candidate_findings) is
 * dismissed: listed, never counted. Every run makes new tests, so that holds for the page's later audits too, while they find nothing else
 * (judgedAudits).
 *
 * Each page shows its newest result; a run that could not check a page leaves its older result standing, so each run grows the outcome.
 * Stopped runs count with what they checked.
 */
import { A11Y_ALL_RULES_PREFIX, A11Y_FAILURE_PREFIX, A11Y_IMPACTS, A11Y_NEEDS_REVIEW_PREFIX, a11yThreshold, readA11yLine, type A11yImpact } from "../../engine/a11y/audit.js";
import { checkedPath, JOURNEY_END_TAG, STAYED_PREFIX } from "../../engine/a11y/specs.js";
import { toFixLine } from "../../engine/a11y/words.js";
import { CAPTCHA_FINDING_START } from "../../engine/auth/captcha.js";
import type { JobRow, TestRow } from "../repo.js";
import { dismissedTests } from "./dismissed.js";
import type { AgentOutcomeCtx, WorkspaceOutcomeModule } from "./types.js";

export interface A11yIssue {
    rule: string;
    severity: A11yImpact;
    help: string;
    /** How many elements break the rule. */
    elements: number;
    /** The first of them, as axe names them. */
    where: string;
}
export interface A11yPage {
    path: string;
    state: "issues" | "clean" | "not-checked" | "dismissed";
    issues: A11yIssue[];
    /** What axe could not decide by itself (needs review): for a person to check; never an issue. */
    review: A11yIssue[];
    /** Rules the audit's message left out (it names five at most). */
    moreRules: number;
    /** Why the page was not checked, or who dismissed it and why. */
    note: string | null;
    /** The number of the run this result is from, as the Runs tab counts them (1 = the first). */
    run: number;
    jobId: string;
    /** The audit this result is from. */
    testId?: string;
}
export interface A11yRule {
    rule: string;
    severity: A11yImpact;
    help: string;
    pages: number;
    elements: number;
    /** On every page it is below the impact that fails the audit (a moderate issue under the "serious" threshold): one to consider, not a problem. */
    belowLevel?: true;
}
export interface AccessibilityOutcome {
    runs: number;
    pages: A11yPage[];
    rules: A11yRule[];
    /** needsCheck: the pages with something for a person to check, whatever their state. */
    counts: { issues: number; clean: number; notChecked: number; dismissed: number; needsCheck: number };
    /** The explored pages no audit looked at (notAuditedOf); absent when there are none. */
    notAudited?: string[];
}

/** One page's newest check of one kind. */
export interface PageCheck {
    path: string;
    test: TestRow;
    run: number;
    jobId: string;
}
/** It has a result. A check a captcha stopped is kept for review too (validation/validator.ts classifyFailedRun), but says nothing of the page. */
const decided = (t: TestRow) => t.validationStatus === "VALIDATED" || (t.validationStatus === "NEEDS_REVIEW" && !t.validationReason?.startsWith(CAPTCHA_FINDING_START));
// The page checked: a signed-in check opens the sign-in page first (identity/signed-in.ts signedInPageSteps), and a check through a
// journey opens the journey's pages first (a11y/specs.ts throughJourney).
const pathOf = (t: TestRow): string => (t.spec.tags.includes(JOURNEY_END_TAG) ? checkedPath(t.spec.steps) : (t.spec.steps.findLast((s) => s.action === "navigate") as { url?: string } | undefined)?.url || "/");

/** The check made sure the page did not send it elsewhere (a11y/specs.ts stayedStep); one saved before that step may be of the sign-in page. */
const stayed = (t: TestRow) => pathOf(t) === "/" || t.spec.steps.some((s) => s.action === "assert" && s.description?.startsWith(STAYED_PREFIX));

/**
 * Each page's newest check of `type` in `runs` (newest first): a result beats "not checked", so an older result outlives a newer gap, except
 * one that may be of the sign-in page when the newer check says the page was not reached. Two checks of a page in one run (a run signs in
 * as two accounts): the one that found a problem.
 */
export function newestPerPage(ctx: AgentOutcomeCtx, runs: readonly JobRow[], type: string): PageCheck[] {
    const out = new Map<string, PageCheck>();
    for (const job of runs) {
        const run = ctx.runs.length - ctx.runs.findIndex((r) => r.id === job.id);
        for (const test of ctx.p.repo.listTests(ctx.projectId, { jobId: job.id })) {
            if (test.type !== type) continue;
            const path = pathOf(test);
            const had = out.get(path);
            const better =
                !had ||
                (!decided(had.test) && decided(test) && (stayed(test) || !had.test.validationReason?.startsWith("Not checked:"))) ||
                (had.jobId === job.id && had.test.validationStatus === "VALIDATED" && test.validationStatus === "NEEDS_REVIEW" && decided(test));
            if (better) out.set(path, { path, test, run, jobId: job.id });
        }
    }
    return [...out.values()];
}
/**
 * The pages the project's latest exploration found that none of these checks looked at: they check a choice of key pages, and the
 * rest is said, never a silent gap (MM-LIVE B8).
 */
export function notAuditedOf(ctx: AgentOutcomeCtx, runs: readonly JobRow[], checked: readonly { path: string }[]): { notAudited?: string[] } {
    if (!runs.length) return {};
    const seen = new Set(checked.map((p) => p.path));
    const left = [...new Set((ctx.p.repo.getLatestCrawledAppModel(ctx.projectId)?.pages ?? []).map((p) => p.path || "/"))].filter((p) => !seen.has(p));
    return left.length ? { notAudited: left } : {};
}

export const COULD_NOT_CHECK = "Could not be checked: ";
/** Why a page has no result: not run yet, or the first line of why it could not be checked (a check something else stopped, such as a captcha, is kept for review). */
export const notCheckedNote = (t: Pick<TestRow, "validationStatus" | "validationReason">): string => {
    if (t.validationStatus !== "FAILED_VALIDATION" && t.validationStatus !== "NEEDS_REVIEW") return "Not checked yet.";
    const why = (t.validationReason || "the check gave no reason").split("\n")[0]!.slice(0, 300);
    return why.startsWith("Not checked:") ? why : `${COULD_NOT_CHECK}${why}`;
};

/** The full list when the audit kept every rule (with what needs a person's check after its own line), else the failure message's lines. */
function issuesOf(reason: string): { issues: A11yIssue[]; review: A11yIssue[]; moreRules: number } {
    const full = reason.indexOf(A11Y_ALL_RULES_PREFIX);
    const at = full >= 0 ? full : reason.indexOf(A11Y_FAILURE_PREFIX);
    const issues: A11yIssue[] = [];
    const review: A11yIssue[] = [];
    let into = issues;
    let moreRules = 0;
    for (const line of at < 0 ? [] : reason.slice(at).split("\n").slice(1)) {
        if (line === A11Y_NEEDS_REVIEW_PREFIX) {
            into = review;
            continue;
        }
        const read = readA11yLine(line);
        if (read && "rule" in read) into.push({ rule: read.rule, severity: read.impact, help: read.help, elements: read.elements, where: read.where });
        else moreRules += read?.moreRules ?? 0;
    }
    return { issues, review, moreRules };
}

/** An audit a person judged: its page, what it had found by then, and the sentence of a "not a bug" (none: they judged it otherwise). */
interface Judged {
    path: string;
    testId: string;
    found: string;
    note: string | undefined;
}

/** The audits whose finding a person judged, the newest judgement first. */
async function judgedAudits(ctx: AgentOutcomeCtx): Promise<Judged[]> {
    const notes = await dismissedTests(ctx);
    if (!notes.size) return [];
    const { sql, repo } = ctx.p;
    const rows = await sql.all<{ id: string; at: string }>(
        "SELECT f.test_id AS id, MAX(e.at) AS at FROM finding_events e JOIN candidate_findings f ON f.id = e.finding_id JOIN test_cases t ON t.id = f.test_id WHERE e.project_id = ? AND e.by_kind = 'person' AND t.type = 'accessibility' GROUP BY f.test_id ORDER BY MAX(e.at) DESC",
        ctx.projectId,
    );
    const out: Judged[] = [];
    for (const { id, at } of rows) {
        const test = repo.getTest(id);
        if (!test) continue;
        // Run again since: the test holds the newer audit, so what the person judged is the last failure before they did.
        const ran = await sql.all<{ ended: string; error: string | null }>("SELECT COALESCE(finished_at, started_at) AS ended, error FROM test_executions WHERE test_case_id = ? AND variant IS NULL AND environment IS NULL ORDER BY started_at DESC", id);
        const again = ran.length > 0 && ran[0]!.ended > at;
        out.push({ path: pathOf(test), testId: id, found: (again ? ran.find((r) => r.ended <= at && r.error)?.error : test.validationReason) ?? "", note: notes.get(id) });
    }
    return out;
}

/**
 * Whether an audit's `reason` names nothing the judged one had not: each rule at the same impact, on the same elements. A failure message
 * alone names only what fails the audit, so what is below that (`failAt`) is not compared with it; rules it only counts may be any.
 */
function foundBefore(j: Judged, testId: string, reason: string, failAt: number): boolean {
    if (j.testId === testId && j.found === reason) return true;
    const key = (i: A11yIssue) => JSON.stringify([i.rule, i.severity, i.elements, i.where]);
    const before = new Set(issuesOf(j.found).issues.map(key));
    const now = issuesOf(reason);
    const all = j.found.includes(A11Y_ALL_RULES_PREFIX);
    return before.size > 0 && !now.moreRules && now.issues.every((i) => before.has(key(i)) || (!all && worst(i.severity) < failAt));
}

const worst = (s: A11yImpact) => A11Y_IMPACTS.indexOf(s);
const STATE_ORDER = { issues: 0, "not-checked": 1, dismissed: 2, clean: 3 } as const;

async function build(ctx: AgentOutcomeCtx, runs: readonly JobRow[]): Promise<AccessibilityOutcome> {
    const judged = await judgedAudits(ctx);
    // The impact that fails each page's audit (its assert's `expected`, "serious" by default).
    const failAt = new Map<string, number>();
    const pages: A11yPage[] = newestPerPage(ctx, runs, "accessibility").map(({ path, test, run, jobId }) => {
        failAt.set(path, worst(a11yThreshold((test.spec.steps.find((s) => s.action === "assert" && s.check === "a11y") as { expected?: string } | undefined)?.expected)));
        const base = { path, run, jobId, testId: test.id, issues: [] as A11yIssue[], review: [] as A11yIssue[], moreRules: 0, note: null as string | null };
        if (test.validationStatus !== "VALIDATED" && test.validationStatus !== "NEEDS_REVIEW") return { ...base, state: "not-checked", note: notCheckedNote(test) };
        // A passed audit lists issues too when it kept every rule (moderate and minor ones pass the "serious" threshold).
        const found = issuesOf(test.validationReason ?? "");
        if (!found.issues.length && !found.moreRules) {
            // Kept for review with no rule named: something else stopped the audit, so the page is not clean.
            if (test.validationStatus === "NEEDS_REVIEW") return { ...base, state: "not-checked", note: notCheckedNote(test) };
            return { ...base, review: found.review, state: "clean" };
        }
        const why = judged.find((j) => j.path === path && foundBefore(j, test.id, test.validationReason ?? "", failAt.get(path)!))?.note;
        return why ? { ...base, ...found, state: "dismissed", note: why } : { ...base, ...found, state: "issues" };
    });
    const top = (p: A11yPage) => Math.max(-1, ...p.issues.map((i) => worst(i.severity)));
    pages.sort((a, b) => STATE_ORDER[a.state] - STATE_ORDER[b.state] || top(b) - top(a) || a.path.localeCompare(b.path));
    const rules = new Map<string, A11yRule & { failing: boolean }>();
    for (const p of pages.filter((x) => x.state === "issues"))
        for (const i of p.issues) {
            const r = rules.get(i.rule) ?? { rule: i.rule, severity: i.severity, help: i.help, pages: 0, elements: 0, failing: false };
            rules.set(i.rule, { ...r, severity: worst(i.severity) > worst(r.severity) ? i.severity : r.severity, pages: r.pages + 1, elements: r.elements + i.elements, failing: r.failing || worst(i.severity) >= failAt.get(p.path)! });
        }
    const count = (s: A11yPage["state"]) => pages.filter((p) => p.state === s).length;
    return {
        runs: runs.length,
        pages,
        rules: [...rules.values()].map(({ failing, ...r }) => (failing ? r : { ...r, belowLevel: true as const })).sort((a, b) => worst(b.severity) - worst(a.severity) || b.pages - a.pages || a.rule.localeCompare(b.rule)),
        counts: { issues: count("issues"), clean: count("clean"), notChecked: count("not-checked"), dismissed: count("dismissed"), needsCheck: pages.filter((p) => p.review.length).length },
        ...notAuditedOf(ctx, runs, pages),
    };
}

export const outcome: WorkspaceOutcomeModule<AccessibilityOutcome> = {
    outcome: (ctx) => build(ctx, ctx.runs),
    runOutcome: async (ctx, jobId) => {
        const job = ctx.runs.find((r) => r.id === jobId);
        return job && build(ctx, [job]);
    },
    headline: (o) => {
        const pages = (n: number, words: string) => (n ? [`${n} page${n === 1 ? "" : "s"} ${words}`] : []);
        const checked = o.pages.length - o.counts.notChecked;
        return [...(checked ? [toFixLine(o)] : []), ...pages(checked, "checked"), ...pages(o.counts.notChecked, "not checked"), ...pages(o.counts.needsCheck, "to look at by hand"), ...pages(o.counts.dismissed, "marked not a bug")].join(", ") || null;
    },
    unresolved: (o) => (o.rules.some((r) => !r.belowLevel) ? "problems" : o.counts.notChecked || !o.pages.length ? "unclear" : null),
};
