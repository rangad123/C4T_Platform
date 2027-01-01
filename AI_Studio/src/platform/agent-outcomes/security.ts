/**
 * The Security Testing Agent's outcome (SPEC §3), read from what its runs saved:
 *
 *   checks    each check its runs made or ran: test meta `security` (headers, cookies, CORS and HTTPS; exposed files and version banners)
 *             and meta `access` (pages and API calls that must stay closed to lesser accounts and visitors), with its result, the
 *             state of the finding its problem became, and the newest of the runs that made or ran it. Every run makes its checks again,
 *             so a check is one item whatever the number of runs: its newest result counts (sameCheck)
 *   problems  a rule-based check's failure is a fact, as an axe rule is for Accessibility: the "- [severity]" lines of its message, one
 *             item per problem (three cookies without a flag are one), counted whatever its finding's state. An access problem depends
 *             on the accounts' state, so it counts once verified, else as not verified yet. A problem a person marked "not a bug" is dismissed, whatever its
 *             verification state: listed, never counted (as Accessibility, dismissedTests)
 *             The checks a test's writing made (meta security "functional": area behaviour) are judged as access problems are.
 *   findings  the verified access and behaviour problems only (VERIFIED_STATES), each with its reproduction: the check's steps and how many
 *             verification replays failed the same way
 *
 * Tests without those metas are another agent's and are left out. The Security Assessment module keeps its own findings; the web links
 * to it and nothing of it is repeated here.
 */
import { inWords } from "./api.js";
import { reproduction } from "../../engine/findings/classify.js";
import { worstTag } from "../../engine/health/checks.js";
import { STATE_LABEL, type FindingState } from "../../engine/findings/lifecycle.js";
import { accessFinding, parseAccessReason } from "../../engine/identity/access.js";
import { securityFinding } from "../../engine/security/specs.js";
import { describeStepWithData } from "../../engine/spec/schema.js";
import type { ScriptRun } from "../../engine/validation/runner.js";
import { redactText } from "../../shared/redact-text.js";
import type { Platform } from "../bootstrap.js";
import { CandidateFindingStore, type CandidateFindingRecord } from "../findings/candidate-finding-store.js";
import type { Row } from "../db/db.js";
import { fromCandidate } from "../findings/adapters.js";
import type { TestRow } from "../repo.js";
import { dismissedTests } from "./accessibility.js";
import { counted, type AgentOutcomeCtx, type AgentOutcomeModule } from "./types.js";

/** behaviour: the checks a test's writing made from what the application did (orchestrator.ts meta security "functional"): a sign-in
 *  secret in an API answer, typed markup stored and shown again, a stated sign-in limit. Judged like access: they depend on the data. */
export type SecurityArea = "access" | "headers" | "exposure" | "behaviour";
export type CheckResult = "passed" | "problem" | "could-not-check" | "not-run";
export type Severity = "critical" | "high" | "medium" | "low";

export interface SecurityProblem {
    /** Null for what is worth knowing and no hole (the check's "info" lines): listed, not counted by severity. */
    severity: Severity | null;
    /** The problem in plain words; `text` is the check's own sentence and its fix. */
    title: string;
    text: string;
    /** The addresses or cookies it was seen on; empty when the check's message does not say (it asked for several addresses). */
    where: string[];
}

export interface SecurityCheckItem {
    testId: string;
    testKey: string;
    title: string;
    area: SecurityArea;
    /** What it checks: an API call (an access check of the API), or a page and the site's answers. */
    layer: "api" | "web";
    result: CheckResult;
    /** Why it found a problem or could not check, in the run's words. */
    reason: string | null;
    /** The finding its problem became: its state in words, `verified` when it is one of `findings`. */
    finding: { id: string; state: FindingState; label: string; verified: boolean; firstJobId?: string | null; lastJobId?: string | null } | null;
    /** The worst of its problems; an access problem's from its finding, else its message. Null unless it found a problem. */
    severity: Severity | null;
    /** A rule-based check's problems (what came back); empty for an access or behaviour check. */
    problems: SecurityProblem[];
    /** An access or behaviour check's failure in plain words (its title says what should be true); null unless it found a problem. */
    problemTitle: string | null;
    /** An access or behaviour check's own address, when its title names one. */
    where: string[];
    /** Why the newest run could not check it again, when `result` is an older run's; null when it is the newest one's. */
    notAgain: string | null;
    /** What it requested, as "GET /path". */
    requested: string[];
    /** A page check that depends on the data (stored markup): its own steps, the only way to see it again before it is verified. */
    steps?: string[];
    /** The newest of the agent's runs that made or ran it: its link opens that run. */
    jobId: string | null;
    /** A problem a person marked "not a bug": who said so and why. It is listed and never counted. */
    dismissed: string | null;
}

export interface SecurityFindingItem {
    id: string;
    testId: string;
    testKey: string;
    title: string;
    area: SecurityArea;
    state: FindingState;
    label: string;
    severity: string | null;
    expected: string;
    observed: string;
    /** How to see it again: the check's steps in its own words. */
    steps: string[];
    /** Verification replays that failed the same way, of all of them. */
    reproduced: { same: number; of: number };
    firstSeenAt: string;
    /** The runs that found it first and last (for the report's evidence scope). */
    firstJobId?: string | null;
    lastJobId?: string | null;
}

export interface SecurityOutcome {
    runs: number;
    checks: SecurityCheckItem[];
    findings: SecurityFindingItem[];
    /** Rule-based problems and verified access findings by severity; access problems not verified yet apart. */
    counts: Record<Severity, number> & { notVerified: number };
}

/**
 * Verified, for every agent: confirmed (by the engine at high confidence, or a person), then classified and reported
 * (engine/findings/lifecycle.ts). Reproduced alone is not yet.
 */
export const VERIFIED_STATES: readonly FindingState[] = ["confirmed", "classified", "reported"];
/**
 * Access and behaviour problems depend on the accounts' and data's state, so they count once a replay verifies them; headers and exposed
 * files are judged by fixed rules, so what they find is a fact at once (the report's `ruleBased`).
 */
export const isStateful = (area: SecurityArea) => area === "access" || area === "behaviour";
const SEVERITIES: readonly Severity[] = ["critical", "high", "medium", "low"];
const rankOf = (s: Severity | null) => (s ? SEVERITIES.indexOf(s) : SEVERITIES.length);

/**
 * The expectation as a person states it: without the engine's settings the access check appends ("… ({"api":true,…})") or an empty
 * "(undefined)" source; the raw text stays on the finding.
 */
export const statedExpectation = (text: string): string => text.replace(/\s*\((?:undefined|null|\{.*\})\)\s*$/s, "").trim();

/** What each line of a rule-based check (engine/security/checks.ts) means, said as the problem: the check's own title is what should be true. */
const PROBLEM_TITLES: ReadonlyArray<[RegExp, string]> = [
    [/^Content-Security-Policy is missing/, "The browser is not told which scripts may run"],
    [/^Other sites can show this page in a frame/, "Other sites can show this page inside their own"],
    [/^X-Content-Type-Options/, "Browsers may guess what kind of file they get"],
    [/^Referrer-Policy/, "Full page addresses may leak to other sites"],
    [/^Strict-Transport-Security is missing/, "Browsers may open the site without HTTPS"],
    [/^Strict-Transport-Security lasts/, "Browsers remember to use HTTPS for too short a time"],
    [/^Cookie "/, "A sign-in cookie is not fully protected"],
    [/echoes back any Origin and allows credentials|trusts the 'null' origin/, "Other websites can read a signed-in visitor's data"],
    [/echoes back any Origin/, "Any website can read this site's public answers"],
    [/Allow-Origin \* together with/, "The rule for other websites contradicts itself"],
    [/^(\S+) can be downloaded by anyone/, "Anyone can download $1"],
    [/^The Server header/, "The server tells visitors its software version"],
    [/^The X-Powered-By header/, "The server tells visitors which technology it uses"],
    [/^The x-aspnet/, "The server tells visitors its framework version"],
    [/ lists the files in a folder/, "Anyone can see the list of files in a folder"],
    [/ sends visitors to any outside address/, "Links can send visitors to an outside site"],
    [/^(The HTTPS certificate .+?)(?: \(|, |\. |\.$)/, "$1"],
];
export function problemTitle(text: string): string {
    for (const [re, title] of PROBLEM_TITLES) {
        const m = re.exec(text);
        if (m) return title.replace("$1", m[1] ?? "");
    }
    return text.split(/ \(|, (?:so|which) |\.(?:\s|$)/)[0]!;
}

/** "X is missing, so Y. Add Z." → what is wrong and why, and the fix the check states. */
export function splitProblem(text: string): { what: string; fix: string | null } {
    const parts = text.split(/(?<=\.)\s+(?=[A-Z])/);
    return parts.length > 1 ? { what: parts[0]!, fix: parts.slice(1).join(" ") } : { what: text, fix: null };
}

const addressOf = (request: string) => request.replace(/^[A-Z]+ /, "").replace(/ with Origin: .*$/, "");

/** Where a line's problem was seen: what the line names, else the one address the check asked for. The certificate is the whole site's. */
function whereOf(text: string, requested: readonly string[]): string[] {
    const named = /^(\/\S*) (?:can be|lists|echoes|trusts|sends)/.exec(text)?.[1] ?? /^(Cookie ".+?") is missing/.exec(text)?.[1]?.replace("Cookie", "cookie");
    if (named) return [named];
    const asked = [...new Set(requested.map(addressOf))];
    return asked.length === 1 && !text.startsWith("The HTTPS certificate") ? asked : [];
}

/** A rule-based check's message as problems, worst first: lines that say the same of several addresses or cookies are one problem. */
function problemsOf(reason: string, requested: readonly string[]): SecurityProblem[] {
    const out = new Map<string, { severity: Severity | null; whats: string[]; fixes: string[]; where: string[] }>();
    const lines = reason.split("\n").flatMap((l) => {
        const m = /^- \[(critical|high|medium|low|info)\] (.+)$/.exec(l.trim());
        return m ? [{ severity: m[1] === "info" ? null : (m[1] as Severity), text: m[2]! }] : [];
    });
    // A message of another shape is still a problem: never a failed check with nothing to show.
    for (const { severity, text } of lines.length ? lines : [{ severity: worstTag(reason) ?? null, text: reason.replace(/^(?:Error: )?Security check failed:\s*/, "").trim() || "The check found a problem." }]) {
        const { what, fix } = splitProblem(text);
        const title = problemTitle(text);
        const p = out.get(title) ?? { severity, whats: [], fixes: [], where: [] };
        if (rankOf(severity) < rankOf(p.severity)) p.severity = severity;
        if (!p.whats.includes(what)) p.whats.push(what);
        if (fix && !p.fixes.includes(fix)) p.fixes.push(fix);
        for (const w of whereOf(text, requested)) if (!p.where.includes(w)) p.where.push(w);
        out.set(title, p);
    }
    return [...out].map(([title, p]) => ({ title, severity: p.severity, where: p.where, text: [p.whats.length > 1 ? `${p.whats.map((w) => w.replace(/\.$/, "")).join("; ")}.` : p.whats[0]!, ...p.fixes].join(" ") })).sort((a, b) => rankOf(a.severity) - rankOf(b.severity));
}

/** An access or behaviour check's failure, from its title (engine/identity/access.ts, engine/security/functional.ts) and what the run said. */
export function failingTitle(title: string, reason: string): string {
    // Refused, but not as the API document says: nothing was open.
    if (/refusal differs from the API document/.test(reason)) return "The API refuses a call with another answer than its document states";
    if (/^Server error:/.test(reason)) return "The application answered a security check with a server error";
    return title
        .replace(/^Not signed in: cannot (.+)$/, "Anyone can $1 without signing in")
        .replace(/^“(.+?)” account: cannot (.+?)(?: \([^()]*\))?$/, "The “$1” account can $2")
        .replace(/ cannot /, " can ")
        .replace(/ returns no password or other sign-in secret$/, " returns a password or another sign-in secret")
        .replace(/^Sign-in is limited after /, "Sign-in is not limited after ")
        .replace(/: typed markup is shown as text$/, ": typed markup becomes part of the page");
}

const HEADER_CHECKS = new Set(["securityHeaders", "cookieFlags", "corsPolicy", "tlsCertificate"]);

/** The check's area, or undefined for a test that is not the security agent's. */
export function areaOf(t: Pick<TestRow, "generationMeta" | "spec">): SecurityArea | undefined {
    if (t.generationMeta?.access === true) return "access";
    if (t.generationMeta?.security === "functional") return "behaviour";
    if (t.generationMeta?.security !== true) return undefined;
    const check = t.spec.steps.find((s) => s.action === "assertResponse") as { check?: string } | undefined;
    return check?.check && HEADER_CHECKS.has(check.check) ? "headers" : "exposure";
}

/**
 * The project's tests that `keep` picks and one of these runs made or ran (a later run re-runs the tests the shared memory carried
 * over), in the tests list's order.
 */
export function testsOfRuns(p: Platform, projectId: string, runIds: readonly string[], keep: (t: TestRow) => boolean): TestRow[] {
    if (!runIds.length) return [];
    const runs = new Set(runIds);
    const ran = new Set(
        p.repo.db
            .all<Row>(`SELECT DISTINCT e.test_case_id AS id FROM test_executions e JOIN test_cases t ON t.id = e.test_case_id WHERE t.project_id = ? AND e.job_id IN (${runIds.map(() => "?").join(",")})`, projectId, ...runIds)
            .map((r) => String(r.id)),
    );
    return p.repo.listTests(projectId).filter((t) => !t.unreadable && ((t.jobId !== null && runs.has(t.jobId)) || ran.has(t.id)) && keep(t));
}

/**
 * Each test's newest finding among these (CandidateFindingStore.ofTests answers newest seen first), a verified one before a newer one not
 * verified (a confirmed finding is never hidden by a later candidate of the same test); with `run`, only one that run found first or last.
 */
export async function findingsOfTests(p: Platform, projectId: string, testIds: ReadonlySet<string>, run?: string): Promise<Map<string, CandidateFindingRecord>> {
    const out = new Map<string, CandidateFindingRecord>();
    const verified = (r: CandidateFindingRecord) => VERIFIED_STATES.includes(r.state);
    for (const r of await new CandidateFindingStore(p.sql).ofTests(projectId, [...testIds], run)) {
        const had = r.testId ? out.get(r.testId) : undefined;
        if (r.testId && (!had || (!verified(had) && verified(r)))) out.set(r.testId, r);
    }
    return out;
}

const RESULT: Partial<Record<string, CheckResult>> = { VALIDATED: "passed", NEEDS_REVIEW: "problem", FAILED_VALIDATION: "could-not-check" };

/**
 * What a check found in one run, from that run's own last execution of it, judged as the validator judges a failed run: a finding is the
 * check's own message (security or access), anything else could not check. Undefined when that run holds the check's newest execution:
 * the check's current result (the validator's verdict, repairs included) is then that run's.
 */
function resultInRun(p: Platform, t: TestRow, jobId: string): { result: CheckResult; reason: string | null } | undefined {
    const db = p.repo.db;
    const runs = db.all<Row>(`SELECT id, job_id, status, error FROM test_executions WHERE test_case_id = ? AND variant IS NULL AND environment IS NULL ORDER BY started_at DESC, ${db.dialect.insertionOrder()} DESC`, t.id);
    const mine = runs.find((e) => e.job_id === jobId);
    if (!mine) return { result: "not-run", reason: null };
    if (mine === runs[0]) return undefined;
    if (mine.status === "passed") return { result: "passed", reason: null };
    const steps = db.all<Row>("SELECT idx, title, status, error FROM test_execution_steps WHERE execution_id = ? ORDER BY idx", mine.id).map((x) => ({ index: Number(x.idx), title: String(x.title), status: String(x.status), ...(x.error ? { error: String(x.error) } : {}) }));
    const run = { status: mine.status, steps, error: mine.error ?? undefined } as unknown as ScriptRun;
    const found = securityFinding(t.spec, run) ?? accessFinding(t.spec, run);
    // As long as the current result's reason (1500): a shorter cut dropped the last problems of a five-line message from that run's counts.
    return { result: found ? "problem" : "could-not-check", reason: redactText(found ?? String(mine.error ?? steps.find((x) => x.status === "failed")?.error ?? ""), 1500) || null };
}

/** One run's test of a check, as that run (or its newest execution) judged it. */
interface Judged {
    t: TestRow;
    result: CheckResult;
    reason: string | null;
    jobId: string | null;
}
const stepsOf = (t: TestRow) => t.spec.steps.map((s) => redactText(describeStepWithData(s), 300));

/** The check a finding belongs to: an older run's test may have found it. */
export const checkOfFinding = (o: Pick<SecurityOutcome, "checks">, f: { id: string; testId: string }): SecurityCheckItem | undefined => o.checks.find((c) => c.finding?.id === f.id || c.testId === f.testId);

/** The outcome over these runs; with `run`, that one run's part, each check as that run found it. */
async function securityOutcome(ctx: AgentOutcomeCtx, runIds: readonly string[], run?: string): Promise<SecurityOutcome> {
    const { p, projectId } = ctx;
    const notABug = await dismissedTests(ctx);
    const tests = testsOfRuns(p, projectId, runIds, (t) => areaOf(t) !== undefined);
    const findingOf = await findingsOfTests(p, projectId, new Set(tests.map((t) => t.id)), run);
    const ranIn = new Set(
        runIds.length ? p.repo.db.all<Row>(`SELECT DISTINCT job_id, test_case_id FROM test_executions WHERE job_id IN (${runIds.map(() => "?").join(",")})`, ...runIds).map((r) => `${r.job_id} ${r.test_case_id}`) : [],
    );
    const checks: SecurityCheckItem[] = [];
    const findings: SecurityFindingItem[] = [];
    const counts = { critical: 0, high: 0, medium: 0, low: 0, notVerified: 0 };
    // Every run makes its checks again, as tests of their own: one check is its kind and title, its tests newest run first.
    const sameCheck = new Map<string, Judged[]>();
    for (const t of tests) {
        const own = run ? resultInRun(p, t, run) : undefined;
        const result = own?.result ?? RESULT[t.validationStatus] ?? "not-run";
        const reason = own ? own.reason : result === "problem" || result === "could-not-check" ? redactText(t.validationReason ?? "", 1500) || null : null;
        const jobId = runIds.find((r) => r === t.jobId || ranIn.has(`${r} ${t.id}`)) ?? null;
        const key = `${t.kind} ${t.title}`;
        sameCheck.set(key, [...(sameCheck.get(key) ?? []), { t, result, reason, jobId }]);
    }
    for (const made of sameCheck.values()) {
        made.sort((a, b) => runIds.indexOf(a.jobId ?? "") - runIds.indexOf(b.jobId ?? ""));
        // A newer run that could not check it does not take away what an older one found.
        const shown = made.find((m) => m.result === "passed" || m.result === "problem") ?? made[0]!;
        const { t, result, reason, jobId } = shown;
        const area = areaOf(t)!;
        const stateful = isStateful(area);
        const verifiedOf = (m: Judged) => VERIFIED_STATES.includes(findingOf.get(m.t.id)?.state as FindingState);
        // A person's verdict outranks the verification state, and holds for the same answer in a later run, unless that one was confirmed.
        const dismissed = result !== "problem" ? null : (notABug.get(t.id) ?? (verifiedOf(shown) ? null : (made.map((m) => (reason && m.reason === reason ? notABug.get(m.t.id) : undefined)).find(Boolean) ?? null)));
        // A confirmed access or behaviour finding stays open until a person closes it, whichever run's test it was found by.
        const holder = stateful && !dismissed ? (made.find(verifiedOf) ?? shown) : shown;
        const f = findingOf.get(holder.t.id);
        const verified = f !== undefined && VERIFIED_STATES.includes(f.state);
        // The made-up Origin is what makes a CORS problem reproducible: it is said with the request.
        const requested = t.spec.steps.flatMap((s) => (s.action === "request" ? [`${s.method} ${s.path}${s.headers?.Origin ? ` with Origin: ${s.headers.Origin}` : ""}`] : []));
        const problems = result === "problem" && !stateful ? problemsOf(reason ?? "", requested) : [];
        // An access message's severity defaults to low, as parseAccessReason judges it.
        const severity = result !== "problem" ? null : stateful ? ((SEVERITIES as readonly string[]).includes(f?.severity ?? "") ? (f!.severity as Severity) : ((area === "access" ? parseAccessReason(reason ?? "") : worstTag(reason ?? "")) ?? "low")) : (problems[0]?.severity ?? null);
        // A dismissed problem is listed, never counted.
        if (!dismissed && !stateful) {
            for (const x of problems) if (x.severity) counts[x.severity]++;
        } else if (!dismissed && severity) verified ? counts[severity]++ : counts.notVerified++;
        const address = stateful ? /(?:^|[\s(])((?:[A-Z]{3,7} )?\/[^\s)]*)/.exec(t.title)?.[1] : undefined;
        checks.push({
            testId: t.id,
            testKey: t.testKey,
            title: t.title,
            area,
            layer: (area === "access" && t.spec.tags.includes("api")) || (area === "behaviour" && t.kind === "api") ? "api" : "web",
            result,
            reason,
            finding: f ? { id: f.id, state: f.state, label: STATE_LABEL[f.state], verified, firstJobId: f.firstJobId, lastJobId: f.lastJobId } : null,
            severity,
            problems,
            problemTitle: stateful && result === "problem" ? failingTitle(t.title, reason ?? "") : null,
            where: address ? [address] : [],
            requested,
            jobId,
            notAgain: shown === made[0] ? null : (made[0]!.reason ?? "The run ended before this check."),
            dismissed,
            ...(stateful && !t.spec.steps.some((s) => s.action === "request") ? { steps: stepsOf(t) } : {}),
        });
        if (!verified || !stateful) continue;
        const ft = holder.t;
        const v = fromCandidate(f, { id: ft.id, title: ft.title, spec: ft.spec, meta: ft.generationMeta, reason: ft.validationReason });
        findings.push({
            id: f.id,
            testId: ft.id,
            testKey: ft.testKey,
            title: failingTitle(ft.title, ft.validationStatus === "NEEDS_REVIEW" ? (ft.validationReason ?? "") : ""),
            area,
            state: f.state,
            label: STATE_LABEL[f.state],
            severity: f.severity,
            expected: statedExpectation(v.expected.text),
            observed: inWords(v.observed),
            steps: stepsOf(ft),
            reproduced: reproduction(v.attempts),
            firstSeenAt: f.firstSeenAt,
            firstJobId: f.firstJobId,
            lastJobId: f.lastJobId,
        });
    }
    return { runs: runIds.length, checks, findings, counts };
}

export const outcome: AgentOutcomeModule<SecurityOutcome> = {
    outcome: (ctx) => securityOutcome(ctx, ctx.runs.map((j) => j.id)),
    runOutcome: (ctx, jobId) => securityOutcome(ctx, [jobId], jobId),
    headline: (o) => {
        if (!o.checks.length) return null;
        const levels = SEVERITIES.flatMap((s) => (o.counts[s] ? [`${o.counts[s]} ${s}`] : []));
        const unrated = o.checks.filter((c) => c.result === "problem" && !c.dismissed).flatMap((c) => c.problems).filter((p) => !p.severity).length;
        if (unrated) levels.push(`${unrated} not rated`);
        const found = levels.length ? [`Problems: ${levels.join(", ")}`] : [];
        if (o.counts.notVerified) found.push(`${counted(o.counts.notVerified, o.checks.some((c) => c.area === "behaviour") ? "problem" : "access problem")} not verified yet`);
        // A confirmed finding whose check passes now stays open until someone marks it fixed: said next to the pass count, never hidden by it.
        const open = o.findings.filter((f) => checkOfFinding(o, f)?.result !== "problem").length;
        const passed = [`${o.checks.filter((c) => c.result === "passed").length} of ${counted(o.checks.length, "check")} passed`, ...(open ? [`${counted(open, "confirmed finding")} still open`] : [])].join(", ");
        return [...(found.length ? [found.join(", ")] : []), passed].join(". ");
    },
};
