/**
 * Responsive UI report sections: each screen size's result (pages compared with an approved picture, pages only pictured, pages that
 * fail), the layout defects by page and size with their pictures, and what is not judged. Only desktop has an approved picture; a size
 * whose pages are only "pictured" is not judged, and the report says so rather than "no layout issues".
 */
import type { GridCell, LayoutIssue, ResponsiveOutcome, Viewport } from "../../agent-outcomes/responsive-ui.js";
import { claim, type Claim, type ReportFinding, type ReportSection } from "../agent-report.js";
import type { EvidenceIndex } from "../evidence.js";
import type { AgentSectionBuilder } from "./index.js";
import { cited, counted, firstLine, ids, listed } from "./util.js";

const sizeLabel = (v: Viewport | undefined) => (v ? `${v.label} (${v.width}×${v.height})` : "an unknown size");
const shotRef = (ev: EvidenceIndex, id: string | null, label: string) => (id ? ev.artifact(id, label) : undefined);
const cellsAt = (o: ResponsiveOutcome, v: string) => o.pages.flatMap((p) => (p.cells[v] ? [{ path: p.path, c: p.cells[v]! }] : []));
const judged = (c: GridCell) => c.status === "same" || c.status === "changed" || c.status === "passed" || c.status === "failed";

function sizes(o: ResponsiveOutcome, ev: EvidenceIndex): ReportSection {
    const unjudged = o.viewports.filter((v) => {
        const cs = cellsAt(o, v.id);
        return cs.length > 0 && !cs.some(({ c }) => judged(c));
    });
    const claims: Claim[] = [
        ...cited("fact", `${counted(o.pages.length, "page")} tried on ${counted(o.viewports.length, "screen size")}: ${listed(o.viewports.map((v) => sizeLabel(v)))}.`, ids(o.pages.flatMap((p) => Object.entries(p.cells).slice(0, 1).map(([v, c]) => shotRef(ev, c.shot, `${p.path} at ${v}`))))),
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
                { key: "notRun", label: "Could not run or not checked", align: "right" },
            ],
            rows: o.viewports.map((v) => ({
                cells: {
                    size: sizeLabel(v),
                    same: n(v.id, (c) => c.status === "same" || c.status === "passed"),
                    changed: n(v.id, (c) => c.status === "changed"),
                    pictured: n(v.id, (c) => c.status === "pictured"),
                    failed: n(v.id, (c) => c.status === "failed"),
                    notRun: n(v.id, (c) => c.status === "could-not-run" || c.status === "not-checked" || c.status === "not-run"),
                },
                tone: n(v.id, (c) => c.status === "failed" || c.status === "changed") ? ("bad" as const) : unjudged.includes(v) ? ("warn" as const) : undefined,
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

export const responsiveSections: AgentSectionBuilder<ResponsiveOutcome> = {
    objective: (o) => `Picture each page at ${o.viewports.length ? listed(o.viewports.map((v) => `${v.label.toLowerCase()} (${v.width} px)`)) : "several screen sizes"}, compare each picture with the approved one, and find layout that breaks at one size only.`,
    sections: (o, ev) => [sizes(o, ev), defects(o, ev)].filter((s): s is ReportSection => s !== null),
    findings: (o, ev) => o.issues.map((i) => findingOf(i, o, ev)),
    limitations: (o, ev) => {
        const out: Claim[] = [];
        const pending = o.pages.filter((p) => p.cells.desktop?.status === "changed" && !p.cells.desktop.finding?.verified);
        if (pending.length)
            out.push(...cited("fact", `${counted(pending.length, "page")} look${pending.length === 1 ? "s" : ""} different on desktop but the change is not verified yet, so ${pending.length === 1 ? "it is" : "they are"} not counted as layout issues: ${listed(pending.map((p) => p.path))}.`, ids(pending.map((p) => shotRef(ev, p.cells.desktop!.shot, `${p.path} on desktop`)))));
        for (const p of o.pages)
            for (const [vid, c] of Object.entries(p.cells))
                if (c.status === "could-not-run") out.push(...cited("fact", `${p.path} at ${o.viewports.find((v) => v.id === vid)?.label ?? vid} could not run: ${firstLine(c.reason, 160) || "no reason recorded"}.`, ids(shotRef(ev, c.shot, `${p.path} at ${vid}`))));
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
        };
    },
    verdict: (o) => {
        if (!o.runs) return "not-run";
        if (o.issues.length) return "problems-found";
        const cells = o.pages.flatMap((p) => Object.values(p.cells));
        return !cells.length || cells.some((c) => !judged(c)) ? "incomplete" : "no-problems-found";
    },
};
