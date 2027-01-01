/**
 * Security report sections: the checks by area (access control, browser headers and cookies, exposed files), the surfaces each problem
 * affects (the pages and calls it requested) and the risk in order of severity; the safe fix each check states is its finding's next
 * step. Findings: the verified access problems with their reproduction, then each rule-based check that found a problem (rule-based
 * facts: they need no replay), then access problems not verified yet. A problem a person marked "not a bug" is listed in limitations, never as a finding.
 */
import { isStateful, type SecurityArea, type SecurityCheckItem, type SecurityFindingItem, type SecurityOutcome, type Severity } from "../../agent-outcomes/security.js";
import { claim, type Claim, type ReportFinding, type ReportSection } from "../agent-report.js";
import { SEVERITIES } from "../../../engine/validation/severity.js";
import type { EvidenceIndex } from "../evidence.js";
import type { AgentSectionBuilder } from "./index.js";
import { addressIn, cited, clip, counted, firstLine, ids, listed } from "./util.js";

const AREA: Record<SecurityArea, string> = {
    access: "Access control",
    headers: "Browser headers, cookies, CORS and HTTPS",
    exposure: "Exposed files and server details",
    behaviour: "Application behaviour (secrets in answers, stored markup, sign-in limits)",
};
const AREA_WORDS: Record<SecurityArea, string> = { access: "access control", headers: "browser headers, cookies, CORS and HTTPS", exposure: "exposed files and server details", behaviour: "application behaviour" };
/** What a check touched: its requests, else the address its title names. */
const surfaces = (c: Pick<SecurityCheckItem, "requested" | "title"> | undefined) => (c?.requested.length ? c.requested : [addressIn(c?.title ?? "")].filter((x): x is string => Boolean(x)));
/** Problems that depend on the data and accounts: verified by replay, never counted from the message alone. */
const stateful = (c: Pick<SecurityCheckItem, "area">) => isStateful(c.area);
const RULE_FACT = "Rule-based fact";
const rank = (s: Severity | null) => (s ? SEVERITIES.indexOf(s) : SEVERITIES.length);

// Named by what the check looks at: its test key ("API-013") is an internal id, and reads as an API test on a security check.
const checkRef = (ev: EvidenceIndex, c: SecurityCheckItem) => (c.jobId ? ev.test({ testId: c.testId, jobId: c.jobId, label: `Security check: ${clip(c.title, 120)}` }) : undefined);
const requestRefs = (ev: EvidenceIndex, c: SecurityCheckItem) => (c.jobId ? c.requested.slice(0, 10).map((line, n) => ev.request({ testId: c.testId, jobId: c.jobId!, n, line })) : []);
const problemRef = (ev: EvidenceIndex, c: SecurityCheckItem, n: number, text: string) => (c.jobId ? ev.check({ testId: c.testId, jobId: c.jobId, key: `${c.testId}|${n}`, label: `What “${clip(c.title, 100)}” found`, text: clip(text, 300) }) : undefined);
const findingRef = (ev: EvidenceIndex, f: { id: string; firstJobId?: string | null; lastJobId?: string | null }, testId: string, title: string) =>
    ev.finding({ id: f.id, testId, firstJobId: f.firstJobId ?? null, lastJobId: f.lastJobId ?? null }, `Finding: ${clip(title, 120)}`);

/** "X is missing, so Y. Add Z." → what is wrong and why, and the fix the check states. */
export function splitProblem(text: string): { what: string; fix: string | null } {
    const parts = text.split(/(?<=\.)\s+(?=[A-Z])/);
    return parts.length > 1 ? { what: parts[0]!, fix: parts.slice(1).join(" ") } : { what: text, fix: null };
}
const counting = (c: SecurityCheckItem) => c.result === "problem" && !c.dismissed;

function areas(o: SecurityOutcome, ev: EvidenceIndex): ReportSection {
    const present = (Object.keys(AREA) as SecurityArea[]).filter((a) => o.checks.some((c) => c.area === a));
    const problems = o.checks.filter(counting);
    // Every check is in one of the counts, so they add up to the total (a dismissed problem and a check that did not run included).
    const dismissed = o.checks.filter((c) => c.result === "problem" && c.dismissed).length;
    const notRun = o.checks.filter((c) => c.result === "not-run").length;
    const claims = cited(
        "fact",
        `${counted(o.checks.length, "check")} over ${listed(present.map((a) => AREA_WORDS[a]))}: ${o.checks.filter((c) => c.result === "passed").length} passed, ${problems.length} found a problem, ${o.checks.filter((c) => c.result === "could-not-check").length} could not check${dismissed ? `, ${dismissed} dismissed by a person` : ""}${notRun ? `, ${notRun} not run` : ""}${o.findings.length ? `; ${counted(o.findings.length, "verified finding")}` : ""}.`,
        ids(o.checks.map((c) => checkRef(ev, c))),
    );
    return {
        id: "security-areas",
        kind: "coverage",
        title: "What was checked",
        claims,
        table: {
            columns: [{ key: "area", label: "Area" }, { key: "checks", label: "Checks", align: "right" }, { key: "passed", label: "Passed", align: "right" }, { key: "problems", label: "Problems", align: "right" }, { key: "notChecked", label: "Could not check", align: "right" }],
            rows: present.map((a) => {
                const cs = o.checks.filter((c) => c.area === a);
                return {
                    cells: { area: AREA[a], checks: cs.length, passed: cs.filter((c) => c.result === "passed").length, problems: cs.filter(counting).length, notChecked: cs.filter((c) => c.result === "could-not-check").length },
                    tone: cs.some(counting) ? ("bad" as const) : undefined,
                };
            }),
        },
    };
}

function risks(o: SecurityOutcome, ev: EvidenceIndex): ReportSection | null {
    const rows = o.checks.filter(counting).flatMap((c) =>
        stateful(c)
            ? [{ c, severity: c.severity, what: firstLine(c.reason, 300) || c.title, n: 0 }]
            : c.problems.map((x, n) => ({ c, severity: x.severity, what: splitProblem(x.text).what, n })),
    );
    if (!rows.length) return null;
    rows.sort((a, b) => rank(a.severity) - rank(b.severity));
    const touched = [...new Set(rows.flatMap((r) => surfaces(r.c)))];
    return {
        id: "security-risks",
        kind: "findings",
        title: "Problems by risk and affected surface",
        claims: cited("fact", `The problems were seen on ${counted(touched.length, "page or call", "pages and calls")}: ${listed(touched, 6)}.`, ids(rows.flatMap((r) => requestRefs(ev, r.c)))),
        table: {
            // The safe fix is each finding's next step under What to do next: said there once, not again in this table.
            columns: [{ key: "severity", label: "Severity" }, { key: "what", label: "Problem" }, { key: "where", label: "Affected" }, { key: "state", label: "Verified" }],
            rows: rows.map((r) => ({
                cells: { severity: r.severity, what: r.what, where: surfaces(r.c).slice(0, 3).join(", "), state: stateful(r.c) ? (r.c.finding?.label ?? "Not verified yet") : RULE_FACT },
                evidence: ids(problemRef(ev, r.c, r.n, r.what), checkRef(ev, r.c)),
                tone: r.severity === "critical" || r.severity === "high" ? ("bad" as const) : ("warn" as const),
            })),
        },
    };
}

function verifiedFinding(f: SecurityFindingItem, o: SecurityOutcome, ev: EvidenceIndex): ReportFinding {
    const c = o.checks.find((x) => x.testId === f.testId);
    const refs = ids(findingRef(ev, f, f.testId, f.title), c && checkRef(ev, c), c ? requestRefs(ev, c) : []);
    const sev = (SEVERITIES as readonly string[]).includes(f.severity ?? "") ? (f.severity as Severity) : null;
    return {
        id: f.id,
        title: f.title,
        severity: sev,
        severityBasis: sev ? "Saved with the finding" : null,
        impact: cited("observation", f.area === "access" ? `An account or visitor that should be refused got through: ${clip(f.observed, 300)}` : clip(f.observed, 400), refs)[0] ?? null,
        confidence: null,
        confidenceBasis: `${f.label}: ${f.reproduced.same} of ${f.reproduced.of} verification replays failed the same way`,
        verified: true,
        stateLabel: f.label,
        affected: surfaces(c ?? { requested: [], title: f.title }),
        claims: [...cited("fact", `Expected: ${f.expected}`, refs), ...cited("observation", `Observed: ${f.observed}`, refs)],
        recommendation: claim(
            "recommendation",
            f.area === "access" ? `Enforce the access rule on the server for ${listed(surfaces(c ?? { requested: [], title: f.title }).length ? surfaces(c ?? { requested: [], title: f.title }) : ["this page"], 3)} so that: ${clip(f.expected, 200)}. Check it with the same account again after the fix.` : `Change the application so that: ${clip(f.expected, 200)}. Then run the agent again to confirm.`,
            refs,
        ),
        reproduction: f.reproduced,
        steps: f.steps,
        evidence: refs,
        testId: f.testId,
        findingId: f.id,
        fields: { expected: [f.expected], actual: [f.observed] },
    };
}

/** The check's message lists five problems at most and ends "- ...and N more" (engine/security/checks.ts secFail): said, never dropped. */
const cutClaim = (c: SecurityCheckItem, refs: string[]): Claim[] => {
    const more = Number(/^- \.\.\.and (\d+) more$/m.exec(c.reason ?? "")?.[1] ?? 0);
    return more ? cited("fact", `The check found ${counted(more, "more problem")} than it lists; once these are fixed, run it again to see ${more === 1 ? "it" : "them"}.`, refs) : [];
};

function checkFinding(c: SecurityCheckItem, ev: EvidenceIndex): ReportFinding {
    const parts = c.problems.map((x) => ({ ...x, ...splitProblem(x.text) }));
    const refs = ids(checkRef(ev, c), requestRefs(ev, c), parts.map((x, n) => problemRef(ev, c, n, x.what)));
    const fixes = [...new Set(parts.flatMap((x) => (x.fix ? [x.fix] : [])))];
    return {
        id: c.finding?.id ?? `check:${c.testId}`,
        title: c.title,
        severity: c.severity,
        severityBasis: !stateful(c) ? "The most serious level the check gave the problems it found" : c.finding ? "Saved with the finding; when none was saved, taken from what the check reported" : "Taken from what the check reported",
        impact: null,
        confidence: null,
        confidenceBasis: stateful(c) ? `${c.finding?.label ?? "Not verified yet"}: depends on the accounts' and data's state, so it counts once verified` : "A fixed rule applied to what the server answered: a fact, so it needs no replay",
        // The stored finding's verification (VERIFIED_STATES), as the outcome says; never raised here.
        verified: c.finding?.verified ?? false,
        ruleBased: !stateful(c),
        stateLabel: c.finding?.label ?? null,
        affected: surfaces(c),
        claims: stateful(c) ? cited("observation", firstLine(c.reason, 400) || c.title, refs) : [...parts.flatMap((x, n) => cited("fact", `[${x.severity}] ${x.what}`, ids(problemRef(ev, c, n, x.what), checkRef(ev, c)))), ...cutClaim(c, refs)],
        recommendation: fixes.length ? claim("recommendation", fixes.join(" "), refs, "rules", "the fix the check states") : null,
        reproduction: null,
        steps: c.requested.length || !c.steps ? c.requested.map((r) => `Request ${r} and read the answer's headers and status.`) : c.steps,
        evidence: refs,
        testId: c.testId,
        ...(c.finding ? { findingId: c.finding.id } : {}),
    };
}

export const securitySections: AgentSectionBuilder<SecurityOutcome> = {
    objective: (o) => {
        const has = (a: SecurityArea) => o.checks.some((c) => c.area === a);
        const parts = [has("headers") && "check the browser security headers, cookies, CORS and HTTPS", has("exposure") && "look for secret files, backups and server details that can be downloaded", has("access") && "confirm pages and API calls stay closed to lesser accounts and visitors", has("behaviour") && "check that answers carry no sign-in secrets and typed markup is not run when shown again"].filter(Boolean) as string[];
        const text = listed(parts);
        return text ? `${text[0]!.toUpperCase()}${text.slice(1)}.` : "Check the application's security headers, exposed files and access control.";
    },
    sections: (o, ev) => [areas(o, ev), risks(o, ev)].filter((s): s is ReportSection => s !== null),
    findings: (o, ev) => {
        const verified = o.findings.map((f) => verifiedFinding(f, o, ev));
        const shown = new Set(o.findings.map((f) => f.testId));
        const rule = o.checks.filter((c) => counting(c) && !stateful(c) && !shown.has(c.testId)).map((c) => checkFinding(c, ev));
        const unverified = o.checks.filter((c) => counting(c) && stateful(c) && !shown.has(c.testId)).map((c) => checkFinding(c, ev));
        return [...verified, ...rule.sort((a, b) => rank(a.severity) - rank(b.severity)), ...unverified];
    },
    limitations: (o, ev) => {
        const out: Claim[] = [];
        for (const c of o.checks.filter((x) => x.result === "could-not-check")) out.push(...cited("fact", `"${c.title}" could not be completed (${firstLine(c.reason, 160) || "no reason recorded"}), so it says nothing either way.`, ids(checkRef(ev, c))));
        for (const c of o.checks.filter((x) => x.result === "problem" && x.dismissed)) out.push(...cited("fact", `"${c.title}": ${c.dismissed}`, ids(checkRef(ev, c)), "person"));
        const notRun = o.checks.filter((c) => c.result === "not-run");
        if (notRun.length) out.push(...cited("fact", `${counted(notRun.length, "check")} did not run in these runs: ${listed(notRun.map((c) => c.title), 4)}.`, ids(notRun.map((c) => checkRef(ev, c)))));
        if (o.checks.length && !o.checks.some((c) => c.area === "access")) out.push(claim("recommendation", "No access-control check ran; add test accounts in Settings → Accounts so the agent can check that each one is refused what it should not see.", [], "rules"));
        if (o.counts.notVerified) out.push(...cited("fact", `${counted(o.counts.notVerified, "problem")} ${o.counts.notVerified === 1 ? "is" : "are"} not verified yet: replays decide whether ${o.counts.notVerified === 1 ? "it is" : "they are"} real.`, ids(o.checks.filter((c) => counting(c) && stateful(c) && !c.finding?.verified).map((c) => checkRef(ev, c)))));
        return out;
    },
    metrics: (o) => ({
        checks: o.checks.length,
        passed: o.checks.filter((c) => c.result === "passed").length,
        problemChecks: o.checks.filter(counting).length,
        couldNotCheck: o.checks.filter((c) => c.result === "could-not-check").length,
        verifiedFindings: o.findings.length,
        critical: o.counts.critical,
        high: o.counts.high,
        medium: o.counts.medium,
        low: o.counts.low,
        notVerified: o.counts.notVerified,
    }),
    verdict: (o) => (!o.runs ? "not-run" : o.checks.some(counting) || o.findings.length ? "problems-found" : !o.checks.length || o.checks.some((c) => c.result !== "passed") ? "incomplete" : "no-problems-found"),
};
