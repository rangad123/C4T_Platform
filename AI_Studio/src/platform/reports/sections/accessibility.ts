/**
 * Accessibility report sections: which WCAG rules the pages break, on which pages and elements, what each impact level means for the
 * people affected, and the fix each rule asks for. One finding per rule broken (its pages and elements), from the axe audits of this
 * agent's runs; axe's results are rule-based facts (`ruleBased`): they need no replay, so `verified` stays false and they are never
 * "not verified". Each keeps axe's own impact word (`severityLabel`: critical, serious, moderate, minor).
 */
import type { A11yImpact } from "../../../engine/a11y/audit.js";
import { FOCUS_VISIBLE_RULE, KEYBOARD_TRAP_RULE } from "../../../engine/a11y/keyboard.js";
import type { A11yIssue, A11yPage, AccessibilityOutcome } from "../../agent-outcomes/accessibility.js";
import { claim, type Claim, type EvidenceRef, type ReportFinding, type ReportSection, type Severity } from "../agent-report.js";
import type { EvidenceIndex } from "../evidence.js";
import type { AgentSectionBuilder } from "./index.js";
import { cited, counted, explored, firstLine, ids, listed } from "./util.js";

/** axe's impact levels as the report's severities. */
const SEVERITY: Record<A11yImpact, Severity> = { critical: "critical", serious: "high", moderate: "medium", minor: "low" };
/** What axe's impact level says about the people affected (axe's own definitions of the levels). */
const IMPACT: Record<A11yImpact, string> = {
    critical: "can stop people who use a screen reader, keyboard or other assistive technology from using this part of the page at all",
    serious: "makes this part of the page hard, sometimes impossible, to use with assistive technology",
    moderate: "makes the page harder to use for some people with disabilities",
    minor: "is a small barrier or annoyance for some people with disabilities",
};

const ruleRef = (ev: EvidenceIndex, p: A11yPage, i: A11yIssue): EvidenceRef | undefined =>
    p.testId ? ev.check({ testId: p.testId, jobId: p.jobId, kind: "axe-rule", key: `${i.rule}|${p.path}`, text: `${i.rule} on ${p.path}: ${i.elements} element${i.elements === 1 ? "" : "s"}, first ${i.where}` }) : undefined;
const auditRef = (ev: EvidenceIndex, p: A11yPage) => (p.testId ? ev.test({ testId: p.testId, jobId: p.jobId, label: `Accessibility audit of ${p.path}, run ${p.run}` }) : undefined);
const withIssues = (o: AccessibilityOutcome) => o.pages.filter((p) => p.state === "issues");

function rules(o: AccessibilityOutcome, ev: EvidenceIndex): ReportSection {
    const pages = withIssues(o);
    const audited = o.pages.filter((p) => p.state !== "not-checked");
    const bySev = (s: A11yImpact) => o.rules.filter((r) => r.severity === s).length;
    const claims: Claim[] = [
        ...cited(
            "fact",
            `${counted(audited.length, "page")} audited: ${pages.length} break${pages.length === 1 ? "s" : ""} at least one rule, ${o.counts.clean} ${o.counts.clean === 1 ? "is" : "are"} clean${o.counts.dismissed ? `, ${o.counts.dismissed} dismissed by a person` : ""}.`,
            ids(audited.map((p) => auditRef(ev, p))),
        ),
        ...(o.rules.length
            ? cited("fact", `${counted(o.rules.length, "rule")} broken: ${(["critical", "serious", "moderate", "minor"] as const).filter((s) => bySev(s)).map((s) => `${bySev(s)} ${s}`).join(", ")}.`, ids(pages.flatMap((p) => p.issues.map((i) => ruleRef(ev, p, i)))))
            : []),
    ];
    return {
        id: "a11y-rules",
        kind: "findings",
        title: "Rules broken",
        claims,
        table: {
            columns: [{ key: "rule", label: "Rule" }, { key: "impact", label: "Impact" }, { key: "pages", label: "Pages", align: "right" }, { key: "elements", label: "Elements", align: "right" }, { key: "help", label: "What it asks" }],
            rows: o.rules.map((r) => ({
                cells: { rule: r.rule, impact: r.severity, pages: r.pages, elements: r.elements, help: r.help },
                evidence: ids(pages.flatMap((p) => p.issues.filter((i) => i.rule === r.rule).map((i) => ruleRef(ev, p, i)))),
                tone: r.severity === "critical" || r.severity === "serious" ? ("bad" as const) : ("warn" as const),
            })),
        },
    };
}

function affectedPages(o: AccessibilityOutcome, ev: EvidenceIndex): ReportSection | null {
    const pages = withIssues(o);
    if (!pages.length) return null;
    return {
        id: "a11y-pages",
        kind: "results",
        title: "Affected pages and elements",
        claims: [],
        table: {
            columns: [{ key: "page", label: "Page" }, { key: "rule", label: "Rule" }, { key: "impact", label: "Impact" }, { key: "elements", label: "Elements", align: "right" }, { key: "where", label: "First element" }],
            rows: pages.flatMap((p) => p.issues.map((i) => ({ cells: { page: p.path, rule: i.rule, impact: i.severity, elements: i.elements, where: i.where }, evidence: ids(ruleRef(ev, p, i)) }))),
            note: pages.some((p) => p.moreRules) ? "An older run's audit names five rules at most; the rest are counted, not named." : undefined,
        },
    };
}

function needsCheck(o: AccessibilityOutcome, ev: EvidenceIndex): ReportSection | null {
    const pages = o.pages.filter((p) => p.review.length);
    if (!pages.length) return null;
    return {
        id: "a11y-needs-check",
        kind: "results",
        title: "Needs a person's check",
        claims: cited("observation", `On ${counted(pages.length, "page")} axe could not decide ${counted(pages.reduce((n, p) => n + p.review.length, 0), "rule")} by itself (for example colour contrast over an image); a person decides these, and they are not counted as issues.`, ids(pages.map((p) => auditRef(ev, p)))),
        table: {
            columns: [{ key: "page", label: "Page" }, { key: "rule", label: "Rule" }, { key: "where", label: "First element" }, { key: "help", label: "What to check" }],
            rows: pages.flatMap((p) => p.review.map((i) => ({ cells: { page: p.path, rule: i.rule, where: i.where, help: i.help }, evidence: ids(auditRef(ev, p)) }))),
        },
        collapsed: true,
    };
}

/**
 * How a person sees the issue again. The keyboard checks (a11y/keyboard.ts) are not axe rules: axe has no "keyboard-trap" or
 * "focus-visible" rule to look for, so their steps are the key presses that show it.
 */
function stepsOf(rule: string, path: string, where: string): string[] {
    if (rule === KEYBOARD_TRAP_RULE) return [`Open ${path} and press Tab again and again from the top of the page.`, `Focus stops moving or goes round in a loop at ${where}, and Shift+Tab does not take it out either.`];
    if (rule === FOCUS_VISIBLE_RULE) return [`Open ${path} and press Tab to move through the page.`, `When ${where} has focus, nothing shows it: no outline, ring, underline or change of colour.`];
    return [`Open ${path} and run an axe audit (WCAG 2.0/2.1 A and AA rules).`, `Look for rule "${rule}" on ${where}.`];
}
const isKeyboard = (rule: string) => rule === KEYBOARD_TRAP_RULE || rule === FOCUS_VISIBLE_RULE;

function findingOf(o: AccessibilityOutcome, rule: AccessibilityOutcome["rules"][number], ev: EvidenceIndex): ReportFinding {
    const hits = withIssues(o).flatMap((p) => p.issues.filter((i) => i.rule === rule.rule).map((i) => ({ p, i })));
    const refs = ids(hits.map(({ p, i }) => ruleRef(ev, p, i)));
    const paths = hits.map(({ p }) => p.path);
    const keyboard = isKeyboard(rule.rule);
    return {
        id: `rule:${rule.rule}`,
        title: `${rule.help} (${rule.rule})`,
        severity: SEVERITY[rule.severity],
        severityLabel: rule.severity,
        severityBasis: keyboard ? `keyboard check impact "${rule.severity}"` : `axe impact "${rule.severity}"`,
        impact: cited("observation", `${counted(rule.elements, "element")} on ${counted(rule.pages, "page")} ${rule.elements === 1 ? "breaks" : "break"} this rule; a "${rule.severity}" issue ${IMPACT[rule.severity]}.`, refs)[0] ?? null,
        confidence: null,
        confidenceBasis: keyboard
            ? "An automated keyboard check (it pressed only Tab and Shift+Tab and noted where focus went; rule-based, not AI judgement): a fact, so it needs no replay"
            : "An automated axe rule result (rule-based, not AI judgement): a fact, so it needs no replay",
        verified: false,
        ruleBased: true,
        ...(rule.belowLevel ? { toConsider: true } : {}),
        stateLabel: null,
        affected: [...new Set(paths)],
        claims: hits.flatMap(({ p, i }) => cited("fact", `${p.path}: ${counted(i.elements, "element")}, first ${i.where}.`, ids(ruleRef(ev, p, i)))),
        recommendation: claim("recommendation", `${rule.help}: fix ${counted(rule.elements, "element")}${hits[0] ? ` (first ${hits[0].i.where} on ${hits[0].p.path})` : ""}${rule.pages > 1 ? `, probably in the shared template since ${rule.pages} pages break it` : ""}, then run the audit again.`, refs, "rules", "axe's rule description"),
        reproduction: null,
        steps: stepsOf(rule.rule, paths[0] ?? "the page", hits[0]?.i.where ?? "the page"),
        evidence: refs,
        testId: hits[0]?.p.testId,
    };
}

export const accessibilitySections: AgentSectionBuilder<AccessibilityOutcome> = {
    objective: () => "Audit each page of the application with axe against the WCAG 2.0 and 2.1 level A and AA rules, walk through it with the Tab key for keyboard traps and focus that cannot be seen, and list the rules each page breaks, the elements affected and how serious each is.",
    sections: (o, ev) => [rules(o, ev), affectedPages(o, ev), needsCheck(o, ev)].filter((s): s is ReportSection => s !== null),
    findings: (o, ev) => o.rules.map((r) => findingOf(o, r, ev)),
    limitations: (o, ev) => {
        const out: Claim[] = [];
        for (const p of o.pages.filter((x) => x.state === "not-checked")) out.push(...cited("fact", `${p.path} was not audited: ${firstLine(p.note?.replace(/^Could not be checked: /, ""), 200) || "no result yet"}.`, ids(auditRef(ev, p))));
        for (const p of o.pages.filter((x) => x.state === "dismissed")) out.push(...cited("fact", `${p.path}: ${p.note}`, ids(auditRef(ev, p)), "person"));
        // The pages audited, as the rules section counts them; a page whose audit did not finish is one of those not audited.
        const unaudited = [...o.pages.filter((x) => x.state === "not-checked").map((x) => x.path), ...(o.notAudited ?? [])];
        if (o.notAudited?.length) out.push(claim("fact", `Audited ${counted(o.pages.length - unaudited.length + o.notAudited.length, "page")} of the ${o.pages.length + o.notAudited.length} the exploration found; not audited: ${listed(unaudited, 20)}. Each run audits a choice of key pages, so an issue on another page is not looked for.`, explored(ev, o.notAudited), "rules"));
        const more = o.pages.reduce((n, p) => n + p.moreRules, 0);
        if (more) out.push(...cited("fact", `${counted(more, "more rule")} broken on older runs' pages ${more === 1 ? "is" : "are"} counted but not named; run the agent again to list ${more === 1 ? "it" : "them"}.`, ids(o.pages.filter((p) => p.moreRules).map((p) => auditRef(ev, p)))));
        if (o.pages.length)
            out.push(claim("recommendation", "An automated audit covers only part of WCAG: it cannot judge, for example, whether alternative text is meaningful, and its walk with the Tab key finds only keyboard traps and focus that cannot be seen, not whether every control works with a keyboard alone. Ask a person to check the main journeys with a keyboard and a screen reader.", [], "rules", "axe runs WCAG 2.0/2.1 A and AA rules only (best-practice rules are not run); the keyboard walk presses only Tab and Shift+Tab"));
        return out;
    },
    metrics: (o) => ({
        pages: o.pages.length,
        pagesWithIssues: o.counts.issues,
        pagesClean: o.counts.clean,
        pagesNotChecked: o.counts.notChecked,
        pagesNotAudited: o.notAudited?.length ?? 0,
        pagesDismissed: o.counts.dismissed,
        pagesNeedingCheck: o.counts.needsCheck,
        rulesBroken: o.rules.length,
        elements: o.rules.reduce((n, r) => n + r.elements, 0),
        critical: o.rules.filter((r) => r.severity === "critical").length,
        serious: o.rules.filter((r) => r.severity === "serious").length,
    }),
    // Only issues at the impact that fails the audit are problems; the ones below it are to consider.
    verdict: (o) => (!o.runs ? "not-run" : o.rules.some((r) => !r.belowLevel) ? "problems-found" : !o.pages.length || o.counts.notChecked ? "incomplete" : "no-problems-found"),
};
