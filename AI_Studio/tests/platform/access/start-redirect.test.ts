/**
 * Sheet rows 34.1, 34.6, 35.1, 35.2 and 35.5: the UX and Responsive UI agents' "Create Test Scripts" step on an application set up as
 * http:// whose site moves every visitor to https:// on the same host (production jobs 0c278bcf, fb0a287d, 04a2ddfc, 7f07ba20, 8fb745df:
 * 1-2 pages, 12-16 journeys, 0 scripts, "No tests could be generated for this application"). The crawl followed only links on the http
 * origin and the per-page checks took only pages on it, so every page reached over https was left out.
 *
 * The fixture answers plain HTTP and TLS on one port, as a real site does on 80/443 under one host name: plain HTTP is a 301 to https.
 * Chromium is started with --ignore-certificate-errors for its self-signed certificate (the test's only stand-in); the AI is scripted with
 * 14 journeys. Runs the real engine (runGeneration) in a real browser. Port 7781.
 *   node scripts/with-lock.mjs browser -- npx vitest run tests/platform/access/start-redirect.test.ts
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { chromium } from "playwright";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("../../../src/engine/discovery/browser.js", async (importOriginal) => ({
    ...(await importOriginal<typeof import("../../../src/engine/discovery/browser.js")>()),
    launchChromium: async () => chromium.launch({ headless: true, args: ["--no-sandbox", "--ignore-certificate-errors"] }),
}));
// One test below stands in for a run whose script creation made nothing: its visual baselines are left out when NO_VISUAL is set.
vi.mock("../../../src/engine/visual/baseline.js", async (importOriginal) => {
    const real = await importOriginal<typeof import("../../../src/engine/visual/baseline.js")>();
    return { ...real, generateVisualSpecs: (...a: Parameters<typeof real.generateVisualSpecs>) => (process.env.NO_VISUAL ? [] : real.generateVisualSpecs(...a)) };
});

import { loadConfig } from "../../../src/config.js";
import { selectKeyPages } from "../../../src/engine/a11y/specs.js";
import { sameSiteLanding } from "../../../src/engine/discovery/start-url.js";
import type { EngineEvent } from "../../../src/engine/context.js";
import type { LlmClient } from "../../../src/engine/llm/provider.js";
import { runGeneration, type GenerationRequest, type GenerationSink } from "../../../src/engine/orchestrator.js";
import type { AppModel } from "../../../src/engine/understanding/app-model.js";

const PORT = 7781;
const HTTP_URL = `http://localhost:${PORT}/`;
const HTTPS_ORIGIN = `https://localhost:${PORT}`;
const PAGES = ["products", "product-1", "cart", "checkout", "orders", "about", "contact", "faq", "blog", "careers", "terms", "privacy", "help"];
const html = (title: string, body: string) =>
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title></head><body><header><nav aria-label="Main">${PAGES.map((p) => `<a href="/${p}">${p}</a>`).join(" ")}</nav></header><main><h1>${title}</h1>${body}</main></body></html>`;

let dir = "";
let server: net.Server;

/** 14 journeys over the fixture's pages, as the understanding call answered in production (13-16 there). */
const JOURNEYS = Array.from({ length: 14 }, (_, i) => ({ name: `Journey ${i + 1}: visit ${PAGES[i % PAGES.length]}`, description: "A visitor reads a page", steps: ["Open the page"], priority: "medium" as const, pages: ["/", `/${PAGES[i % PAGES.length]}`], requiresAuth: false }));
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
            const answers = [{ siteType: "ecommerce", purpose: "A small shop", features: ["Browse", "Buy"], pagePurposes: [], journeys: JOURNEYS, authenticationMechanisms: [] }, { scenarios: [] }, { requirements: [] }];
            for (const a of answers) {
                const r = args.schema.safeParse(a);
                if (r.success) return r.data;
            }
            throw new Error("not scripted");
        }) as LlmClient["object"],
    } as unknown as LlmClient;
}

/** What one run of the engine left: its events, tests, model, counters, and pictures taken. */
async function generate(agent: "ux" | "responsive-ui", extra: Partial<GenerationRequest> = {}) {
    const events: EngineEvent[] = [];
    const tests: string[] = [];
    const counters: Record<string, number> = {};
    const pictures: string[] = [];
    const scripts: string[] = [];
    let model: AppModel | undefined;
    let n = 0;
    const abort = new AbortController();
    const sink: GenerationSink = {
        phase: async (_s, phase, state) => {
            // The step under test is script creation: validation (running the scripts) is not waited for.
            if (phase === "validation" && state === "running") abort.abort();
        },
        counters: async (patch) => void Object.assign(counters, patch),
        saveModel: async (m) => void (model = m),
        nextTestKey: async (prefix) => `${prefix}-${String(++n).padStart(3, "0")}`,
        createTest: async ({ spec }) => (tests.push(spec.title), { id: spec.testId, testId: spec.testId }),
        updateTest: async () => undefined,
        saveScript: async (h, script) => (scripts.push(script.content), `script-${h.testId}`),
        recordExecution: async () => undefined,
        saveTextArtifact: async () => undefined,
        saveImageArtifact: async (_k, name) => (pictures.push(name), name),
        saveBaselines: async () => undefined,
        loadBaselines: async () => [],
        startAgentRun: async () => "run",
        agentAction: () => undefined,
        finishAgentRun: async () => undefined,
    };
    // The options the two agents' production jobs ran with (options_json), on a smaller page cap.
    const options: Partial<GenerationRequest> =
        agent === "ux"
            ? { healthChecks: true, functionalTests: false, accessibility: false, securityChecks: false, inputChecks: false, contractChecks: false, accessChecks: false }
            : { healthChecks: false, visual: true, variants: ["phone-375"], visionChecks: false, functionalTests: false, accessibility: false, securityChecks: false, inputChecks: false, contractChecks: false, accessChecks: false };
    const summary = await runGeneration(
        { config: loadConfig({ CONCURRENCY: "2", MAX_REPAIR_ATTEMPTS: "0", DATA_DIR: dir } as never), llm: scriptedLlm(), emit: (e) => void events.push(e), signal: abort.signal },
        { url: HTTP_URL, targets: ["web"], maxPages: 20, maxDepth: 2, maxScenarios: 50, level: "thorough", useMemory: false, allowMutatingApiTests: false, ...options, ...extra } as GenerationRequest,
        sink,
    ).catch((e: unknown) => (abort.signal.aborted ? undefined : Promise.reject(e)));
    return { summary, events, tests, counters, model, pictures, scripts };
}

beforeAll(async () => {
    dir = fs.mkdtempSync(path.join(process.env.TMPDIR ?? os.tmpdir(), "start-redirect-"));
    execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-subj", "/CN=localhost", "-days", "1", "-keyout", path.join(dir, "key.pem"), "-out", path.join(dir, "cert.pem")], { stdio: "ignore" });
    const site = (req: http.IncomingMessage, res: http.ServerResponse) => {
        const p = (req.url ?? "/").split("?")[0]!.replace(/^\/+/, "");
        if (p && !PAGES.includes(p)) return (res.writeHead(404, { "content-type": "text/html" }), res.end(html("Not found", "")));
        res.writeHead(200, { "content-type": "text/html" });
        res.end(html(p ? `Shop ${p}` : "Shop", `<p>The ${p || "home"} page.</p>`));
    };
    const secure = https.createServer({ key: fs.readFileSync(path.join(dir, "key.pem")), cert: fs.readFileSync(path.join(dir, "cert.pem")) }, site);
    const plain = http.createServer((req, res) => (res.writeHead(301, { location: `${HTTPS_ORIGIN}${req.url ?? "/"}` }), res.end()));
    // One port, both protocols: a TLS hello starts with 0x16.
    server = net.createServer((socket) =>
        socket.once("data", (first) => {
            socket.pause();
            socket.unshift(first);
            (first[0] === 0x16 ? secure : plain).emit("connection", socket);
            process.nextTick(() => socket.resume());
        }),
    );
    await new Promise<void>((r) => server.listen(PORT, "localhost", r));
}, 30_000);

afterAll(async () => {
    await new Promise((r) => server?.close(r));
    fs.rmSync(dir, { recursive: true, force: true });
});

describe("the start address the site moves on the same host", () => {
    it("is followed for http to https and for www., and not to another host or back to http", () => {
        expect(sameSiteLanding("http://shop.example/", "https://shop.example/")).toBe("https://shop.example/");
        expect(sameSiteLanding("http://shop.example/app?x=1", "https://shop.example/login")).toBe("https://shop.example/app?x=1");
        expect(sameSiteLanding("https://shop.example/", "https://www.shop.example/")).toBe("https://www.shop.example/");
        expect(sameSiteLanding("https://shop.example/", "https://shop.example/home")).toBeUndefined();
        expect(sameSiteLanding("http://shop.example/", "https://login.other.example/")).toBeUndefined();
        expect(sameSiteLanding("https://shop.example/", "http://shop.example/")).toBeUndefined();
    });
    it("a page the site served over https on the same host is a key page of an http:// application; another host's is not", () => {
        const page = (url: string) => ({ url, path: new URL(url).pathname, type: "content", depth: 0, status: 200, forms: [] });
        const model = { origin: "http://shop.example", authentication: { loggedIn: false }, pages: [page("https://shop.example/about"), page("https://other.example/blog")] } as unknown as AppModel;
        expect(selectKeyPages(model, 10).map((k) => k.page.url)).toEqual(["https://shop.example/about"]);
    });
});

describe("an application set up as http:// on a site that moves to https://", () => {
    it("UX agent: explores the https pages and creates its page scripts, with the 14 journeys found", async () => {
        const r = await generate("ux");
        expect(r.model?.journeys.length).toBe(14);
        expect(r.counters.pagesDiscovered).toBeGreaterThanOrEqual(13);
        // One script per key page (a11y/specs.ts selectKeyPages caps each page type), never none: production made 0 here.
        expect(r.tests.length).toBeGreaterThanOrEqual(5);
        expect(r.tests.every((t) => /is healthy/.test(t))).toBe(true);
        expect(r.events.find((e) => e.kind === "start_redirected")?.message).toContain(HTTPS_ORIGIN);
    }, 180_000);

    it("Retry from that run's checkpoint aims its scripts at the https address, not the http one it was set up with", async () => {
        const first = await generate("ux");
        const r = await generate("ux", { resume: { version: 1, stage: "understood", model: first.model!, specBaseTrusted: false, accessReach: [], apiAccess: [] } });
        expect(r.events.map((e) => e.kind)).toContain("exploration_resumed");
        expect(r.scripts.length).toBeGreaterThanOrEqual(5);
        expect(r.scripts.every((t) => t.includes(HTTPS_ORIGIN) && !t.includes(`http://localhost:${PORT}`))).toBe(true);
    }, 240_000);

    it("Responsive UI agent: creates its screen-size scripts, with the 14 journeys found", async () => {
        const r = await generate("responsive-ui");
        expect(r.model?.journeys.length).toBe(14);
        expect(r.counters.pagesDiscovered).toBeGreaterThanOrEqual(13);
        expect(r.tests.length).toBeGreaterThanOrEqual(5);
    }, 180_000);

    it("Responsive UI agent: takes its screen-size pictures even when script creation made no script (35.5)", async () => {
        process.env.NO_VISUAL = "1";
        try {
            const r = await generate("responsive-ui");
            expect(r.tests).toEqual([]);
            expect(r.pictures.length).toBeGreaterThan(0);
        } finally {
            delete process.env.NO_VISUAL;
        }
    }, 240_000);
});
