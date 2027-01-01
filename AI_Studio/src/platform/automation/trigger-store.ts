/**
 * Deploy trigger tokens: a pipeline's credential for "run this project's tests now". The token is shown once when it is made
 * and only its SHA-256 hash is stored (a token is 32 random bytes, so a plain hash is enough: there is nothing to guess).
 * The tables are part of migration slot 12 (see healing-store.ts).
 */
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import type { Db } from "../db/db.js";
import type { SecretBox } from "../secrets/secrets.js";

export const TRIGGERS_SQL = `
CREATE TABLE trigger_tokens (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    label TEXT,
    token_hash TEXT NOT NULL UNIQUE,      -- SHA-256 of the token; the token itself is never stored
    hint TEXT NOT NULL,                   -- last 4 characters, to tell tokens apart in a list
    allow_url INTEGER NOT NULL DEFAULT 0, -- may the pipeline send a different address for the run?
    created_at TEXT NOT NULL,
    last_used_at TEXT,
    last_run_at INTEGER,                  -- epoch ms of the last accepted run: the per-token rate limit
    revoked_at TEXT
);
CREATE INDEX idx_trigger_tokens_project ON trigger_tokens(project_id);
CREATE TABLE trigger_runs (
    job_id TEXT PRIMARY KEY REFERENCES generation_jobs(id) ON DELETE CASCADE,
    token_id TEXT NOT NULL REFERENCES trigger_tokens(id) ON DELETE CASCADE,
    commit_sha TEXT,
    environment TEXT,
    callback_enc TEXT,                    -- SecretBox-encrypted callback URL (it may carry a secret); never returned
    callback_state TEXT NOT NULL,         -- none | pending | sending | sent | failed
    callback_detail TEXT,
    created_at TEXT NOT NULL
);
CREATE INDEX idx_trigger_runs_token ON trigger_runs(token_id);
`;

export const TOKEN_PREFIX = "aitt_";
/** What a token (or job id) in a URL may look like. Anything else is not a trigger route at all. */
const TOKEN_CHARS = "[A-Za-z0-9_-]{16,128}";
const RUN_ROUTE = new RegExp(`^/api/triggers/${TOKEN_CHARS}/run$`);
const STATUS_ROUTE = new RegExp(`^/api/triggers/${TOKEN_CHARS}/status/[A-Za-z0-9-]{1,64}$`);
/** GitHub's webhook for a connected repository: the address's token and the delivery's signature are its credentials (code-host/webhook.ts). */
const CODE_HOST_HOOK_ROUTE = new RegExp(`^/api/code-host/github/${TOKEN_CHARS}$`);

/**
 * The ONLY requests that may skip the API key: POST /api/triggers/<token>/run, GET /api/triggers/<token>/status/<job> and
 * POST /api/code-host/github/<token> (G2's webhook, which also needs the delivery's signature).
 * `decodedPath` is the path after percent-decoding and without the query, exactly what the router will act on; the match is
 * anchored and exact (no prefix, no case folding, no trailing slash), so path tricks fall through to the key check.
 */
export function isTriggerTokenRoute(method: string, decodedPath: string): boolean {
    return (method === "POST" && (RUN_ROUTE.test(decodedPath) || CODE_HOST_HOOK_ROUTE.test(decodedPath))) || (method === "GET" && STATUS_ROUTE.test(decodedPath));
}

/** For request logs: the token in a trigger, code-host webhook or inbound-mail address is a credential and must never be written down. */
export const redactTriggerUrl = (url: string): string => url.replace(/(\/api\/(?:triggers|code-host\/github|inbound-mail)\/)[^/?#]+/i, "$1[token]");

export const hashToken = (token: string): string => createHash("sha256").update(token).digest("hex");
export const newToken = (): string => TOKEN_PREFIX + randomBytes(32).toString("base64url");

export interface TriggerToken {
    id: string;
    projectId: string;
    label: string | null;
    hint: string;
    allowUrl: boolean;
    createdAt: string;
    lastUsedAt: string | null;
    lastRunAt: number | null;
    revokedAt: string | null;
    /** Who made it (migration 55), whose runner runs its runs; null for a token made before (its runs are refused with a sentence). */
    createdBy: string | null;
    /** The testing agent its runs start in an Agent Workspace project (migration 76); null: as runAgentOf picks (testing-agents.ts). */
    agentId: string | null;
}

const toToken = (r: Record<string, any>): TriggerToken => ({
    id: r.id,
    projectId: r.project_id,
    label: r.label,
    hint: r.hint,
    allowUrl: Boolean(r.allow_url),
    createdAt: r.created_at,
    lastUsedAt: r.last_used_at,
    lastRunAt: r.last_run_at,
    revokedAt: r.revoked_at,
    createdBy: r.created_by ?? null,
    agentId: r.agent_id ?? null,
});

export interface TriggerRunRow {
    jobId: string;
    tokenId: string;
    commit: string | null;
    environment: string | null;
    callbackState: "none" | "pending" | "sending" | "sent" | "failed";
    callbackDetail: string | null;
    createdAt: string;
}

export class TriggerStore {
    constructor(
        private readonly db: Db,
        private readonly secrets: SecretBox,
        private readonly clock: () => number = Date.now,
    ) {}

    /** The only moment the plaintext token exists on the server side: it is returned here and never kept. */
    create(projectId: string, input: { label?: string; allowUrl?: boolean; createdBy?: string | null; agentId?: string | null }): { token: string; record: TriggerToken } {
        const token = newToken();
        const id = randomUUID();
        this.db.run(
            "INSERT INTO trigger_tokens (id, project_id, label, token_hash, hint, allow_url, created_at, created_by, agent_id) VALUES (?,?,?,?,?,?,?,?,?)",
            id, projectId, input.label?.trim() || null, hashToken(token), token.slice(-4), input.allowUrl ? 1 : 0, new Date(this.clock()).toISOString(), input.createdBy ?? null, input.agentId ?? null,
        );
        return { token, record: this.get(id)! };
    }

    get(id: string): TriggerToken | undefined {
        const r = this.db.get("SELECT * FROM trigger_tokens WHERE id = ?", id);
        return r ? toToken(r) : undefined;
    }

    list(projectId: string): TriggerToken[] {
        return this.db.all(`SELECT * FROM trigger_tokens WHERE project_id = ? ORDER BY created_at DESC, ${this.db.dialect.insertionOrder()} DESC`, projectId).map(toToken);
    }

    /** Revoking keeps the row (so earlier runs still say which token started them); the token stops working at once. */
    revoke(projectId: string, id: string): boolean {
        return Number(this.db.run("UPDATE trigger_tokens SET revoked_at = ? WHERE id = ? AND project_id = ? AND revoked_at IS NULL", new Date(this.clock()).toISOString(), id, projectId).changes) === 1;
    }

    /** The live token record for a presented token, or undefined (unknown and revoked look the same). Hash compared in constant time. */
    find(presented: string): TriggerToken | undefined {
        const hash = hashToken(presented);
        const r = this.db.get("SELECT * FROM trigger_tokens WHERE token_hash = ?", hash);
        if (!r) return undefined;
        const a = Buffer.from(hash, "hex");
        const b = Buffer.from(String(r.token_hash), "hex");
        if (a.length !== b.length || !timingSafeEqual(a, b)) return undefined;
        return r.revoked_at ? undefined : toToken(r);
    }

    /** Milliseconds until this token may start another run (0 = now). */
    waitMs(t: TriggerToken, minGapMs: number): number {
        return t.lastRunAt === null ? 0 : Math.max(0, t.lastRunAt + minGapMs - this.clock());
    }

    /** Take the token's run slot. Atomic: of two simultaneous requests only one gets it. */
    claimSlot(id: string, minGapMs: number): boolean {
        const now = this.clock();
        return Number(this.db.run("UPDATE trigger_tokens SET last_run_at = ?, last_used_at = ? WHERE id = ? AND revoked_at IS NULL AND (last_run_at IS NULL OR last_run_at <= ?)", now, new Date(now).toISOString(), id, now - minGapMs).changes) === 1;
    }

    touch(id: string): void {
        this.db.run("UPDATE trigger_tokens SET last_used_at = ? WHERE id = ?", new Date(this.clock()).toISOString(), id);
    }

    addRun(input: { jobId: string; tokenId: string; commit?: string; environment?: string; callbackUrl?: string }): void {
        this.db.run(
            "INSERT INTO trigger_runs (job_id, token_id, commit_sha, environment, callback_enc, callback_state, created_at) VALUES (?,?,?,?,?,?,?)",
            input.jobId, input.tokenId, input.commit ?? null, input.environment ?? null, input.callbackUrl ? this.secrets.encrypt({ url: input.callbackUrl }) : null, input.callbackUrl ? "pending" : "none", new Date(this.clock()).toISOString(),
        );
    }

    getRun(jobId: string): TriggerRunRow | undefined {
        const r = this.db.get("SELECT * FROM trigger_runs WHERE job_id = ?", jobId);
        return r ? { jobId: r.job_id, tokenId: r.token_id, commit: r.commit_sha, environment: r.environment, callbackState: r.callback_state, callbackDetail: r.callback_detail, createdAt: r.created_at } : undefined;
    }

    /** Take the right to deliver this run's callback (once, even with several workers). Returns the URL, or undefined. */
    claimCallback(jobId: string): string | undefined {
        const r = this.db.get<{ callback_enc: string | null }>("SELECT callback_enc FROM trigger_runs WHERE job_id = ? AND callback_state = 'pending'", jobId);
        if (!r?.callback_enc) return undefined;
        if (Number(this.db.run("UPDATE trigger_runs SET callback_state = 'sending' WHERE job_id = ? AND callback_state = 'pending'", jobId).changes) !== 1) return undefined;
        return this.secrets.decrypt<{ url: string }>(r.callback_enc).url;
    }

    /**
     * Start-up: the finished runs whose callback a stopped process never sent, or was still sending, become "pending" again and are returned
     * (owner 2026-12-24). One left "sending" may have arrived already: the receiver tells the copy by its deliveryId.
     */
    takeBackUnsent(finished: readonly string[]): string[] {
        const ids = this.db.all<{ job_id: string }>(`SELECT r.job_id FROM trigger_runs r JOIN generation_jobs j ON j.id = r.job_id WHERE r.callback_state IN ('pending','sending') AND j.status IN (${finished.map((s) => `'${s.replace(/[^A-Z_]/g, "")}'`).join(",")})`).map((r) => r.job_id);
        for (const id of ids) this.db.run("UPDATE trigger_runs SET callback_state = 'pending' WHERE job_id = ? AND callback_state = 'sending'", id);
        return ids;
    }

    finishCallback(jobId: string, ok: boolean, detail?: string): void {
        this.db.run("UPDATE trigger_runs SET callback_state = ?, callback_detail = ? WHERE job_id = ?", ok ? "sent" : "failed", detail ?? null, jobId);
    }
}
