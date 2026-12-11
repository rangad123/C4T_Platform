/**
 * AI-5: the Responsive UI agent measures signed-in pages with the session the exploration signed in with, when the project has sign-in
 * details but no saved browser session (the practice store case: /cart and /orders were never measured at any size). The session is kept
 * in memory only: it is never in the saved report, a text artifact or an event.
 * (A page that sends the browser to the sign-in page is "not tested", never clean: tests/engine/checks/responsive-engine.test.ts.)
 *
 * Runs the real engine (runGeneration) against a local app with a sign-in form; the AI is scripted. Port 7783.
 *   node scripts/with-lock.mjs browser -- npx vitest run tests/engine/checks/responsive-signed-in-session.test.ts
 */
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

// No visual baselines: no test script is made, so validation is skipped and the layout checks run at once.
vi.mock("../../../src/engine/visual/baseline.js", async (importOriginal) => ({ ...(await importOriginal<typeof import("../../../src/engine/visual/baseline.js")>()), generateVisualSpecs: () => [], generateSignedInVisualSpecs: () => [] }));

import { loadConfig } from "../../../src/config.js";
import type { EngineEvent } from "../../../src/engine/context.js";
import type { LlmClient } from "../../../src/engine/llm/provider.js";
import { runGeneration, type GenerationRequest, type GenerationSink } from "../../../src/engine/orchestrator.js";
import type { ResponsiveReport } from "../../../src/engine/responsive/index.js";

const PORT = 7783;
const URL = `http://localhost:${PORT}/`;
const SID = "s3ss10n-c00kie-value";
const page = (title: string, body: string) =>
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title><style>body{margin:0;font:16px sans-serif}main{padding:16px}</style></head><body><header><nav aria-label="Main"><a href="/">Home</a> <a href="/about">About</a> <a href="/account">Account</a> <a href="/login">Sign in</a></nav></header><main><h1>${title}</h1>${body}</main></body></html>`;

let server: http.Server;
let dir = "";

function scriptedLlm(): LlmClient {
    return {
        modelName: "scripted",
        model: undefined as never,
        usage: { inputTokens: 0, outputTokens: 0 },
        text: async () => "",
        imageObject: async () => {
            throw new Error("no image calls in this test");
        },
        object: (async (args: { schema: { safeParse: (v: unknown) => { success: boolean; data?: unknown } } }) => {
            for (const a of [{ siteType: "other", purpose: "A small site", features: ["Account"], pagePurposes: [], journeys: [], authenticationMechanisms: [] }, { scenarios: [] }, { requirements: [] }]) {
                const r = args.schema.safeParse(a);
                if (r.success) return r.data;
            }
            throw new Error("not scripted");
        }) as LlmClient["object"],
    } as unknown as LlmClient;
}

async function generate(extra: Partial<GenerationRequest>) {
    const events: EngineEvent[] = [];
    const texts: Array<{ kind: string; content: string }> = [];
    let n = 0;
    const sink: GenerationSink = {
        phase: async () => undefined,
        counters: async () => undefined,
        saveModel: async () => undefined,
        nextTestKey: async (prefix) => `${prefix}-${String(++n).padStart(3, "0")}`,
        createTest: async ({ spec }) => ({ id: spec.testId, testId: spec.testId }),
        updateTest: async () => undefined,
        saveScript: async (h) => `script-${h.testId}`,
        recordExecution: async () => undefined,
        saveTextArtifact: async (kind, _name, content) => void texts.push({ kind, content }),
        saveImageArtifact: async (_k, name) => name,
        saveBaselines: async () => undefined,
        loadBaselines: async () => [],
        startAgentRun: async () => "run",
        agentAction: () => undefined,
        finishAgentRun: async () => undefined,
    };
    await runGeneration(
        { config: loadConfig({ CONCURRENCY: "1", MAX_REPAIR_ATTEMPTS: "0", DATA_DIR: dir } as never), llm: scriptedLlm(), emit: (e) => void events.push(e) },
        { url: URL, targets: ["web"], maxPages: 10, maxDepth: 2, maxScenarios: 5, level: "quick", useMemory: false, allowMutatingApiTests: false, healthChecks: false, visual: true, variants: ["mobile-m"], visionChecks: false, functionalTests: false, accessibility: false, securityChecks: false, inputChecks: false, contractChecks: false, accessChecks: false, ...extra } as GenerationRequest,
        sink,
    );
    const saved = texts.find((t) => t.kind === "responsive-report");
    return { report: saved ? (JSON.parse(saved.content) as ResponsiveReport) : undefined, texts, events };
}

beforeAll(async () => {
    dir = fs.mkdtempSync(path.join(process.env.TMPDIR ?? os.tmpdir(), "responsive-session-"));
    server = http.createServer((req, res) => {
        const p = (req.url ?? "/").split("?")[0]!;
        const signedIn = new RegExp(`(?:^|;\\s*)sid=${SID}`).test(req.headers.cookie ?? "");
        const send = (html: string) => (res.writeHead(200, { "content-type": "text/html" }), res.end(html));
        if (p === "/login" && req.method === "POST") {
            let body = "";
            req.on("data", (c) => (body += c));
            req.on("end", () => {
                const ok = new URLSearchParams(body).get("password") === "pw-right";
                res.writeHead(302, ok ? { location: "/account", "set-cookie": `sid=${SID}; Path=/; HttpOnly` } : { location: "/login?bad=1" }).end();
            });
            return;
        }
        if (p === "/login") return send(page("Sign in", '<form method="post" action="/login"><label for="e">Email</label><input id="e" name="email" type="email"><label for="pw">Password</label><input id="pw" name="password" type="password"><button type="submit">Sign in</button></form>'));
        if (p === "/account") {
            if (!signedIn) return res.writeHead(302, { location: "/login?next=%2Faccount" }).end();
            // Too wide for a phone: the finding shows the account page itself was measured, not the sign-in page.
            return send(page("Your account", '<div id="orders-strip" style="width:900px;background:#eee">Recent orders</div>'));
        }
        if (p === "/" || p === "/about") return send(page(p === "/" ? "Home" : "About", "<p>Hello.</p>"));
        res.writeHead(404, { "content-type": "text/html" }).end(page("Not found", ""));
    });
    await new Promise<void>((r) => server.listen(PORT, "localhost", r));
}, 30_000);

afterAll(async () => {
    await new Promise((r) => server?.close(r));
    fs.rmSync(dir, { recursive: true, force: true });
});

describe("Responsive UI: signed-in pages with the exploration's own session", () => {
    it("with sign-in details and no saved session, the account page is measured signed in, and the session is never written out", async () => {
        const r = await generate({ credentials: { username: "member@example.test", password: "pw-right" } });
        expect(r.events.some((e) => e.kind === "auth_succeeded")).toBe(true);
        const account = r.report!.pages.find((p) => p.path === "/account");
        expect(account).toMatchObject({ signedIn: true, tested: ["mobile-m"], notTested: [] });
        expect(r.report!.findings.find((f) => f.path === "/account")).toMatchObject({ kind: "overflow-x", selector: "#orders-strip" });
        expect(r.report!.coverageNotes ?? []).not.toEqual(expect.arrayContaining([expect.stringMatching(/Signed-in pages not measured/)]));
        // Memory only: neither the cookie nor the password is in any saved artifact or event.
        expect(JSON.stringify([r.texts, r.events])).not.toMatch(new RegExp(`${SID}|pw-right`));
    }, 240_000);
});
