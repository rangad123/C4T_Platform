/**
 * The usage meter: wraps one job's `LlmClient` so that every model call is counted and every call is checked against the
 * budgets first. The engine keeps talking to an ordinary `LlmClient`; nothing about the call signatures changes.
 *
 *  - before a call: the job, project and month totals are compared with the caps (`decideBudget`). A call that would pass a cap is
 *    refused with a typed `BudgetExceeded` error and never reaches the model. Nothing is truncated.
 *  - after a call: the tokens the client reported (its `usage` counters moved) are added to the store, labelled with the
 *    call's purpose. A client that reports nothing is counted with an estimate (characters / 4) and flagged as estimated.
 *  - the agent that authors web tests talks to `client.model` directly, so that model is wrapped too (one check per step).
 *
 * The meter counts from the client's own cumulative `usage` object, so it needs no knowledge of the model SDK. With several calls
 * in flight at once the split between purposes can be off by a call (the totals stay exact).
 *
 * Counters: the totals live in memory, seeded from the store at the first call and re-read every `refreshEvery` calls, which
 * is how a worker and the API process (or two workers) sharing one database see each other's spending. Between re-reads another
 * process's usage is not visible, and one call already running when a cap is reached still finishes, so a cap can be passed
 * by about one call per running process. Accounting errors never break a job: if the store cannot be read, calls go ahead.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { wrapLanguageModel, zodSchema, type LanguageModel } from "ai";
import type { z } from "zod";
import type { EngineEvent } from "../context.js";
import type { LlmClient, StructuredCounts, Usage } from "./provider.js";
import { summariseCalls, type CallSample } from "./health.js";
import { cacheKeyTag } from "./prompt-cache.js";
import { answeredSlot, type ModelV3 } from "./resilience.js";
import { BudgetExceeded, SpendLimitExceeded, budgetTokens, capDetail, capMessage, decideBudget, estimateTokens, monthOf, normalisePurpose, warningMessage, type CapHit, type Caps, type LlmPurpose, type Used, type UsageBilling } from "./usage.js";

/** What the meter needs from the store (implemented by `platform/ai/usage-store.ts`, replaced by plain objects in unit tests). */
export interface MeterBackend {
    /** `cacheReadTokens`/`cacheWriteTokens`: of the input tokens, prompt-cache reads and writes (prompt-cache.ts); missing = none. */
    /** `repair`: how this call's structured answer was made usable, or that it failed (provider.ts `structured()`); missing = it was fine. */
    addUsage(d: { jobId: string; projectId: string; purpose: string; model: string; at: Date; calls: number; failedCalls: number; inputTokens: number; outputTokens: number; images: number; estimatedCalls: number; cacheReadTokens?: number; cacheWriteTokens?: number; cachedCalls?: number; savedInputTokens?: number; savedOutputTokens?: number; billing?: UsageBilling; repair?: RepairKind; itemsDropped?: number }): void;
    totalsFor(jobId: string, projectId: string, month: string): Used;
    capsFor(projectId: string, billing?: UsageBilling): { caps: Caps; warnPercent: number };
    recordStop(s: { jobId: string; projectId: string; cap: string; used: number; limit: number; at: string }): void;
    /**
     * A money limit on the work of whoever pays (the platform's: only for the server's own key), asked before each call: null to go on, or
     * what stops it (amounts in cents) and the sentence. Optional: a backend without one has no money limit.
     */
    spendBlock?(billing: UsageBilling | undefined, model: string, month: string): { usedCents: number; limitCents: number; message: string } | null;
    /** What the job stored (its artifacts) and what its runners uploaded, in bytes, for the job's call summary. Optional. */
    runBytes?(jobId: string): { artifactBytes: number; uploadBytes: number };
}

/** One structured call's repair (task R, R-f): wrapping removed, cut-off list closed, bad items dropped, re-asked, or failed after all that. */
export type RepairKind = "cleaned" | "salvaged" | "partial" | "reasked" | "failed";

/** The repair of the call that moved the counters from `before` to `after`; the most telling kind wins (a failure, then a loss, then the rest). */
export function repairOf(before: Usage, after: Usage): { repair?: RepairKind; itemsDropped?: number } {
    const d = (k: keyof StructuredCounts) => (after.structured?.[k] ?? 0) - (before.structured?.[k] ?? 0);
    const dropped = d("itemsDropped");
    const kind: RepairKind | undefined = d("failed") > 0 ? "failed" : d("salvaged") > 0 ? "salvaged" : d("partial") > 0 ? "partial" : (after.repairs ?? 0) > (before.repairs ?? 0) ? "reasked" : d("cleaned") > 0 ? "cleaned" : undefined;
    return { ...(kind ? { repair: kind } : {}), ...(dropped > 0 ? { itemsDropped: dropped } : {}) };
}

/** A copy of a client's counters that later calls do not change. */
const snapshot = (u: Usage): Usage => ({ ...u, ...(u.structured ? { structured: { ...u.structured } } : {}) });

/** The stop record's cap for the server key's monthly money limit (amounts in cents). */
export const SPEND_CAP = "server-spend";

export interface MeterOptions {
    backend: MeterBackend;
    jobId: string;
    projectId: string;
    emit?: (e: EngineEvent) => void;
    now?: () => Date;
    /** Re-read the stored totals and caps after this many calls (default 5). */
    refreshEvery?: number;
    /** Who pays for this job's calls, written on every usage row; left out, Crowd4Test. */
    billing?: UsageBilling;
}

/**
 * The purpose of a direct model call (`client.model`), when the caller knows it: a model call an exploration on a runner proxies through the
 * platform says what it was for (platform/explore/llm.ts). Left unset, a direct call is the authoring agent's.
 */
export const modelCallPurpose = new AsyncLocalStorage<LlmPurpose>();

export class JobMeter {
    private readonly backend: MeterBackend;
    private readonly now: () => Date;
    private readonly refreshEvery: number;
    /** Totals as of the last read, plus what this meter has added since. */
    private used: Used = { job: 0, project: 0, month: 0 };
    private caps: Caps = {};
    private warnPercent = 80;
    private seededMonth = "";
    private callsSinceRefresh = Number.POSITIVE_INFINITY;
    private lastPurpose: LlmPurpose = "other";
    private inflight = 0;
    /** The estimated input of the calls in flight: their tokens are recorded only when they end, and a cap must count them before then. */
    private pendingIn = 0;
    private starts = 0;
    private readonly warned = new Set<string>();
    private stopped?: CapHit;
    private brokenWarned = false;
    /** The client's cumulative usage as of the last flush. */
    private seen: Usage = { inputTokens: 0, outputTokens: 0 };
    private client?: LlmClient;
    private modelName = "unknown";
    /** Every structured or text call of the job (task R, R4), summed per purpose into the job's call summary at `finish()`. */
    private readonly samples: CallSample[] = [];
    private summarised = false;
    /** Handed over to another process (runner-handover.ts): the job goes on there, so this meter never tells a summary. */
    private handedOver = false;

    constructor(private readonly opts: MeterOptions) {
        this.backend = opts.backend;
        this.now = opts.now ?? (() => new Date());
        this.refreshEvery = Math.max(1, opts.refreshEvery ?? 5);
    }

    /** The cap that stopped this job, if one did. */
    get stop(): CapHit | undefined {
        return this.stopped;
    }

    /** Wrap a client. A client with no model behind it (`unavailable`) is returned as it is: nothing to count, and callers test its name. */
    wrap(inner: LlmClient): LlmClient {
        if (inner.modelName === "unavailable") return inner;
        this.client = inner;
        this.modelName = inner.modelName;
        this.seen = snapshot(inner.usage);
        // eslint-disable-next-line @typescript-eslint/no-this-alias
        const meter = this;
        let wrappedModel: LanguageModel | undefined;

        const wrapped: LlmClient = {
            modelName: inner.modelName,
            // The same counters object on purpose: the engine reads it for the job totals and the authoring agent adds to it.
            usage: inner.usage,
            get model(): LanguageModel {
                if (wrappedModel) return wrappedModel;
                const real = inner.model;
                // A model given as a plain id string cannot be wrapped; its calls are then counted through `usage` at the next call.
                wrappedModel = typeof real === "string" || real.specificationVersion !== "v3" ? real : wrapLanguageModel({ model: real, middleware: meter.middleware() });
                return wrappedModel;
            },
            object: (async (args: Parameters<LlmClient["object"]>[0]) =>
                meter.call(normalisePurpose(args.purpose), estimateTokens(args.system + args.prompt) + schemaTokens(args.schema), 0, () => inner.object(Object.assign({}, args, { cacheKeyHint: meter.cacheKeyHint(args) })), (r) => estimateTokens(JSON.stringify(r) ?? ""))) as LlmClient["object"],
            text: async (args) => meter.call(normalisePurpose(args.purpose), estimateTokens(args.system + args.prompt), 0, () => inner.text({ ...args, cacheKeyHint: meter.cacheKeyHint(args) }), (r) => estimateTokens(r)),
        };
        if (typeof inner.setEventSink === "function") wrapped.setEventSink = (fn) => inner.setEventSink!(fn);
        // "Can this client look at images" must stay true or false exactly as the inner client says.
        if (typeof inner.imageObject === "function") {
            wrapped.imageObject = (async (args: Parameters<NonNullable<LlmClient["imageObject"]>>[0]) =>
                meter.call(
                    normalisePurpose(args.purpose ?? "vision"),
                    estimateTokens(args.system + args.prompt) + schemaTokens(args.schema) + args.images.length * IMAGE_TOKENS,
                    args.images.length,
                    () => inner.imageObject!(Object.assign({}, args, { cacheKeyHint: meter.cacheKeyHint({ purpose: args.purpose ?? "vision" }) })),
                    (r) => estimateTokens(JSON.stringify(r) ?? ""),
                )) as NonNullable<LlmClient["imageObject"]>;
        }
        return wrapped;
    }

    /**
     * Write what the client has used since the last flush (call when the job ends, so a last agent step is not lost), then tell the job its
     * call summary: per purpose, latency and output tokens (median, 95th percentile) and the repairs answers needed, with the job's stored and
     * uploaded bytes. It is a job event, so it is kept with the job without a new table.
     */
    finish(): void {
        this.guard(() => this.flush(this.lastPurpose));
        if (this.handedOver) return;
        this.guard(() => {
            const bytes = this.backend.runBytes?.(this.opts.jobId);
            // Once per meter for the bytes alone (a job handed over may finish twice); again only for calls made since.
            if (!this.samples.length && (this.summarised || (!bytes?.artifactBytes && !bytes?.uploadBytes))) return;
            this.summarised = true;
            const purposes = summariseCalls(this.samples.splice(0));
            const calls = Object.values(purposes).reduce((n, p) => n + p.calls, 0);
            this.opts.emit?.({ stage: "orchestration", kind: "ai_call_summary", message: `${calls} AI call(s) summarised by purpose.`, data: { purposes, ...(bytes ?? {}) } });
        });
    }

    /** The job is handed over, not ended: what was used is written, and no summary is told now or at this process's later `finish()`. */
    handOver(): void {
        this.handedOver = true;
        this.finish();
    }

    /** OpenAI's prompt-cache shard of a call (prompt-cache.ts): the project and the call family (its own hint, else its purpose). */
    private cacheKeyHint(args: { purpose?: unknown; cacheKeyHint?: string }): string {
        return `${this.opts.projectId}\u0000${args.cacheKeyHint ?? normalisePurpose(args.purpose)}`;
    }

    // ── the middleware for the authoring agent's direct model use ────────────

    private middleware() {
        return {
            specificationVersion: "v3" as const,
            // Tool loops and a runner's calls get the project's prompt-cache key too, unless the call has one.
            transformParams: async ({ params }: { params: CallOptions }) => {
                const aitp = (params.providerOptions?.aitp ?? {}) as Record<string, unknown>;
                if (aitp.cacheKey) return params;
                const key = cacheKeyTag(this.cacheKeyHint({ purpose: modelCallPurpose.getStore() ?? "authoring" })).aitp;
                return { ...params, providerOptions: { ...params.providerOptions, aitp: { ...aitp, ...key } } };
            },
            wrapGenerate: async ({ doGenerate, params }: { doGenerate: () => PromiseLike<any>; params: CallOptions }) => {
                const purpose = modelCallPurpose.getStore() ?? "authoring";
                const token = this.enter(purpose, safe(() => requestTokens(params)));
                const t0 = this.now().getTime();
                const slot: { model?: string } = {};
                try {
                    const out = await answeredSlot.run(slot, () => doGenerate());
                    this.answered(slot);
                    // Tokens arrive through the client's `usage` (the agent adds each step's numbers, after this returns); the call, its time and
                    // its answer's size (for the call summary) are counted here.
                    const answerTokens = Number(out?.usage?.outputTokens?.total ?? 0);
                    this.leave(token, purpose, { ok: true, images: 0, count: true, estimate: false, ms: this.now().getTime() - t0, sampleOutputTokens: Number.isFinite(answerTokens) ? answerTokens : 0 });
                    return out;
                } catch (e) {
                    this.answered(slot);
                    this.leave(token, purpose, { ok: false, images: 0, count: true, estimate: false, ms: this.now().getTime() - t0 });
                    throw e;
                }
            },
        };
    }

    // ── one wrapped call ─────────────────────────────────────────────────────

    private async call<R>(purpose: LlmPurpose, incoming: number, images: number, run: () => Promise<R>, outputEstimate: (r: R) => number): Promise<R> {
        const token = this.enter(purpose, incoming);
        const t0 = this.now().getTime();
        // The resilient model writes which model answered (a fallback, perhaps) into this slot: usage and cost are recorded per model.
        const slot: { model?: string } = {};
        try {
            const result = await answeredSlot.run(slot, run);
            this.answered(slot);
            this.leave(token, purpose, { ok: true, images, count: true, estimate: true, incoming, outputEstimate: safe(() => outputEstimate(result)), ms: this.now().getTime() - t0 });
            return result;
        } catch (e) {
            this.answered(slot);
            this.leave(token, purpose, { ok: false, images, count: true, estimate: false, ms: this.now().getTime() - t0 });
            throw e;
        }
    }

    /** The model of the call that just ended becomes the one its tokens (and later flushed agent tokens) are recorded under. */
    private answered(slot: { model?: string }): void {
        if (slot.model) this.modelName = slot.model;
    }

    /** Check the budgets; throws BudgetExceeded. Returns a token identifying the call for `leave`. */
    private enter(purpose: LlmPurpose, incoming: number): { overlapped: boolean; startNo: number; incoming: number } {
        this.guard(() => {
            // What earlier calls used is counted first, so the check below sees it.
            this.flush(this.lastPurpose);
            this.refreshIfDue();
        });
        const decision = decideBudget(this.used, this.caps, { incoming: incoming + this.pendingIn, warnPercent: this.warnPercent });
        if (!decision.allowed) throw this.refuse(decision.blocked!);
        let spend: ReturnType<NonNullable<MeterBackend["spendBlock"]>> = null;
        if (this.backend.spendBlock) this.guard(() => (spend = this.backend.spendBlock!(this.opts.billing, this.modelName, monthOf(this.now()))));
        if (spend) throw this.refuseSpend(spend);
        this.warn(decision.warnings);
        this.lastPurpose = purpose;
        const overlapped = this.inflight > 0;
        this.inflight++;
        this.pendingIn += incoming;
        this.starts++;
        return { overlapped, startNo: this.starts, incoming };
    }

    private leave(
        token: { overlapped: boolean; startNo: number; incoming: number },
        purpose: LlmPurpose,
        r: { ok: boolean; images: number; count: boolean; estimate: boolean; incoming?: number; outputEstimate?: number; ms?: number; sampleOutputTokens?: number },
    ): void {
        this.inflight--;
        this.pendingIn -= token.incoming;
        this.guard(() => {
            const delta = this.delta();
            const overlapped = token.overlapped || this.starts !== token.startNo;
            // No usage reported by the client for a call that worked: count an estimate, unless other calls ran at the same time
            // (their numbers may have been taken by whichever call finished first).
            const estimated = r.ok && r.estimate && delta.inputTokens + delta.outputTokens === 0 && !overlapped;
            const inputTokens = estimated ? (r.incoming ?? 0) : delta.inputTokens;
            const outputTokens = estimated ? (r.outputEstimate ?? 0) : delta.outputTokens;
            const repair = repairOf(this.seen, this.client!.usage);
            this.seen = snapshot(this.client!.usage);
            this.record(purpose, { calls: r.count ? 1 : 0, failedCalls: r.ok ? 0 : 1, inputTokens, outputTokens, images: r.images, estimatedCalls: estimated ? 1 : 0, ...cacheOf(delta), ...repair });
            // Every call is sampled, the authoring agent's direct model steps included (the middleware times them).
            if (r.ms !== undefined) this.samples.push({ purpose, ms: r.ms, outputTokens: r.sampleOutputTokens ?? outputTokens, ok: r.ok, ...repair });
            this.callsSinceRefresh++;
            // A cap can be reached by this very call: say so now rather than at the next one.
            const d = decideBudget(this.used, this.caps, { warnPercent: this.warnPercent });
            this.warn(d.blocked ? [...d.warnings, d.blocked] : d.warnings);
        });
    }

    // ── counters ─────────────────────────────────────────────────────────────

    private delta(): Usage {
        const u = this.client!.usage;
        return {
            inputTokens: Math.max(0, u.inputTokens - this.seen.inputTokens),
            outputTokens: Math.max(0, u.outputTokens - this.seen.outputTokens),
            // Prompt-cache counters (prompt-cache.ts) move with the input tokens they are part of.
            cacheReadTokens: Math.max(0, (u.cacheReadTokens ?? 0) - (this.seen.cacheReadTokens ?? 0)),
            cacheWriteTokens: Math.max(0, (u.cacheWriteTokens ?? 0) - (this.seen.cacheWriteTokens ?? 0)),
        };
    }

    /** Store tokens the client has used since the last flush (steps of the authoring agent arrive this way). */
    private flush(purpose: LlmPurpose): void {
        if (!this.client) return;
        const d = this.delta();
        if (d.inputTokens + d.outputTokens === 0) return;
        this.seen = snapshot(this.client.usage);
        this.record(purpose, { calls: 0, failedCalls: 0, inputTokens: d.inputTokens, outputTokens: d.outputTokens, images: 0, estimatedCalls: 0, ...cacheOf(d) });
    }

    private record(purpose: LlmPurpose, c: { calls: number; failedCalls: number; inputTokens: number; outputTokens: number; images: number; estimatedCalls: number; cacheReadTokens?: number; cacheWriteTokens?: number; repair?: RepairKind; itemsDropped?: number }): void {
        // What the limits count: prompt-cache reads and writes at their weight (usage.ts `budgetTokens`); input + output without caching.
        const tokens = budgetTokens(c);
        // In memory first: the totals stay right even if the store write fails.
        this.used = { job: this.used.job + tokens, project: this.used.project + tokens, month: this.used.month + tokens };
        this.backend.addUsage({ jobId: this.opts.jobId, projectId: this.opts.projectId, purpose, model: this.modelName, at: this.now(), ...c, ...(this.opts.billing ? { billing: this.opts.billing } : {}) });
    }

    private refreshIfDue(): void {
        const month = monthOf(this.now());
        if (this.callsSinceRefresh < this.refreshEvery && month === this.seededMonth) return;
        this.used = this.backend.totalsFor(this.opts.jobId, this.opts.projectId, month);
        const c = this.backend.capsFor(this.opts.projectId, this.opts.billing);
        this.caps = c.caps;
        this.warnPercent = c.warnPercent;
        this.seededMonth = month;
        this.callsSinceRefresh = 0;
    }

    // ── events and the stop ──────────────────────────────────────────────────

    private warn(hits: CapHit[]): void {
        for (const h of hits) {
            if (this.warned.has(h.cap)) continue;
            this.warned.add(h.cap);
            this.opts.emit?.({ stage: "orchestration", kind: "ai_budget_warning", level: "warn", message: warningMessage(h), data: { cap: h.cap, used: h.used, limit: h.limit } });
        }
    }

    private refuseSpend(s: { usedCents: number; limitCents: number; message: string }): BudgetExceeded {
        const hit: CapHit = { cap: "month", used: s.usedCents, limit: s.limitCents, percent: s.limitCents === 0 ? 100 : Math.floor((s.usedCents / s.limitCents) * 100) };
        if (!this.stopped) {
            this.stopped = hit;
            this.guard(() => this.backend.recordStop({ jobId: this.opts.jobId, projectId: this.opts.projectId, cap: SPEND_CAP, used: s.usedCents, limit: s.limitCents, at: this.now().toISOString() }));
            this.opts.emit?.({ stage: "orchestration", kind: "ai_budget_stop", level: "warn", message: `${s.message} AI work stops here; what was already created is kept.`, data: { cap: SPEND_CAP, usedCents: s.usedCents, limitCents: s.limitCents } });
        }
        return new SpendLimitExceeded(hit, s.message);
    }

    private refuse(hit: CapHit): BudgetExceeded {
        if (!this.stopped) {
            this.stopped = hit;
            this.guard(() => this.backend.recordStop({ jobId: this.opts.jobId, projectId: this.opts.projectId, cap: hit.cap, used: hit.used, limit: hit.limit, at: this.now().toISOString() }));
            this.opts.emit?.({
                stage: "orchestration",
                kind: "ai_budget_stop",
                level: "warn",
                message: `${capMessage(hit.cap)}. ${capDetail(hit)} AI work stops here; what was already created is kept.`,
                data: { cap: hit.cap, used: hit.used, limit: hit.limit },
            });
        }
        return new BudgetExceeded(hit);
    }

    /** Accounting must never break a job: a failure here is logged once and the call goes ahead. */
    private guard(fn: () => void): void {
        try {
            fn();
        } catch (e) {
            if (!this.brokenWarned) {
                this.brokenWarned = true;
                console.error("[usage] AI usage could not be recorded:", e instanceof Error ? e.message : e);
            }
        }
    }
}

/** The prompt-cache counts of a delta, only when there are any (so rows of a client that never caches look exactly as before). */
function cacheOf(d: Usage): { cacheReadTokens?: number; cacheWriteTokens?: number } {
    return { ...(d.cacheReadTokens ? { cacheReadTokens: d.cacheReadTokens } : {}), ...(d.cacheWriteTokens ? { cacheWriteTokens: d.cacheWriteTokens } : {}) };
}

type CallOptions = Parameters<ModelV3["doGenerate"]>[0];

/** What one image counts as before a call (about a screenshot at the providers' usual scaling); the real number comes after. */
export const IMAGE_TOKENS = 1500;

/** The structured-answer schema as the provider reads it, in estimated tokens (part of the request, though not of the prompt text). */
const schemaSizes = new WeakMap<z.ZodTypeAny, number>();
function schemaTokens(schema: z.ZodTypeAny): number {
    let n = schemaSizes.get(schema);
    if (n === undefined) schemaSizes.set(schema, (n = safe(() => estimateTokens(JSON.stringify(zodSchema(schema).jsonSchema) ?? ""))));
    return n;
}

/**
 * A direct model call's request (a tool-loop step, a runner's call), estimated: its text, tool definitions and images. An image inside a
 * tool's answer (a screenshot as base64) counts as an image, not as its characters.
 */
export function requestTokens(params: Pick<CallOptions, "prompt" | "tools">): number {
    let images = 0;
    const text = JSON.stringify([params.tools ?? [], params.prompt], (_k, v: unknown) => {
        if (v instanceof Uint8Array || (typeof v === "string" && v.length > 10_000 && /^[A-Za-z0-9+/=\s]+$/.test(v.slice(0, 2000)))) {
            images++;
            return "";
        }
        return v;
    });
    return estimateTokens(text) + images * IMAGE_TOKENS;
}

function safe(fn: () => number): number {
    try {
        return fn();
    } catch {
        return 0;
    }
}
