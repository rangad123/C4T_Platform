/**
 * Azure DevOps bug triage: the connections (one Azure DevOps project for one Bug Triage project, PAT and hook secret SecretBox-encrypted)
 * and the queue of work items to triage, one row per work item (migration slots 82 and 88). No bug text is stored here: the work item stays in
 * Azure DevOps. Portable SQL on the async `Sql`.
 */
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import type { Row } from "../db/db.js";
import type { SecretBox } from "../secrets/secrets.js";
import type { Sql } from "../db/sql.js";
import type { AdoTarget, AdoTriageStatus } from "./types.js";
import type { FieldSet } from "./writeback.js";

export const ADO_MIGRATION = `CREATE TABLE ado_connections (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    org_url TEXT NOT NULL,
    ado_project TEXT NOT NULL,
    secret_enc TEXT NOT NULL,
    status_field TEXT,
    created_by TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE(org_url, ado_project)
);
CREATE TABLE ado_triage_items (
    id TEXT PRIMARY KEY,
    connection_id TEXT NOT NULL REFERENCES ado_connections(id) ON DELETE CASCADE,
    work_item_id INTEGER NOT NULL,
    status TEXT NOT NULL DEFAULT 'Pending',
    attempts INTEGER NOT NULL DEFAULT 0,
    next_attempt_at TEXT NOT NULL,
    claimed_at TEXT,
    last_error TEXT,
    result_json TEXT,
    attempt_key TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE(connection_id, work_item_id)
);
CREATE INDEX idx_ado_items_due ON ado_triage_items(status, next_attempt_at);`;

/**
 * Slot 88: whether the AI may set Severity and Priority (off until a person turns it on), and whether the last setup found no Bug type in
 * the project's process (the Basic process), so the panel can warn that nothing there can be triaged.
 */
export const ADO_FIELDS_MIGRATION = `ALTER TABLE ado_connections ADD COLUMN ai_sets_fields INTEGER NOT NULL DEFAULT 0;
ALTER TABLE ado_connections ADD COLUMN bug_type_missing INTEGER NOT NULL DEFAULT 0;`;

/** A worker holds a claimed row this long; after it the row is taken again (a process that died mid-way). */
export const LEASE_MS = 5 * 60_000;
export const MAX_ATTEMPTS = 5;
/** Shown for a row whose last lease ran out on its last attempt. */
export const LEASE_LOST = "Stopped: no progress for 5 minutes on the last attempt.";

/** A connection as every API answer shows it: never the PAT or the hook secret. */
export interface AdoConnection {
    id: string;
    projectId: string;
    orgUrl: string;
    adoProject: string;
    statusField: string | null;
    /** The AI sets Severity and Priority on the work item (writeback.fieldSets); off by default. */
    aiSetsFields: boolean;
    /** The last setup found no Bug type in the project's process (Basic): no work item there can be triaged. */
    bugTypeMissing: boolean;
    createdBy: string | null;
    createdAt: string;
    updatedAt: string;
}

/** What only the worker and the webhook check hold in memory. */
interface Secrets {
    pat: string;
    hookSecret: string;
}

/** What a triage stores per work item: counts, linked ids and the model, never bug text. */
export interface AdoItemResult {
    /** Set once the comment is posted (with the status the triage ends with): a retry after that finishes without writing again. */
    done?: "Triaged" | "Needs Information";
    matches?: number;
    linked?: number[];
    missingInfo?: number;
    titleRewritten?: boolean;
    model?: string;
    /** The Severity and Priority this triage set (values only, no bug text), kept before the write so a retry still reports them. */
    aiSet?: FieldSet[];
}

export interface AdoItem {
    id: string;
    connectionId: string;
    workItemId: number;
    status: AdoTriageStatus;
    attempts: number;
    nextAttemptAt: string;
    lastError: string | null;
    result: AdoItemResult | null;
    /**
     * Names this triage in its comment (writeback.commentReference), so a retry of it finds the comment already posted. Kept through
     * retries and Retry of a Failed row; a manual re-triage gets a new one and so posts one new comment.
     */
    attemptKey: string;
    createdAt: string;
    updatedAt: string;
}

const nowIso = (t = Date.now()) => new Date(t).toISOString();
const sha = (s: string) => createHash("sha256").update(s).digest();
const newAttemptKey = () => randomBytes(8).toString("hex");

const toConnection = (r: Row): AdoConnection => ({
    id: r.id,
    projectId: r.project_id,
    orgUrl: r.org_url,
    adoProject: r.ado_project,
    statusField: r.status_field ?? null,
    aiSetsFields: Boolean(Number(r.ai_sets_fields ?? 0)),
    bugTypeMissing: Boolean(Number(r.bug_type_missing ?? 0)),
    createdBy: r.created_by ?? null,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
});

const toItem = (r: Row): AdoItem => ({
    id: r.id,
    connectionId: r.connection_id,
    workItemId: Number(r.work_item_id),
    status: r.status,
    attempts: Number(r.attempts),
    nextAttemptAt: r.next_attempt_at,
    lastError: r.last_error ?? null,
    result: r.result_json ? (JSON.parse(r.result_json) as AdoItemResult) : null,
    attemptKey: r.attempt_key ?? r.id,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
});

export class AdoStore {
    constructor(
        private readonly sql: Sql,
        private readonly secrets: SecretBox,
    ) {}

    /** A new connection and its hook secret, which is returned only here (shown once). */
    async create(c: { projectId: string; orgUrl: string; adoProject: string; pat: string; createdBy: string | null }): Promise<{ connection: AdoConnection; hookSecret: string }> {
        const id = randomUUID();
        const hookSecret = randomBytes(24).toString("base64url");
        const t = nowIso();
        await this.sql.run(
            "INSERT INTO ado_connections (id, project_id, org_url, ado_project, secret_enc, status_field, created_by, created_at, updated_at) VALUES (?,?,?,?,?,NULL,?,?,?)",
            id, c.projectId, c.orgUrl, c.adoProject, this.secrets.encrypt({ pat: c.pat, hookSecret } satisfies Secrets), c.createdBy, t, t,
        );
        return { connection: (await this.get(id))!, hookSecret };
    }

    async get(id: string): Promise<AdoConnection | undefined> {
        const r = await this.sql.get("SELECT * FROM ado_connections WHERE id = ?", id);
        return r ? toConnection(r) : undefined;
    }

    async list(projectId: string): Promise<AdoConnection[]> {
        return (await this.sql.all("SELECT * FROM ado_connections WHERE project_id = ? ORDER BY created_at", projectId)).map(toConnection);
    }

    /** Whether any AI Studio project is connected to this Azure DevOps project: two connections would triage each Bug twice. */
    async exists(orgUrl: string, adoProject: string): Promise<boolean> {
        return Boolean(await this.sql.get("SELECT 1 FROM ado_connections WHERE LOWER(org_url) = LOWER(?) AND LOWER(ado_project) = LOWER(?)", orgUrl, adoProject));
    }

    async remove(projectId: string, id: string): Promise<boolean> {
        return (await this.sql.run("DELETE FROM ado_connections WHERE id = ? AND project_id = ?", id, projectId)).changes > 0;
    }

    /** What a setup found: the status field in use, and whether the process has no Bug type. */
    async setSetup(id: string, field: string | null, bugTypeMissing: boolean): Promise<void> {
        await this.sql.run("UPDATE ado_connections SET status_field = ?, bug_type_missing = ?, updated_at = ? WHERE id = ?", field, bugTypeMissing ? 1 : 0, nowIso(), id);
    }

    async setAiSetsFields(id: string, on: boolean): Promise<void> {
        await this.sql.run("UPDATE ado_connections SET ai_sets_fields = ?, updated_at = ? WHERE id = ?", on ? 1 : 0, nowIso(), id);
    }

    /** The decrypted target of a connection, for the Azure DevOps client only. */
    async target(id: string): Promise<AdoTarget | undefined> {
        const r = await this.sql.get("SELECT org_url, ado_project, secret_enc FROM ado_connections WHERE id = ?", id);
        return r ? { orgUrl: r.org_url, project: r.ado_project, pat: this.secrets.decrypt<Secrets>(r.secret_enc).pat } : undefined;
    }

    /** The hook secret, only for setup.ts to put into the service hook it creates (never into an answer). */
    async hookSecret(id: string): Promise<string | undefined> {
        const r = await this.sql.get("SELECT secret_enc FROM ado_connections WHERE id = ?", id);
        return r ? this.secrets.decrypt<Secrets>(r.secret_enc).hookSecret : undefined;
    }

    /** The connection when `given` is its hook secret (compared in constant time over hashes), else undefined. */
    async byHookSecret(id: string, given: string): Promise<AdoConnection | undefined> {
        const r = await this.sql.get("SELECT * FROM ado_connections WHERE id = ?", id);
        // Hashing an unknown id's attempt too keeps the answer's timing the same.
        const want = r ? this.secrets.decrypt<Secrets>(r.secret_enc).hookSecret : randomBytes(24).toString("base64url");
        return r && timingSafeEqual(sha(given), sha(want)) ? toConnection(r) : undefined;
    }

    /** Queues a work item once; a second delivery of the same item is a duplicate and changes nothing. */
    async enqueue(connectionId: string, workItemId: number): Promise<{ duplicate: boolean }> {
        const t = nowIso();
        const r = await this.sql.run(
            "INSERT INTO ado_triage_items (id, connection_id, work_item_id, status, attempts, next_attempt_at, attempt_key, created_at, updated_at) VALUES (?,?,?,'Pending',0,?,?,?,?) ON CONFLICT (connection_id, work_item_id) DO NOTHING",
            randomUUID(), connectionId, workItemId, t, newAttemptKey(), t, t,
        );
        return { duplicate: r.changes === 0 };
    }

    /**
     * Rows whose lease ran out on their last attempt become Failed; returned so the worker can show Failed on the work item too.
     */
    async failLost(now = Date.now()): Promise<Array<{ workItemId: number; connection: AdoConnection }>> {
        const t = nowIso(now);
        const stale = nowIso(now - LEASE_MS);
        const rows = await this.sql.all("SELECT * FROM ado_triage_items WHERE status = 'Processing' AND claimed_at < ? AND attempts >= ?", stale, MAX_ATTEMPTS);
        const out: Array<{ workItemId: number; connection: AdoConnection }> = [];
        for (const r of rows) {
            // Guarded by the row's own claim, so a row renewed meanwhile is left alone.
            const done = await this.sql.run("UPDATE ado_triage_items SET status = 'Failed', claimed_at = NULL, last_error = ?, updated_at = ? WHERE id = ? AND status = 'Processing' AND claimed_at = ?", LEASE_LOST, t, r.id, r.claimed_at);
            const conn = done.changes ? await this.get(r.connection_id) : undefined;
            if (conn) out.push({ workItemId: Number(r.work_item_id), connection: conn });
        }
        return out;
    }

    /**
     * Takes the next due row with a lease: a Pending row whose time has come, or a Processing row whose lease ran out before its last
     * attempt (its process died). `claimedAt` is this worker's claim: every later write of the row names it (see renew). Undefined when none is due.
     */
    async claimNext(now = Date.now()): Promise<(AdoItem & { claimedAt: string; connection: AdoConnection }) | undefined> {
        const t = nowIso(now);
        const stale = nowIso(now - LEASE_MS);
        return this.sql.tx(async (s) => {
            const due = (a: string) => `((${a}status = 'Pending' AND ${a}next_attempt_at <= ?) OR (${a}status = 'Processing' AND ${a}claimed_at < ? AND ${a}attempts < ${MAX_ATTEMPTS}))`;
            const r = await s.get(`SELECT i.id FROM ado_triage_items i WHERE ${due("i.")} ORDER BY i.next_attempt_at, i.created_at LIMIT 1`, t, stale);
            if (!r) return undefined;
            // Guarded by the same condition, so two workers never both take a row.
            const took = await s.run(
                `UPDATE ado_triage_items SET status = 'Processing', claimed_at = ?, attempts = attempts + 1, updated_at = ? WHERE id = ? AND ${due("")}`,
                t, t, r.id, t, stale,
            );
            if (!took.changes) return undefined;
            const row = (await s.get("SELECT * FROM ado_triage_items WHERE id = ?", r.id))!;
            const conn = (await s.get("SELECT * FROM ado_connections WHERE id = ?", row.connection_id))!;
            return { ...toItem(row), claimedAt: t, connection: toConnection(conn) };
        });
    }

    /**
     * Extends this worker's lease before a write to Azure DevOps. Answers the new claim, or undefined when the row is no longer this
     * worker's (its lease ran out and another worker took it, or it was reset): then the worker must stop without writing.
     */
    async renew(itemId: string, claim: string, now = Date.now()): Promise<string | undefined> {
        // A claim is unique per renewal even within one millisecond, so an old claim never matches again.
        let t = nowIso(now);
        if (t <= claim) t = nowIso(Date.parse(claim) + 1);
        const r = await this.sql.run("UPDATE ado_triage_items SET claimed_at = ?, updated_at = ? WHERE id = ? AND status = 'Processing' AND claimed_at = ?", t, t, itemId, claim);
        return r.changes ? t : undefined;
    }

    /** Keeps what a triage has done so far (still Processing), under this worker's claim; false when the claim was lost. */
    async progress(itemId: string, claim: string, result: AdoItemResult): Promise<boolean> {
        const r = await this.sql.run("UPDATE ado_triage_items SET result_json = ?, updated_at = ? WHERE id = ? AND status = 'Processing' AND claimed_at = ?", JSON.stringify(result), nowIso(), itemId, claim);
        return r.changes > 0;
    }

    /** Pushes a claimed row back to Pending for a later attempt; false when the claim was lost. */
    async retryLater(itemId: string, claim: string, delayMs: number, error: string): Promise<boolean> {
        const t = Date.now();
        const r = await this.sql.run(
            "UPDATE ado_triage_items SET status = 'Pending', claimed_at = NULL, next_attempt_at = ?, last_error = ?, updated_at = ? WHERE id = ? AND status = 'Processing' AND claimed_at = ?",
            nowIso(t + delayMs), error, nowIso(t), itemId, claim,
        );
        return r.changes > 0;
    }

    /** Ends a claimed row; false when the claim was lost (another worker owns the row now). */
    async finish(itemId: string, claim: string, status: Exclude<AdoTriageStatus, "Pending" | "Processing">, result: AdoItemResult | null, error: string | null = null): Promise<boolean> {
        const r = await this.sql.run(
            "UPDATE ado_triage_items SET status = ?, claimed_at = NULL, result_json = COALESCE(?, result_json), last_error = ?, updated_at = ? WHERE id = ? AND status = 'Processing' AND claimed_at = ?",
            status, result ? JSON.stringify(result) : null, error, nowIso(), itemId, claim,
        );
        return r.changes > 0;
    }

    async forget(itemId: string, claim: string): Promise<void> {
        await this.sql.run("DELETE FROM ado_triage_items WHERE id = ? AND claimed_at = ?", itemId, claim);
    }

    /**
     * Queues a work item again from the start (manual re-triage) under a new attempt key, adding the row when it was never delivered. False while it is being
     * triaged (Processing): resetting then would let a second worker write over the first.
     */
    async reset(connectionId: string, workItemId: number): Promise<boolean> {
        const t = nowIso();
        const changed = await this.sql.run(
            "UPDATE ado_triage_items SET status = 'Pending', attempts = 0, next_attempt_at = ?, claimed_at = NULL, last_error = NULL, result_json = NULL, attempt_key = ?, updated_at = ? WHERE connection_id = ? AND work_item_id = ? AND status <> 'Processing'",
            t, newAttemptKey(), t, connectionId, workItemId,
        );
        if (changed.changes) return true;
        if (await this.item(connectionId, workItemId)) return false;
        await this.enqueue(connectionId, workItemId);
        return true;
    }

    /** A Failed row queued again; false when the row is not Failed (or not this connection's). */
    async retryFailed(connectionId: string, itemId: string): Promise<boolean> {
        const t = nowIso();
        const r = await this.sql.run(
            "UPDATE ado_triage_items SET status = 'Pending', attempts = 0, next_attempt_at = ?, claimed_at = NULL, last_error = NULL, updated_at = ? WHERE id = ? AND connection_id = ? AND status = 'Failed'",
            t, t, itemId, connectionId,
        );
        return r.changes > 0;
    }

    async items(connectionId: string, limit = 50): Promise<AdoItem[]> {
        return (await this.sql.all("SELECT * FROM ado_triage_items WHERE connection_id = ? ORDER BY updated_at DESC, created_at DESC LIMIT ?", connectionId, limit)).map(toItem);
    }

    async itemById(connectionId: string, itemId: string): Promise<AdoItem | undefined> {
        const r = await this.sql.get("SELECT * FROM ado_triage_items WHERE connection_id = ? AND id = ?", connectionId, itemId);
        return r ? toItem(r) : undefined;
    }

    async item(connectionId: string, workItemId: number): Promise<AdoItem | undefined> {
        const r = await this.sql.get("SELECT * FROM ado_triage_items WHERE connection_id = ? AND work_item_id = ?", connectionId, workItemId);
        return r ? toItem(r) : undefined;
    }
}
