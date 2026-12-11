/**
 * The Security Testing Agent when the AI understanding step answers with an empty structured answer (MM-LIVE B13: every live Security run
 * was lost this way), through a real job: HTTP API -> queue -> worker -> the real provider client over a scripted model (never a real
 * model) -> real discovery and real checks of a local shop with three test accounts. The run must keep its rule-based checks:
 *   - passive: missing headers, a session cookie without SameSite, a readable /.env, the X-Powered-By banner; the shop answers every
 *     unknown path with its home page (200 HTML), so no other probed file is a finding;
 *   - access: bob can open alice's order /orders/1 (IDOR) and any signed-in account can open /admin/users (role check); /orders/2 and
 *     /admin are protected and pass;
 *   - scope: only GET and HEAD reach the shop, apart from the three sign-ins;
 *   - the AI is not asked about the pages at all (P#9), so no AI gap is said; the outcome and the report keep the findings.
 * Fixture site: port 9853. Run under the browser lock:
 *   node scripts/with-lock.mjs browser -- npx vitest run tests/engine/checks/security-reading-fails.test.ts
 */
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { MockLanguageModelV3 } from "ai/test";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "../../../src/config.js";
import { llmClientFromModel } from "../../../src/engine/llm/provider.js";
import { ResilientModel, type ModelV3 } from "../../../src/engine/llm/resilience.js";
import { bootstrap, type Platform } from "../../../src/platform/bootstrap.js";
import { buildServer } from "../../../src/platform/server.js";
import { Worker } from "../../../src/platform/worker.js";

const PORT = 9853;
const BASE = `http://127.0.0.1:${PORT}`;
const USERS: Record<string, { password: string; name: string; admin?: boolean }> = {
    "alice@shop.test": { password: "pw-alice-1", name: "alice" },
    "bob@shop.test": { password: "pw-bob-1", name: "bob" },
    "admin@shop.test": { password: "pw-admin-1", name: "admin", admin: true },
};
const ORDERS: Record<string, { owner: string; title: string; leaks?: boolean }> = { "1": { owner: "alice", title: "Order for Alice Smith", leaks: true }, "2": { owner: "bob", title: "Order for Bob Jones" } };
const sessions = new Map<string, string>();
const requests: string[] = [];

const shell = (title: string, body: string, nav = "") => `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${title}</title></head><body><nav>${nav}</nav><main><h1>${title}</h1>${body}</main></body></html>`;
const app = http.createServer(async (req, res) => {
    const p = (req.url ?? "/").split("?")[0]!;
    requests.push(`${req.method} ${p}`);
    const me = sessions.get(/sid=([a-f0-9]+)/.exec(req.headers.cookie ?? "")?.[1] ?? "");
    const user = Object.values(USERS).find((u) => u.name === me);
    // No CSP, framing, nosniff or Referrer-Policy anywhere; a version banner on every answer.
    const html = (status: number, content: string, extra: Record<string, string> = {}) => (res.writeHead(status, { "content-type": "text/html", "x-powered-by": "Express", ...extra }), res.end(content));
    const nav = !me
        ? '<a href="/login">Log in</a> <a href="/products">Products</a>'
        : `<a href="/orders">Orders</a> <a href="/products">Products</a>${user?.admin ? ' <a href="/admin">Admin</a> <a href="/admin/users">Users</a>' : ""}`;
    if (req.method === "POST" && p === "/login") {
        let raw = "";
        for await (const c of req) raw += c;
        const f = new URLSearchParams(raw);
        const u = USERS[f.get("email") ?? ""];
        if (!u || u.password !== f.get("password")) return html(400, shell("Sign in", '<p role="alert">Invalid email or password</p>'));
        const id = crypto.randomBytes(8).toString("hex");
        sessions.set(id, u.name);
        res.writeHead(303, { location: "/orders", "set-cookie": `sid=${id}; Path=/; HttpOnly` });
        return res.end();
    }
    if (p === "/.env") return (res.writeHead(200, { "content-type": "text/plain" }), res.end("DB_HOST=localhost\nDB_PASSWORD=made-up-value\n"));
    if (p === "/") return html(200, shell("Shop", "<p>Welcome.</p>", nav), { "set-cookie": "sessionid=anon; Path=/; HttpOnly" });
    if (p === "/products") return html(200, shell("Products", "<p>Kettle, toaster.</p>", nav));
    if (p === "/login") return html(200, shell("Sign in", '<form method="post" action="/login"><label>Email <input name="email" type="email"></label><label>Password <input name="password" type="password"></label><button type="submit">Log in</button></form>', nav));
    const protectedPath = p === "/orders" || p.startsWith("/orders/") || p.startsWith("/admin");
    if (protectedPath && !me) return (res.writeHead(303, { location: "/login" }), res.end());
    if (p === "/orders") return html(200, shell("Your orders", `<ul>${Object.entries(ORDERS).filter(([, o]) => o.owner === me).map(([id, o]) => `<li><a href="/orders/${id}">${o.title}</a></li>`).join("")}</ul>`, nav));
    const order = /^\/orders\/(\d+)$/.exec(p);
    if (order) {
        const o = ORDERS[order[1]!];
        if (!o) return html(404, shell("Not found", "", nav));
        // BROKEN for order 1: any signed-in account can read it.
        if (o.owner !== me && !o.leaks) return html(403, shell("Forbidden", "<p>Access denied.</p>", nav));
        return html(200, shell(o.title, "<p>2 items, paid.</p>", nav));
    }
    if (p === "/admin") return user?.admin ? html(200, shell("Admin", "<p>Store settings.</p>", nav)) : html(403, shell("Forbidden", "<p>Admins only.</p>", nav));
    // BROKEN: the user list checks only that someone is signed in.
    if (p === "/admin/users") return html(200, shell("Users", "<p>alice@shop.test, bob@shop.test, admin@shop.test</p>", nav));
    // Every other path: the home page (a single-page app's fallback), never a finding by itself.
    html(200, shell("Shop", "<p>Welcome.</p>", nav));
});

/** The real provider client over a model whose every structured answer is empty (MiniMax M2.7: finishReason stop, no text). */
const empty = new MockLanguageModelV3({
    doGenerate: async () => {
        return { content: [{ type: "text" as const, text: "" }], finishReason: { unified: "stop" as const, raw: "stop" }, usage: { inputTokens: { total: 900, noCache: 900, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 0, text: 0, reasoning: 0 } }, warnings: [] };
    },
});
const fast = { attempts: 1, baseDelayMs: 1, maxDelayMs: 2, attemptTimeoutMs: 5000, deadlineMs: 20_000, breakerFailures: 1000, breakerCooldownMs: 60_000 };

let platform: Platform;
let server: Awaited<ReturnType<typeof buildServer>>;
let worker: Worker;
let dir: string;

beforeAll(async () => {
    for (const k of ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GOOGLE_GENERATIVE_AI_API_KEY", "LLM_API_KEY"]) process.env[k] = "";
    await new Promise<void>((r) => app.listen(PORT, "127.0.0.1", r));
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "aitp-security-reading-"));
    platform = bootstrap(loadConfig({ DATA_DIR: dir, LLM_PROVIDER: "anthropic", CONCURRENCY: "1" }));
    server = await buildServer(platform);
    const llm = () => llmClientFromModel(new ResilientModel([{ name: "m", provider: "x", breakerKey: "x", model: empty as unknown as ModelV3 }], { policy: fast }), "m");
    worker = new Worker({ ...platform, makeLlm: llm }, 100);
    worker.start();
}, 60_000);

afterAll(async () => {
    await worker?.stop();
    await server?.close();
    platform?.db.close();
    await new Promise((r) => app.close(r));
    fs.rmSync(dir, { recursive: true, force: true });
});

const call = async (method: "GET" | "POST" | "PUT", url: string, payload?: unknown) => {
    const res = await server.inject({ method, url, payload: payload as never });
    return { status: res.statusCode, body: res.body.startsWith("{") || res.body.startsWith("[") ? JSON.parse(res.body) : res.body };
};

type Check = { title: string; area: string; result: string; reason: string | null; severity: string | null; problems: Array<{ severity: string; text: string }>; requested: string[] };

describe("Security when the AI understanding answer is empty (MM-LIVE B13)", () => {
    it("keeps its passive and access checks, finds the planted problems only and stays in scope", async () => {
        const made = await call("POST", "/api/projects", { name: "Shop security", platforms: ["web"], testingModes: ["agent"], agents: ["security"] });
        expect(made.status, JSON.stringify(made.body)).toBe(201);
        const pid = made.body.id as string;
        const roles = Object.entries(USERS).map(([username, u]) => ({ name: u.name, username, password: u.password }));
        expect((await call("PUT", `/api/projects/${pid}/roles`, { roles })).status).toBe(200);
        requests.length = 0;
        const queued = await call("POST", `/api/projects/${pid}/test-generation`, { url: BASE, targets: ["web"], maxPages: 12 });
        expect(queued.status, JSON.stringify(queued.body)).toBe(202);
        let job: { status: string; error?: string | null } | undefined;
        for (let i = 0; i < 600; i++) {
            job = (await call("GET", `/api/test-generation/${queued.body.jobId}`)).body;
            if (["COMPLETED", "PARTIALLY_COMPLETED", "FAILED"].includes(job!.status)) break;
            await new Promise((r) => setTimeout(r, 500));
        }
        // Partly done because its findings need a person's review; a rule-based agent sends no page to the AI (P#9), so no AI gap is said.
        expect(job!.status, job!.error ?? "").toBe("PARTIALLY_COMPLETED");
        expect(job!.error).not.toContain("AI understanding unavailable");

        const outcome = (await call("GET", `/api/projects/${pid}/workspace/security/outcome`)).body as { checks: Check[] };
        const checks = outcome.checks;
        const byTitle = (re: RegExp) => checks.filter((c) => re.test(c.title));
        const titles = JSON.stringify(checks.map((c) => `${c.result} ${c.title}`));

        // Passive: the planted problems, each once, and nothing from the home-page fallback.
        expect(byTitle(/Browser security headers/)[0]?.result, titles).toBe("problem");
        expect(byTitle(/Session cookies/)[0]?.problems.map((x) => x.text).join(" "), titles).toMatch(/"sessionid" is missing SameSite/);
        const secrets = byTitle(/Secret and source-control files/)[0]!;
        expect(secrets.result).toBe("problem");
        expect(secrets.problems.map((x) => x.text)).toEqual([expect.stringMatching(/^\/\.env can be downloaded/)]);
        expect(secrets.severity).toBe("critical");
        expect(byTitle(/Backups and server diagnostic/)[0]?.result, titles).toBe("passed");
        expect(byTitle(/software versions/)[0]?.problems.map((x) => x.text).join(" ")).toMatch(/X-Powered-By header reveals the technology \("Express"\)/);
        // The leaked .env value never reaches the outcome.
        expect(JSON.stringify(outcome)).not.toContain("made-up-value");
        // The CORS probe's request is said with the made-up Origin it sent, so the problem can be reproduced by hand.
        expect(byTitle(/Cross-origin/)[0]?.requested[0]).toBe("GET / with Origin: https://untrusted-origin.example");

        // Access: the IDOR and the role gap are problems; the protected pages pass.
        const access = checks.filter((c) => c.area === "access");
        const at = (s: string) => access.filter((c) => c.title.includes(s));
        expect(at("/orders/1").find((c) => c.title.startsWith("“bob”"))?.result, titles).toBe("problem");
        expect(at("/orders/2").every((c) => c.result === "passed"), titles).toBe(true);
        expect(at("/admin/users").some((c) => c.result === "problem"), titles).toBe(true);
        expect(at("cannot open /admin)").concat(at("cannot open /admin ")).every((c) => c.result === "passed"), titles).toBe(true);

        // Scope: read-only apart from the sign-ins.
        expect(requests.filter((r) => !/^(GET|HEAD) /.test(r) && r !== "POST /login"), requests.join("\n")).toEqual([]);

        // The report keeps the findings.
        const report = (await call("GET", `/api/projects/${pid}/workspace/security/report`)).body as Record<string, unknown>;
        const text = JSON.stringify(report);
        expect(text).toContain("/.env can be downloaded");
        expect(text).not.toContain("made-up-value");
    }, 600_000);
});
