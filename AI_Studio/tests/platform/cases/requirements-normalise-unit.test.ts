/**
 * Requirements read with a model (fast tier, scripted model through the real structured-output path):
 *  - a cut-off answer keeps its whole items, and the candidates it never reached keep the parser's form (never asked for fewer);
 *  - the model may reword a requirement, never change its numbers, and a requirement it adds stays only when the document says it.
 */
import { MockLanguageModelV3 } from "ai/test";
import { describe, expect, it } from "vitest";
import { loadConfig } from "../../../src/config.js";
import type { EngineContext, EngineEvent } from "../../../src/engine/context.js";
import { llmClientFromModel } from "../../../src/engine/llm/provider.js";
import { ResilientModel, type ModelV3 } from "../../../src/engine/llm/resilience.js";
import { parseRequirements, parseRequirementsDeterministic } from "../../../src/engine/requirements/parse.js";

const fast = { baseDelayMs: 1, maxDelayMs: 2, attemptTimeoutMs: 2000, deadlineMs: 10_000, breakerFailures: 3, breakerCooldownMs: 60_000 };
const reply = (text: string, finish: "stop" | "length" = "stop") => ({
    content: [{ type: "text" as const, text }],
    finishReason: { unified: finish, raw: finish },
    usage: { inputTokens: { total: 7, noCache: 7, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 3, text: 3, reasoning: 0 } },
    warnings: [],
});

function ctxWith(answers: Array<ReturnType<typeof reply>>, prompts: string[], events: EngineEvent[]): EngineContext {
    const m = new MockLanguageModelV3({
        doGenerate: async (o) => {
            prompts.push(JSON.stringify(o.prompt));
            return answers.shift() ?? reply("no more answers");
        },
    });
    const llm = llmClientFromModel(new ResilientModel([{ name: "m", provider: "x", breakerKey: "x", model: m as unknown as ModelV3 }], { policy: fast }), "m");
    return { config: loadConfig({}), llm, emit: (e) => void events.push(e) };
}

const DOC = `## Account
- The user must be able to sign up with an email address.
- The user must be able to sign in with a password.
- The user must be able to reset a forgotten password.
- The user must be able to delete the account.
`;

describe("reading requirements with a model", () => {
    it("a cut-off answer loses none of the requirements it did not reach", async () => {
        const det = parseRequirementsDeterministic(DOC);
        expect(det.map((r) => r.id)).toEqual(["R-001", "R-002", "R-003", "R-004"]);
        const full = JSON.stringify({ requirements: det.map((r) => ({ id: r.id, text: r.text, kind: "functional" })) });
        // Cut inside the third item: two whole items are left.
        const cutOff = full.slice(0, full.indexOf('"R-003"') + 12);
        const shorter = JSON.stringify({ requirements: det.slice(0, 2).map((r) => ({ id: r.id, text: r.text, kind: "functional" })) });
        const prompts: string[] = [];
        const events: EngineEvent[] = [];
        const reqs = await parseRequirements(ctxWith([reply(cutOff, "length"), reply(shorter)], prompts, events), DOC);
        expect(reqs.map((r) => r.text)).toEqual(det.map((r) => r.text));
        expect(prompts.join(" ")).not.toContain("half as many");
        expect(events.find((e) => e.kind === "requirements_parsed")?.message).toMatch(/2 kept as the parser read them/);
    });

    it("keeps the document's numbers and drops a requirement the document does not state", async () => {
        const doc = "## Sign-up\n- The username must be at most 30 characters.\n- The password must be at least 8 characters.\n";
        const det = parseRequirementsDeterministic(doc);
        expect(det.map((r) => r.id)).toEqual(["R-001", "R-002"]);
        const answer = {
            requirements: [
                { id: "R-001", text: "The username must be at most 20 characters.", kind: "validation" },
                { id: "R-002", text: "On sign-up, the password must be at least 8 characters.", kind: "validation" },
                { id: "", text: "The account is locked after 3 failed sign-ins.", kind: "security" },
            ],
        };
        const events: EngineEvent[] = [];
        const reqs = await parseRequirements(ctxWith([reply(JSON.stringify(answer))], [], events), doc);
        const texts = reqs.map((r) => r.text);
        expect(texts).toEqual([det[0]!.text, "On sign-up, the password must be at least 8 characters."]);
        expect(texts.join(" ")).not.toMatch(/at most 20|locked after 3/);
        expect(events.find((e) => e.kind === "requirements_parsed")?.message).toMatch(/1 the AI added but the document does not say/);
    });

    it("keeps a requirement the model added when the document says it", async () => {
        const doc = "## Sign-up\n- The username must be at most 30 characters.\n\nAfter 5 failed sign-ins the account is locked for an hour.\n";
        const det = parseRequirementsDeterministic(doc);
        const answer = {
            requirements: [
                ...det.map((r) => ({ id: r.id, text: r.text, kind: "validation" })),
                { id: "", text: "The account is locked for an hour after 5 failed sign-ins.", kind: "security" },
            ],
        };
        const reqs = await parseRequirements(ctxWith([reply(JSON.stringify(answer))], [], []), doc);
        expect(reqs.map((r) => r.text)).toContain("The account is locked for an hour after 5 failed sign-ins.");
    });
});
