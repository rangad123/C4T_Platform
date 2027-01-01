/**
 * The Agent Workspace on the web side (src/platform/testing-agents/workspace-routes.ts; .scratch/agent-workspace/SPEC.md). A project has it when it
 * is tested by the AI agent alone and its agents are chosen (the same rule as the server's agent-workspace.ts workspaceAgents): its landing
 * is the Workspace and each agent has its own page. Every other project keeps its Dashboard.
 */
import type { Job, PreflightResult } from "../../api";
import { isPreflightBlocked } from "../../../../src/engine/preflight/types.js";
import type { Tone } from "../../lib/labels";
import { friendlyError, isActive, runningLabel } from "../../lib/labels";
import { relativeTime } from "../../lib/format";
import { pagesNotChecked } from "../../../../src/platform/testing-agents/rule-based.js";
import { useFetch } from "../../lib/hooks";
import type { AgentId } from "../testing-agents/testing-agents";

export type AgentStatus = "not-run" | "running" | "done" | "stopped" | "failed" | "needs-input" | "not-started";

/** One card: GET /api/projects/:id/workspace `agents[]`. */
export interface WorkspaceAgent {
    id: AgentId;
    name: string;
    summary: string;
    status: AgentStatus;
    /** What it cannot run without, as sentences (status needs-input). */
    needs: string[];
    runs: number;
    lastRun: Job | null;
    headline: string | null;
}
export interface WorkspaceAnswer {
    workspace: boolean;
    agents: WorkspaceAgent[];
}

/** True when a project of these modes and this agent choice (GET /testing-agents) has the Workspace. */
export const hasWorkspace = (modes: readonly string[], agents: { applies: boolean; source: string } | undefined): boolean => modes.includes("agent") && !modes.includes("code") && agents?.applies === true && agents.source === "chosen";

/** One of an agent's runs as its Runs list answers it: a check agent's run with its own one line (what that run found) and what it reused in one line. */
export type AgentRun = Job & { headline?: string | null; reuseLine?: string | null };

/** What the status of one run is, by the CONTRACT's status rules (the card's words; agent-workspace.ts agentStatusOf). */
export const runStatusOf = (job: Pick<Job, "status" | "error" | "cancelled">): AgentStatus =>
    isActive(job.status) ? "running" : job.status !== "FAILED" ? "done" : job.error === "Cancelled" || job.cancelled ? "stopped" : isPreflightBlocked(job.error) ? "not-started" : "failed";

/** A run's checks before it started (preflight), when it has them. */
export const preflightOf = (job: Pick<Job, "progress"> | null | undefined): PreflightResult | undefined => job?.progress?.preflight;

/**
 * True when a run has results to show. A run that failed before its checks ran still lists the pages it explored as "not checked" and its
 * tests as 0, which says nothing. Layout and localization checks make no test script, so their headline says whether they found anything.
 */
export function hasResults(job: AgentRun): boolean {
    if (!job.headline) return false;
    if (runStatusOf(job) === "done" || job.agentId === "responsive-ui") return true;
    if (job.agentId === "localization") return !job.headline.startsWith("Nothing to review, 0 pages");
    const c = job.counters;
    // "failed" too: a run that breaks between batches has kept the results of the ones before, and its counters are still 0.
    return ["running", "done", "failed"].includes(job.progress.validation) || c.testsValidated + c.testsFailedValidation + c.testsNeedingReview > 0;
}

/** The checks before the run: shown before a run, and on a run that did not start. */
export const NOT_STARTED_HELP = "A check before the run found something missing. Nothing was tested and no AI was used.";

/** Each run status word, explained (the Runs list's key). */
export const RUN_STATUS_HELP: Partial<Record<AgentStatus, string>> = {
    running: "The run is going now.",
    done: "The run finished; what it found is part of the agent's outcome.",
    stopped: "Someone stopped the run; what it found before then is kept.",
    failed: "The run stopped with a problem; the reason is on its page. What it found before then is kept.",
    "not-started": NOT_STARTED_HELP,
};

/** A run that finished but could not check some of its pages, explained (its badge: "Done, 2 pages not checked"). */
export const PARTLY_CHECKED_HELP = "The run finished, but some pages could not be checked in some languages; which ones and why is on its page. What it found is part of the agent's outcome.";

/** The help for one run's badge: its status's, or the partly checked one. */
export const runHelp = (job: Pick<Job, "status" | "error">, s: AgentStatus): string | undefined =>
    job.status === "QUEUED" ? QUEUED_HELP : s === "done" && pagesNotChecked(job.error) ? PARTLY_CHECKED_HELP : RUN_STATUS_HELP[s];

/** A queued run, explained: what it waits for. */
export const QUEUED_HELP = "Nothing has started this run yet: it waits for the AI Studio worker, or for your runner when runs go to runners. It starts as soon as one is free.";

/** Why the agent's newest run failed, in the words its run page uses; null unless its status is Failed with a reason. */
export function failedWhy(a: Pick<WorkspaceAgent, "status" | "lastRun">): string | null {
    const e = a.status === "failed" || a.status === "not-started" ? a.lastRun?.error : null;
    return e && e !== "Cancelled" ? friendlyError(e).body : null;
}

/** An agent's result line that leaves something to do (each agent writes its own: platform/agent-outcomes, `headline`). */
const FOUND = /\bto (fix|review|check)\b|\bha(s|ve) a problem\b|\bproblems? in \d|^Problems: |\blayout (issue|problem)|\bnot verified yet\b|\bstill open\b|^Not fully tested\b|\blooks? different\b/;
/** A result line that says part of it, or all of it, has no answer. */
const UNANSWERED = /\bnot checked\b|^Nothing was checked\b|^No API call was tested\b|without a clear answer/;

/** The Workspace's groups, each agent in one of them: something to do, a result (or a run going), never run. */
export type AgentGroup = "attention" | "other" | "not-run";
export function groupOf(a: Pick<WorkspaceAgent, "status" | "lastRun" | "headline">): AgentGroup {
    // One that misses an input and never ran is still not run yet: its line says what it needs.
    if (a.status === "not-run" || (a.status === "needs-input" && !a.lastRun)) return "not-run";
    if (a.status === "failed" || a.status === "not-started" || a.status === "needs-input") return "attention";
    if (a.status === "running") return "other";
    const line = a.headline ?? "";
    const partly = a.status === "done" && a.lastRun?.status === "PARTIALLY_COMPLETED";
    if (pagesNotChecked(a.lastRun?.error) || (partly && UNANSWERED.test(line))) return "attention";
    return !/^(nothing|no) /i.test(line) && (partly || FOUND.test(line)) ? "attention" : "other";
}

/** The status as the card says it (SPEC §1): Not run yet, Running n%, Done (when), Stopped (what it found is kept), Failed, Needs input. */
export function statusWords(a: Pick<WorkspaceAgent, "status" | "lastRun">): { label: string; tone: Tone } {
    const run = a.lastRun;
    switch (a.status) {
        case "running":
            return run ? { label: runningLabel(run), tone: run.status === "QUEUED" ? "neutral" : "info" } : { label: "Running 0%", tone: "info" };
        case "done": {
            // A run that finished without checking every page says how many it did not (the run's own note, rule-based.ts pagesNotCheckedNote).
            const missed = pagesNotChecked(run?.error);
            return missed ? { label: `Done, ${missed === 1 ? "1 page" : `${missed} pages`} not checked`, tone: "warning" } : { label: `Done ${relativeTime(run?.finishedAt ?? run?.createdAt)}`, tone: "success" };
        }
        case "stopped":
            return { label: "Stopped, what it found is kept", tone: "warning" };
        case "failed":
            return { label: "Failed", tone: "danger" };
        case "not-started":
            // The person's own settings or inputs: theirs to fix (warning); the computer or environment: the platform's (danger).
            return { label: "Did not start", tone: preflightOf(run)?.blockedBy === "user" ? "warning" : "danger" };
        case "needs-input":
            return { label: "Needs input", tone: "warning" };
        default:
            return { label: "Not run yet", tone: "neutral" };
    }
}

/** An agent's runs, newest first, polled while one goes. */
export const useAgentRuns = (projectId: string, agentId: string) => useFetch<Job[]>(`/projects/${projectId}/workspace/${agentId}/runs`, (d) => (d?.some((j) => isActive(j.status)) ? 2000 : null));
