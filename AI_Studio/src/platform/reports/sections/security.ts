/**
 * Security report sections: the checks by area (access control, browser headers and cookies, exposed files), the surfaces each problem
 * affects (the pages and calls it was seen on) and the risk in order of severity; the safe fix each check states is its finding's next
 * step. Findings: the verified access problems with their reproduction, then each problem the rule-based checks found (rule-based
 * facts: they need no replay), as the page lists them, then access problems not verified yet. A problem a person marked "not a bug" is listed in limitations, never as a finding.
 */
import { AREA_TITLE, areaWords, checkOfFinding, isStateful, notListed, splitProblem, type SecurityArea, type SecurityCheckItem, type SecurityFindingItem, type SecurityOutcome, type Severity } from "../../agent-outcomes/security-words.js";
import { claim, type Claim, type ReportFinding, type ReportSection } from "../agent-report.js";
import { SEVERITIES, severityRank } from "../../../engine/validation/severity.js";
import type { EvidenceIndex } from "../evidence.js";
import type { AgentSectionBuilder } from "./index.js";
import { addressIn, cited, clip, counted, firstLine, ids, listed } from "./util.js";

/** What an access or behaviour check touched: its requests, else the address the check names, else the one in its title. */
const surfaces = (c: Pick<SecurityCheckItem, "requested" | "title"> & { where?: string[] }) =>
    c.requested.length ? c.requested : c.where?.length ? c.where : [addressIn(c.title)].filter((x): x is string => Boolean(x));
/** Problems that depend on the data and accounts: verified by replay, never counted from the message alone. */
const stateful = (c: Pick<SecurityCheckItem, "area">) => isStateful(c.area);
const RULE_FACT = "Rule-based fact";

// Named by what the check looks at: its test key ("API-013") is an internal id, and reads as an API test on a security check.
const checkRef = (ev: EvidenceIndex, c: SecurityCheckItem) => (c.jobId ? ev.test({ testId: c.testId, jobId: c.jobId, label: `Security check: ${clip(c.title, 120)}` }) : undefined);
const requestRefs = (ev: EvidenceIndex, c: SecurityCheckItem) => (c.jobId ? c.requested.slice(0, 10).map((line, n) => ev.request({ testId: c.testId, jobId: c.jobId!, n, line })) : []);
const problemRef = (ev: EvidenceIndex, c: SecurityCheckItem, n: number, text: string) => (c.jobId ? ev.check({ testId: c.testId, jobId: c.jobId, key: `${c.testId}|${n}`, label: `What “${clip(c.title, 100)}” found`, text: clip(text, 300) }) : undefined);
const findingRef = (ev: EvidenceIndex, f: { id: string; firstJobId?: string | null; lastJobId?: string | null }, testId: string, title: string) =>
    ev.finding({ id: f.id, testId, firstJobId: f.firstJobId ?? null, lastJobId: f.lastJobId ?? null }, `Finding: ${clip(title, 120)}`);

const counting = (c: SecurityCheckItem) => c.result === "problem" && !c.dismissed;
const severityOf = (f: SecurityFindingItem) => ((SEVERITIES as readonly string[]).includes(f.severity ?? "") ? (f.severity as Severity) : null);

function areas(o: SecurityOutcome, ev: EvidenceIndex): ReportSection {
    const present = (Object.keys(AREA_TITLE) as SecurityArea[]).filter((a) => o.checks.some((c) => c.area === a));
    const problems = o.checks.filter(counting);
    // Every check is in one of the counts, so they add up to the total (a dismissed problem and a check that did not run included).
    const dismissed = o.checks.filter((c) => c.result === "problem" && c.dismissed).length;
    const notRun = o.checks.filter((c) => c.result === "not-run").length;
    const claims = cited(
        "fact",
        `${counted(o.checks.length, "check")} over ${listed(present.map(areaWords))}: ${o.checks.filter((c) => c.result === "passed").length} passed, ${problems.length} found a problem, ${o.checks.filter((c) => c.result === "could-not-check").length} could not check${dismissed ? `, ${dismissed} dismissed by a person` : ""}${notRun ? `, ${notRun} not run` : ""}${o.findings.length ? `; ${counted(o.findings.length, "verified finding")}` : ""}.`,
        ids(o.checks.map((c) => checkRef(ev, c))),
    );
    return {
        id: "security-areas",
        kind: "coverage",
        title: "What was checked",
        claims,
        table: {
            columns: [{ key: "area", label: "Area" }, { key: "checks", label: "Checks", align: "right" }, { key: "passed", label: "Passed", align: "right" }, { key: "problems", label: "Problems", align: "right" }, { key: "notChecked", label: "Could not check", align: "right" }, ...(dismissed ? [{ key: "dismissed", label: "Dismissed", align: "right" as const }] : []), ...(notRun ? [{ key: "notRun", label: "Not run", align: "right" as const }] : [])],
            rows: present.map((a) => {
                const cs = o.checks.filter((c) => c.area === a);
                return {
                    cells: { area: AREA_TITLE[a], checks: cs.length, passed: cs.filter((c) => c.result === "passed").length, problems: cs.filter(counting).length, notChecked: cs.filter((c) => c.result === "could-not-check").length, ...(dismissed ? { dismissed: cs.filter((c) => c.result === "problem" && c.dismissed).length } : {}), ...(notRun ? { notRun: cs.filter((c) => c.result === "not-run").length } : {}) },
                    tone: cs.some(counting) ? ("bad" as const) : undefined,
                };
            }),
        },
    };
}

function risks(o: SecurityOutcome, ev: EvidenceIndex): ReportSection | null {
    const row = (c: SecurityCheckItem, n: number, severity: Severity | null, what: string, where: string[]) => ({ severity, what, where, state: stateful(c) ? (c.finding?.label ?? "Not verified yet") : RULE_FACT, evidence: ids(problemRef(ev, c, n, what), checkRef(ev, c)), seen: requestRefs(ev, c) });
    const rows = o.checks.filter(counting).flatMap((c) =>
        stateful(c) ? [row(c, 0, c.severity, firstLine(c.reason, 300) || c.title, surfaces(c))] : c.problems.map((x, n) => row(c, n, x.severity, splitProblem(x.text).what, x.where)),
    );
    // A verified finding whose check is no problem in the newest result is still listed under the findings, so it has its row here too.
    const told = new Set<SecurityCheckItem>();
    for (const f of o.findings) {
        const c = checkOfFinding(o, f);
        if (c && counting(c) && !told.has(c)) told.add(c);
        else rows.push({ severity: severityOf(f), what: firstLine(f.observed, 300) || f.title, where: surfaces(c ?? { requested: [], title: f.title }), state: f.label, evidence: ids(findingRef(ev, f, f.testId, f.title), c && checkRef(ev, c)), seen: c ? requestRefs(ev, c) : [] });
    }
    if (!rows.length) return null;
    rows.sort((a, b) => severityRank(a.severity) - severityRank(b.severity));
    const touched = [...new Set(rows.flatMap((r) => r.where))];
    return {
        id: "security-risks",
        kind: "findings",
        title: "Problems by risk and affected surface",
        claims: touched.length ? cited("fact", `The problems were seen on ${listed(touched, 6)}.`, ids(rows.flatMap((r) => r.seen))) : [],
        table: {
            // The safe fix is each finding's next step under What to do next: said there once, not again in this table.
            columns: [{ key: "severity", label: "Severity" }, { key: "what", label: "Problem" }, { key: "where", label: "Affected" }, { key: "state", label: "Verified" }],
            rows: rows.map((r) => ({
                cells: { severity: r.severity, what: r.what, where: r.where.slice(0, 3).join(", ") || "Not stated by the check", state: r.state },
                evidence: r.evidence,
                tone: r.severity === "critical" || r.severity === "high" ? ("bad" as const) : ("warn" as const),
            })),
        },
    };
}

function verifiedFinding(f: SecurityFindingItem, o: SecurityOutcome, ev: EvidenceIndex): ReportFinding {
    const c = checkOfFinding(o, f);
    const refs = ids(findingRef(ev, f, f.testId, f.title), c && checkRef(ev, c), c ? requestRefs(ev, c) : []);
    const sev = severityOf(f);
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

/** The problems the check's message counts and does not list: said, never dropped. */
const cutClaim = (c: SecurityCheckItem, refs: string[]): Claim[] => {
    const more = notListed(c);
    return more ? cited("fact", `The check found ${counted(more, "more problem")} than it lists; once these are fixed, run it again to see ${more === 1 ? "it" : "them"}.`, refs) : [];
};

/** An access or behaviour problem that is not verified yet. */
function unverifiedFinding(c: SecurityCheckItem, ev: EvidenceIndex): ReportFinding {
    const refs = ids(checkRef(ev, c), requestRefs(ev, c));
    return {
        id: c.finding?.id ?? `check:${c.testId}`,
        title: c.problemTitle ?? c.title,
        severity: c.severity,
        severityBasis: c.finding ? "Saved with the finding; when none was saved, taken from what the check reported" : "Taken from what the check reported",
        impact: null,
        confidence: null,
        confidenceBasis: `${c.finding?.label ?? "Not verified yet"}: depends on the accounts' and data's state, so it counts once verified`,
        verified: c.finding?.verified ?? false,
        ruleBased: false,
        stateLabel: c.finding?.label ?? null,
        affected: surfaces(c),
        claims: cited("observation", firstLine(c.reason, 400) || c.title, refs),
        recommendation: null,
        reproduction: null,
        steps: c.requested.length || !c.steps ? c.requested.map(readStep) : c.steps,
        evidence: refs,
        testId: c.testId,
        ...(c.finding ? { findingId: c.finding.id } : {}),
    };
}
const readStep = (r: string) => `Request ${r} and read the answer's headers and status.`;

/** One finding per problem of a rule-based check, as the page lists them. */
function ruleFindings(c: SecurityCheckItem, ev: EvidenceIndex): ReportFinding[] {
    return c.problems.map((x, n) => {
        const { what, fix } = splitProblem(x.text);
        const own = ids(problemRef(ev, c, n, what), checkRef(ev, c));
        const refs = ids(checkRef(ev, c), requestRefs(ev, c), problemRef(ev, c, n, what));
        // The requests it was seen on, when the check says which.
        const seen = c.requested.filter((r) => x.where.some((w) => r.split(" ")[1] === w));
        return {
            // The check's stored finding belongs to its first problem: one finding is never listed twice.
            id: n ? `check:${c.testId}|${n}` : (c.finding?.id ?? `check:${c.testId}`),
            title: x.title,
            severity: x.severity,
            severityBasis: x.severity ? "The level the check gives this problem" : null,
            impact: null,
            confidence: null,
            confidenceBasis: "A fixed rule applied to what the server answered: a fact, so it needs no replay",
            // The stored finding's verification (VERIFIED_STATES), as the outcome says; never raised here.
            verified: c.finding?.verified ?? false,
            ruleBased: true,
            stateLabel: c.finding?.label ?? null,
            affected: x.where,
            claims: [...cited("fact", what, own), ...(n ? [] : cutClaim(c, refs))],
            recommendation: fix ? claim("recommendation", fix, refs, "rules", "the fix the check states") : null,
            reproduction: null,
            steps: (seen.length ? seen : c.requested).map(readStep),
            evidence: refs,
            testId: c.testId,
            ...(c.finding && !n ? { findingId: c.finding.id } : {}),
        };
    });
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
        const shown = new Set(o.findings.map((f) => checkOfFinding(o, f)?.testId));
        const open = o.checks.filter((c) => counting(c) && !shown.has(c.testId));
        const rule = open.filter((c) => !stateful(c)).flatMap((c) => ruleFindings(c, ev));
        return [...verified, ...rule.sort((a, b) => severityRank(a.severity) - severityRank(b.severity)), ...open.filter(stateful).map((c) => unverifiedFinding(c, ev))];
    },
    limitations: (o, ev) => {
        const out: Claim[] = [];
        for (const c of o.checks.filter((x) => x.result === "could-not-check")) out.push(...cited("fact", `"${c.title}" could not be completed (${firstLine(c.reason, 160) || "no reason recorded"}), so it says nothing either way.`, ids(checkRef(ev, c))));
        for (const c of o.checks.filter((x) => x.result === "problem" && x.dismissed)) out.push(...cited("fact", `"${c.title}": ${c.dismissed}`, ids(checkRef(ev, c)), "person"));
        const notRun = o.checks.filter((c) => c.result === "not-run");
        if (notRun.length) out.push(...cited("fact", `${counted(notRun.length, "check")} did not run in these runs: ${listed(notRun.map((c) => c.title), 4)}.`, ids(notRun.map((c) => checkRef(ev, c)))));
        const older = o.checks.filter((c) => c.notAgain);
        if (older.length) out.push(...cited("fact", `The newest run had no result for ${counted(older.length, "check")}, so an older run's result is shown: ${listed(older.map((c) => c.title), 4)}.`, ids(older.map((c) => checkRef(ev, c)))));
        if (o.checks.length && !o.checks.some((c) => c.area === "access")) out.push(claim("recommendation", "No access-control check ran; add test accounts in Settings → Accounts so the agent can check that each one is refused what it should not see.", [], "rules"));
        if (o.counts.notVerified) out.push(...cited("fact", `${counted(o.counts.notVerified, "problem")} ${o.counts.notVerified === 1 ? "is" : "are"} not verified yet: replays decide whether ${o.counts.notVerified === 1 ? "it is" : "they are"} real.`, ids(o.checks.filter((c) => counting(c) && stateful(c) && !c.finding?.verified).map((c) => checkRef(ev, c)))));
        return out;
    },
    verdict: (o) => (!o.runs ? "not-run" : o.checks.some(counting) || o.findings.length ? "problems-found" : !o.checks.length || o.checks.some((c) => c.result !== "passed") ? "incomplete" : "no-problems-found"),
};
