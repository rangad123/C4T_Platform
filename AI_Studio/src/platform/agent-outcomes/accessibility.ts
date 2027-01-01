/**
 * The Accessibility Testing Agent's outcome (SPEC §3): the issues on each page, by rule and by severity, and how many pages are clean and
 * how many have issues. Computed on read from what its runs saved: their axe audits (tests of type "accessibility", a11y/specs.ts), each
 * one's result and the audit's own message (a11y/audit.ts formatA11yViolations). An audit that fails is a finding by itself: axe's rules
 * are facts, not AI judgement (validation/validator.ts deterministicFinding).
 *
 * An Accessibility agent's run keeps every rule at every impact (audit.ts A11Y_ALL_RULES_PREFIX, in the reason of a passed audit too), so a
 * page that passed the "serious" threshold still lists its moderate and minor issues. Older runs have the failure message only (serious and
 * up, five rules named). What axe could not decide by itself ("needs review") is listed apart as "Needs a person's check": counted on its
 * own, never an issue, never in the rules broken, never a failure. A page whose finding a person marked "not a bug" (candidate_findings) is dismissed: listed, never counted.
 *
 * Each page shows its newest result; a run that could not check a page leaves its older result standing, so each run grows the outcome.
 * Stopped runs count with what they checked.
 */
import { A11Y_ALL_RULES_PREFIX, A11Y_FAILURE_PREFIX, A11Y_IMPACTS, A11Y_NEEDS_REVIEW_PREFIX, a11yThreshold, readA11yLine, type A11yImpact } from "../../engine/a11y/audit.js";
import { checkedPath, JOURNEY_END_TAG, STAYED_PREFIX } from "../../engine/a11y/specs.js";
import { toFixLine } from "../../engine/a11y/words.js";
import { CAPTCHA_FINDING_START } from "../../engine/auth/captcha.js";
import { CandidateFindingStore } from "../findings/candidate-finding-store.js";
import type { JobRow, TestRow } from "../repo.js";
import type { AgentOutcomeCtx, AgentOutcomeModule } from "./types.js";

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

/** Why a page has no result: not run yet, or the first line of why it could not be checked. */
export const notCheckedNote = (t: TestRow): string => {
    const why = t.validationStatus === "FAILED_VALIDATION" && t.validationReason ? t.validationReason.split("\n")[0]!.slice(0, 300) : undefined;
    return !why ? "Not checked yet." : why.startsWith("Not checked:") ? why : `Could not be checked: ${why}`;
};

/** The tests a person marked "not a bug" (a finding of theirs in that state), each with the sentence the page shows. */
export async function dismissedTests(ctx: AgentOutcomeCtx): Promise<Map<string, string>> {
    const store = new CandidateFindingStore(ctx.p.sql);
    const out = new Map<string, string>();
    for (const f of await store.inStates(ctx.projectId, ["not_a_bug"])) {
        if (!f.testId) continue;
        const why = (await store.history(ctx.projectId, f.id)).filter((e) => e.to === "not_a_bug").at(-1)?.reason;
        out.set(f.testId, `A person marked this not a bug${why ? `: ${why}` : "."}`);
    }
    return out;
}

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

const worst = (s: A11yImpact) => A11Y_IMPACTS.indexOf(s);
const STATE_ORDER = { issues: 0, "not-checked": 1, dismissed: 2, clean: 3 } as const;

async function build(ctx: AgentOutcomeCtx, runs: readonly JobRow[]): Promise<AccessibilityOutcome> {
    const dismissed = await dismissedTests(ctx);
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
            if (test.validationStatus === "NEEDS_REVIEW") return { ...base, state: "not-checked", note: `Could not be checked: ${(test.validationReason ?? "the audit gave no reason").split("\n")[0]!.slice(0, 300)}` };
            return { ...base, review: found.review, state: "clean" };
        }
        const why = dismissed.get(test.id);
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

export const outcome: AgentOutcomeModule<AccessibilityOutcome> = {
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
};
