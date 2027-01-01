/**
 * The Security Testing Agent's outcome (Agent Workspace W2c, .scratch/agent-workspace/SPEC.md §3, CONTRACT.md):
 *
 *   - GET /api/projects/:id/workspace/security/outcome: its checks (access control, headers, exposure);
 *   - a rule-based failure (headers, cookies, CORS, HTTPS, exposure) is a fact: each of its problems with its severity, what was
 *     requested and what came back, counted whatever its finding's state (H2, W3-REVIEW.md);
 *   - an access-control problem waits for verification: verified means confirmed, classified or reported, as for the API agent (L1);
 *     only those are findings, each with its reproduction; one still being verified shows how far it got on its check;
 *   - each check names the newest of the agent's runs that made or ran it (its link opens that run, L2);
 *   - a problem a person marked "not a bug" is dismissed, rule-based or access (a person's verdict outranks the verification state):
 *     listed with who said so and why, out of the counts and the headline (as Accessibility, dismissedTests);
 *   - nothing of another agent: a Responsive UI run in the same project adds nothing here;
 *   - `?run=` answers one run's part, a stopped run's checks included; another agent's run answers 404;
 *   - the Workspace card's headline.
 *
 * Browser-free: node scripts/with-lock.mjs tsc -- npx vitest run tests/platform/agents/agent-outcome-security.test.ts
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "../../../src/config.js";
import { TestSpecSchema } from "../../../src/engine/spec/schema.js";
import type { ScriptRun } from "../../../src/engine/validation/runner.js";
import { bootstrap, type Platform } from "../../../src/platform/bootstrap.js";
import { CandidateFindingStore } from "../../../src/platform/findings/candidate-finding-store.js";
import { executionFinding } from "../../../src/platform/findings/adapters.js";
import { DEFAULT_JOB_OPTIONS } from "../../../src/platform/repo.js";
import { testingAgentsOf } from "../../../src/platform/testing-agents/routes.js";
import { evaluateSecurity, PROBE_ORIGIN, SECURITY_CHECKS, type SecurityCall, type SecurityCheck } from "../../../src/engine/security/checks.js";
import { failingTitle, problemTitle } from "../../../src/platform/agent-outcomes/security.js";
import { buildServer } from "../../../src/platform/server.js";

const KEY = "agent-outcome-security-key-7c2a";
let platform: Platform;
let app: Awaited<ReturnType<typeof buildServer>>;
let dir = "";
let pid = "";
const ids: Record<string, string> = {};

const call = async (url: string) => {
    const r = await app.inject({ method: "GET", url, headers: { "x-api-key": KEY } });
    return { status: r.statusCode, body: JSON.parse(r.body) } as { status: number; body: any };
};

const spec = (testId: string, title: string, steps: unknown[], kind: "api" | "web" = "api") =>
    TestSpecSchema.parse({ testId, title, kind, type: kind === "api" ? "security" : "visual", priority: "high", steps, expectedResults: [`${title}.`] });
const headers = spec("API-001", "Browser security headers are set (/)", [
    { action: "request", method: "GET", path: "/", auth: "none", description: "Request / (read-only)" },
    { action: "assertResponse", check: "securityHeaders", expected: "csp,frame,nosniff,referrer", description: "Security headers are present" },
]);
const files = spec("API-002", "Secret and source-control files cannot be downloaded", [
    { action: "request", method: "GET", path: "/.env", auth: "none", description: "Request /.env (read-only)" },
    { action: "assertResponse", check: "noExposedFiles", description: "None of these files can be read" },
]);
const access = spec(
    "WEB-001",
    "A visitor cannot open /admin",
    [
        { action: "navigate", url: "/admin", description: "Open /admin signed out" },
        { action: "assert", check: "url", expected: "/login", description: "The visitor is sent to sign in" },
    ],
    "web",
);
const secrets = spec("API-005", "Secret and source-control files cannot be downloaded (2)", [
    { action: "request", method: "GET", path: "/.env", auth: "none", description: "Request /.env (read-only)" },
    { action: "request", method: "GET", path: "/.git/HEAD", auth: "none", description: "Request /.git/HEAD (read-only)" },
    { action: "assertResponse", check: "noExposedFiles", description: "None of these files can be read" },
]);
const orders = spec(
    "WEB-003",
    "A visitor cannot open /orders",
    [
        { action: "navigate", url: "/orders", description: "Open /orders signed out" },
        { action: "assert", check: "url", expected: "/login", description: "The visitor is sent to sign in" },
    ],
    "web",
);
const listing = spec("API-006", "The server does not reveal software versions or list folders (2)", [
    { action: "request", method: "GET", path: "/uploads/", auth: "none", description: "Request /uploads/ (read-only)" },
    { action: "assertResponse", check: "noInfoDisclosure", description: "No version banners or directory listings" },
]);
const profile = spec(
    "WEB-004",
    "A visitor cannot open /profile",
    [
        { action: "navigate", url: "/profile", description: "Open /profile signed out" },
        { action: "assert", check: "url", expected: "/login", description: "The visitor is sent to sign in" },
    ],
    "web",
);
const cookies = spec("API-003", "Session cookies are protected (/)", [
    { action: "request", method: "GET", path: "/", auth: "none", description: "Request / (read-only)" },
    { action: "assertResponse", check: "cookieFlags", expected: "httponly,samesite", description: "Session cookies have the protective flags" },
]);
const visual = spec("WEB-002", "Home page looks the same as its approved baseline (/)", [{ action: "navigate", url: "/" }, { action: "assert", check: "screenshot", expected: 100 }], "web");

const failed = (error: string): ScriptRun => ({ testId: "x", status: "failed", durationMs: 10, failedStepIndex: 1, steps: [{ index: 1, title: "check", status: "failed", error }], artifacts: [], responses: [], } as unknown as ScriptRun);

beforeAll(async () => {
    for (const k of ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GOOGLE_GENERATIVE_AI_API_KEY", "LLM_API_KEY"]) process.env[k] = "";
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "aitp-agent-sec-"));
    platform = bootstrap(loadConfig({ DATA_DIR: dir, SCHEDULER_ENABLED: "false", WORKER_EMBEDDED: "false", API_KEY: KEY, SECRET_KEY: "agent-outcome-security-0123456789" } as never));
    app = await buildServer(platform);
    await app.ready();

    const repo = platform.repo;
    pid = repo.createProject({ name: "Secure shop", platforms: ["web"], testingModes: ["agent"] }).id as string;
    await testingAgentsOf(platform).set(pid, ["security", "responsive-ui"] as never, "test");
    const appId = repo.createApplication(pid, "http://127.0.0.1:6533", { ...DEFAULT_JOB_OPTIONS });
    const suite = repo.getOrCreateSuite(pid, "General", "general");
    const job = async (agentId: string) => (await repo.createJob(pid, appId, { ...DEFAULT_JOB_OPTIONS, agentId } as never)).id;
    ids.first = await job("security");
    ids.stopped = await job("security");
    ids.visual = await job("responsive-ui");
    // An older run that names no agent, with both agents' switches on: it counts for each, and each keeps only its own tests.
    ids.legacy = (await repo.createJob(pid, appId, { ...DEFAULT_JOB_OPTIONS, visual: true })).id;
    const add = (jobId: string, s: typeof headers, status: "VALIDATED" | "NEEDS_REVIEW" | "PENDING", meta: Record<string, unknown>, reason?: string) => {
        const id = repo.insertTest({ projectId: pid, suiteId: suite, jobId, spec: s, framework: s.kind === "api" ? "playwright-api" : "playwright", validationStatus: status, meta });
        if (reason) repo.updateTest(id, { reason });
        return id;
    };
    ids.headers = add(ids.first, headers, "NEEDS_REVIEW", { security: true }, "Security check failed: 2 browser protections are missing.\n- [medium] No Content-Security-Policy.");
    ids.files = add(ids.first, files, "VALIDATED", { security: true });
    ids.access = add(ids.first, access, "NEEDS_REVIEW", { access: true }, "A visitor could open /admin.");
    ids.secrets = add(ids.first, secrets, "NEEDS_REVIEW", { security: true }, "Security check failed: 2 sensitive files are publicly readable\n- [critical] /.env can be downloaded by anyone (it holds secret settings).\n- [critical] /.git/HEAD can be downloaded by anyone.");
    ids.orders = add(ids.first, orders, "NEEDS_REVIEW", { access: true }, "A visitor could open /orders.");
    ids.profile = add(ids.first, profile, "NEEDS_REVIEW", { access: true }, "A visitor could open /profile.");
    ids.listing = add(ids.first, listing, "NEEDS_REVIEW", { security: true }, "Security check failed: 1 detail about the server is exposed\n- [high] /uploads/ lists the files in a folder (directory listing).");
    ids.cookies = add(ids.stopped, cookies, "PENDING", { security: true });
    ids.legacySec = add(ids.legacy, spec("API-004", "The server does not reveal software versions or list folders", [{ action: "request", method: "GET", path: "/" }, { action: "assertResponse", check: "noInfoDisclosure" }]), "VALIDATED", { security: true });
    ids.legacyVisual = add(ids.legacy, spec("WEB-005", "Help page looks the same as its approved baseline (/help)", [{ action: "navigate", url: "/help" }, { action: "assert", check: "screenshot", expected: 100 }], "web"), "VALIDATED", { visual: true });
    ids.visualTest = add(ids.visual, visual, "NEEDS_REVIEW", { visual: true }, "The page differs from its approved baseline.");
    repo.setJobStatus(ids.first, "COMPLETED");
    repo.setJobStatus(ids.stopped, "FAILED", "Cancelled");
    repo.setJobStatus(ids.visual, "COMPLETED");
    repo.setJobStatus(ids.legacy, "COMPLETED");

    // The headers problem was reproduced (three replays failed the same way) but not confirmed; the /admin access problem is still
    // being verified; the /orders one was confirmed; the visual change (Responsive UI's) is verified too, and must not appear here.
    const store = new CandidateFindingStore(platform.sql);
    const finding = async (testId: string, s: typeof headers, error: string, verified: boolean, confirm = false) => {
        const f = (await store.upsert({ projectId: pid, jobId: ids.first, testId, finding: executionFinding({ id: testId, title: s.title, spec: s }, failed(error)) })).finding;
        await store.transition(pid, f.id, { to: "verification_pending", by: "engine" });
        if (verified) {
            const attempt = { outcome: "failed", failedStep: 2, check: s.steps[1]!.action === "assertResponse" ? "securityHeaders" : "url", error };
            await store.transition(pid, f.id, { to: "reproduced", by: "engine", set: { severity: confirm ? "high" : "medium", attempts: [attempt, attempt, attempt] } });
            if (confirm) await store.transition(pid, f.id, { to: "confirmed", by: "person", reason: "Seen it myself." });
        }
        return f.id;
    };
    ids.headersFinding = await finding(ids.headers, headers, "Security check failed: 2 browser protections are missing.", true);
    ids.accessFinding = await finding(ids.access, access, "Expected /login, got /admin", false);
    ids.ordersFinding = await finding(ids.orders, orders, "Expected /login, got /orders", true, true);
    // A rule-based problem a person confirmed: its state shows on its check; it is not listed a second time as a finding.
    ids.secretsFinding = await finding(ids.secrets, secrets, "Security check failed: 2 sensitive files are publicly readable", true, true);
    // A person marked the folder listing not a bug (it is a public downloads folder).
    const listed = (await store.upsert({ projectId: pid, jobId: ids.first, testId: ids.listing, finding: executionFinding({ id: ids.listing, title: listing.title, spec: listing }, failed("Security check failed: 1 detail about the server is exposed")) })).finding;
    await store.transition(pid, listed.id, { to: "not_a_bug", by: "person", actor: { label: "Asha" }, reason: "It is our public downloads folder." });
    // A person marked the /profile access problem not a bug while it was being verified (the page is public by design).
    const prof = (await store.upsert({ projectId: pid, jobId: ids.first, testId: ids.profile, finding: executionFinding({ id: ids.profile, title: profile.title, spec: profile }, failed("Expected /login, got /profile")) })).finding;
    await store.transition(pid, prof.id, { to: "verification_pending", by: "engine" });
    await store.transition(pid, prof.id, { to: "not_a_bug", by: "person", actor: { label: "Asha" }, reason: "Profiles are public by design." });
    ids.visualFinding = await finding(ids.visualTest, visual, "12 pixels are different", true, true);
}, 60_000);

afterAll(async () => {
    await app?.close();
    platform?.db.close();
    fs.rmSync(dir, { recursive: true, force: true });
});

describe("the Security Testing Agent's outcome", () => {
    it("lists its checks by area, rule-based problems as facts with evidence, verified access findings with their reproduction, nothing of another agent", async () => {
        const r = await call(`/api/projects/${pid}/workspace/security/outcome`);
        expect(r.status).toBe(200);
        const o = r.body;
        expect(o.runs).toBe(3);
        const byKey = Object.fromEntries(o.checks.map((c: any) => [c.testKey, c]));
        expect(Object.keys(byKey).sort()).toEqual(["API-001", "API-002", "API-003", "API-004", "API-005", "API-006", "WEB-001", "WEB-003", "WEB-004"]);
        // An access problem a person marked not a bug: dismissed too, not "not verified yet".
        expect(byKey["WEB-004"]).toMatchObject({ area: "access", result: "problem", dismissed: "A person marked this not a bug: Profiles are public by design." });
        expect(byKey["WEB-001"].dismissed).toBeNull();
        // Dismissed: listed with the person's reason, its high problem left out of the counts below.
        expect(byKey["API-006"]).toMatchObject({ result: "problem", dismissed: "A person marked this not a bug: It is our public downloads folder." });
        expect(byKey["API-001"].dismissed).toBeNull();
        // Reproduced is not verified (L1): the API agent's meaning.
        expect(byKey["API-001"]).toMatchObject({ area: "headers", result: "problem", severity: "medium", finding: { id: ids.headersFinding, state: "reproduced", verified: false } });
        expect(byKey["API-001"].reason).toContain("Content-Security-Policy");
        // A rule-based failure is a fact: its problems with their severity, what was requested and what came back.
        expect(byKey["API-001"]).toMatchObject({ problems: [{ severity: "medium", title: "No Content-Security-Policy", where: ["/"], text: "No Content-Security-Policy." }], requested: ["GET /"], jobId: ids.first });
        expect(byKey["API-005"]).toMatchObject({
            area: "exposure",
            result: "problem",
            severity: "critical",
            finding: { id: ids.secretsFinding, state: "confirmed", verified: true },
            requested: ["GET /.env", "GET /.git/HEAD"],
            problems: [
                { severity: "critical", title: "Anyone can download /.env", where: ["/.env"], text: "/.env can be downloaded by anyone (it holds secret settings)." },
                { severity: "critical", title: "Anyone can download /.git/HEAD", where: ["/.git/HEAD"], text: "/.git/HEAD can be downloaded by anyone." },
            ],
        });
        expect(byKey["API-002"]).toMatchObject({ area: "exposure", result: "passed", reason: null, finding: null, problems: [], severity: null });
        expect(byKey["API-003"]).toMatchObject({ area: "headers", result: "not-run", jobId: ids.stopped });
        // The legacy run made it, and no newer run of this agent ran it.
        expect(byKey["API-004"]).toMatchObject({ jobId: ids.legacy });
        // An access problem is not a fact: it shows how far its verification got, and lists no rule-based problems.
        expect(byKey["WEB-001"]).toMatchObject({ area: "access", result: "problem", problems: [], finding: { id: ids.accessFinding, state: "verification_pending", label: "Verification pending", verified: false } });
        expect(byKey["WEB-003"]).toMatchObject({ area: "access", result: "problem", severity: "high", finding: { id: ids.ordersFinding, state: "confirmed", verified: true } });

        // Findings: the verified access problems only (a rule-based problem is listed on its check, not twice).
        expect(o.findings.map((f: any) => f.id)).toEqual([ids.ordersFinding]);
        expect(o.findings[0]).toMatchObject({ testKey: "WEB-003", area: "access", label: "Confirmed", severity: "high", steps: ["Open /orders signed out", "The visitor is sent to sign in"], reproduced: { same: 3, of: 3 } });
        expect(o.findings[0].observed).toContain("got /orders");
        // Counted: every rule-based problem by its severity, a verified access finding by its own, the rest as not verified yet.
        expect(o.counts).toEqual({ critical: 2, high: 1, medium: 1, low: 0, notVerified: 1 });

        // Not another agent's: the Responsive UI run's test and its verified finding are absent.
        const all = JSON.stringify(o);
        expect(all).not.toContain("WEB-002");
        expect(all).not.toContain("WEB-005");
        expect(all).not.toContain(ids.visualFinding);
    });

    it("answers one run's part, a stopped run's checks kept, and refuses another agent's run", async () => {
        const first = await call(`/api/projects/${pid}/workspace/security/outcome?run=${ids.first}`);
        expect(first.status).toBe(200);
        expect(first.body.checks.map((c: any) => c.testKey).sort()).toEqual(["API-001", "API-002", "API-005", "API-006", "WEB-001", "WEB-003", "WEB-004"]);
        expect(first.body.findings).toHaveLength(1);
        const stopped = await call(`/api/projects/${pid}/workspace/security/outcome?run=${ids.stopped}`);
        expect(stopped.status).toBe(200);
        expect(stopped.body.checks.map((c: any) => c.testKey)).toEqual(["API-003"]);
        expect(stopped.body.findings).toEqual([]);
        expect(stopped.body.counts).toEqual({ critical: 0, high: 0, medium: 0, low: 0, notVerified: 0 });
        expect((await call(`/api/projects/${pid}/workspace/security/outcome?run=${ids.visual}`)).status).toBe(404);
    });

    it("shows an older run's own result on its page, from that run's executions, and the newest run's the current one", async () => {
        const repo = platform.repo;
        const hp = repo.createProject({ name: "History shop", platforms: ["web"], testingModes: ["agent"] }).id as string;
        await testingAgentsOf(platform).set(hp, ["security"] as never, "test");
        const appId = repo.createApplication(hp, "http://127.0.0.1:6535", { ...DEFAULT_JOB_OPTIONS });
        const suite = repo.getOrCreateSuite(hp, "General", "general");
        const older = (await repo.createJob(hp, appId, { ...DEFAULT_JOB_OPTIONS, agentId: "security" } as never)).id;
        const cors = spec("API-001", "Cross-origin access (CORS) is not wide open", [
            { action: "request", method: "GET", path: "/", headers: { Origin: "https://untrusted-origin.example" }, description: "Request / from another origin (read-only)" },
            { action: "assertResponse", check: "corsPolicy", description: "The made-up origin is not trusted" },
        ]);
        const tls = spec("API-002", "The HTTPS certificate is valid and not about to expire", [{ action: "request", method: "GET", path: "/" }, { action: "assertResponse", check: "tlsCertificate", expected: 14 }]);
        const ids2 = { cors: repo.insertTest({ projectId: hp, suiteId: suite, jobId: older, spec: cors, framework: "playwright-api", validationStatus: "VALIDATED", meta: { security: true } }), tls: repo.insertTest({ projectId: hp, suiteId: suite, jobId: older, spec: tls, framework: "playwright-api", validationStatus: "VALIDATED", meta: { security: true } }) };
        const exec = (testId: string, jobId: string, status: string, at: string, steps: Array<{ index: number; title: string; status: string; error?: string }>, error?: string) =>
            repo.addExecution({ testId, scriptId: null, jobId, attempt: 1, status, durationMs: 10, startedAt: at, steps, ...(error ? { error } : {}) });
        // The older run: CORS found a problem (the check's own message), TLS could not connect (not a finding).
        exec(ids2.cors, older, "failed", "2026-11-20T10:00:00.000Z", [{ index: 0, title: "Request /", status: "passed" }, { index: 1, title: "The made-up origin is not trusted", status: "failed", error: "Error: Security check failed: 1 cross-origin problem.\n- [high] The server echoes any Origin with credentials allowed." }]);
        exec(ids2.tls, older, "failed", "2026-11-20T10:00:01.000Z", [{ index: 0, title: "Request /", status: "failed", error: "connect ECONNREFUSED 127.0.0.1:6535" }], "connect ECONNREFUSED 127.0.0.1:6535");
        repo.setJobStatus(older, "COMPLETED");
        // The newer run: both pass now.
        const newer = (await repo.createJob(hp, appId, { ...DEFAULT_JOB_OPTIONS, agentId: "security" } as never)).id;
        exec(ids2.cors, newer, "passed", "2026-11-21T10:00:00.000Z", []);
        repo.updateTest(ids2.cors, { reason: "Signed in as the default account\nWorth knowing: / sends Allow-Origin * together with Allow-Credentials." });
        exec(ids2.tls, newer, "passed", "2026-11-21T10:00:01.000Z", []);
        // A list check the validator judged a problem by another rule: the newest run's page keeps the validator's verdict.
        const list = spec("WEB-001", "Another account's orders stay closed", [{ action: "request", method: "GET", path: "/api/orders" }, { action: "assertResponse", check: "status", expected: 403 }]);
        const listId = repo.insertTest({ projectId: hp, suiteId: suite, jobId: newer, spec: list, framework: "playwright-api", validationStatus: "NEEDS_REVIEW", meta: { access: true } });
        repo.updateTest(listId, { reason: "Another account's orders were listed." });
        exec(listId, newer, "failed", "2026-11-21T10:00:02.000Z", [{ index: 1, title: "status", status: "failed", error: "Expected 403, got 200" }]);
        repo.setJobStatus(newer, "COMPLETED");

        const result = async (q: string) => Object.fromEntries((await call(`/api/projects/${hp}/workspace/security/outcome${q}`)).body.checks.map((c: any) => [c.testKey, c]));
        const old = await result(`?run=${older}`);
        expect(old["API-001"]).toMatchObject({ result: "problem" });
        expect(old["API-001"].reason).toContain("echoes any Origin");
        // That run's own problem, as a fact.
        expect(old["API-001"]).toMatchObject({ severity: "high", problems: [{ severity: "high", text: "The server echoes any Origin with credentials allowed.", where: ["/"] }], jobId: older });
        expect(old["API-002"]).toMatchObject({ result: "could-not-check" });
        expect(old["API-002"].reason).toContain("ECONNREFUSED");
        const now = await result(`?run=${newer}`);
        expect([now["API-001"].result, now["API-002"].result]).toEqual(["passed", "passed"]);
        // What a passing check found worth knowing is shown with it, and is no problem.
        expect(now["API-001"]).toMatchObject({ reason: "Worth knowing: / sends Allow-Origin * together with Allow-Credentials.", problems: [], severity: null });
        expect(now["API-002"].reason).toBeNull();
        expect(now["WEB-001"]).toMatchObject({ result: "problem", reason: "Another account's orders were listed." });
        const all = await result("");
        expect([all["API-001"].result, all["API-002"].result]).toEqual(["passed", "passed"]);
        // On the outcome each check names the newest run that ran it.
        expect([all["API-001"].jobId, all["WEB-001"].jobId]).toEqual([newer, newer]);
    });

    it("an older run's page counts every problem of a five-line message, as the current result does (round 10, security-3)", async () => {
        const repo = platform.repo;
        const hp = repo.createProject({ name: "Header shop", platforms: ["web"], testingModes: ["agent"] }).id as string;
        await testingAgentsOf(platform).set(hp, ["security"] as never, "test");
        const appId = repo.createApplication(hp, "https://127.0.0.1:6536", { ...DEFAULT_JOB_OPTIONS });
        const suite = repo.getOrCreateSuite(hp, "General", "general");
        const t = repo.insertTest({ projectId: hp, suiteId: suite, jobId: null, spec: headers, framework: "playwright-api", validationStatus: "VALIDATED", meta: { security: true } });
        const problems = [
            "- [medium] Content-Security-Policy is missing, so the browser has no allow-list for scripts. Add a Content-Security-Policy header (start with default-src 'self').",
            "- [low] Other sites can show this page in a frame (clickjacking). Add X-Frame-Options: DENY or SAMEORIGIN, or CSP frame-ancestors naming the allowed sites (not * or https:).",
            "- [low] X-Content-Type-Options: nosniff is missing, so browsers may guess file types. Add X-Content-Type-Options: nosniff.",
            "- [low] Referrer-Policy is missing or unsafe, so full page addresses may leak. Add Referrer-Policy: strict-origin-when-cross-origin.",
            "- [low] Strict-Transport-Security is missing, so browsers may use plain http. Add Strict-Transport-Security: max-age=31536000.",
        ];
        const message = `Error: Security check failed: 5 browser security headers missing or weak\n${problems.join("\n")}`;
        const exec = (jobId: string, status: string, at: string, steps: Array<{ index: number; title: string; status: string; error?: string }>) =>
            repo.addExecution({ testId: t, scriptId: null, jobId, attempt: 1, status, durationMs: 10, startedAt: at, steps });
        const older = (await repo.createJob(hp, appId, { ...DEFAULT_JOB_OPTIONS, agentId: "security" } as never)).id;
        exec(older, "failed", "2026-11-20T10:00:00.000Z", [{ index: 0, title: "Request /", status: "passed" }, { index: 1, title: "Security headers are present", status: "failed", error: message }]);
        repo.setJobStatus(older, "COMPLETED");
        const newer = (await repo.createJob(hp, appId, { ...DEFAULT_JOB_OPTIONS, agentId: "security" } as never)).id;
        exec(newer, "passed", "2026-11-21T10:00:00.000Z", []);
        repo.setJobStatus(newer, "COMPLETED");
        const check = (await call(`/api/projects/${hp}/workspace/security/outcome?run=${older}`)).body.checks[0];
        expect(check).toMatchObject({ result: "problem", severity: "medium" });
        expect(check.problems.map((p: { text: string }) => p.text)).toEqual(problems.map((l) => l.replace(/^- \[\w+\] /, "")));
    });

    it("says on the Workspace card what it found", async () => {
        const ws = await call(`/api/projects/${pid}/workspace`);
        // The critical and high problems are not hidden behind "no verified findings" (H2).
        expect(ws.body.agents.find((a: any) => a.id === "security").headline).toBe("Problems: 2 critical, 1 high, 1 medium, 1 access problem not verified yet. 2 of 9 checks passed");
    });

    // The functional checks the Security agent now makes itself (a sign-in secret in an API answer, a stated sign-in limit): behaviour
    // results depend on the data, so they count only once verified, as access results do.
    it("counts its behaviour problems only once verified", async () => {
        const repo = platform.repo;
        const hp = repo.createProject({ name: "Behaviour shop", platforms: ["web"], testingModes: ["agent"] }).id as string;
        await testingAgentsOf(platform).set(hp, ["security"] as never, "test");
        const appId = repo.createApplication(hp, "http://127.0.0.1:6536", { ...DEFAULT_JOB_OPTIONS });
        const suite = repo.getOrCreateSuite(hp, "General", "general");
        const j = (await repo.createJob(hp, appId, { ...DEFAULT_JOB_OPTIONS, agentId: "security" } as never)).id;
        const secret = spec("API-001", "GET /api/profile returns no password or other sign-in secret", [
            { action: "request", method: "GET", path: "/api/profile", auth: "default", description: "Read /api/profile signed in" },
            { action: "assertResponse", check: "jsonType", path: "password", expected: "undefined", description: "The answer holds no “password”" },
        ]);
        const limit = spec("API-002", "Sign-in is limited after 5 failed attempts", [
            { action: "request", method: "POST", path: "/api/login", auth: "none", description: "Sign-in attempt 6" },
            { action: "assertResponse", check: "status", expected: 429, description: "After 5 failed sign-ins the next one is refused" },
        ]);
        const add = (s: typeof secret, reason: string) => {
            const id = repo.insertTest({ projectId: hp, suiteId: suite, jobId: j, spec: s, framework: "playwright-api", validationStatus: "NEEDS_REVIEW", meta: { security: "functional" } });
            repo.updateTest(id, { reason });
            return id;
        };
        const secretId = add(secret, "The answer holds “password”.");
        const limitId = add(limit, "Expected status 429, got 401.");
        repo.setJobStatus(j, "COMPLETED");
        const store = new CandidateFindingStore(platform.sql);
        const open = async (testId: string, s: typeof secret, error: string) => {
            const f = (await store.upsert({ projectId: hp, jobId: j, testId, finding: executionFinding({ id: testId, title: s.title, spec: s }, failed(error)) })).finding;
            await store.transition(hp, f.id, { to: "verification_pending", by: "engine" });
            return f.id;
        };
        const secretFinding = await open(secretId, secret, "The answer holds “password”.");
        await open(limitId, limit, "Expected status 429, got 401.");

        const before = (await call(`/api/projects/${hp}/workspace/security/outcome`)).body;
        expect(before.checks.map((c: any) => [c.testKey, c.area, c.layer, c.result])).toEqual([
            ["API-001", "behaviour", "api", "problem"],
            ["API-002", "behaviour", "api", "problem"],
        ]);
        expect(before.counts).toEqual({ critical: 0, high: 0, medium: 0, low: 0, notVerified: 2 });
        expect(before.findings).toEqual([]);

        const attempt = { outcome: "failed", failedStep: 1, check: "jsonType", error: "The answer holds “password”." };
        await store.transition(hp, secretFinding, { to: "reproduced", by: "engine", set: { severity: "critical", attempts: [attempt, attempt, attempt] } });
        await store.transition(hp, secretFinding, { to: "confirmed", by: "person", reason: "Seen it myself." });
        const after = (await call(`/api/projects/${hp}/workspace/security/outcome`)).body;
        expect(after.counts).toEqual({ critical: 1, high: 0, medium: 0, low: 0, notVerified: 1 });
        expect(after.findings.map((f: any) => [f.testKey, f.area, f.severity])).toEqual([["API-001", "behaviour", "critical"]]);
    });

    // Owner 2026-11-26: the Security agent also tests the API. Its API access checks sit beside the page ones, each saying which it is.
    it("tells its API access checks from its page ones", async () => {
        const repo = platform.repo;
        const hp = repo.createProject({ name: "API and pages", platforms: ["web"], testingModes: ["agent"] }).id as string;
        await testingAgentsOf(platform).set(hp, ["security"] as never, "test");
        const appId = repo.createApplication(hp, "http://127.0.0.1:6534", { ...DEFAULT_JOB_OPTIONS });
        const suite = repo.getOrCreateSuite(hp, "General", "general");
        const j = (await repo.createJob(hp, appId, { ...DEFAULT_JOB_OPTIONS, agentId: "security" } as never)).id;
        const apiCheck = TestSpecSchema.parse({ ...spec("API-010", "A visitor cannot call GET /api/admin/users", [{ action: "request", method: "GET", path: "/api/admin/users", auth: "none", description: "Call it signed out" }, { action: "assertResponse", check: "statusDenied", expected: "{}", description: "Refused" }]), tags: ["security", "access-control", "api"] });
        repo.insertTest({ projectId: hp, suiteId: suite, jobId: j, spec: apiCheck, framework: "playwright-api", validationStatus: "VALIDATED", meta: { access: true } });
        repo.insertTest({ projectId: hp, suiteId: suite, jobId: j, spec: access, framework: "playwright", validationStatus: "VALIDATED", meta: { access: true } });
        repo.insertTest({ projectId: hp, suiteId: suite, jobId: j, spec: headers, framework: "playwright-api", validationStatus: "VALIDATED", meta: { security: true } });
        repo.setJobStatus(j, "COMPLETED");
        for (const url of [`/api/projects/${hp}/workspace/security/outcome`, `/api/projects/${hp}/workspace/security/outcome?run=${j}`]) {
            const by = Object.fromEntries((await call(url)).body.checks.map((c: any) => [c.testKey, c.layer]));
            expect(by).toEqual({ "API-010": "api", "WEB-001": "web", "API-001": "web" });
        }
    });

    // Live, 2026-12: two runs of 7 checks read "12 of 14 checks passed", with the one problem listed twice.
    it("counts a check once whatever the number of runs: the newest result, a confirmed finding kept, a person's verdict kept", async () => {
        const repo = platform.repo;
        const hp = repo.createProject({ name: "Two runs", platforms: ["web"], testingModes: ["agent"] }).id as string;
        await testingAgentsOf(platform).set(hp, ["security"] as never, "test");
        const appId = repo.createApplication(hp, "http://127.0.0.1:6537", { ...DEFAULT_JOB_OPTIONS });
        const suite = repo.getOrCreateSuite(hp, "General", "general");
        let key = 0;
        const store = new CandidateFindingStore(platform.sql);
        const made = async (results: Record<string, [typeof headers, "VALIDATED" | "NEEDS_REVIEW" | "PENDING", string?]>) => {
            const j = (await repo.createJob(hp, appId, { ...DEFAULT_JOB_OPTIONS, agentId: "security" } as never)).id;
            const made: Record<string, string> = {};
            for (const [name, [s, status, reason]] of Object.entries(results)) {
                // Each run makes its checks again, under new keys.
                const again = { ...s, testId: `${s.kind === "api" ? "API" : "WEB"}-${String(++key).padStart(3, "0")}` };
                made[name] = repo.insertTest({ projectId: hp, suiteId: suite, jobId: j, spec: again, framework: s.kind === "api" ? "playwright-api" : "playwright", validationStatus: status, meta: s.kind === "api" ? { security: true } : { access: true } });
                if (reason) repo.updateTest(made[name], { reason });
                repo.addExecution({ testId: made[name], scriptId: null, jobId: j, attempt: 1, status: status === "VALIDATED" ? "passed" : "failed", durationMs: 1, startedAt: `2026-12-0${key > 6 ? 2 : 1}T10:00:${String(key).padStart(2, "0")}.000Z`, steps: [] });
                if (reason) made[`${name}Finding`] = (await store.upsert({ projectId: hp, jobId: j, testId: made[name], finding: executionFinding({ id: made[name], title: s.title, spec: again }, failed(reason)) })).finding.id;
            }
            repo.setJobStatus(j, "COMPLETED");
            return { j, ...made } as Record<string, string>;
        };
        const banner = 'Security check failed: 1 detail about the server is exposed\n- [low] The Server header reveals the software version ("nginx/1.24.0 (Ubuntu)"), which helps attackers pick known exploits. Hide the version in the server settings.';
        const folder = "Security check failed: 1 detail about the server is exposed\n- [medium] /uploads/ lists the files in a folder (directory listing). Turn off directory listing in the server settings.";
        const server = spec("API-001", "The server does not reveal software versions or list folders", [{ action: "request", method: "GET", path: "/" }, { action: "request", method: "GET", path: "/uploads/" }, { action: "assertResponse", check: "noInfoDisclosure" }]);
        const open = (p: string) => `Access control check failed: 1 page may be open to someone who should not see it\n- [high] Someone who is not signed in can open ${p}.`;
        const page = (p: string) => spec("WEB-001", `Not signed in: cannot open ${p}`, [{ action: "navigate", url: p }, { action: "assert", check: "url", expected: "/login" }], "web");
        const first = await made({
            server: [server, "NEEDS_REVIEW", banner],
            files: [files, "VALIDATED"],
            headers: [headers, "NEEDS_REVIEW", "Security check failed: 1 header\n- [low] Referrer-Policy is missing or unsafe, so full page addresses may leak. Add Referrer-Policy: strict-origin-when-cross-origin."],
            admin: [page("/admin"), "NEEDS_REVIEW", open("/admin")],
            profile: [page("/profile"), "NEEDS_REVIEW", open("/profile")],
            listing: [listing, "NEEDS_REVIEW", folder],
        });
        const attempt = { outcome: "failed", failedStep: 1, check: "url", error: open("/admin") };
        await store.transition(hp, first.adminFinding!, { to: "verification_pending", by: "engine" });
        await store.transition(hp, first.adminFinding!, { to: "reproduced", by: "engine", set: { severity: "high", attempts: [attempt, attempt] } });
        await store.transition(hp, first.adminFinding!, { to: "confirmed", by: "person", reason: "Seen it myself." });
        await store.transition(hp, first.profileFinding!, { to: "not_a_bug", by: "person", actor: { label: "Asha" }, reason: "Public by design." });
        const second = await made({
            server: [server, "NEEDS_REVIEW", banner],
            files: [files, "VALIDATED"],
            headers: [headers, "VALIDATED"],
            admin: [page("/admin"), "VALIDATED"],
            profile: [page("/profile"), "NEEDS_REVIEW", open("/profile")],
            listing: [listing, "PENDING"],
        });
        const o = (await call(`/api/projects/${hp}/workspace/security/outcome`)).body;
        const by = Object.fromEntries(o.checks.map((c: any) => [c.title, c]));
        expect(o.checks).toHaveLength(6);
        // Found by both runs: one problem, named by what is wrong; the message does not say which address showed it, so none is named.
        expect(by[server.title]).toMatchObject({ testId: second.server, jobId: second.j, problems: [{ severity: "low", title: "The server tells visitors its software version", where: [] }] });
        // Fixed since: the older problem is gone.
        expect(by[headers.title]).toMatchObject({ result: "passed", problems: [] });
        // The newest run ended before this check: the older problem is not hidden, and it is said.
        expect(by[listing.title]).toMatchObject({ result: "problem", jobId: first.j, notAgain: "The run ended before this check.", problems: [{ title: "Anyone can see the list of files in a folder", where: ["/uploads/"] }] });
        // Confirmed by a person in the first run: still open although the newest check passes.
        expect(by["Not signed in: cannot open /admin"]).toMatchObject({ result: "passed", finding: { id: first.adminFinding, verified: true } });
        expect(o.findings.map((f: any) => [f.id, f.testId, f.title])).toEqual([[first.adminFinding, first.admin, "Anyone can open /admin without signing in"]]);
        // Marked not a bug in the first run: the same answer in the next run is not a new problem.
        expect(by["Not signed in: cannot open /profile"]).toMatchObject({ testId: second.profile, result: "problem", dismissed: "A person marked this not a bug: Public by design." });
        expect(o.counts).toEqual({ critical: 0, high: 0, medium: 1, low: 1, notVerified: 0 });
        const ws = await call(`/api/projects/${hp}/workspace`);
        expect(ws.body.agents.find((a: any) => a.id === "security").headline).toBe("Problems: 1 medium, 1 low. 3 of 6 checks passed, 1 confirmed finding still open");
        // The first run's own page still shows what that run found.
        const old = (await call(`/api/projects/${hp}/workspace/security/outcome?run=${first.j}`)).body;
        expect(old.checks.find((c: any) => c.title === headers.title)).toMatchObject({ result: "problem" });
        // The report lists the same problems, named the same way.
        const report = (await call(`/api/projects/${hp}/workspace/security/report?format=json`)).body;
        expect(report.findings.map((f: any) => f.title).sort()).toEqual(["Anyone can open /admin without signing in", "Anyone can see the list of files in a folder", "The server tells visitors its software version"]);
        expect(JSON.stringify(report.findings.map((f: any) => f.affected))).not.toContain("/files/");
    });

    it("ends a not a bug when the same check, run again, finds another problem", async () => {
        const repo = platform.repo;
        const hp = repo.createProject({ name: "Judged headers", platforms: ["web"], testingModes: ["agent"] }).id as string;
        await testingAgentsOf(platform).set(hp, ["security"] as never, "test");
        const appId = repo.createApplication(hp, "http://127.0.0.1:6538", { ...DEFAULT_JOB_OPTIONS });
        const j = (await repo.createJob(hp, appId, { ...DEFAULT_JOB_OPTIONS, agentId: "security" } as never)).id;
        const id = repo.insertTest({ projectId: hp, suiteId: repo.getOrCreateSuite(hp, "General", "general"), jobId: j, spec: headers, framework: "playwright-api", validationStatus: "NEEDS_REVIEW", meta: { security: true } });
        const [referrer, csp] = ["- [low] Referrer-Policy is missing or unsafe. Add it.", "- [medium] Content-Security-Policy is missing. Add it."];
        const ran = (startedAt: string, ...lines: string[]) => {
            const error = [`Security check failed: ${lines.length} header(s)`, ...lines].join("\n");
            repo.addExecution({ testId: id, scriptId: null, jobId: j, attempt: 1, status: "failed", durationMs: 1, error, startedAt, steps: [] });
            repo.updateTest(id, { validationStatus: "NEEDS_REVIEW", reason: error });
            return error;
        };
        const shown = async () => (await call(`/api/projects/${hp}/workspace/security/outcome`)).body;
        const store = new CandidateFindingStore(platform.sql);
        const error = ran("2026-12-01T10:00:00.000Z", referrer);
        repo.setJobStatus(j, "COMPLETED");
        const { finding } = await store.upsert({ projectId: hp, jobId: j, testId: id, finding: executionFinding({ id, title: headers.title, spec: headers }, failed(error)) });
        await store.transition(hp, finding.id, { to: "not_a_bug", by: "person", actor: { label: "Asha" }, reason: "Set by the proxy." });
        await new Promise((r) => setTimeout(r, 5));
        ran("2026-12-02T10:00:00.000Z", referrer);
        expect((await shown()).checks[0]).toMatchObject({ result: "problem", dismissed: "A person marked this not a bug: Set by the proxy." });
        ran("2026-12-03T10:00:00.000Z", referrer, csp);
        const o = await shown();
        expect(o.checks[0].dismissed ?? null).toBeNull();
        expect(o.counts).toMatchObject({ medium: 1, low: 1 });
    });
});

describe("a problem is named by what is wrong", () => {
    const at = (path: string, headers: Record<string, string>, extra: Partial<SecurityCall> = {}): SecurityCall => ({ status: 200, headers, text: "", url: `https://shop.test${path}`, sent: {}, setCookies: [], ...extra });
    const cases: Record<Exclude<SecurityCheck, "tlsCertificate">, SecurityCall[][]> = {
        securityHeaders: [[at("/", {})], [at("/", { "strict-transport-security": "max-age=60" })]],
        cookieFlags: [[at("/", {}, { setCookies: ["sid=1", "auth=2"] })]],
        corsPolicy: [
            [at("/", { "access-control-allow-origin": PROBE_ORIGIN, "access-control-allow-credentials": "true" }, { sent: { origin: PROBE_ORIGIN } })],
            [at("/", { "access-control-allow-origin": "null", "access-control-allow-credentials": "true" }, { sent: { origin: "null" } })],
            [at("/", { "access-control-allow-origin": PROBE_ORIGIN }, { sent: { origin: PROBE_ORIGIN } })],
            [at("/", { "access-control-allow-origin": "*", "access-control-allow-credentials": "true" }, { sent: { origin: PROBE_ORIGIN } })],
        ],
        noExposedFiles: [[at("/.env", {}, { text: "KEY=value" })]],
        noInfoDisclosure: [[at("/", { server: "nginx/1.24.0", "x-powered-by": "Express", "x-aspnet-version": "4.0" }), at("/uploads/", {}, { text: "<title>Index of /uploads/</title>" })]],
        openRedirect: [[at("/go?next=x", { location: "https://c4t-probe.invalid/" }, { status: 302, url: "https://shop.test/go?next=https://c4t-probe.invalid/" })]],
    };
    it("every line the rule-based checks write has a plain title, without a header name, a selector or a status", async () => {
        expect(Object.keys(cases).sort()).toEqual(SECURITY_CHECKS.filter((c) => c !== "tlsCertificate").sort());
        const lines: string[] = [];
        for (const [check, calls] of Object.entries(cases)) for (const c of calls) {
            const message = await evaluateSecurity(check as SecurityCheck, c);
            expect(message, check).toBeTruthy();
            lines.push(...message!.split("\n").filter((l) => l.startsWith("- [")).map((l) => l.replace(/^- \[\w+\] /, "")));
        }
        for (const line of lines) {
            const title = problemTitle(line);
            expect(title, line).not.toMatch(/Policy|X-|Origin|header|HttpOnly|redirect/i);
            expect(line.startsWith(title), `${title} repeats the line`).toBe(false);
        }
    });
    it("the certificate's title is its own sentence, without the fix", () => {
        expect(problemTitle("The HTTPS certificate expired on 2026-11-01, so browsers show a full-page warning. Renew it.")).toBe("The HTTPS certificate expired on 2026-11-01");
        expect(problemTitle("The HTTPS certificate is not valid for shop.test (it is issued for other.test). Get a certificate that covers this address.")).toBe("The HTTPS certificate is not valid for shop.test");
    });
    it("an access or behaviour check's title is turned round; a refusal or a server error is not called open", () => {
        expect(failingTitle("“buyer” account: cannot open /admin", "")).toBe("The “buyer” account can open /admin");
        expect(failingTitle("“a” account: cannot read a record of “b” through the API (GET /api/orders/1)", "")).toBe("The “a” account can read a record of “b” through the API");
        expect(failingTitle("“a” account: cannot call GET /api/x", "Access control check failed: 1 refusal differs from the API document\n- [medium] …")).toBe("The API refuses a call with another answer than its document states");
        expect(failingTitle("Sign-in is limited after 5 failed attempts", "Expected status 429, got 200.")).toBe("Sign-in is not limited after 5 failed attempts");
        expect(failingTitle("Sign-in is limited after 5 failed attempts", "Server error: POST /api/login returned 500")).toBe("The application answered a security check with a server error");
    });
});
