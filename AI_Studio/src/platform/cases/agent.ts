/**
 * Test Case Generation projects (founder 2026-11-19, SPEC D3 and owner decisions Q4, Q6).
 *
 * A project is one when it is tested by the AI agent only (no code mode) and its saved choice of testing agents includes
 * `test-generation`, alone or with other agents (Q6: such a project does the test-case job only). Its explorations are plan-only:
 * they build the tree and write test cases, and nothing is authored as a script or run. Every place that starts work calls one of:
 *   - caseAgentOptions: an exploration of such a project is made plan-only, whoever starts it (form, schedule, runbook, MCP, CLI);
 *   - refuseTestsInCaseAgentProject: creating test scripts or running tests is refused with a 409 and a sentence.
 * Old test scripts already saved in such a project stay readable; only creating and running them is refused.
 * Mixed projects (agent and code) and code projects are never Test Case Generation projects.
 */
import { createHash } from "node:crypto";
import type { EngineEvent } from "../../engine/context.js";
import type { LlmClient } from "../../engine/llm/provider.js";
import { classifyLlmError, describeLlmError } from "../../engine/llm/errors.js";
import { CASE_GENERATOR_VERSION, SYSTEM, writeCasesFor, type RequirementForCases } from "../../engine/manual/generate.js";
import { FORGOTTEN_KEY } from "./outcome.js";
import { canonicalJson } from "../ai/llm-response-cache.js";
import type { ObjectStore } from "../storage/object-store.js";
import { HttpError } from "../http/http-error.js";
import { projectSetupOf } from "../projects/setup.js";
import type { JobOptions, Repo } from "../repo.js";
import { RequirementStore } from "./requirement-store.js";
import { caseRunOptions } from "../testing-agents/agents.js";

export const CASE_AGENT_PLAN_REFUSED = "This project's agent writes test cases only. Import them into a code project to make test scripts.";
export const CASE_AGENT_RUN_REFUSED = "This project's agent writes test cases only. Test runs belong in a code project.";
/** SPEC R16.2: a Test Case Generation run needs one of its two inputs. */
export const NO_ADDRESS_OR_REQUIREMENTS = "Add the application's address or a requirements document first.";

/** True when the project is a Test Case Generation project (SPEC D3, Q6). An unknown project is not one. */
export async function isCaseAgentProject(repo: Repo, projectId: string): Promise<boolean> {
    const row = repo.getProject(projectId);
    if (!row) return false;
    const modes = projectSetupOf(row).testingModes;
    if (!modes.includes("agent") || modes.includes("code")) return false;
    const chosen = await repo.db.sql.all<{ agent_id: string }>("SELECT agent_id FROM project_testing_agents WHERE project_id = ?", projectId);
    return chosen.some((r) => r.agent_id === "test-generation");
}

/** Refuses (409) to create test scripts or run tests in a Test Case Generation project; `message` says what to do instead. */
export async function refuseTestsInCaseAgentProject(repo: Repo, projectId: string, message: string = CASE_AGENT_RUN_REFUSED): Promise<void> {
    if (await isCaseAgentProject(repo, projectId)) throw new HttpError(409, message);
}

/**
 * An exploration's options for this project: unchanged for other projects; plan-only for a Test Case Generation project, with
 * anything that would create from a plan or run test cases left out.
 */
export async function caseAgentOptions(repo: Repo, projectId: string, options: JobOptions): Promise<JobOptions> {
    if (!(await isCaseAgentProject(repo, projectId))) return options;
    // A schedule's or a runbook's run of such a project is the Test Case Generation agent's (Agent Workspace D1).
    return { ...caseRunOptions(options), agentId: "test-generation" };
}

/**
 * An exploration with no address (SPEC R16, FX25): true when the project is a Test Case Generation project with active requirements, so
 * the run writes its cases from them (`requirementsOnly`); a TCG project with neither is refused (400); other projects get false.
 * Used by every start: the explore route, a schedule and a runbook step.
 */
export async function requirementsOnlyRun(repo: Repo, projectId: string): Promise<boolean> {
    if (!(await isCaseAgentProject(repo, projectId))) return false;
    if (!(await new RequirementStore(repo.db.sql).list(projectId)).some((r) => r.status === "active")) throw new HttpError(400, NO_ADDRESS_OR_REQUIREMENTS);
    return true;
}

/** Requirement batches written at once: the default of the planner's CONCURRENCY (config.ts). */
const BATCHES_AT_ONCE = 3;

/**
 * What lets a run reuse the cases of unchanged requirements: the object store ("Forget what we learned"). Not the AI: cases are shared
 * across every key and model of the project, as the response cache's answers are (owner decision 2026-12-07).
 */
export interface CaseReuse {
    store: ObjectStore;
}

/**
 * A requirement's fingerprint for its cases: everything that goes into writing them (design §5). Equal fingerprints, equal question.
 * 128 bits of sha256 written like a UUID: events are masked when stored (repo.ts addEvent), and a long hex string reads as a token there.
 */
export function requirementFp(r: Omit<RequirementForCases, "id">, platform: string): string {
    const input = { ref: r.ref, title: r.title, description: r.description, acceptanceCriteria: r.acceptanceCriteria, platform, generator: CASE_GENERATOR_VERSION, system: SYSTEM };
    return createHash("sha256").update(canonicalJson(input)).digest("hex").slice(0, 32).replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, "$1-$2-$3-$4-$5");
}

/**
 * The cases the project's latest finished requirements-only run wrote, by requirement fingerprint, and that run's id; none before
 * "Forget what we learned" (case-outcome.ts leaves such runs out too). Only this agent's own runs are read: no other agent's outcome.
 */
async function lastCases(repo: Repo, store: ObjectStore, projectId: string): Promise<{ jobId: string; byFp: Map<string, Array<Record<string, unknown>>> } | undefined> {
    let since: string | undefined;
    try {
        const at = (JSON.parse((await store.getBytes(FORGOTTEN_KEY(projectId))).toString("utf8")) as { at?: unknown }).at;
        since = typeof at === "string" ? at : undefined;
    } catch {
        since = undefined; // never forgotten
    }
    const job = repo.listJobs(projectId).find((j) => j.status === "COMPLETED" && j.options.requirementsOnly === true && !(since && j.createdAt <= since));
    if (!job) return undefined;
    const byFp = new Map<string, Array<Record<string, unknown>>>();
    for (const e of await repo.db.sql.all<{ data_json: string | null }>("SELECT data_json FROM agent_events WHERE job_id = ? AND kind = 'scenario_planned' ORDER BY id", job.id)) {
        try {
            const d = JSON.parse(e.data_json ?? "{}") as Record<string, unknown>;
            if (typeof d.requirementFp === "string") byFp.set(d.requirementFp, [...(byFp.get(d.requirementFp) ?? []), d]);
        } catch {
            /* an unreadable event is not reused */
        }
    }
    return { jobId: job.id, byFp };
}

/**
 * A run from the requirements alone (SPEC R16, owner decision Q7; `requirementsOnly`): the project's active requirements go to the
 * requirements generator (engine/manual/generate.ts), and each case it writes is announced as the run's `scenario_planned` event, which
 * case-outcome.ts reads as the run's test cases (no page; the tree node is the requirement area). Nothing is saved or run here.
 * With `reuse` (not for "Explore everything again"), a requirement whose fingerprint equals one in the latest finished run of this kind
 * gets that run's cases again, announced the same way with `reusedFrom`; only new or changed requirements go to the model. Each event
 * carries its requirement's fingerprint, and one `cases_reused` event says how many requirements were reused and written.
 * The new and changed requirements are written BATCHES_AT_ONCE calls at a time; one that got no case is asked again on its own, and what
 * still got none is named in a warning. Returns how many cases were announced; throws the AI's error only when none was.
 */
export async function writeCasesFromRequirements(repo: Repo, projectId: string, llm: LlmClient, emit: (e: EngineEvent) => void, signal: AbortSignal, reuse?: CaseReuse): Promise<number> {
    const active = (await new RequirementStore(repo.db.sql).list(projectId)).filter((r) => r.status === "active");
    const platform = projectSetupOf(repo.getProject(projectId) ?? {}).platforms[0] ?? "web";
    emit({ stage: "planning", kind: "requirements_read", message: `Writing test cases from ${active.length === 1 ? "1 requirement" : `${active.length} requirements`}` });
    const fpOf = new Map(reuse ? active.map((r) => [r.id, requirementFp(r, platform)]) : []);
    const last = reuse ? await lastCases(repo, reuse.store, projectId) : undefined;
    let n = 0;
    const announce = (data: Record<string, unknown>, priority: string, title: string) => {
        n++;
        const scenarioId = `S-${String(n).padStart(3, "0")}`;
        emit({ stage: "planning", kind: "scenario_planned", message: `${scenarioId} [requirement/${priority}] ${title}`, data: { ...data, scenarioId } });
    };
    const fresh: typeof active = [];
    for (const r of active) {
        const kept = last?.byFp.get(fpOf.get(r.id)!);
        if (!kept) {
            fresh.push(r);
            continue;
        }
        for (const d of kept) announce({ ...d, reusedFrom: last!.jobId }, String(d.priority ?? "medium"), String(d.title ?? ""));
    }
    const refOf = new Map(fresh.map((r) => [r.id, r.ref]));
    const { missed, error } = await writeCasesFor(llm, fresh.map((r) => ({ id: r.id, ref: r.ref, title: r.title, description: r.description, acceptanceCriteria: r.acceptanceCriteria })), { address: null, platform }, {
        concurrency: BATCHES_AT_ONCE,
        signal,
        onCases: (got) => {
            for (const { requirementId, input, testData } of got) {
                const requirementFp = fpOf.get(requirementId);
                announce({ title: input.title, type: input.automation ?? "manual", priority: input.priority, steps: input.steps, testData, area: input.area, requirement: refOf.get(requirementId) ?? "", ...(requirementFp ? { requirementFp } : {}) }, input.priority, input.title);
            }
        },
    });
    // Nothing written at all: the run fails with the AI's own error, as before. Some written: the rest are named and the run goes on.
    if (!n && error !== undefined) throw error;
    if (missed.length) {
        const why = error === undefined ? "The AI wrote nothing usable for them." : describeLlmError(classifyLlmError(error));
        emit({ stage: "planning", kind: "requirements_without_cases", level: "warn", message: `${missed.length === 1 ? "1 requirement got" : `${missed.length} requirements got`} no test case, also when asked again: ${missed.map((r) => r.ref).join(", ")}. ${why} Run again to try them.`, data: { refs: missed.map((r) => r.ref) } });
    }
    if (reuse) {
        const reused = active.length - fresh.length;
        emit({ stage: "planning", kind: "cases_reused", message: `Test cases of ${reused} unchanged requirement${reused === 1 ? "" : "s"} reused; ${fresh.length} written`, data: { reused, generated: fresh.length } });
    }
    return n;
}
