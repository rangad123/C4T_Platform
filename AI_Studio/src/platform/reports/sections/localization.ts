/**
 * Localization report sections: which pages were checked in which locales, and the findings to review with their pictures. A finding
 * here is something for a person to look at, never a pass or fail of the application: the engine's severity is shown as it is
 * (mapped to the report's scale) and nothing is called a defect. A run that saved no readable report or stopped early is said as a
 * limitation, never as "nothing found".
 */
import { DETECTORS } from "../../../../vendor/l10n-engine/packages/report/src/catalogue.ts";
import { checkedLocales, type L10nFindingRow, type LocalizationOutcome } from "../../agent-outcomes/localization.js";
import { claim, type Claim, type ReportFinding, type ReportSection, type Severity } from "../agent-report.js";
import type { EvidenceIndex } from "../evidence.js";
import type { AgentSectionBuilder } from "./index.js";
import { cited, counted, ids, listed } from "./util.js";

const SEVERITY: Record<L10nFindingRow["severity"], Severity> = { critical: "critical", major: "high", minor: "medium", info: "low" };
const WORDS: Record<L10nFindingRow["severity"], string> = { critical: "Critical", major: "Major", minor: "Minor", info: "Info" };

/**
 * The engine's line for a review candidate (vendor/l10n-engine/packages/report/src/verdict.ts REVIEW_CONFIDENCE, not imported: that file
 * loads the engine's core): a finding it is less than this sure of never fails its build, so the report lists it as one to consider.
 */
const REVIEW_CONFIDENCE = 0.5;
/** A problem: sure enough, and not one the source language shows too (owner 2026-12-25, r9 q29: that one is to consider, not a translation problem). */
const isProblem = (f: L10nFindingRow) => f.confidence >= REVIEW_CONFIDENCE && !f.sourceToo;
const pagesOf = (f: L10nFindingRow) => f.where.map((w) => w.page).filter((x): x is string => Boolean(x));

/** The engine's own words for a check (its catalogue: title and how to fix), by detector id without its version; undefined when it has none. */
const checkInfo = (detector: string) => (Object.hasOwn(DETECTORS, detector.split("@")[0]!) ? DETECTORS[detector.split("@")[0]!] : undefined);

/** The pictures kept for a finding; with none, the run's own record is what it rests on. */
function refsOf(f: L10nFindingRow, ev: EvidenceIndex): string[] {
    const shots = ids(f.shots.map((s) => ev.artifact(s, `Screenshot of ${f.where.length > 1 ? "one of its pages" : (f.page ?? "the page")} in ${f.locale}`)));
    return shots.length ? shots : ids(ev.run(f.jobId, `The run whose checks found “${f.title}”`));
}

function coverage(o: LocalizationOutcome, ev: EvidenceIndex): ReportSection | null {
    if (!o.pages.length) return null;
    const langs = checkedLocales(o);
    const refs = ids(o.findings.flatMap((f) => f.shots.slice(0, 1).map((s) => ev.artifact(s, `Screenshot of ${f.page ?? "the page"} in ${f.locale}`))));
    return {
        id: "l10n-coverage",
        kind: "coverage",
        title: "Pages and locales checked",
        claims: cited("fact", `${counted(o.pages.length, "page")} checked in ${counted(langs.length, "language")}: ${listed(langs, 10)}${o.baselineLocale ? `. ${o.baselineLocale} is the baseline the others are compared with` : ""}.`, refs.length ? refs : ids(ev.runIds.map((j) => ev.run(j, "The run that checked these pages")))),
        table: {
            columns: [
                { key: "page", label: "Page" },
                { key: "checked", label: "Checked in" },
                { key: "review", label: "To review", align: "right" },
            ],
            rows: o.pages.map((p) => {
                const cells = Object.entries(p.cells);
                const review = cells.reduce((n, [, c]) => n + c.findings, 0);
                return {
                    cells: { page: p.page, checked: cells.map(([l]) => l).join(", ") || "Nothing", review },
                    tone: review ? ("warn" as const) : ("ok" as const),
                };
            }),
        },
    };
}

function findingsSection(o: LocalizationOutcome, ev: EvidenceIndex): ReportSection | null {
    if (!o.findings.length) return null;
    const all = o.findings.flatMap((f) => refsOf(f, ev));
    return {
        id: "l10n-findings",
        kind: "findings",
        title: "Findings to review",
        claims: cited("fact", `${counted(o.findings.length, "finding")} to review on ${counted(new Set(o.findings.flatMap((f) => f.where.map((w) => w.route))).size, "page")}, in ${listed([...new Set(o.findings.flatMap((f) => f.locales))])}. They are for a person to judge; none of them fails the run.`, all),
        findings: o.findings.map((f) => f.id),
        table: {
            columns: [
                { key: "title", label: "Finding" },
                { key: "page", label: "Page" },
                { key: "locale", label: "Locale" },
                { key: "element", label: "Element" },
                { key: "severity", label: "Severity" },
                { key: "confidence", label: "Confidence" },
                { key: "pictures", label: "Pictures", align: "right" },
            ],
            rows: o.findings.map((f) => ({
                cells: { title: f.title, page: listed(pagesOf(f), 3) || "—", locale: f.locales.join(", "), element: f.element ?? "—", severity: WORDS[f.severity], confidence: f.confidenceLabel, pictures: f.shots.length },
                evidence: refsOf(f, ev),
                tone: "warn" as const,
            })),
        },
    };
}

function findingOf(f: L10nFindingRow, ev: EvidenceIndex): ReportFinding {
    const refs = refsOf(f, ev);
    return {
        id: f.id,
        title: f.title,
        severity: SEVERITY[f.severity],
        severityLabel: WORDS[f.severity],
        severityBasis: `Set by the localization check ${checkInfo(f.detector)?.title ?? f.detector.split("@")[0]}`,
        impact: null,
        confidence: f.confidenceLabel,
        confidenceBasis: `The check's own confidence is ${Math.round(f.confidence * 100)} percent; this is to review, not a verified problem`,
        verified: false,
        ruleBased: true,
        stateLabel: "To review",
        ...(isProblem(f) ? {} : { toConsider: true }),
        affected: [...pagesOf(f), ...f.locales, f.element].filter((x): x is string => Boolean(x)),
        claims: [
            ...(f.where.length > 1 ? cited("fact", `Seen on ${counted(f.where.length, "page")}: ${listed(pagesOf(f), 10)}.`, refs) : []),
            ...(f.locales.length > 1 ? cited("fact", `Seen in ${counted(f.locales.length, "language")}: ${listed(f.locales)}.`, refs) : []),
            // The source language has it too: the translation did not cause it (the outcome lists such a row after the others).
            ...(f.sourceToo ? cited("fact", "The source language shows it too, so the translation did not cause it.", refs) : []),
            ...cited("fact", `Expected: ${f.expected.replace(/\.*$/, "")}.`, refs),
            ...cited("observation", `Actual: ${f.actual.replace(/\.*$/, "")}.`, refs),
            ...f.evidence.slice(0, 5).flatMap((e) => cited("observation", `${e.summary.replace(/\.*$/, "")}.`, refs)),
            ...(f.missingShots ? cited("fact", `${counted(f.missingShots, "picture")} the scan named for this finding ${f.missingShots === 1 ? "was" : "were"} not kept.`, ids(ev.run(f.jobId, "The run that found it"))) : []),
        ],
        // The check's own fix, without the page: findings of one check share it, and the report says it once for all of them.
        recommendation: claim("recommendation", checkInfo(f.detector)?.fix ?? "Look at the page in that language and decide whether the translation or the layout needs a change.", refs),
        reproduction: null,
        steps: f.steps,
        evidence: refs,
    };
}

export const localizationSections: AgentSectionBuilder<LocalizationOutcome> = {
    objective: (o) => `Open each page in ${o.locales.length ? listed(o.locales, 10) : "each chosen locale"}${o.baselineLocale ? `, compare with ${o.baselineLocale}` : ""}, and list what looks wrong for a person to review: missing or leaked text, wrong language markers, text that does not fit, formats that do not follow the locale.`,
    sections: (o, ev) => [coverage(o, ev), findingsSection(o, ev)].filter((s): s is ReportSection => s !== null),
    findings: (o, ev) => o.findings.map((f) => findingOf(f, ev)),
    limitations: (o, ev) => {
        const out: Claim[] = [];
        for (const n of o.notes) out.push(...cited("fact", n.text, ids(ev.run(n.jobId, "The run this note is about"))));
        if (o.pages.length && checkedLocales(o).length < 2) out.push(...cited("fact", "Only one locale was checked, so nothing was compared between languages.", ids(ev.runIds.map((j) => ev.run(j, "The run that checked it")))));
        if (o.pages.length) out.push(claim("recommendation", "Treat every finding as something to look at, not as a failed check: the checks measure the page, they do not judge the translation.", [], "rules"));
        return out;
    },
    metrics: (o) => ({
        pages: o.pages.length,
        locales: checkedLocales(o).length,
        findingsToReview: o.findings.length,
        screenshots: o.findings.reduce((n, f) => n + f.shots.length, 0),
        notes: o.notes.length,
    }),
    verdict: (o) => {
        if (!o.runs) return "not-run";
        // A finding the checks are less than half sure of, or one the source language shows too, is one to consider, not a problem (compose.ts verdictOf reads the same).
        if (o.findings.some(isProblem)) return "problems-found";
        if (!o.pages.length) return o.notes.length ? "not-run" : "incomplete";
        return o.notes.length ? "incomplete" : "no-problems-found";
    },
};
