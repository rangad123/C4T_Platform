/**
 * Azure DevOps bug triage: the shapes every part of the integration shares. A Bug saved in Azure DevOps reaches the webhook
 * (azure-devops/routes.ts), is queued once (store.ts), analysed by the existing triage engine (triage/analyse.ts) against the same Azure
 * DevOps project's earlier bugs, and the results are written back to that same work item (writeback.ts). No copy of a bug is kept here.
 */

/** The AI Triage Status values, kept apart from the work item's own State (New, Active, Resolved, Closed). */
export const ADO_TRIAGE_STATUSES = ["Pending", "Processing", "Triaged", "Needs Information", "Failed"] as const;
export type AdoTriageStatus = (typeof ADO_TRIAGE_STATUSES)[number];

/** The custom field setup.ts creates for the AI Triage Status; null in a connection means status is kept as a tag instead. */
export const ADO_STATUS_FIELD = "Custom.AITriageStatus";

/** Tags the integration adds (never removes a tag a person set). */
export const ADO_TAGS = {
    triaged: "AI Triaged",
    possibleDuplicate: "AI: Possible Duplicate",
    needsInfo: "AI: Needs Information",
    /** Used only when the connection has no status field: "AI Triage: <status>". */
    statusPrefix: "AI Triage: ",
} as const;

/** A work item as the REST API returns it (`$expand=relations`), only the parts the integration reads. */
export interface AdoWorkItem {
    id: number;
    rev: number;
    url: string;
    fields: Record<string, unknown>;
    relations?: Array<{ rel: string; url: string; attributes?: Record<string, unknown> }>;
}

/** One JSON Patch operation of a work item update. */
export type AdoPatchOp = { op: "add" | "replace" | "remove" | "test"; path: string; value?: unknown };

/** What a connection knows to reach one Azure DevOps project. The PAT is only ever held decrypted in memory. */
export interface AdoTarget {
    /** https://dev.azure.com/<organisation> (or an Azure DevOps Server collection URL), no trailing slash. */
    orgUrl: string;
    /** The Azure DevOps project name. */
    project: string;
    pat: string;
}

/** An Azure DevOps answer that was not a success; `retryable` for 429, 5xx and network failures. */
export class AdoError extends Error {
    constructor(
        message: string,
        readonly status: number | null,
        readonly retryable: boolean,
        /** Milliseconds Azure DevOps asked to wait (Retry-After), when it said. */
        readonly retryAfterMs?: number,
    ) {
        super(message);
        this.name = "AdoError";
    }
}

/** The REST calls the integration makes (client.ts). Every method retries 429/5xx itself, honouring Retry-After. */
export interface AdoApi {
    /** One work item with its relations; undefined when it does not exist (404) or was deleted. */
    getWorkItem(id: number): Promise<AdoWorkItem | undefined>;
    /** Several work items with the given fields (batches of 200 inside). */
    getWorkItems(ids: number[], fields: readonly string[]): Promise<AdoWorkItem[]>;
    /** Ids of the project's Bugs, newest first, at most `limit`, never `excludeId`. */
    recentBugIds(limit: number, excludeId?: number): Promise<number[]>;
    /**
     * Applies the patch with a `test` of /rev first, so a person's edit made in between is never overwritten: a changed rev throws
     * AdoError with status 412 (Azure DevOps answers 400 with a rev message; the client turns that into 412).
     */
    updateWorkItem(id: number, rev: number, ops: AdoPatchOp[]): Promise<AdoWorkItem>;
    /**
     * Adds a Markdown comment to the work item's discussion. Sent once: a timeout or 5xx may come after Azure DevOps saved it, so the
     * caller checks hasComment before trying again.
     */
    addComment(id: number, markdown: string): Promise<void>;
    /** Whether a comment of the work item (deleted ones aside) contains `text`. */
    hasComment(id: number, text: string): Promise<boolean>;
    /** The browser address of a work item (…/_workitems/edit/<id>). */
    webUrl(id: number): string;
}

/** What writeback.ts makes from one analysis: the patch for the work item, the comment, and the status it ends with. */
export interface AdoUpdatePlan {
    ops: AdoPatchOp[];
    comment: string;
    status: AdoTriageStatus;
    /** Work item ids linked as Related by this update. No `test /rev` op: updateWorkItem adds it. */
    linked: number[];
}
