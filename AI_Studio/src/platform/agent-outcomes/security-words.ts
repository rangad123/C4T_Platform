/**
 * What the Security agent's outcome is made of, for the server (./security.ts), the report (reports/sections/security.ts) and the agent's
 * page (web/src/features/agent-workspace/agents/security.tsx). No imports: the web bundles it.
 */
export type Severity = "critical" | "high" | "medium" | "low";
/** behaviour: the checks a test's writing made from what the application did (orchestrator.ts meta security "functional"): a sign-in
 *  secret in an API answer, typed markup stored and shown again, a stated sign-in limit. Judged like access: they depend on the data. */
export type SecurityArea = "access" | "headers" | "exposure" | "behaviour";
export type CheckResult = "passed" | "problem" | "could-not-check" | "not-run";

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
    /** Why it found a problem or could not check, in the run's words; of a check that passed, what is worth knowing. */
    reason: string | null;
    /** The finding its problem became: its state in words, `verified` when it is one of `findings`. */
    finding: { id: string; state: string; label: string; verified: boolean; firstJobId?: string | null; lastJobId?: string | null } | null;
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
    /** engine/findings/lifecycle.ts FindingState. */
    state: string;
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

/** Each area as the page and the report name it. */
export const AREA_TITLE: Record<SecurityArea, string> = {
    access: "Access control",
    headers: "Headers, cookies and HTTPS",
    exposure: "Exposed files and server details",
    behaviour: "Application behaviour",
};
/** The same inside a sentence. */
export const areaWords = (a: SecurityArea) => AREA_TITLE[a].charAt(0).toLowerCase() + AREA_TITLE[a].slice(1);

/**
 * Access and behaviour problems depend on the accounts' and data's state, so they count once a replay verifies them; headers and exposed
 * files are judged by fixed rules, so what they find is a fact at once (the report's `ruleBased`).
 */
export const isStateful = (area: SecurityArea) => area === "access" || area === "behaviour";

/** "X is missing, so Y. Add Z." → what is wrong and why, and the fix the check states. */
export function splitProblem(text: string): { what: string; fix: string | null } {
    const parts = text.split(/(?<=\.)\s+(?=[A-Z])/);
    return parts.length > 1 ? { what: parts[0]!, fix: parts.slice(1).join(" ") } : { what: text, fix: null };
}

/** The check a finding belongs to: an older run's test may have found it. */
export const checkOfFinding = (o: Pick<SecurityOutcome, "checks">, f: { id: string; testId: string }): SecurityCheckItem | undefined => o.checks.find((c) => c.finding?.id === f.id || c.testId === f.testId);

/** The check's message lists five problems at most and ends "- ...and N more" (engine/security/checks.ts secFail): that N. */
export const notListed = (c: Pick<SecurityCheckItem, "reason">) => Number(/^- \.\.\.and (\d+) more$/m.exec(c.reason ?? "")?.[1] ?? 0);
