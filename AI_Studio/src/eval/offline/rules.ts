/**
 * The seeded rule cases (eval/rule-cases.json) through the very judgements the five quality agents use, without a browser or a model:
 * each case gives what a check would have seen on a page, and a stand-in page answers the check's questions from it. What runs inside a
 * real page (axe itself, the responsive measurements) is measured by the seeded-defect benchmark instead (eval/bench).
 */
import fs from "node:fs";
import path from "node:path";
import { REPO_ROOT } from "../../config.js";
import { a11yThreshold, formatA11yViolations, type A11yViolationLike } from "../../engine/a11y/audit.js";
import { loadHealthRuntime, type HealthCheck } from "../../engine/health/checks.js";
import { loadPerfRuntime } from "../../engine/performance/checks.js";
import { measureStable, type RawIssue } from "../../engine/responsive/detect.js";
import { loadSecurityRuntime, type SecurityCall, type SecurityCheck } from "../../engine/security/checks.js";
import { judgeQuietly } from "../../security/assessment/judge.js";

export const RULE_AGENTS = ["accessibility", "security", "responsive-ui", "ux", "performance"] as const;
export type RuleAgent = (typeof RULE_AGENTS)[number];

export interface RuleCase {
    id: string;
    agent: RuleAgent;
    defect: boolean;
    check?: string;
    expected?: string;
    // security
    calls?: SecurityCall[];
    host?: string;
    now?: string;
    cert?: { valid_to: string; subjectaltname?: string };
    // ux (page health)
    url?: string;
    collector?: { errors?: unknown[]; failed?: unknown[]; insecure?: string[] };
    links?: Record<string, number>;
    dom?: unknown;
    // performance
    spec?: string;
    runs?: Array<Record<string, number>>;
    // accessibility
    violations?: A11yViolationLike[];
    // responsive
    measured?: RawIssue[][];
}

export interface AgentScore {
    defects: number;
    clean: number;
    detected: number;
    falsePositives: number;
    /** detected / defects. */
    detectionRate: number;
    /** detected / everything flagged; 1 when nothing was flagged. */
    precision: number;
    /** The cases judged wrongly, by id. */
    wrong: string[];
}

export const RULE_CASES_FILE = path.join(REPO_ROOT, "eval/rule-cases.json");

export function loadRuleCases(file = RULE_CASES_FILE): RuleCase[] {
    return (JSON.parse(fs.readFileSync(file, "utf8")) as { cases: RuleCase[] }).cases;
}

const noop = async () => undefined;

/** The failure message the agent's check gives for this case, or undefined when it passes. */
export async function judge(c: RuleCase): Promise<string | undefined> {
    const failure = async (run: () => Promise<unknown>) => {
        try {
            await run();
            return undefined;
        } catch (e) {
            return e instanceof Error ? e.message : String(e);
        }
    };
    if (c.agent === "security") {
        if (c.check === "tlsCertificate") {
            // The real check opens a TLS connection; its judgement of what the server sent is this pure part.
            const lines = loadSecurityRuntime().secCertLines({ cert: c.cert! as never }, c.host!, Date.parse(c.now!), 14);
            return lines.length ? lines.join("\n") : undefined;
        }
        // A check that could not judge the answer (a redirect, no session cookie) flags nothing, as in the passive assessment.
        return judgeQuietly(c.check as SecurityCheck, c.calls ?? [], c.expected);
    }
    if (c.agent === "ux") {
        const url = c.url!;
        const page = {
            url: () => url,
            waitForLoadState: noop,
            evaluate: async () => c.dom,
            $$eval: async () => Object.keys(c.links ?? {}).map((raw) => ({ raw, href: new URL(raw, url).href })),
            request: {
                head: async (u: string) => ({ status: () => c.links?.[new URL(u).pathname] ?? 200, headers: () => ({}) }),
                get: async (u: string) => ({ status: () => c.links?.[new URL(u).pathname] ?? 200, headers: () => ({}) }),
            },
        };
        // The real collector (on a page that sends no events), holding what the case says it saw; an error that names no script is the page's own.
        const rt = loadHealthRuntime();
        const collector = rt.installHealthCollector({ on: noop } as never, new URL(url).origin);
        Object.assign(collector, c.collector, { errors: (c.collector?.errors ?? []).map((e) => ({ scripts: [], ...(e as object) })) });
        return failure(() => rt.healthAssert(page as never, collector, c.check as HealthCheck));
    }
    if (c.agent === "performance") {
        let n = 0;
        let finished: (r: unknown) => void = () => undefined;
        // The page's bytes and requests come from the browser's network events: the case's weight as the first of its requests.
        const goto = async () => {
            const run = c.runs![n % c.runs!.length]!;
            for (let i = 0; i < (run.requests ?? 0); i++) finished({ sizes: async () => ({ responseBodySize: i === 0 ? (run.weight ?? 0) : 0, responseHeadersSize: 0 }) });
        };
        const on = (event: string, fn: (r: unknown) => void) => void (event === "requestfinished" && (finished = fn));
        const load = { addInitScript: noop, goto, on, waitForLoadState: noop, waitForTimeout: noop, close: noop, evaluate: async () => {
                // The page reports its layout shifts, not a score: the case's score as one shift.
                const { cls, ...run } = c.runs![n++ % c.runs!.length]!;
                return { ...run, shifts: cls ? [[0, cls]] : [] };
            } };
        const context = { browser: () => null, newPage: async () => load };
        const page = { url: () => "https://shop.test/", context: () => context, viewportSize: () => null };
        return failure(() => loadPerfRuntime().pageSpeedAssert(page as never, c.spec));
    }
    if (c.agent === "accessibility") return formatA11yViolations(c.violations ?? [], a11yThreshold(c.expected));
    // responsive-ui: measured twice, only what stays counts.
    const queue = [...(c.measured ?? [])];
    const page = { waitForTimeout: noop, evaluate: async (_fn: unknown, opts?: unknown) => (opts === undefined ? undefined : (queue.shift() ?? [])) };
    const kept = await measureStable(page as never, { touch: true });
    return kept.length ? kept.map((i) => `${i.kind}: ${i.detail}`).join("\n") : undefined;
}

export async function scoreRules(cases: RuleCase[] = loadRuleCases()): Promise<Record<RuleAgent, AgentScore>> {
    const out = {} as Record<RuleAgent, AgentScore>;
    for (const agent of RULE_AGENTS) out[agent] = { defects: 0, clean: 0, detected: 0, falsePositives: 0, detectionRate: 0, precision: 1, wrong: [] };
    for (const c of cases) {
        const s = out[c.agent];
        const flagged = (await judge(c)) !== undefined;
        if (c.defect) s.defects++;
        else s.clean++;
        if (flagged && c.defect) s.detected++;
        if (flagged && !c.defect) s.falsePositives++;
        if (flagged !== c.defect) s.wrong.push(c.id);
    }
    for (const s of Object.values(out)) {
        s.detectionRate = s.defects ? s.detected / s.defects : 1;
        s.precision = s.detected + s.falsePositives ? s.detected / (s.detected + s.falsePositives) : 1;
    }
    return out;
}
