import { createRequire } from "node:module";
import { redactText } from "../../shared/redact-text.js";
import type { EngineEvent } from "../context.js";
import { firstBlocker, okResult, PREFLIGHT_BLOCKED } from "./types.js";
import type { CheckAdapter, CheckOutcome, FailureOwner, ItemResult, PreflightInput, PreflightItem, PreflightResult, ProvisionAdapter, Requirement, RequirementKind } from "./types.js";

/**
 * Runs one site's preflight (CONTRACT.md §3): resolve conditions, check each item once its `after` items are ready, provision a failing item once
 * and check it again, then compute readiness. Never throws: an adapter that throws or runs out of time is a failed item with diagnostics.
 * No platform imports: the runner runs this too.
 */

const USER_KINDS: ReadonlySet<RequirementKind> = new Set(["input", "credentials", "permission", "ai-provider"]);
export const defaultOwner = (kind: RequirementKind): FailureOwner => (USER_KINDS.has(kind) ? "user" : "platform");

const NETWORK_KINDS: ReadonlySet<RequirementKind> = new Set(["app-reachable", "api-reachable", "network"]);
/** Per-check limit: 10 s for a network check, 60 s for the rest (a browser launch is the slow one). */
export const checkLimitMs = (kind: RequirementKind): number => (NETWORK_KINDS.has(kind) ? 10_000 : 60_000);
/** A browser download can take minutes on a slow line. */
export const PROVISION_LIMIT_MS = 10 * 60_000;

const DIAGNOSTICS_MAX = 2000;
const AT_START = "Will be set up when the run starts.";
const messageOf = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** Runs `fn` with a signal that fires at `ms` or when `outer` does; rejects at that moment even if `fn` ignores the signal. */
async function bounded<T>(ms: number, outer: AbortSignal, fn: (s: AbortSignal) => Promise<T>): Promise<T> {
    const ctl = new AbortController();
    const stop = (why: unknown) => ctl.abort(why);
    const onOuter = () => stop(outer.reason ?? new Error("Cancelled"));
    if (outer.aborted) onOuter();
    else outer.addEventListener("abort", onOuter, { once: true });
    const timer = setTimeout(() => stop(new Error(`timed out after ${Math.round(ms / 1000)} s`)), ms);
    const gaveUp = new Promise<never>((_, reject) => {
        if (ctl.signal.aborted) reject(ctl.signal.reason);
        else ctl.signal.addEventListener("abort", () => reject(ctl.signal.reason), { once: true });
    });
    try {
        return await Promise.race([Promise.resolve().then(() => fn(ctl.signal)), gaveUp]);
    } finally {
        clearTimeout(timer);
        outer.removeEventListener("abort", onOuter);
    }
}

async function runCheck(req: Requirement, input: PreflightInput, adapters: Record<string, CheckAdapter>, signal: AbortSignal): Promise<CheckOutcome> {
    const adapter = adapters[req.check];
    // Never passed silently: a requirement nobody can check here is a failure the platform must fix.
    if (!adapter) return { status: "fail", reason: "This check is not available here.", owner: "platform", diagnostics: `No check adapter "${req.check}".` };
    try {
        const out = await bounded(checkLimitMs(req.kind), signal, (s) => adapter(req, input, s));
        if (!out || (out.status !== "pass" && out.status !== "warn" && out.status !== "fail")) return { status: "fail", reason: "The check gave no answer.", owner: "platform" };
        return out;
    } catch (e) {
        const timedOut = /^timed out after/.test(messageOf(e));
        return { status: "fail", reason: timedOut ? `The check did not finish in ${Math.round(checkLimitMs(req.kind) / 1000)} seconds.` : "The check could not finish.", owner: "platform", diagnostics: messageOf(e) };
    }
}

function itemOf(req: Requirement, out: CheckOutcome, recovery: PreflightItem["recovery"]): PreflightItem {
    const failed = out.status === "fail";
    const result: ItemResult = !failed ? "ready" : req.level === "optional" ? "degraded" : out.failure === "incompatible" ? "incompatible" : "missing";
    return {
        ...baseOf(req),
        result,
        ...(out.detected ? { detected: out.detected } : {}),
        ...(out.reason ? { reason: out.reason } : {}),
        ...(out.remediation ? { remediation: out.remediation } : {}),
        owner: out.owner ?? defaultOwner(req.kind),
        recovery,
        ...(out.diagnostics ? { diagnostics: redactText(out.diagnostics, DIAGNOSTICS_MAX) } : {}),
    };
}

function baseOf(req: Requirement): Omit<PreflightItem, "result" | "owner" | "recovery"> {
    return { id: req.id, label: req.label, kind: req.kind, level: req.level, ...(req.condition ? { condition: req.condition.when } : {}), site: req.site };
}

/** Readiness from the items alone (also used to merge the server's and the executor's results). */
export function readinessOf(items: readonly PreflightItem[]): Pick<PreflightResult, "readiness" | "blockedBy"> {
    // A conditional item that applies is required; one that does not is "not-needed", which is fine.
    const failing = items.filter((i) => i.level !== "optional" && !okResult(i.result));
    if (failing.length) return { readiness: "blocked", blockedBy: failing.every((i) => i.owner === "user") ? "user" : "platform" };
    return { readiness: items.some((i) => i.level === "optional" && !okResult(i.result)) ? "degraded" : "ready" };
}

/** The job's error for a blocked run: PREFLIGHT_BLOCKED, then the blocking item's reason and remediation. */
export function blockedError(result: PreflightResult): string {
    const first = firstBlocker(result.items);
    const words = first ? [first.reason ?? `${first.label} is not ready.`, first.remediation].filter(Boolean).join(" ") : "A required check did not pass.";
    return PREFLIGHT_BLOCKED + words;
}

/** The job's `preflight` event for one site's result; `subject` names where the checks ran ("Checks before the run", "Checks on your runner"). */
export function preflightEvent(result: PreflightResult, subject: string, data: Record<string, unknown> = result as unknown as Record<string, unknown>): EngineEvent {
    const level = result.readiness === "blocked" ? "error" : result.readiness === "degraded" ? "warn" : "info";
    const message = result.readiness === "blocked" ? blockedError(result) : result.readiness === "degraded" ? `${subject}: ready, with less coverage (${result.reducedCoverage.join("; ")}).` : `${subject}: ready.`;
    return { stage: "orchestration", kind: "preflight", level, message, data };
}

export async function runPreflight(
    reqs: readonly Requirement[],
    input: PreflightInput,
    adapters: Record<string, CheckAdapter>,
    provisioners: Record<string, ProvisionAdapter>,
    signal: AbortSignal,
    /** checkOnly: never provision (the agent page's dry run); a failing item the run would set up is "at-start", and so is each item after it. */
    meta: { where?: "server" | "runner"; runnerName?: string; checkOnly?: boolean } = {},
): Promise<PreflightResult> {
    const started = Date.now();
    const byId = new Map(reqs.map((r) => [r.id, r]));
    const going = new Map<string, Promise<PreflightItem>>();

    const evaluate = async (req: Requirement, path: ReadonlySet<string>): Promise<PreflightItem> => {
        // An optional item can be conditional too (a variant engine only when the run asks for that variant): not applying is "not-needed".
        if (req.level === "conditional" || (req.level === "optional" && req.condition)) {
            let applies = true;
            try {
                applies = req.condition ? req.condition.applies(input) : true;
            } catch {
                // A condition that cannot be read is treated as applying: checked rather than skipped.
            }
            if (!applies) return { ...baseOf(req), result: "not-needed", owner: defaultOwner(req.kind), recovery: { attempted: false } };
        }
        const deps = await Promise.all((req.after ?? []).filter((id) => byId.has(id)).map((id) => itemFor(byId.get(id)!, path)));
        const blocker = deps.find((d) => !okResult(d.result));
        if (blocker) {
            return { ...baseOf(req), result: "skipped", reason: `Not checked: ${blocker.label} is not ready.`, owner: blocker.owner, recovery: { attempted: false } };
        }
        const later = deps.find((d) => d.result === "at-start");
        if (later) return { ...baseOf(req), result: "at-start", reason: `Checked when the run starts, after ${later.label} is set up.`, owner: later.owner, recovery: { attempted: false } };
        const first = await runCheck(req, input, adapters, signal);
        if (first.status === "fail" && req.provision && meta.checkOnly) return { ...itemOf(req, first, { attempted: false }), result: "at-start", reason: AT_START, remediation: undefined };
        const provision = req.provision ? provisioners[req.provision] : undefined;
        if (first.status !== "fail" || !provision) return itemOf(req, first, { attempted: false });
        // Provision once, then check again: the re-check, never the installer's word, says whether it worked.
        const lines: string[] = [];
        let installed: { ok: boolean; reason?: string };
        try {
            installed = await bounded(PROVISION_LIMIT_MS, signal, (s) => provision(req, input, s, (l) => void lines.push(l)));
        } catch (e) {
            installed = { ok: false, reason: "Setting it up automatically did not finish." };
            lines.push(messageOf(e));
        }
        const again = await runCheck(req, input, adapters, signal);
        const ok = again.status !== "fail";
        const why = ok ? undefined : installed.ok ? (again.reason ?? "It was set up, but the check still fails.") : (installed.reason ?? again.reason);
        const diagnostics = [again.diagnostics, ...lines.slice(-20)].filter(Boolean).join("\n").slice(-DIAGNOSTICS_MAX);
        return itemOf(req, { ...again, ...(diagnostics ? { diagnostics } : {}) }, { attempted: true, ok, ...(why ? { reason: why } : {}) });
    };

    const itemFor = (req: Requirement, path: ReadonlySet<string>): Promise<PreflightItem> => {
        // A loop in `after` would wait forever: the item that closes it is not checked.
        if (path.has(req.id)) return Promise.resolve({ ...baseOf(req), result: "skipped", reason: "Not checked: its checks depend on each other.", owner: "platform", recovery: { attempted: false } });
        let p = going.get(req.id);
        if (!p) {
            p = evaluate(req, new Set([...path, req.id])).catch((e: unknown) => itemOf(req, { status: "fail", reason: "The check could not finish.", owner: "platform", diagnostics: messageOf(e) }, { attempted: false }));
            going.set(req.id, p);
        }
        return p;
    };

    const items = await Promise.all(reqs.map((r) => itemFor(r, new Set())));
    const reqOf = (i: PreflightItem) => byId.get(i.id);
    const reducedCoverage = [...new Set(items.filter((i) => i.level === "optional" && !okResult(i.result)).map((i) => reqOf(i)?.coverage ?? i.label))];
    return {
        version: 1,
        agentId: input.agentId,
        mode: input.mode,
        checkedAt: new Date(started).toISOString(),
        durationMs: Date.now() - started,
        where: meta.where ?? "server",
        ...(meta.runnerName ? { runnerName: meta.runnerName } : {}),
        items,
        ...readinessOf(items),
        reducedCoverage,
    };
}

// ── portable checks (no platform imports, so the runner uses them too) ─────────────────────────────

/** Any HTTP answer means the address is reachable; redirects are not followed (a redirect is an answer, and following one could leave the allowed host). */
export async function reachable(url: string | undefined, what: string, signal: AbortSignal): Promise<CheckOutcome> {
    if (!url) return { status: "fail", reason: `There is no ${what} address to test.`, remediation: `Add the ${what} address to the project, then run again.`, owner: "user" };
    let u: URL;
    try {
        u = new URL(url);
    } catch {
        return { status: "fail", reason: `The ${what} address is not a valid web address.`, remediation: "Correct it in the project's settings.", owner: "user" };
    }
    try {
        const res = await fetch(u, { method: "HEAD", redirect: "manual", signal });
        void res.body?.cancel().catch(() => undefined);
        if (res.status >= 500) return { status: "warn", detected: `HTTP ${res.status}`, reason: `The ${what} answers, but with a server error (HTTP ${res.status}).` };
        return { status: "pass", detected: `HTTP ${res.status}` };
    } catch (e) {
        const code = (e as { cause?: { code?: string } })?.cause?.code;
        const notFound = code === "ENOTFOUND" || code === "EAI_AGAIN";
        return {
            status: "fail",
            reason: notFound ? `The ${what} address could not be found (${u.host}).` : `The ${what} at ${u.host} could not be reached.`,
            remediation: notFound ? "Check the address for typing mistakes." : "Check that it is running and that the computer running this agent can reach it.",
            owner: notFound ? "user" : "platform",
            diagnostics: [messageOf(e), code].filter(Boolean).join(" "),
        };
    }
}

const requireHere = createRequire(import.meta.url);

/** "package.<npm name>": the package resolves from here. */
export const packageResolves: CheckAdapter = async (req) => {
    const name = req.id.replace(/^package\./, "");
    try {
        requireHere.resolve(`${name}/package.json`);
        return { status: "pass" };
    } catch (first) {
        try {
            // A package whose exports hide package.json still resolves by its name.
            requireHere.resolve(name);
            return { status: "pass" };
        } catch {
            return { status: "fail", reason: `The ${req.label} package is not installed.`, remediation: "Install the platform's packages again (npm ci).", owner: "platform", diagnostics: messageOf(first) };
        }
    }
};

export const ENGINE_CHECKS: Record<string, CheckAdapter> = {
    "app.reachable": (_req, input, signal) => reachable(input.url, "application", signal),
    // Nothing to reach without an API address: the API agent then tests the calls captured on the site.
    "api.reachable": async (_req, input, signal) => {
        const url = input.apiBaseUrl ?? input.openApiUrl;
        return url ? reachable(url, "API", signal) : { status: "pass", detected: "No API address given" };
    },
    "package.resolve": packageResolves,
};
