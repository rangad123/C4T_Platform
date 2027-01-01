/**
 * What every agent report carries even without that agent's section builder (reports/sections/<agent>.ts): each problem the outcome
 * already holds, as a ReportFinding with the outcome's own words and its own evidence, and the count of those problems, which the
 * composer's verdict guard reads (a report whose outcome holds a problem is never "no problems found").
 *
 * Read only: verified, severity and state come from the stored outcome as they are; an unverified problem stays unverified, a dismissed
 * one ("not a bug") is left out, and nothing is added that the outcome does not hold. Evidence refs point at the item's own run.
 */
import type { AccessibilityOutcome, A11yIssue } from "../agent-outcomes/accessibility.js";
import type { ApiOutcome } from "../agent-outcomes/api.js";
import { checkedLocales, type LocalizationOutcome } from "../agent-outcomes/localization.js";
import type { PerformanceOutcome } from "../agent-outcomes/performance.js";
import { testedPages, testedSizes, type ResponsiveOutcome } from "../agent-outcomes/responsive-ui.js";
import { isStateful, type SecurityOutcome } from "../agent-outcomes/security.js";
import type { UxOutcome } from "../agent-outcomes/ux.js";
import { issuesOf } from "../agent-outcomes/ux-issues.js";
import { stoppedTestId } from "./sections/responsive-ui.js";
import { uxFindingId } from "./sections/ux.js";
import type { AgentId } from "../testing-agents/agents.js";
import { SPEED_CHECK_SERVER_ERROR } from "../../engine/performance/latency.js";
import { SEVERITIES } from "../../engine/validation/severity.js";
import { claim, hash, type Claim, type EvidenceRef, type ReportFinding, type Severity } from "./agent-report.js";
import { listWords, plainWords, sentence } from "./writing.js";

export interface FallbackFindings {
    findings: ReportFinding[];
    refs: EvidenceRef[];
}

/** An outcome list, or none when the outcome is not this agent's shape (a builder in a test, an older shape). */
const arr = <T>(x: readonly T[] | undefined | null): readonly T[] => (Array.isArray(x) ? x : []);
const sev = (s: string | null | undefined): Severity | null => (s && (SEVERITIES as readonly string[]).includes(s) ? (s as Severity) : null);
const AXE_SEVERITY: Record<A11yIssue["severity"], Severity> = { critical: "critical", serious: "high", moderate: "medium", minor: "low" };
const worst = (all: Array<Severity | null>): Severity | null => all.filter((s): s is Severity => s !== null).sort((a, b) => SEVERITIES.indexOf(a) - SEVERITIES.indexOf(b))[0] ?? null;

function base(f: Partial<ReportFinding> & Pick<ReportFinding, "id" | "title">): ReportFinding {
    return { severity: null, severityBasis: null, impact: null, confidence: null, confidenceBasis: null, verified: false, stateLabel: null, affected: [], claims: [], recommendation: null, reproduction: null, steps: [], evidence: [], ...f };
}

/** Collects refs, one per id, only for runs in scope (an item of another run gets none: never cited). */
function refBook(agentId: AgentId, runs: ReadonlySet<string>) {
    const refs = new Map<string, EvidenceRef>();
    const add = (r: Omit<EvidenceRef, "agentId">): string[] => {
        if (r.jobId === null || !runs.has(r.jobId)) return [];
        if (!refs.has(r.id)) refs.set(r.id, { ...r, agentId });
        return [r.id];
    };
    return { refs, add };
}

/** The problems an agent's outcome holds, as report findings (empty for an agent with none, such as test case generation). */
export function fallbackFindings(agentId: AgentId, outcome: unknown, runIds: readonly string[], runNumber: (jobId: string) => number | undefined): FallbackFindings {
    const book = refBook(agentId, new Set(runIds));
    // An item that does not name its run is the run's when the report covers one run; otherwise it gets no evidence (never a guess).
    const only = runIds.length === 1 ? runIds[0]! : null;
    const run = (jobId: string | null) => (jobId && runNumber(jobId) ? `, run ${runNumber(jobId)}` : "");
    const o = outcome as Record<string, unknown>;
    const findings: ReportFinding[] = [];
    switch (agentId) {
        case "api": {
            const a = o as unknown as ApiOutcome;
            const rowByTest = new Map(arr(a.tests).map((t) => [t.testId, t]));
            for (const f of arr(a.findings)) {
                const row = rowByTest.get(f.testId);
                const jobId = row?.jobId ?? only;
                const ev = book.add({ id: `finding:${f.id}`, kind: "finding", jobId, label: `Verified finding on ${f.endpoint ?? f.title}${run(jobId)}`, findingId: f.id, testId: f.testId, excerpt: plainWords(f.observed, 300) });
                findings.push(
                    base({
                        id: f.id,
                        findingId: f.id,
                        testId: f.testId,
                        title: f.title,
                        severity: sev(f.severity),
                        verified: true,
                        stateLabel: f.stateLabel,
                        affected: f.endpoint ? [f.endpoint] : [],
                        reproduction: f.reproduced,
                        claims: [claim("fact", sentence(`Expected: ${plainWords(f.expected, 300)}`), ev), claim("observation", sentence(`Observed: ${plainWords(f.observed, 400)}`), ev)],
                        evidence: ev,
                    }),
                );
            }
            const withFinding = new Set(arr(a.findings).map((f) => f.testId));
            // The failures of one cause are one problem: its verified finding, else the first of its tests.
            const same = new Set(arr(a.problems).flatMap((p) => (p.findingIds.length ? p.testIds : p.testIds.slice(1))));
            for (const t of arr(a.tests)) {
                // A test to review is listed apart by the section builder, never as a problem.
                if (t.result !== "fail" || t.couldNotValidate || t.toReview || t.dismissed || withFinding.has(t.testId) || same.has(t.testId)) continue;
                const where = `${t.method} ${t.path}`.trim();
                const ev = book.add({ id: `test:${t.testId}:${t.jobId}`, kind: "response", jobId: t.jobId, testId: t.testId, label: `${where} answered ${arr(t.answered).join(", ") || "nothing recorded"}${run(t.jobId)}`, excerpt: t.evidence ? plainWords(t.evidence.response.reason, 300) : undefined });
                const claims: Claim[] = [];
                if (t.expectedStatus) claims.push(claim("fact", `${where} was expected to answer ${t.expectedStatus}; it answered ${arr(t.answered).length ? listWords(arr(t.answered).map(String)) : "with no status recorded"}.`, ev));
                if (t.contractNote) claims.push(claim("observation", sentence(`The answer differs from the API document: ${plainWords(t.contractNote, 300)}`), ev));
                if (t.evidence?.response.reason) claims.push(claim("observation", sentence(`Why the test failed: ${plainWords(t.evidence.response.reason, 300)}`), ev));
                findings.push(base({ id: `check:${t.testId}`, testId: t.testId, title: `${where}: ${t.title}`, affected: where ? [where] : [], claims, evidence: ev, stateLabel: "Failed test, not verified" }));
            }
            break;
        }
        case "accessibility": {
            const a = o as unknown as AccessibilityOutcome;
            const byRule = new Map<string, { issue: A11yIssue; pages: string[]; elements: number; ev: string[] }>();
            for (const p of arr(a.pages)) {
                if (p.state !== "issues") continue;
                for (const i of arr(p.issues)) {
                    const ev = book.add({ id: `axe:${p.jobId}:${hash(`${p.path}|${i.rule}`)}`, kind: "axe-rule", jobId: p.jobId, label: `${i.rule} on ${p.path}${run(p.jobId)}`, excerpt: i.where });
                    const g = byRule.get(i.rule) ?? { issue: i, pages: [], elements: 0, ev: [] };
                    g.pages.push(p.path);
                    g.elements += i.elements;
                    g.ev.push(...ev);
                    byRule.set(i.rule, g);
                }
            }
            for (const [rule, g] of byRule) {
                findings.push(
                    base({
                        id: `rule:${rule}`, // the section builder's id (sections/accessibility.ts)
                        title: `${sentence(g.issue.help).replace(/\.$/, "")} (${rule})`,
                        severity: AXE_SEVERITY[g.issue.severity],
                        severityLabel: g.issue.severity,
                        ruleBased: true,
                        ...(arr(a.rules).find((r) => r.rule === rule)?.belowLevel ? { toConsider: true } : {}),
                        severityBasis: `The accessibility checker (axe) rates it “${g.issue.severity}”.`,
                        affected: g.pages,
                        claims: [claim("fact", `${g.elements} ${g.elements === 1 ? "element breaks" : "elements break"} the “${rule}” rule on ${listWords(g.pages)}; the first is ${g.issue.where}.`, g.ev)],
                        evidence: g.ev,
                    }),
                );
            }
            break;
        }
        case "security": {
            const s = o as unknown as SecurityOutcome;
            const seen = new Set<string>();
            for (const c of arr(s.checks)) {
                if (c.result !== "problem" || c.dismissed) continue;
                seen.add(c.testId);
                const ev = book.add({ id: `check:${c.testId}:${c.jobId}`, kind: "check", jobId: c.jobId, testId: c.testId, label: `${c.title}${run(c.jobId)}`, excerpt: arr(c.requested).join(", ") || undefined });
                const claims = arr(c.problems).length ? arr(c.problems).map((p) => claim("observation", sentence(plainWords(p.text, 300)), ev)) : c.reason ? [claim("observation", sentence(plainWords(c.reason, 400)), ev)] : [];
                findings.push(base({ id: c.finding?.id ?? `check:${c.testId}`, findingId: c.finding?.id, testId: c.testId, title: c.title, severity: sev(c.severity), verified: c.finding?.verified ?? false, ruleBased: !isStateful(c.area), stateLabel: c.finding?.label ?? null, affected: [...arr(c.requested)], claims, evidence: ev }));
            }
            for (const f of arr(s.findings)) {
                if (seen.has(f.testId)) continue;
                const check = arr(s.checks).find((c) => c.testId === f.testId);
                const ev = book.add({ id: `finding:${f.id}`, kind: "finding", jobId: check?.jobId ?? only, findingId: f.id, testId: f.testId, label: `Verified finding: ${f.title}${run(check?.jobId ?? only)}` });
                findings.push(base({ id: f.id, findingId: f.id, testId: f.testId, title: f.title, severity: sev(f.severity), verified: true, stateLabel: f.label, reproduction: f.reproduced, steps: [...arr(f.steps)], claims: [claim("fact", sentence(`Expected: ${plainWords(f.expected, 300)}`), ev), claim("observation", sentence(`Observed: ${plainWords(f.observed, 400)}`), ev)], evidence: ev }));
            }
            break;
        }
        case "responsive-ui": {
            const r = o as unknown as ResponsiveOutcome;
            const label = (id: string) => arr(r.viewports).find((v) => v.id === id)?.label ?? id;
            // A test that stops at several sizes is one finding, with the section builder's id (sections/responsive-ui.ts).
            const stopped = new Set<string>();
            arr(r.issues).forEach((i) => {
                if (i.kind === "fails" && !i.finding && stopped.size === stopped.add(i.testKey).size) return;
                const jobId = only;
                const ev = arr(i.shots).flatMap((shot) => book.add({ id: `art:${shot}`, kind: i.kind === "changed" ? "visual-diff" : "screenshot", jobId, artifactId: shot, label: `Screenshot of ${i.path} at ${label(i.viewport)}${run(jobId)}` }));
                const what = i.kind === "changed" ? `${i.path} at ${label(i.viewport)} looks different from its approved picture.` : `${i.path} at ${label(i.viewport)} failed its layout check.`;
                const claims = [claim("observation", what, ev), ...(i.reason ? [claim("observation", sentence(plainWords(i.reason, 300)), ev)] : [])];
                findings.push(base({ id: i.finding?.id ?? stoppedTestId(i), findingId: i.finding?.id, title: what.replace(/\.$/, ""), stateLabel: i.finding?.label ?? null, affected: [i.path, label(i.viewport)], claims, evidence: ev }));
            });
            break;
        }
        case "ux": {
            const u = o as unknown as UxOutcome;
            // One finding per problem across pages, with the section builder's id (sections/ux.ts), so the two never list it twice.
            for (const i of issuesOf(arr(u.pages).map((p) => ({ ...p, checks: arr(p.checks).filter((c) => arr(c.problems).length) })))) {
                const ev = i.pages.flatMap((p) => book.add({ id: `check:${p.jobId}:${hash(`${p.path}|${i.id}`)}`, kind: "check", jobId: p.jobId, label: `${i.title} on ${p.path}${run(p.jobId)}` }));
                findings.push(
                    base({
                        id: uxFindingId(i),
                        title: i.title,
                        severity: sev(i.severity),
                        affected: i.pages.map((p) => p.path),
                        claims: i.seen.map((text) => claim("observation", sentence(plainWords(text, 300)), ev)),
                        recommendation: claim("recommendation", i.fix, ev),
                        evidence: ev,
                    }),
                );
            }
            for (const p of arr(u.pages)) {
                const v = p.visual;
                if (v?.state === "please-look" && arr(v.notes).length) {
                    const ev = v.screenshot ? book.add({ id: `art:${v.screenshot}`, kind: "screenshot", jobId: v.jobId, artifactId: v.screenshot, label: `Screenshot of ${p.path} the AI screen review judged${run(v.jobId)}` }) : [];
                    findings.push(
                        base({
                            id: `ux-visual:${p.path}`,
                            title: `${p.path}: the AI screen review asks a person to look`,
                            toConsider: true,
                            severity: worst(arr(v.notes).map((x) => x.severity)),
                            confidence: "low",
                            confidenceBasis: "An AI model's reading of one screenshot; not checked by rules.",
                            affected: [p.path],
                            claims: arr(v.notes).map((x) => claim("hypothesis", sentence(plainWords(x.text, 300)), ev, "ai")),
                            evidence: ev,
                        }),
                    );
                }
            }
            break;
        }
        case "performance": {
            const pf = o as unknown as PerformanceOutcome;
            const items = [...arr(pf.pages).map((p) => ({ ...p, where: p.path, kind: "page" })), ...arr(pf.calls).map((c) => ({ ...c, where: c.endpoint, kind: "call" })), ...arr(pf.load).map((c) => ({ ...c, where: c.endpoint, kind: "load" }))];
            for (const i of items) {
                if (i.verdict !== "over") continue;
                const over = arr(i.metrics).filter((m) => m.budget !== undefined && m.value > m.budget);
                const ev = (over.length ? over : arr(i.metrics)).flatMap((m) => book.add({ id: `metric:${i.testId}:${i.jobId}:${m.metric}`, kind: "metric", jobId: i.jobId, testId: i.testId, label: `${m.metric} of ${i.where}: ${m.value} ${m.unit}${m.budget !== undefined ? ` (budget ${m.budget} ${m.unit})` : ""}${run(i.jobId)}` }));
                const fallbackEv = ev.length ? ev : book.add({ id: `test:${i.testId}:${i.jobId}`, kind: "test", jobId: i.jobId, testId: i.testId, label: `Timing check of ${i.where}${run(i.jobId)}` });
                const claims = over.length
                    ? over.map((m) => claim("fact", `${m.metric} of ${i.where} was ${m.value} ${m.unit}, over its budget of ${m.budget} ${m.unit}.`, fallbackEv))
                    : i.note
                      ? [claim("observation", sentence(plainWords(i.note, 300)), fallbackEv)]
                      : [];
                findings.push(base({ id: `perf:${i.kind}:${i.testId}`, testId: i.testId, title: SPEED_CHECK_SERVER_ERROR.test(i.note ?? "") ? `${i.where} answers with a server error` : `${i.where} is slower than its budget${i.kind === "load" ? " under load" : ""}`, affected: [i.where], claims, evidence: fallbackEv }));
            }
            break;
        }
        default:
            break;
    }
    return { findings, refs: [...book.refs.values()] };
}

/**
 * What the agent looked at in these runs, by name (pages, API calls, screen sizes), for the scope sentence. Empty when unknown.
 * `missing`: how many planned checks (pages, calls, checks, page × size cells) have no result; left out when the agent's outcome does not say.
 */
export function checkedItems(agentId: AgentId, outcome: unknown): { noun: string; plural: string; items: string[]; extra?: string; missing?: number } {
    const o = outcome as Record<string, unknown>;
    const uniq = (xs: Array<string | null | undefined>) => [...new Set(xs.filter((x): x is string => Boolean(x)))];
    switch (agentId) {
        case "api": {
            const tests = arr((o as unknown as ApiOutcome).tests);
            return { noun: "API call", plural: "API calls", items: uniq(tests.filter((t) => t.result !== "not-run").map((t) => `${t.method} ${t.path}`.trim())), missing: tests.filter((t) => t.result === "not-run").length };
        }
        case "accessibility": {
            const pages = arr((o as unknown as AccessibilityOutcome).pages);
            return { noun: "page", plural: "pages", items: uniq(pages.filter((p) => p.state !== "not-checked").map((p) => p.path)), missing: pages.filter((p) => p.state === "not-checked").length };
        }
        case "security": {
            const s = o as unknown as SecurityOutcome;
            // A check that could not check has no result: it is counted missing, never named as checked.
            return { noun: "check", plural: "checks", items: uniq(arr(s.checks).filter((c) => c.result === "passed" || c.result === "problem").map((c) => c.title)), missing: arr(s.checks).filter((c) => c.result === "not-run" || c.result === "could-not-check").length };
        }
        case "responsive-ui": {
            const r = o as unknown as ResponsiveOutcome;
            // Only what really ran (PF4): a size or page where nothing ran is not "checked".
            const sizes = testedSizes({ viewports: arr(r.viewports), pages: arr(r.pages) }).map((v) => v.label);
            // A page counts as checked when it ran at one size; the sizes nothing ran at are the section builder's own limitation.
            const pages = uniq(testedPages({ pages: arr(r.pages) }).map((p) => p.path));
            return { noun: "page", plural: "pages", items: pages, missing: uniq(arr(r.pages).map((p) => p.path)).length - pages.length, ...(sizes.length ? { extra: `at ${sizes.length === 1 ? "one screen size" : `${sizes.length} screen sizes`} (${listWords(sizes)})` } : {}) };
        }
        case "ux": {
            const pages = arr((o as unknown as UxOutcome).pages);
            return { noun: "page", plural: "pages", items: uniq(pages.filter((p) => p.state !== "not-checked").map((p) => p.path)), missing: pages.filter((p) => p.state === "not-checked").length };
        }
        case "performance": {
            const pf = o as unknown as PerformanceOutcome;
            // Only what was measured counts as checked: a page that was not measured is a planned check with no result.
            const measured = <T extends { verdict: string }>(xs: readonly T[]) => xs.filter((x) => x.verdict !== "not-measured");
            const all = [...arr(pf.pages), ...arr(pf.calls), ...arr(pf.load)];
            return { noun: "page or API call", plural: "pages and API calls", items: uniq([...measured(arr(pf.pages)).map((p) => p.path), ...measured(arr(pf.calls)).map((c) => c.endpoint), ...measured(arr(pf.load)).map((c) => `${c.endpoint} under load`)]), missing: all.length - measured(all).length };
        }
        case "localization": {
            // The grid's rows: a page counts as checked when it was checked in one language; the languages are those really checked.
            const l = o as unknown as LocalizationOutcome;
            const langs = checkedLocales({ locales: arr(l.locales), pages: arr(l.pages) });
            return { noun: "page", plural: "pages", items: uniq(arr(l.pages).filter((p) => Object.keys(p.cells ?? {}).length).map((p) => p.page)), missing: 0, ...(langs.length ? { extra: `in ${langs.length === 1 ? "one language" : `${langs.length} languages`} (${listWords(langs)})` } : {}) };
        }
        case "test-generation": {
            const pages = arr((o as { pages?: Array<{ path?: string; url?: string; title?: string }> }).pages);
            return { noun: "page", plural: "pages", items: uniq(pages.map((p) => p.path ?? p.url ?? p.title)) };
        }
        default:
            return { noun: "item", plural: "items", items: [] };
    }
}
