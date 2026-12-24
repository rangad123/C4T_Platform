/**
 * One Azure DevOps work item's triage: read it, mark it Processing, analyse it with the existing triage engine (triage/analyse.ts) against
 * the same Azure DevOps project's recent Bugs, reword it (triage/rewrite.ts), and write the result back to the same work item (writeback.ts)
 * with one comment. The AI is the connection creator's own key (personLlm), metered like a triage run, and only while they may still run
 * this project (AgentStore.ownerMayRun). Errors are thrown for the worker (worker.ts) to retry or fail; AdoTriageFailure means trying again will not help.
 */
import { JobMeter } from "../../engine/llm/metered.js";
import type { LlmClient } from "../../engine/llm/provider.js";
import type { UsageBilling } from "../../engine/llm/usage.js";
import { personLlm } from "../ai/config.js";
import type { Platform } from "../bootstrap.js";
import { projectSetupOf, projectTypeOf } from "../projects/setup.js";
import { LIMIT_REACHED, NO_AI_FOR_TRIAGE } from "../triage/run-routes.js";
import { ACCESS_KEY_OWNER, AgentStore, OPEN_OWNER_ID } from "../runners/agent-store.js";
import { SecretBox } from "../secrets/secrets.js";
import { TriageAiAnswerError } from "../triage/ai.js";
import { analyseBug, type AnalyseResult, type TriageBugInput } from "../triage/analyse.js";
import { rewriteBug, type BugRewrite } from "../triage/rewrite.js";
import type { TriageSettings } from "../triage/types.js";
import { aiSkipReason, usageStoreFor, type UsageStore } from "../ai/usage-store.js";
import { createAdoClient } from "./client.js";
import { BUG_FIELDS, toBugInput } from "./mapping.js";
import { AdoStore, type AdoConnection, type AdoItemResult } from "./store.js";
import { AdoError, type AdoApi, type AdoTarget, type AdoTriageStatus, type AdoWorkItem } from "./types.js";
import { commentReference, fieldSets, missingInformation, planUpdate, statusOps, type FieldSet, type PlanInput } from "./writeback.js";

/** The row is no longer this worker's (its lease ran out and another worker took it, or it was reset): stop without writing. */
export class AdoLeaseLost extends Error {
    constructor() {
        super("Another worker has taken this work item.");
        this.name = "AdoLeaseLost";
    }
}

/** The worker's hold on one queue row (worker.ts). */
export interface AdoLease {
    /** What an earlier attempt of this row kept. */
    saved: AdoItemResult | null;
    /** The row's attempt key (store.AdoItem.attemptKey), named in the comment so it is posted once per triage. */
    attemptKey: string;
    /** Called before each write to Azure DevOps; throws AdoLeaseLost when the row is no longer this worker's. */
    renew(): Promise<void>;
    /** Keeps progress on the row; throws AdoLeaseLost likewise. */
    save(result: AdoItemResult): Promise<void>;
}

/** A failure that trying again does not fix (no AI key, the limit reached, the project is no longer a Bug Triage project). */
export class AdoTriageFailure extends Error {
    constructor(message: string) {
        super(message);
        this.name = "AdoTriageFailure";
    }
}

export const HISTORY_LIMIT = 500;
export const HISTORY_TTL_MS = 10 * 60_000;
export const OWNER_GONE = "The person who connected Azure DevOps can no longer use this project. Remove the connection and connect it again.";
export const NOT_TRIAGE_PROJECT = "The AI Studio project of this connection is no longer a Bug Triage project.";

export interface AdoDeps {
    store: AdoStore;
    usage: UsageStore;
    apiFor(target: AdoTarget): AdoApi;
    /** Whether the person who made the connection may still start triage here (AgentStore.ownerMayRun); their AI key pays for it. */
    ownerMayRun(ownerId: string | null, projectId: string): boolean;
    /** The AI of the person who made the connection. */
    aiFor(ownerId: string | null, projectId: string): Promise<{ llm: LlmClient; billing: UsageBilling; blocked?: string }>;
    /** The Bug Triage project's settings; undefined when it is not (or no longer) one. */
    settingsFor(projectId: string): Promise<TriageSettings | undefined>;
}

export function adoDepsOf(p: Platform, over: Partial<AdoDeps> = {}): AdoDeps {
    return {
        store: new AdoStore(p.sql, new SecretBox(p.config.dataDir, p.config.SECRET_KEY)),
        usage: usageStoreFor(p.db, p.config),
        apiFor: (t) => createAdoClient(t),
        // The shared access key and the open server are no person who can leave a project; no owner at all is refused by personLlm.
        ownerMayRun: (owner, pid) => !owner || owner === ACCESS_KEY_OWNER || owner === OPEN_OWNER_ID || new AgentStore(p.db).ownerMayRun(owner, pid),
        aiFor: (owner, pid) => personLlm(p, owner, pid),
        async settingsFor(pid) {
            const row = await p.sql.get("SELECT * FROM projects WHERE id = ?", pid);
            return (row && projectTypeOf(row) === "triage" && projectSetupOf(row).triageSettings) || undefined;
        },
        ...over,
    };
}

/** `ignored`: the work item is gone or not a Bug (the service hook's Test button sends a made-up id); nothing was done. */
export type TriageOutcome = { status: "Triaged" | "Needs Information"; result: AdoItemResult } | { ignored: string };

// shortcut: per-process memory, so a second API process fetches its own copy; move to a table if several processes triage at once.
const history = new Map<string, { at: number; bugs: Map<string, TriageBugInput> }>();

/** The connection's recent Bugs as the engine reads them, fetched again after HISTORY_TTL_MS. */
async function recentBugs(api: AdoApi, connectionId: string, exclude: number): Promise<Map<string, TriageBugInput>> {
    const hit = history.get(connectionId);
    if (hit && Date.now() - hit.at < HISTORY_TTL_MS) return hit.bugs;
    const ids = await api.recentBugIds(HISTORY_LIMIT, exclude);
    const items = await api.getWorkItems(ids, BUG_FIELDS);
    const bugs = new Map(items.map((wi) => [String(wi.id), toBugInput(wi)]));
    history.set(connectionId, { at: Date.now(), bugs });
    return bugs;
}

const isBug = (wi: AdoWorkItem | undefined): wi is AdoWorkItem => Boolean(wi) && wi!.fields["System.WorkItemType"] === "Bug";
const isConflict = (e: unknown) => e instanceof AdoError && e.status === 412;

/**
 * Writes the AI Triage Status alone. A person saving the new Bug at the same moment makes it 412: read it again and write once more.
 * Undefined when the work item is gone or no longer a Bug.
 */
async function writeStatus(api: AdoApi, item: AdoWorkItem, status: AdoTriageStatus, statusField: string | null, renew: () => Promise<void>): Promise<AdoWorkItem | undefined> {
    await renew();
    try {
        return await api.updateWorkItem(item.id, item.rev, statusOps(status, item, statusField));
    } catch (e) {
        if (!isConflict(e)) throw e;
        const fresh = await api.getWorkItem(item.id);
        if (!isBug(fresh)) return undefined;
        await renew();
        return api.updateWorkItem(fresh.id, fresh.rev, statusOps(status, fresh, statusField));
    }
}

/**
 * Posts the triage's comment unless the work item already has it. An earlier attempt may have posted it and then lost its lease before
 * recording that, and a POST that timed out or answered 5xx may still have been saved by Azure DevOps: the comment's reference line,
 * unique to this triage attempt, is looked for before posting and after such a failure.
 */
async function postCommentOnce(api: AdoApi, id: number, markdown: string, reference: string, renew: () => Promise<void>): Promise<void> {
    await renew();
    if (await api.hasComment(id, reference)) return;
    try {
        await api.addComment(id, markdown);
    } catch (e) {
        if (!(e instanceof AdoError && e.retryable) || !(await api.hasComment(id, reference))) throw e;
    }
}

async function targetOf(deps: AdoDeps, c: AdoConnection): Promise<AdoTarget> {
    const t = await deps.store.target(c.id);
    if (!t) throw new AdoTriageFailure("The Azure DevOps connection was removed.");
    return t;
}

export async function triageWorkItem(deps: AdoDeps, connection: AdoConnection, workItemId: number, lease: AdoLease): Promise<TriageOutcome> {
    // An earlier attempt got as far as the comment (and failed only after it): nothing is written twice.
    if (lease.saved?.done) return { status: lease.saved.done, result: lease.saved };
    const api = deps.apiFor(await targetOf(deps, connection));
    let item = await api.getWorkItem(workItemId);
    if (!isBug(item)) return { ignored: "gone or not a Bug" };

    const settings = await deps.settingsFor(connection.projectId);
    if (!settings) throw new AdoTriageFailure(NOT_TRIAGE_PROJECT);
    if (!deps.ownerMayRun(connection.createdBy, connection.projectId)) throw new AdoTriageFailure(OWNER_GONE);
    const { llm: raw, billing, blocked } = await deps.aiFor(connection.createdBy, connection.projectId);
    if (raw.modelName === "unavailable") throw new AdoTriageFailure(blocked ?? NO_AI_FOR_TRIAGE);
    if (aiSkipReason(deps.usage, connection.projectId, billing)) throw new AdoTriageFailure(LIMIT_REACHED);

    item = await writeStatus(api, item, "Processing", connection.statusField, lease.renew);
    if (!item) return { ignored: "gone or not a Bug" };

    const bugs = await recentBugs(api, connection.id, item.id);
    const others = [...bugs.values()].filter((b) => b.id !== String(item!.id));
    // Only the report as submitted: a Bug triaged before is read without our own wording (mapping.originalPart).
    const bug = toBugInput(item);
    // Bugs triaged at the same time or later compare with this one now, not only after (or if) its own triage succeeds.
    bugs.set(String(item.id), bug);
    const meter = new JobMeter({ backend: deps.usage, jobId: `ado-${connection.id}-${item.id}`, projectId: connection.projectId, billing });
    const llm = meter.wrap(raw);
    let rewrite: BugRewrite | null = null;
    let analysis: AnalyseResult;
    try {
        analysis = await analyseBug({ bug, others, members: [], history: [], settings, llm });
        try {
            rewrite = await rewriteBug(llm, bug, missingInformation(analysis));
        } catch (e) {
            // An unusable rewording leaves the report as written; the analysis still goes back.
            if (!(e instanceof TriageAiAnswerError)) throw e;
        }
    } finally {
        meter.finish();
    }
    if (meter.stop) throw new AdoTriageFailure(LIMIT_REACHED);

    const candidates = new Map(others.map((o) => [o.id, { id: o.number, title: o.title }]));
    // The revision the AI read: on a newer one, a Severity or Priority a person changed meanwhile is theirs (writeback.fieldSets).
    const analysed = item;
    let aiSet: FieldSet[] = lease.saved?.aiSet ?? [];
    // Kept before each write: when it lands but its answer is lost (a retry, or a 412 from our own write), the comment still says which
    // field the AI set and from what, though the field already holds the AI's value.
    const plan = async (wi: AdoWorkItem, r: BugRewrite | null) => {
        const input: PlanInput = { item: wi, analysis, rewrite: r, candidates, api, statusField: connection.statusField, model: llm.modelName, setFields: connection.aiSetsFields, analysedItem: analysed, aiSet };
        aiSet = fieldSets(input);
        if (aiSet.length) await lease.save({ ...lease.saved, aiSet });
        return planUpdate(input);
    };
    let p = await plan(item, rewrite);
    await lease.renew();
    try {
        item = await api.updateWorkItem(item.id, item.rev, p.ops);
    } catch (e) {
        // A person changed the item meanwhile: plan again on their version, once, without rewording. The rewrite was made from the text
        // before their edit, so writing it would undo what they changed; tags, links, the status and the comment still go.
        if (!isConflict(e)) throw e;
        const fresh = await api.getWorkItem(item.id);
        if (!isBug(fresh)) return { ignored: "gone or not a Bug" };
        p = await plan(fresh, null);
        await lease.renew();
        item = await api.updateWorkItem(fresh.id, fresh.rev, p.ops);
    }
    const status = p.status as "Triaged" | "Needs Information";
    const result: AdoItemResult = {
        matches: analysis.matches.length,
        linked: p.linked,
        missingInfo: missingInformation(analysis).length,
        titleRewritten: p.ops.some((o) => o.path === "/fields/System.Title"),
        model: llm.modelName,
    };
    await postCommentOnce(api, item.id, `${p.comment}\n\n${commentReference(item.id, lease.attemptKey)}`, commentReference(item.id, lease.attemptKey), lease.renew);
    await lease.save({ ...result, done: status });
    // Later bugs of this connection compare with this one (its report as submitted).
    bugs.set(String(item.id), toBugInput(item));

    return { status, result: { ...result, done: status } };
}

/** After the last attempt: the work item shows Failed too (best effort; the caller catches). */
export async function markFailed(deps: AdoDeps, connection: AdoConnection, workItemId: number): Promise<void> {
    const api = deps.apiFor(await targetOf(deps, connection));
    const item = await api.getWorkItem(workItemId);
    if (isBug(item)) await writeStatus(api, item, "Failed", connection.statusField, async () => {});
}

/** For tests: forget the cached history. */
export const clearAdoHistory = () => history.clear();
