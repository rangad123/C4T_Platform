/**
 * Responsive UI report sections: each screen size's result (pages compared with an approved picture, pages only pictured, pages that
 * fail, pages the layout checks ran on), which pages × sizes were really tested and which not (with why), the layout defects by page
 * and size with their pictures, and what is not judged. Only desktop has an approved picture; a size whose pages are only "pictured" is
 * not judged, and the report says so rather than "no layout issues". Sizes and pages where nothing ran are never called tested, and a
 * run that did not start (preflight) is an environment or settings problem with its remedy, never "no problems".
 */
import { RAN, testedPages, testedSizes, type GridCell, type LayoutIssue, type ResponsiveFindingRow, type ResponsiveOutcome, type Viewport } from "../../agent-outcomes/responsive-ui.js";
import { claim, type Claim, type ReportFinding, type ReportSection } from "../agent-report.js";
import type { EvidenceIndex } from "../evidence.js";
import type { AgentSectionBuilder } from "./index.js";
import { cited, counted, firstLine, ids, listed } from "./util.js";

const sizeLabel = (v: Viewport | undefined) => (v ? `${v.label} (${v.width}×${v.height})` : "an unknown size");
const shotRef = (ev: EvidenceIndex, id: string | null, label: string) => (id ? ev.artifact(id, label) : undefined);
/** The report's runs, for a cell that kept no picture and names no run (a repeat at a size that could not start). */
const runsOf = (ev: EvidenceIndex) => ids(ev.runIds.map((j) => ev.run(j, "The run that tried these sizes")));
const orRuns = (refs: string[], ev: EvidenceIndex) => (refs.length ? refs : runsOf(ev));
const cellsAt = (o: ResponsiveOutcome, v: string) => o.pages.flatMap((p) => (p.cells[v] ? [{ path: p.path, c: p.cells[v]! }] : []));
const judged = (c: GridCell) => c.status === "same" || c.status === "changed" || c.status === "passed" || c.status === "failed" || c.status === "checked" || c.status === "problems";
const dims = (v: { width: number; height: number }) => `${v.width}×${v.height}`;
/** "Small mobile, 320×568 (mobile, touch, 2× pixels)": the exact size and its emulation, as the run used it. */
function exactSize(v: Viewport | undefined, fallback: { width: number; height: number }): string {
    const emu = v ? [v.isMobile ? "mobile" : "", v.hasTouch ? "touch" : "", v.deviceScaleFactor && v.deviceScaleFactor !== 1 ? `${v.deviceScaleFactor}× pixels` : ""].filter(Boolean) : [];
    return `${v ? `${v.label}, ` : ""}${dims(fallback)}${emu.length ? ` (${emu.join(", ")})` : ""}`;
}
const KIND_WORDS: Record<ResponsiveFindingRow["kind"], string> = {
    "overflow-x": "Page scrolls sideways",
    offscreen: "Content outside the screen",
    overlap: "Elements overlap",
    "clipped-text": "Text cut off",
    "nav-broken": "Navigation does not work",
    "media-overflow": "Picture or video wider than its box",
    "image-scaling": "Picture scaled wrongly",
    "fixed-covers": "Fixed bar covers content",
    "modal-overflow": "Dialog does not fit",
    "form-unusable": "Form cannot be used",
    "table-breaks": "Table breaks the layout",
    "tap-target": "Control too small to tap",
    "hidden-content": "Important content hidden",
    "breakpoint-transition": "Layout breaks between sizes",
    "small-text": "Text too small to read",
    "meta-viewport": "Page not set up for phones (meta viewport)",
    "script-error": "Script error at this size",
};

function sizes(o: ResponsiveOutcome, ev: EvidenceIndex): ReportSection {
    const unjudged = o.viewports.filter((v) => {
        const cs = cellsAt(o, v.id);
        return cs.length > 0 && !cs.some(({ c }) => judged(c));
    });
    const ran = testedSizes(o);
    const pages = testedPages(o);
    const untried = o.viewports.filter((v) => !ran.includes(v));
    const claims: Claim[] = [
        ...cited(
            "fact",
            `${counted(pages.length, "page")} tested on ${counted(ran.length, "screen size")}: ${listed(ran.map((v) => sizeLabel(v)), 10)}.`,
            ids(pages.flatMap((p) => Object.entries(p.cells).filter(([, c]) => RAN.has(c.status)).slice(0, 1).map(([v, c]) => shotRef(ev, c.shot, `${p.path} at ${v}`))), o.findings.flatMap((f) => f.shots.slice(0, 1).map((s) => shotRef(ev, s.artifactId, `${f.path} at ${dims(f.viewport)}`)))),
        ),
        ...(unjudged.length
            ? cited(
                  "observation",
                  `On ${listed(unjudged.map((v) => v.label))} the pages were pictured but not compared: only desktop has an approved picture to compare with, so a layout defect at ${unjudged.length === 1 ? "this size" : "these sizes"} is caught only when the page fails there or a person looks at the pictures.`,
                  ids(unjudged.flatMap((v) => cellsAt(o, v.id).map(({ path, c }) => shotRef(ev, c.shot, `${path} at ${v.label}`)))),
              )
            : []),
    ];
    const n = (v: string, f: (c: GridCell) => boolean) => cellsAt(o, v).filter(({ c }) => f(c)).length;
    return {
        id: "responsive-sizes",
        kind: "coverage",
        title: "Screen sizes tried",
        claims,
        table: {
            columns: [
                { key: "size", label: "Screen size" },
                { key: "same", label: "Same as approved", align: "right" },
                { key: "changed", label: "Changed", align: "right" },
                { key: "pictured", label: "Pictured, not compared", align: "right" },
                { key: "failed", label: "Failed", align: "right" },
                { key: "checked", label: "Layout checked, no problem", align: "right" },
                { key: "problems", label: "Layout problems", align: "right" },
                { key: "notRun", label: "Could not run or not checked", align: "right" },
            ],
            rows: o.viewports.map((v) => ({
                cells: {
                    size: sizeLabel(v),
                    same: n(v.id, (c) => c.status === "same" || c.status === "passed"),
                    changed: n(v.id, (c) => c.status === "changed"),
                    pictured: n(v.id, (c) => c.status === "pictured"),
                    failed: n(v.id, (c) => c.status === "failed"),
                    checked: n(v.id, (c) => c.status === "checked"),
                    problems: n(v.id, (c) => c.status === "problems"),
                    notRun: n(v.id, (c) => c.status === "could-not-run" || c.status === "not-checked" || c.status === "not-run"),
                },
                tone: n(v.id, (c) => c.status === "failed" || c.status === "changed" || c.status === "problems") ? ("bad" as const) : unjudged.includes(v) || untried.includes(v) ? ("warn" as const) : undefined,
            })),
        },
    };
}

function defects(o: ResponsiveOutcome, ev: EvidenceIndex): ReportSection | null {
    if (!o.issues.length) return null;
    const v = (id: string) => o.viewports.find((x) => x.id === id);
    const bySize = [...new Set(o.issues.map((i) => i.viewport))];
    return {
        id: "responsive-defects",
        kind: "findings",
        title: "Layout defects by page and size",
        claims: cited(
            "fact",
            `${counted(o.issues.length, "layout issue")} on ${counted(new Set(o.issues.map((i) => i.path)).size, "page")}, at ${listed(bySize.map((id) => v(id)?.label ?? id))}.`,
            ids(o.issues.flatMap((i) => i.shots.map((s) => shotRef(ev, s, `${i.path} at ${v(i.viewport)?.label ?? i.viewport}`)))),
        ),
        table: {
            columns: [{ key: "page", label: "Page" }, { key: "size", label: "Screen size" }, { key: "kind", label: "What happened" }, { key: "reason", label: "Detail" }, { key: "pictures", label: "Pictures", align: "right" }],
            rows: o.issues.map((i) => ({
                cells: { page: i.path, size: sizeLabel(v(i.viewport)), kind: i.kind === "changed" ? "Looks different from the approved picture" : "Fails at this size only", reason: firstLine(i.reason, 200), pictures: i.shots.length },
                evidence: ids(i.shots.map((s) => shotRef(ev, s, `${i.path} at ${v(i.viewport)?.label ?? i.viewport}`))),
                tone: "bad" as const,
            })),
        },
    };
}

/** The stored finding's severity of a desktop change (on its grid cell); a size-only failure has no finding, so none. */
const severityOf = (i: LayoutIssue, o: ResponsiveOutcome) => (i.finding ? (o.pages.find((p) => p.path === i.path)?.cells[i.viewport]?.severity ?? null) : null);

function findingOf(i: LayoutIssue, o: ResponsiveOutcome, ev: EvidenceIndex): ReportFinding {
    const v = o.viewports.find((x) => x.id === i.viewport);
    const refs = ids(i.shots.map((s, n) => shotRef(ev, s, `${n && i.kind === "changed" ? "Difference" : "Picture"} of ${i.path} at ${v?.label ?? i.viewport}`)));
    const severity = severityOf(i, o);
    return {
        id: i.finding?.id ?? `layout:${i.testKey}:${i.viewport}`,
        title: i.kind === "changed" ? `${i.path} looks different on ${v?.label ?? i.viewport}` : `${i.path} fails on ${v?.label ?? i.viewport} but passes on desktop`,
        severity,
        severityBasis: severity ? "the stored finding's severity" : null,
        impact: cited("observation", `Visitors on ${sizeLabel(v)} see ${i.path} ${i.kind === "changed" ? "differently from the approved design" : "fail where desktop visitors do not"}.`, refs)[0] ?? null,
        confidence: null,
        confidenceBasis: i.kind === "changed" ? `${i.finding?.label ?? "Verified"}: a picture compared with the approved one` : "A real run at this size failed; repeats at other sizes are not replayed for verification",
        verified: i.kind === "changed" && i.finding !== null,
        stateLabel: i.finding?.label ?? null,
        affected: [i.path],
        claims: i.reason ? cited("observation", firstLine(i.reason, 400), refs) : [],
        recommendation: claim("recommendation", i.kind === "changed" ? `Compare the pictures: approve the new one if the change is intended, else fix the layout of ${i.path} at ${v?.width ?? "this"} px wide.` : `Open ${i.path} at ${v?.width ?? "this"}×${v?.height ?? ""} and fix what hides or moves the element the test uses at this width.`, refs),
        reproduction: null,
        steps: [`Open ${i.path} in a browser window of ${v ? `${v.width}×${v.height}` : "that size"}.`, `Compare with the picture${i.shots.length > 1 ? "s" : ""} kept for this run.`],
        evidence: refs,
        ...(i.finding ? { findingId: i.finding.id } : {}),
    };
}

/** Page by page: the sizes it really ran at, and the ones it did not with the reason. The report never claims more than this. */
function coverage(o: ResponsiveOutcome, ev: EvidenceIndex): ReportSection | null {
    if (!o.pages.length) return null;
    const label = (id: string) => {
        const v = o.viewports.find((x) => x.id === id);
        return v ? `${v.label} ${dims(v)}` : id;
    };
    const total = o.pages.length * o.viewports.length;
    const ran = o.pages.reduce((n, p) => n + Object.values(p.cells).filter((c) => RAN.has(c.status)).length, 0);
    const refs = ids(o.pages.flatMap((p) => Object.entries(p.cells).filter(([, c]) => RAN.has(c.status)).map(([v, c]) => shotRef(ev, c.shot, `${p.path} at ${label(v)}`))));
    return {
        id: "responsive-coverage",
        kind: "coverage",
        title: "Pages and sizes really tested",
        claims: cited("fact", `${ran} of ${total} page and size combinations ran (${counted(o.pages.length, "page")} × ${counted(o.viewports.length, "size")}); the rest are listed with the reason they did not.`, refs.length ? refs : ids(o.findings.flatMap((f) => f.shots.map((s) => shotRef(ev, s.artifactId, `${f.path} at ${dims(f.viewport)}`))))),
        table: {
            columns: [
                { key: "page", label: "Page" },
                { key: "tested", label: "Tested at" },
                { key: "notTested", label: "Not tested" },
            ],
            rows: o.pages.map((p) => {
                const cells = Object.entries(p.cells);
                const tested = cells.filter(([, c]) => RAN.has(c.status)).map(([v]) => label(v));
                const not = [...cells.filter(([, c]) => !RAN.has(c.status)).map(([v, c]) => `${label(v)}: ${firstLine(c.reason, 120) || (c.status === "not-run" ? "the run stopped first" : "no reason recorded")}`), ...o.viewports.filter((v) => !p.cells[v.id]).map((v) => `${label(v.id)}: not tried`)];
                return {
                    cells: { page: p.signedIn ? `${p.path} (signed in)` : p.path, tested: tested.join(", ") || "Nothing", notTested: not.join("; ") || "—" },
                    evidence: ids(cells.filter(([, c]) => RAN.has(c.status)).map(([v, c]) => shotRef(ev, c.shot, `${p.path} at ${label(v)}`))),
                    tone: !tested.length ? ("warn" as const) : not.length ? ("mute" as const) : ("ok" as const),
                };
            }),
        },
    };
}

/** "Screenshot of /cart at Small mobile 320×568, after step 2 of 3, run of <job>". */
function findingRefs(f: ResponsiveFindingRow, o: ResponsiveOutcome, ev: EvidenceIndex): string[] {
    const at = (id: string) => o.viewports.find((v) => v.id === id);
    return ids(
        f.shots.map((s) => {
            const v = at(s.viewport);
            const size = v ? `${v.label} ${dims(v)}` : s.viewport === f.viewport.id ? dims(f.viewport) : s.viewport;
            const step = s.step ? `after step ${s.step} of ${f.steps.length}` : f.steps.length ? "after the last step" : "as the page settled";
            return shotRef(ev, s.artifactId, `Screenshot of ${f.path} at ${size}, ${step}`);
        }),
    );
}

function layoutFindings(o: ResponsiveOutcome, ev: EvidenceIndex): ReportSection | null {
    if (!o.findings.length) return null;
    const at = (id: string, d: { width: number; height: number }) => `${o.viewports.find((v) => v.id === id)?.label ?? id} ${dims(d)}`;
    const all = o.findings.flatMap((f) => findingRefs(f, o, ev));
    return {
        id: "responsive-layout-findings",
        kind: "findings",
        title: "Layout problems the checks found",
        claims: cited("fact", `${counted(o.findings.length, "layout problem")} on ${counted(new Set(o.findings.map((f) => f.path)).size, "page")}, measured in a real browser at each size.`, all.length ? all : ids([...new Set(o.findings.map((f) => f.jobId))].map((j) => ev.run(j, "The run whose checks found it")))),
        findings: o.findings.map((f) => f.id),
        table: {
            columns: [
                { key: "title", label: "Problem" },
                { key: "page", label: "Page" },
                { key: "size", label: "Screen size" },
                { key: "severity", label: "Severity" },
                { key: "confidence", label: "Confidence" },
                { key: "pictures", label: "Pictures", align: "right" },
            ],
            rows: o.findings.map((f) => ({
                cells: { title: f.title, page: f.path, size: [at(f.viewport.id, f.viewport), ...f.alsoAt.map((v) => at(v.id, v))].join(", "), severity: f.severity, confidence: f.confidence, pictures: f.shots.length },
                evidence: findingRefs(f, o, ev),
                tone: "bad" as const,
            })),
        },
    };
}

function engineFinding(f: ResponsiveFindingRow, o: ResponsiveOutcome, ev: EvidenceIndex): ReportFinding {
    const v = o.viewports.find((x) => x.id === f.viewport.id);
    const shots = findingRefs(f, o, ev);
    // With no picture kept, the run's own record is what the observation rests on.
    const refs = shots.length ? shots : ids(ev.run(f.jobId, `The run whose layout checks found “${f.title}”`));
    const also = f.alsoAt.map((a) => exactSize(o.viewports.find((x) => x.id === a.id), a));
    return {
        id: f.id,
        title: f.title,
        severity: f.severity,
        severityBasis: `Set by the layout checks for this kind of problem (${KIND_WORDS[f.kind].toLowerCase()})`,
        impact: cited("observation", f.impact, refs)[0] ?? null,
        confidence: f.confidence,
        confidenceBasis: "Measured in a real browser at this exact size; repeats at other sizes are not replayed for verification",
        verified: false,
        stateLabel: null,
        affected: [f.path, exactSize(v, f.viewport), ...also, ...(f.selector ? [f.selector] : [])],
        claims: [
            ...cited("observation", `Observed: ${f.observed.replace(/\.*$/, "")}.`, refs),
            ...cited("fact", `Expected: ${f.expected.replace(/\.*$/, "")}.`, refs),
            ...cited("observation", `Actual: ${f.actual.replace(/\.*$/, "")}.`, refs),
            ...(f.missingShots ? cited("fact", `${counted(f.missingShots, "screenshot")} the run named for this problem ${f.missingShots === 1 ? "was" : "were"} not kept.`, ids(ev.run(f.jobId, "The run that found it"))) : []),
        ],
        recommendation: claim("recommendation", f.remediation, shots),
        reproduction: null,
        steps: f.steps.length ? f.steps : [`Open ${f.path} in a browser window of ${dims(f.viewport)}.`],
        evidence: refs,
    };
}

/** A layout finding a person marked "not a bug" is left out of the report, as it is left out of the headline. */
const open = (o: ResponsiveOutcome): ResponsiveOutcome => ({ ...o, findings: o.findings.filter((f) => !f.dismissed) });

export const responsiveSections: AgentSectionBuilder<ResponsiveOutcome> = {
    objective: (o) => `Open each page at ${o.viewports.length ? listed(o.viewports.map((v) => `${v.label.toLowerCase()} (${dims(v)})`), 10) : "several screen sizes"}, check its layout at each size, compare pictures with the approved ones, and find layout that breaks at one size only.`,
    sections: (all, ev) => {
        const o = open(all);
        return [sizes(o, ev), coverage(o, ev), layoutFindings(o, ev), defects(o, ev)].filter((s): s is ReportSection => s !== null);
    },
    findings: (all, ev) => {
        const o = open(all);
        return [...o.findings.map((f) => engineFinding(f, o, ev)), ...o.issues.map((i) => findingOf(i, o, ev))];
    },
    limitations: (o, ev) => {
        const out: Claim[] = [];
        // A run that did not start tested nothing: an environment or settings problem with its remedy, never an app result.
        for (const n of o.notStarted)
            out.push(
                ...cited(
                    "fact",
                    `A run did not start, so nothing was tested in it and no AI was used. ${n.blockedBy === "user" ? "A setting or input is missing" : "The computer that runs the agent is not ready"}: ${n.reason.replace(/\.*$/, "")}.${n.remediation ? ` To fix it: ${n.remediation.replace(/\.*$/, "")}.` : ""} This is not a problem in the application.`,
                    ids(ev.run(n.jobId, "The run that did not start")),
                ),
            );
        // The engine's own coverage notes (signed-in pages not measured, breakpoints probed on some pages only), as it wrote them.
        for (const n of o.coverageNotes ?? []) out.push(...cited("fact", n.text, ids(ev.run(n.jobId, "The run whose checks wrote this"))));
        // Honest coverage: one page or one size is never full responsive coverage.
        const ran = testedSizes(o);
        const pages = testedPages(o);
        if (pages.length && (pages.length === 1 || ran.length === 1))
            out.push(
                ...cited(
                    "fact",
                    `Only ${pages.length === 1 ? `one page (${pages[0]!.path})` : counted(pages.length, "page")} at ${ran.length === 1 ? `one size (${sizeLabel(ran[0])})` : counted(ran.length, "screen size")} ran, so this is not full responsive coverage of the application.`,
                    [...new Set([...ids(pages.flatMap((p) => Object.entries(p.cells).filter(([, c]) => RAN.has(c.status)).map(([v, c]) => shotRef(ev, c.shot, `${p.path} at ${v}`)))), ...o.findings.flatMap((f) => findingRefs(f, o, ev))])],
                ),
            );
        const pending = o.pages.filter((p) => p.cells.desktop?.status === "changed" && !p.cells.desktop.finding?.verified);
        if (pending.length)
            out.push(...cited("fact", `${counted(pending.length, "page")} look${pending.length === 1 ? "s" : ""} different on desktop but the change is not verified yet, so ${pending.length === 1 ? "it is" : "they are"} not counted as layout issues: ${listed(pending.map((p) => p.path))}.`, ids(pending.map((p) => shotRef(ev, p.cells.desktop!.shot, `${p.path} on desktop`)))));
        // Sizes never checked: nothing ran there, so the report says so as a limitation, with how much of the grid that is (P3).
        const untried = o.viewports.filter((v) => !testedSizes(o).includes(v) && cellsAt(o, v.id).length);
        if (untried.length) {
            const cells = untried.reduce((n, v) => n + cellsAt(o, v.id).length, 0);
            const total = o.pages.reduce((n, p) => n + Object.keys(p.cells).length, 0);
            const why = untried.some((v) => cellsAt(o, v.id).some(({ c }) => c.status === "could-not-run"));
            out.push(
                ...cited(
                    "fact",
                    `${listed(untried.map((v) => sizeLabel(v)), 10)} ${untried.length === 1 ? "was" : "were"} never checked: nothing ran at ${untried.length === 1 ? "that size" : "those sizes"} (${cells} of ${total} page and size combinations), so the result says nothing about ${untried.length === 1 ? "it" : "them"}.${why ? " Why is said below." : ""}`,
                    orRuns(ids(o.notStarted.map((n) => ev.run(n.jobId, "The run that did not start")), untried.flatMap((v) => cellsAt(o, v.id).map(({ path, c }) => shotRef(ev, c.shot, `${path} at ${v.label}`) ?? (c.jobId ? ev.run(c.jobId, "The run that could not test it") : undefined)))), ev),
                ),
            );
        }
        // Could not run and failed: one line per size, result and reason (an engine that is missing stops every page at that size the
        // same way). A failed check (the page would not settle, the sign-in failed) is not judged either, but it is no environment fault.
        const groups = new Map<string, { at: string; failed: boolean; reason: string; paths: string[]; refs: string[] }>();
        for (const p of o.pages)
            for (const [vid, c] of Object.entries(p.cells)) {
                const failed = c.status === "failed" && !o.issues.some((i) => i.path === p.path && i.viewport === vid);
                if (c.status !== "could-not-run" && !failed) continue;
                const v = o.viewports.find((x) => x.id === vid);
                const reason = firstLine(c.reason, 300) || "no reason recorded";
                const k = `${vid}|${failed}|${reason}`;
                const g = groups.get(k) ?? { at: v ? `${v.label} (${dims(v)})` : vid, failed, reason, paths: [], refs: [] };
                g.paths.push(p.path);
                // A layout-check cell keeps no picture: its run's record is the evidence that it could not run.
                g.refs.push(...ids(shotRef(ev, c.shot, `${p.path} at ${vid}`), c.jobId ? ev.run(c.jobId, "The run that could not test it") : undefined));
                groups.set(k, g);
            }
        for (const g of groups.values()) {
            const one = g.paths.length === 1;
            out.push(
                ...cited(
                    "fact",
                    g.failed
                        ? `${listed(g.paths)} at ${g.at} failed, so ${one ? "its" : "their"} layout there is not judged: ${g.reason}.`
                        : `${listed(g.paths)} at ${g.at} could not run, so ${one ? "it is" : "they are"} not tested: ${g.reason}. This is a problem of the test environment, not of the application.`,
                    orRuns([...new Set(g.refs)], ev),
                ),
            );
        }
        const pictured = o.pages.reduce((n, p) => n + Object.values(p.cells).filter((c) => c.status === "pictured").length, 0);
        if (pictured) out.push(claim("recommendation", `Look through the ${counted(pictured, "picture")} kept at the smaller sizes: they are not compared with anything, so only a person can spot a layout defect in them.`, [], "rules"));
        return out;
    },
    metrics: (o) => {
        const cells = o.pages.flatMap((p) => Object.values(p.cells));
        return {
            pages: o.pages.length,
            viewports: o.viewports.length,
            layoutIssues: o.issues.length,
            compared: cells.filter(judged).length,
            picturedOnly: cells.filter((c) => c.status === "pictured").length,
            couldNotRun: cells.filter((c) => c.status === "could-not-run").length,
            screenshots: cells.filter((c) => c.shot).length,
            layoutProblems: open(o).findings.length,
            testedSizes: testedSizes(o).length,
            testedPages: testedPages(o).length,
            notStarted: o.notStarted.length,
        };
    },
    verdict: (o) => {
        if (!o.runs) return "not-run";
        if (o.issues.length || open(o).findings.length) return "problems-found";
        // A run that did not start, or nothing that ran: never a clean result.
        if (o.notStarted.length && !testedPages(o).length) return "not-run";
        if (o.notStarted.length) return "incomplete";
        const cells = o.pages.flatMap((p) => Object.values(p.cells));
        // A failed check that is no layout issue (a desktop check that failed) judged nothing: never a clean result.
        return !cells.length || cells.some((c) => !judged(c) || c.status === "failed") ? "incomplete" : "no-problems-found";
    },
};
