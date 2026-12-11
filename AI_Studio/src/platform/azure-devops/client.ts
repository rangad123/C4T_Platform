/**
 * The Azure DevOps REST client (api-version 7.1; comments 7.1-preview.4). Basic auth with an empty user and the PAT. Every call
 * but the comment POST (sent once, see AdoCallInit.once) retries 429, 5xx and network failures up to 5 attempts with exponential backoff, honouring a Retry-After of up to 60 s (a longer one is
 * thrown with the error, for the worker to wait out), and times out after 30 s.
 * Errors carry the HTTP status and Azure DevOps' short error code only: never the PAT and never a response body, which can quote
 * bug text.
 */
import { AdoError, type AdoApi, type AdoPatchOp, type AdoTarget, type AdoWorkItem } from "./types.js";

export interface AdoClientOptions {
    fetch?: typeof fetch;
    sleep?: (ms: number) => Promise<void>;
    maxAttempts?: number;
    timeoutMs?: number;
}

export interface AdoCallInit {
    body?: unknown;
    contentType?: string;
    apiVersion?: string;
    /** Answer undefined instead of throwing on 404. */
    notFoundOk?: boolean;
    /**
     * Not idempotent (a comment POST): a timeout, network failure or 5xx is thrown at once instead of being sent again, since Azure DevOps
     * may have done it already. A 429 is still waited out: Azure DevOps refused it before doing anything.
     */
    once?: boolean;
}

/** The raw caller setup.ts uses as well; `path` starts with "/_apis/" and is relative to the organisation or the project. */
export interface AdoRest {
    org<T = any>(method: string, path: string, init?: AdoCallInit): Promise<T | undefined>;
    project<T = any>(method: string, path: string, init?: AdoCallInit): Promise<T | undefined>;
}

const API = "7.1";
const BATCH = 200;
const COMMENTS_API = "7.1-preview.4";
const COMMENT_PAGE = 200;
/** 20 pages of 200, newest first: far more comments than a Bug has, and the one looked for is recent. */
const MAX_COMMENT_PAGES = 20;
const BACKOFF_MS = 1000;
const MAX_BACKOFF_MS = 60_000;

function retryAfterMs(h: string | null): number | undefined {
    if (!h) return undefined;
    const s = Number(h);
    if (Number.isFinite(s)) return Math.max(0, s * 1000);
    const at = Date.parse(h);
    return Number.isFinite(at) ? Math.max(0, at - Date.now()) : undefined;
}

/** Azure DevOps' short code: the typeKey, else a leading TF/VS number of its message. Never the message itself. */
async function errorCode(res: Response): Promise<string> {
    try {
        const j = (await res.json()) as { typeKey?: unknown; message?: unknown };
        if (typeof j.typeKey === "string" && /^\w{1,80}$/.test(j.typeKey)) return j.typeKey;
        const m = typeof j.message === "string" ? j.message.match(/^(TF|VS)\d+/) : null;
        return m?.[0] ?? "";
    } catch {
        return "";
    }
}

/** A failed `test /rev` comes back as 400; the typeKey/code decide, since other 400s (rule errors) must not look like a conflict. */
const isRevMismatch = (code: string) => /RevisionMismatch|TestPatchOperationFailed|^TF26071$/.test(code);

export function createAdoRest(target: AdoTarget, opts: AdoClientOptions = {}): AdoRest {
    const doFetch = opts.fetch ?? fetch;
    const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
    const maxAttempts = opts.maxAttempts ?? 5;
    const timeoutMs = opts.timeoutMs ?? 30_000;
    const auth = "Basic " + Buffer.from(":" + target.pat).toString("base64");
    const orgUrl = target.orgUrl.replace(/\/+$/, "");
    const projUrl = `${orgUrl}/${encodeURIComponent(target.project)}`;

    async function call<T>(base: string, method: string, path: string, init: AdoCallInit = {}): Promise<T | undefined> {
        const url = `${base}${path}${path.includes("?") ? "&" : "?"}api-version=${init.apiVersion ?? API}`;
        // The label in errors: method and path without the query, so nothing but ids and names shows.
        const label = `${method} ${path.split("?")[0]}`;
        for (let attempt = 1; ; attempt++) {
            let res: Response;
            try {
                res = await doFetch(url, {
                    method,
                    headers: {
                        authorization: auth,
                        accept: "application/json",
                        ...(init.body !== undefined ? { "content-type": init.contentType ?? "application/json" } : {}),
                    },
                    body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
                    signal: AbortSignal.timeout(timeoutMs),
                });
            } catch (e) {
                const why = (e as { name?: string })?.name === "TimeoutError" ? "timed out" : "could not be reached";
                if (attempt >= maxAttempts || init.once) throw new AdoError(`Azure DevOps ${label} ${why}`, null, true);
                await sleep(Math.min(MAX_BACKOFF_MS, BACKOFF_MS * 2 ** (attempt - 1)));
                continue;
            }
            // 203 is Azure DevOps' sign-in page for a bad or expired PAT.
            if (res.status === 203) throw new AdoError(`Azure DevOps ${label} answered 401 (the PAT was not accepted)`, 401, false);
            if (res.ok) return res.status === 204 ? undefined : ((await res.json()) as T);
            if (res.status === 404 && init.notFoundOk) {
                await res.body?.cancel();
                return undefined;
            }
            const code = await errorCode(res);
            const retryable = res.status === 429 || res.status >= 500;
            const wait = retryAfterMs(res.headers.get("retry-after"));
            // A wait past MAX_BACKOFF_MS is not slept here (the worker's lease would run out): the error carries it, and the worker queues the row for later.
            if (retryable && attempt < maxAttempts && (wait ?? 0) <= MAX_BACKOFF_MS && (!init.once || res.status === 429)) {
                await sleep(wait ?? Math.min(MAX_BACKOFF_MS, BACKOFF_MS * 2 ** (attempt - 1)));
                continue;
            }
            const status = res.status === 400 && isRevMismatch(code) ? 412 : res.status;
            throw new AdoError(`Azure DevOps ${label} answered ${status}${code ? ` (${code})` : ""}`, status, retryable, wait);
        }
    }

    return {
        org: (method, path, init) => call(orgUrl, method, path, init),
        project: (method, path, init) => call(projUrl, method, path, init),
    };
}

export function createAdoClient(target: AdoTarget, opts: AdoClientOptions = {}): AdoApi {
    const rest = createAdoRest(target, opts);
    const orgUrl = target.orgUrl.replace(/\/+$/, "");
    return {
        getWorkItem: (id) => rest.project<AdoWorkItem>("GET", `/_apis/wit/workitems/${id}?$expand=relations`, { notFoundOk: true }),

        async getWorkItems(ids, fields) {
            const out: AdoWorkItem[] = [];
            for (let i = 0; i < ids.length; i += BATCH) {
                // errorPolicy omit: a deleted bug in the history comes back as null instead of failing the whole batch.
                const r = await rest.project<{ value: Array<AdoWorkItem | null> }>("POST", "/_apis/wit/workitemsbatch", {
                    body: { ids: ids.slice(i, i + BATCH), fields, errorPolicy: "omit" },
                });
                for (const wi of r?.value ?? []) if (wi) out.push(wi);
            }
            return out;
        },

        async recentBugIds(limit, excludeId) {
            if (limit <= 0) return [];
            const exclude = excludeId !== undefined ? ` AND [System.Id] <> ${Math.trunc(excludeId)}` : "";
            const query = `SELECT [System.Id] FROM WorkItems WHERE [System.TeamProject] = @project AND [System.WorkItemType] = 'Bug'${exclude} ORDER BY [System.Id] DESC`;
            const r = await rest.project<{ workItems: Array<{ id: number }> }>("POST", `/_apis/wit/wiql?$top=${Math.min(Math.trunc(limit), 20000)}`, { body: { query } });
            return (r?.workItems ?? []).map((w) => w.id).filter((id) => id !== excludeId);
        },

        async updateWorkItem(id, rev, ops) {
            // The one place the rev test is added: callers pass only their changes.
            const patch: AdoPatchOp[] = [{ op: "test", path: "/rev", value: rev }, ...ops];
            const r = await rest.project<AdoWorkItem>("PATCH", `/_apis/wit/workitems/${id}`, { body: patch, contentType: "application/json-patch+json" });
            if (!r) throw new AdoError(`Azure DevOps PATCH /_apis/wit/workitems/${id} answered no work item`, null, false);
            return r;
        },

        async addComment(id, markdown) {
            await rest.project("POST", `/_apis/wit/workItems/${id}/comments?format=markdown`, { body: { text: markdown }, apiVersion: COMMENTS_API, once: true });
        },

        async hasComment(id, text) {
            let token: string | undefined;
            for (let page = 0; page < MAX_COMMENT_PAGES; page++) {
                const r = await rest.project<{ comments?: Array<{ text?: unknown }>; continuationToken?: string | null }>(
                    "GET",
                    `/_apis/wit/workItems/${id}/comments?$top=${COMMENT_PAGE}&order=desc${token ? `&continuationToken=${encodeURIComponent(token)}` : ""}`,
                    { apiVersion: COMMENTS_API },
                );
                if ((r?.comments ?? []).some((c) => typeof c.text === "string" && c.text.includes(text))) return true;
                token = r?.continuationToken ?? undefined;
                if (!token) return false;
            }
            return false;
        },

        webUrl: (id) => `${orgUrl}/${encodeURIComponent(target.project)}/_workitems/edit/${id}`,
    };
}
