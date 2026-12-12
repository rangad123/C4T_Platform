/**
 * AI bug triage for Crowd4Test, on a person's own AI key (C4T_Platform docs/bug-triage/COORDINATION.md §3.4):
 *
 *   POST /api/internal/c4t/triage-ai   Bearer C4T_SERVICE_TOKEN (the token Crowd4Test calls AI_STUDIO_SERVICE_TOKEN)
 *   { c4tUserId, task: "analyse" | "compare", promptVersion, input }  →  { ok: true, model, promptVersion, text } | { ok: false, reason, message }
 *
 * Server to server only: the token is the credential, never a session. The person is the Crowd4Test account linked here
 * (sso_subject crowd4test:<id>); their chosen key runs the call (resolveAiFor), and nothing else ever does: no server key, no
 * fallback. Only the triage prompts below run; Crowd4Test sends the reports as data, fenced, and validates the answer itself. Secrets,
 * e-mails and other personal data in the reports are hidden before the model reads them (every platform triage call comes through here).
 * Usage is counted on the person like any other AI Studio call. Nothing of the reports, the answer or the key is logged.
 *
 *   POST /api/internal/c4t/ai-keys     Bearer C4T_SERVICE_TOKEN, { c4tUserId, keyId? }  →  { chosenId, keys: [{ id, label, kind, model, status }] }
 *
 * The keys this person may use, so Crowd4Test can offer them beside "Triage all". With keyId, that key first becomes their chosen key (the
 * same choice as Settings, AI keys) if they may use it, else 404. Never a key, its hint or its address.
 */
import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { JobMeter } from "../../engine/llm/metered.js";
import { isLlmCallError } from "../../engine/llm/errors.js";
import { capMessage, isBudgetExceeded } from "../../engine/llm/usage.js";
import { CUT_OFF_DETAIL, repairNote } from "../../engine/llm/provider.js";
import type { Config } from "../../config.js";
import { AI_NO_ANSWER, AI_NOT_AVAILABLE, AI_REFUSED, aiConfigStore, clientOfConfiguration, jobSentenceOf, NO_AI_KEY, resolveAiFor, usableKeysOf } from "../ai/config.js";
import { subjectOf } from "../auth/crowd4test.js";
import { HttpError } from "../http/http-error.js";
import { maskText, maskValue } from "../secrets/redact-text.js";
import { TRIAGE_PROMPTS as PROMPTS } from "./prompts.js";
import { usageStoreFor } from "../ai/usage-store.js";
import type { RouteCtx } from "../routes/types.js";

export const TRIAGE_AI_PATH = "/api/internal/c4t/triage-ai";
export const AI_KEYS_PATH = "/api/internal/c4t/ai-keys";
/** Usage rows of triage calls are kept under this project id (ai_usage keeps no foreign key on it). */
export const TRIAGE_USAGE_PROJECT = "c4t-triage";
/** Calls one person's key may make per minute. */
export const TRIAGE_CALLS_PER_MINUTE = 30;
const MIN_TOKEN_LENGTH = 32;
const RAISE_LIMIT = "Raise the limit in AI Studio's Settings, AI usage.";
/** Crowd4Test gives up on a triage call after 120 s (api …/triage/ai/client.ts): the model call ends before that, so no paid answer is thrown away. */
export const TRIAGE_CALL_DEADLINE_MS = 100_000;

/** The server's settings with the model call's deadline cut to TRIAGE_CALL_DEADLINE_MS (a shorter one set by the operator stays). */
export function triageConfig(config: Config): Config {
    const set = Number(config.LLM_CALL_DEADLINE_MS);
    return { ...config, LLM_CALL_DEADLINE_MS: String(set > 0 ? Math.min(set, TRIAGE_CALL_DEADLINE_MS) : TRIAGE_CALL_DEADLINE_MS) };
}

/** The reports with secrets and personal data hidden; each string of the JSON on its own, so the JSON stays whole and record ids stay. */
function masked(input: string): string {
    try {
        return JSON.stringify(maskValue(JSON.parse(input) as unknown));
    } catch {
        return maskText(input);
    }
}

const Body = z.object({
    c4tUserId: z.string().min(1).max(64),
    task: z.enum(["analyse", "compare"]),
    promptVersion: z.string().min(1).max(40),
    input: z.string().min(1).max(60_000),
    /** The last answer was cut off at its length limit: ask for a shorter one. */
    shorter: z.boolean().optional(),
});

const KeysBody = z.object({ c4tUserId: z.string().min(1).max(64), keyId: z.string().min(1).max(64).optional() });

type Refusal = { ok: false; reason: "NO_KEY" | "KEY_UNUSABLE" | "PROVIDER_FAILED"; message: string };
const refuse = (reason: Refusal["reason"], message: string): Refusal => ({ ok: false, reason, message });

const digest = (s: string) => createHash("sha256").update(s).digest();

export function registerC4tTriageAiRoutes(ctx: RouteCtx): void {
    const { app, p } = ctx;
    const configured = p.config.C4T_SERVICE_TOKEN?.trim() ?? "";
    const want = configured.length >= MIN_TOKEN_LENGTH ? digest(configured) : null;
    /** Calls per person in the current minute. shortcut: in memory, per process (AI Studio's API runs one); a shared store if that changes. */
    const calls = new Map<string, { minute: number; n: number }>();

    /** Off without a usable token, like Crowd4Test's own service routes; else the token is the only credential. */
    const authorise = (req: { headers: { authorization?: string } }): void => {
        if (!want) throw new HttpError(404, "Not found");
        const header = req.headers.authorization ?? "";
        const got = header.startsWith("Bearer ") ? digest(header.slice(7).trim()) : null;
        if (!got || !timingSafeEqual(got, want)) throw new HttpError(401, "This needs Crowd4Test's service token.");
    };
    const personOf = (c4tUserId: string) => p.sql.get<{ id: string }>("SELECT id FROM users WHERE sso_subject = ? AND role IS NOT NULL", subjectOf({ id: c4tUserId }));

    app.post(AI_KEYS_PATH, async (req) => {
        authorise(req);
        const body = KeysBody.parse(req.body);
        const person = await personOf(body.c4tUserId);
        if (!person) {
            if (body.keyId) throw new HttpError(404, "That AI key is not available to you.");
            return { chosenId: null, keys: [] };
        }
        const keys = await usableKeysOf(p, person.id);
        const store = aiConfigStore(p);
        if (body.keyId) {
            if (!keys.some((k) => k.id === body.keyId)) throw new HttpError(404, "That AI key is not available to you.");
            await store.setChosen(person.id, body.keyId);
        }
        return { chosenId: await store.chosenOf(person.id), keys: keys.map((c) => ({ id: c.id, label: c.label, kind: c.kind, model: c.model, status: c.status })) };
    });

    app.post(TRIAGE_AI_PATH, async (req) => {
        authorise(req);

        const body = Body.parse(req.body);
        const versions = PROMPTS[body.task];
        const system = Object.hasOwn(versions, body.promptVersion) ? versions[body.promptVersion] : undefined;
        if (!system) throw new HttpError(409, `This server runs ${Object.keys(versions).join(" or ")} for ${body.task}; update the caller.`);

        const minute = Math.floor(Date.now() / 60_000);
        const seen = calls.get(body.c4tUserId);
        const n = seen?.minute === minute ? seen.n + 1 : 1;
        calls.set(body.c4tUserId, { minute, n });
        if (calls.size > 5_000) for (const [k, v] of calls) if (v.minute !== minute) calls.delete(k);
        if (n > TRIAGE_CALLS_PER_MINUTE) throw new HttpError(429, "Too many AI triage requests for this person. Try again in a minute.");

        const person = await personOf(body.c4tUserId);
        // Never seen here, so no key here: the same neutral sentence as a person without a key (read by everyone on the issue).
        if (!person) return refuse("NO_KEY", jobSentenceOf(NO_AI_KEY));
        const ai = await resolveAiFor(p, person.id);
        if (ai.source === "blocked") return refuse(ai.blocked === NO_AI_KEY ? "NO_KEY" : "KEY_UNUSABLE", jobSentenceOf(ai.blocked ?? NO_AI_KEY));
        // Only the open server or the shared access key reach the server's key; a linked person never does. Guarded anyway.
        if (ai.source !== "configuration") return refuse("KEY_UNUSABLE", AI_NOT_AVAILABLE);

        const usage = usageStoreFor(p.db, p.config);
        const block = usage.monthlyBlock(TRIAGE_USAGE_PROJECT, undefined, ai.billing);
        if (block) return refuse("PROVIDER_FAILED", `${capMessage(block.cap)}. ${RAISE_LIMIT}`);
        const meter = new JobMeter({ backend: usage, jobId: `c4t-triage-${randomUUID()}`, projectId: TRIAGE_USAGE_PROJECT, billing: ai.billing });
        const llm = meter.wrap(clientOfConfiguration({ sql: p.sql, config: triageConfig(p.config) }, ai));
        // The fence cannot be closed from inside the data; repeated, so a nested "</rep</reports>orts>" cannot rebuild a tag.
        let data = masked(body.input);
        for (let before = ""; before !== data; ) {
            before = data;
            data = data.replace(/<\s*\/?\s*reports\b[^>]*>/gi, "");
        }
        const model = `${ai.configuration!.provider}/${llm.modelName}`;
        try {
            // Little thinking, as AI Studio's own triage asks (engine/llm/effort.ts); the limit stays, as Crowd4Test's prompt versions may be longer.
            const shorter = body.shorter ? `\n${repairNote("it was cut off at its length limit", true)}` : "";
            const prompt = `<reports>\n${data}\n</reports>\nAnswer with the JSON object now.${shorter}`;
            const text = await llm.text({ system, prompt, maxOutputTokens: 4_000, purpose: "analysis", effort: "low", cutOffFails: true });
            return { ok: true, model, promptVersion: body.promptVersion, text };
        } catch (e) {
            // Cut off: what came may already hold the whole object (a model that then repeats it); Crowd4Test reads it, and asks for a shorter answer if not.
            if (isLlmCallError(e) && e.cls === "bad_output" && e.info.detail === CUT_OFF_DETAIL)
                return { ok: true, model, promptVersion: body.promptVersion, text: e.partial ?? "", cutOff: true };
            // A limit stopped it before any provider call: say which, not that the provider did not answer.
            if (isBudgetExceeded(e)) return refuse("PROVIDER_FAILED", `${e.message}. ${RAISE_LIMIT}`);
            // Only the class of failure: the provider's own text could carry anything.
            const refused = isLlmCallError(e) && (e.cls === "auth" || e.cls === "credit" || e.cls === "model");
            return refuse(refused ? "KEY_UNUSABLE" : "PROVIDER_FAILED", refused ? AI_REFUSED : AI_NO_ANSWER);
        } finally {
            meter.finish();
        }
    });
}
