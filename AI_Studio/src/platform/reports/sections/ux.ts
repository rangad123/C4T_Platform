/**
 * UX report sections: the usability problems a visitor meets, grouped by kind across pages (broken links, script errors, failed requests,
 * insecure content, missing page basics), which pages each affects, what it does to the visitor, and the AI screen review's notes kept
 * apart as an AI judgement. The agent checks pages one at a time; it does not walk journeys, and the report never claims it did.
 */
import type { HealthCheck } from "../../../engine/health/checks.js";
import type { UxCheck, UxOutcome, UxPage } from "../../agent-outcomes/ux.js";
import { issuesOf, type UxIssue } from "../../agent-outcomes/ux-issues.js";
import { claim, hash, type Claim, type ReportFinding, type ReportSection } from "../agent-report.js";
import { SEVERITIES } from "../../../engine/validation/severity.js";
import type { EvidenceIndex } from "../evidence.js";
import type { AgentSectionBuilder } from "./index.js";
import { cited, clip, counted, explored, firstLine, ids, listed } from "./util.js";

export const KIND: Record<HealthCheck, { title: string; impact: string }> = {
    noBrokenLinks: { title: "Broken links", impact: "Visitors who follow these links land on an error page instead of what they clicked for." },
    noConsoleErrors: { title: "Script errors", impact: "A script stopped with an error; what it drives on the page (buttons, forms, content) may not work for visitors." },
    noFailedRequests: { title: "Failed requests", impact: "The page asked the server for something and got an error; the part of the page that needs it may be missing or stale." },
    noMixedContent: { title: "Insecure content on a secure page", impact: "Browsers block or warn about these resources, so visitors may see a broken page or a security warning." },
    pageBasics: { title: "Missing page basics", impact: "Without a title, language or phone viewport the page is harder to find, to read aloud with a screen reader and to use on a phone." },
};
/** A UX problem's id in the report, the same for the composer's floor (fallback.ts), so the two never list it twice. */
export const uxFindingId = (i: Pick<UxIssue, "id">) => `ux:${hash(i.id)}`;
/** How many problems a check saw: its listed lines, plus the N of its closing "...and N more" line (the message lists five at most). */
const seen = (c: UxCheck) => Math.max(1, c.problems.reduce((n, p) => n + (p.severity === null ? Number(/^\.\.\.and (\d+) more$/.exec(p.text)?.[1] ?? 1) : 1), 0));
const worst = (cs: UxCheck[]) => SEVERITIES.find((s) => cs.some((c) => c.problems.some((p) => p.severity === s))) ?? null;
const problemRef = (ev: EvidenceIndex, p: UxPage, c: UxCheck, n: number) =>
    p.testId ? ev.check({ testId: p.testId, jobId: p.jobId, kind: c.check === "noConsoleErrors" ? "console" : "check", key: `${p.path}|${c.check}|${n}`, text: clip(`${p.path}: ${c.problems[n]?.text ?? c.summary}`, 300) }) : undefined;
const checkRefs = (ev: EvidenceIndex, p: UxPage, c: UxCheck) => (c.problems.length ? c.problems.map((_, n) => problemRef(ev, p, c, n)) : [problemRef(ev, p, c, 0)]);
const pageRef = (ev: EvidenceIndex, p: UxPage) => (p.testId ? ev.test({ testId: p.testId, jobId: p.jobId, label: `Page health check of ${p.path}, run ${p.run}` }) : undefined);
const shotRef = (ev: EvidenceIndex, p: UxPage) => (p.visual?.screenshot ? ev.artifact(p.visual.screenshot, `Screenshot of ${p.path} the screen review saw, run ${p.visual.run}`) : undefined);

/** Each kind of problem with the pages it was seen on (pages with problems only; dismissed pages are a person's call). */
function byKind(o: UxOutcome): Array<{ check: HealthCheck; hits: Array<{ p: UxPage; c: UxCheck }> }> {
    const out = new Map<HealthCheck, Array<{ p: UxPage; c: UxCheck }>>();
    for (const p of o.pages.filter((x) => x.state === "problems")) for (const c of p.checks) out.set(c.check, [...(out.get(c.check) ?? []), { p, c }]);
    return [...out].map(([check, hits]) => ({ check, hits }));
}

/** "16 in all", and how many of them are different when one is on several pages, as the agent's page counts them (when every one was named). */
function inAll(o: UxOutcome, check: HealthCheck, hits: Array<{ c: UxCheck }>): string {
    const n = hits.reduce((sum, h) => sum + seen(h.c), 0);
    const different = issuesOf(o.pages).filter((i) => i.check === check).length;
    return `${n} in all${different && different < n && hits.every((h) => h.c.problems.every((p) => p.severity !== null)) ? `, ${different} different` : ""}`;
}

function problems(o: UxOutcome, ev: EvidenceIndex): ReportSection {
    const kinds = byKind(o);
    const checked = o.pages.filter((p) => p.state !== "not-checked");
    return {
        id: "ux-problems",
        kind: "findings",
        title: "Usability problems by kind",
        claims: [
            ...cited("fact", `${counted(checked.length, "page")} checked: ${o.counts.problems} with problems, ${o.counts.healthy} healthy${o.counts.dismissed ? `, ${o.counts.dismissed} dismissed by a person` : ""}.`, ids(checked.map((p) => pageRef(ev, p)))),
            ...kinds.flatMap(({ check, hits }) => cited("observation", `${KIND[check].title} on ${listed(hits.map((h) => h.p.path))}: ${inAll(o, check, hits)}.`, ids(hits.flatMap((h) => checkRefs(ev, h.p, h.c))))),
        ],
        table: {
            columns: [{ key: "kind", label: "Problem" }, { key: "pages", label: "Pages", align: "right" }, { key: "count", label: "Seen", align: "right" }, { key: "worst", label: "Worst severity" }, { key: "example", label: "Example" }],
            rows: kinds.map(({ check, hits }) => ({
                cells: { kind: KIND[check].title, pages: hits.length, count: hits.reduce((n, h) => n + seen(h.c), 0), worst: worst(hits.map((h) => h.c)), example: clip(hits[0]!.c.problems[0]?.text ?? hits[0]!.c.summary, 160) },
                evidence: ids(hits.flatMap((h) => checkRefs(ev, h.p, h.c))),
                tone: "bad" as const,
            })),
        },
    };
}

function visual(o: UxOutcome, ev: EvidenceIndex): ReportSection | null {
    const look = o.pages.filter((p) => p.visual?.state === "please-look");
    if (!look.length) return null;
    return {
        id: "ux-visual",
        kind: "analysis",
        title: "Screen review notes (AI judgement)",
        claims: look.flatMap((p) => p.visual!.notes.map((n) => claim("hypothesis", `${p.path}: ${n.text}`, ids(shotRef(ev, p)), "ai", "an AI screen review of the screenshot; a person decides"))),
        table: {
            columns: [{ key: "page", label: "Page" }, { key: "note", label: "What the review noticed" }],
            rows: look.flatMap((p) => p.visual!.notes.map((n) => ({ cells: { page: p.path, note: n.text }, evidence: ids(shotRef(ev, p)), tone: "warn" as const }))),
        },
    };
}

/** One problem with every page it is on, as the agent's page counts them ("A link leads to a page that does not exist: /old", 2 pages). */
function issueFinding(i: UxIssue, o: UxOutcome, ev: EvidenceIndex): ReportFinding {
    const seenOn = i.pages.map(({ path, jobId }) => {
        const p = o.pages.find((x) => x.path === path && x.jobId === jobId)!;
        const lines = p.checks.flatMap((c) => (c.problems.length ? c.problems.map((x, n) => ({ text: x.text, ref: problemRef(ev, p, c, n) })) : [{ text: c.summary, ref: problemRef(ev, p, c, 0) }])).filter((l) => i.seen.includes(l.text));
        return { path, text: lines.map((l) => l.text).join("; "), refs: ids(lines.map((l) => l.ref)) };
    });
    const refs = [...new Set(seenOn.flatMap((x) => x.refs))];
    return {
        id: uxFindingId(i),
        title: i.title,
        severity: i.severity,
        severityBasis: i.severity ? "the worst severity the page health check tags" : null,
        impact: i.what ? (cited("observation", i.what, refs)[0] ?? null) : null,
        confidence: null,
        confidenceBasis: "A rule-based page health check of what the browser saw; not AI judgement, not verified by replay",
        verified: false,
        stateLabel: null,
        affected: i.pages.map((p) => p.path),
        claims: seenOn.flatMap((x) => cited("fact", `${x.path}: ${x.text}`, x.refs)),
        recommendation: claim("recommendation", i.fix, refs, "rules", "the check's own advice"),
        reproduction: null,
        steps: [`Open ${i.pages[0]!.path} in a browser with the developer tools open.`, i.check === "noBrokenLinks" ? "Follow the link." : "Watch the console and network panels while the page loads."],
        evidence: refs,
    };
}

/** The AI screen review's notes on one page, as the low-confidence finding the composer's floor also holds (same id). */
function visualFinding(p: UxPage, ev: EvidenceIndex): ReportFinding {
    const notes = p.visual!.notes;
    const refs = ids(shotRef(ev, p));
    return {
        id: `ux-visual:${p.path}`,
        title: `${p.path}: the AI screen review asks a person to look`,
        toConsider: true,
        severity: SEVERITIES.find((s) => notes.some((n) => n.severity === s)) ?? null,
        severityBasis: null,
        impact: null,
        confidence: "low",
        confidenceBasis: "An AI model's reading of one screenshot; not checked by rules.",
        verified: false,
        stateLabel: null,
        affected: [p.path],
        claims: notes.map((n) => claim("hypothesis", n.text, refs, "ai", "an AI screen review of the screenshot; a person decides")),
        recommendation: null,
        reproduction: null,
        steps: [],
        evidence: refs,
    };
}

export const uxSections: AgentSectionBuilder<UxOutcome> = {
    objective: (o) =>
        `Open each page as a visitor would and check for broken links, script errors, failed requests, insecure content and missing page basics${o.visualReview ? ", and have an AI review each screen for visible problems" : ""}.`,
    sections: (o, ev) => [problems(o, ev), visual(o, ev)].filter((s): s is ReportSection => s !== null),
    findings: (o, ev) => [
        ...issuesOf(o.pages).map((i) => issueFinding(i, o, ev)),
        ...o.pages.filter((p) => p.visual?.state === "please-look" && p.visual.notes.length).map((p) => visualFinding(p, ev)),
    ],
    limitations: (o, ev) => {
        const out: Claim[] = [];
        for (const p of o.pages.filter((x) => x.state === "not-checked")) out.push(...cited("fact", `${p.path} was not checked: ${firstLine(p.note?.replace(/^Could not be checked: /, ""), 160) || "no result yet"}.`, ids(pageRef(ev, p), shotRef(ev, p))));
        for (const p of o.pages.filter((x) => x.state === "dismissed")) out.push(...cited("fact", `${p.path}: ${p.note}`, ids(pageRef(ev, p)), "person"));
        // The pages checked, as the problems section counts them; a page with no finished check is one of those not checked.
        const unchecked = [...o.pages.filter((x) => x.state === "not-checked").map((x) => x.path), ...(o.notAudited ?? [])];
        if (o.notAudited?.length) out.push(claim("fact", `Checked ${counted(o.pages.length + o.notAudited.length - unchecked.length, "page")} of the ${o.pages.length + o.notAudited.length} the exploration found; not checked: ${listed(unchecked, 20)}. Each run checks a choice of key pages, so a problem on another page is not looked for.`, explored(ev, o.notAudited), "rules"));
        for (const p of o.pages.filter((x) => x.visual?.state === "could-not-run")) out.push(...cited("fact", `The screen review of ${p.path} could not run: ${firstLine(p.visual!.note, 160)}.`, ids(pageRef(ev, p))));
        if (o.pages.length && !o.visualReview) out.push(claim("recommendation", "AI screen review was off, so only rule-based checks judged the pages; visual problems (overlaps, cut-off text) are not looked for. Turn on AI screen review for a run to have each key page looked at (it needs a model that can read images).", [], "rules"));
        if (o.pages.length) out.push(claim("recommendation", "The checks look at each page on its own; they do not follow a journey such as sign-in to checkout. Use Test Case Generation or a test of the journey for that.", [], "rules"));
        return out;
    },
    metrics: (o) => {
        const kinds = byKind(o);
        const n = (c: HealthCheck) => kinds.find((k) => k.check === c)?.hits.reduce((s, h) => s + seen(h.c), 0) ?? 0;
        return {
            pages: o.pages.length,
            pagesWithProblems: o.counts.problems,
            pagesHealthy: o.counts.healthy,
            pagesNotChecked: o.counts.notChecked,
            pagesNotAudited: o.notAudited?.length ?? 0,
            pagesDismissed: o.counts.dismissed,
            brokenLinks: n("noBrokenLinks"),
            scriptErrors: n("noConsoleErrors"),
            failedRequests: n("noFailedRequests"),
            visualNotes: o.pages.reduce((s, p) => s + (p.visual?.state === "please-look" ? p.visual.notes.length : 0), 0),
        };
    },
    verdict: (o) => (!o.runs ? "not-run" : o.counts.problems ? "problems-found" : !o.pages.length || o.counts.notChecked ? "incomplete" : "no-problems-found"),
};
