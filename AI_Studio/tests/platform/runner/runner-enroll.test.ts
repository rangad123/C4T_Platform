/**
 * Round 39, kept in round 45: one-time codes (the download from Settings carries one), machine binding and rotation, against real HTTP (a
 * stand-in Crowd4Test sign-in on 8762, the platform on 8763). A protocol-1 agent with an old aitg_ token of a person keeps working unchanged.
 */
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { TaskOffer } from "../../../src/agent-protocol/schema.js";
import { loadConfig } from "../../../src/config.js";
import { getAgentServices } from "../../../src/platform/runners/agent-services.js";
import { PERMISSIONS } from "../../../src/platform/auth/permissions.js";
import { accessControlOf } from "../../../src/platform/auth/access.js";
import { bootstrap, type Platform } from "../../../src/platform/bootstrap.js";
import { buildServer } from "../../../src/platform/server.js";
import { defaultCaps, FakeAgent, viaFetch } from "../../fixtures/fake-agent.js";
import { Agent } from "../../../src/agent/agent.js";
import { CapabilityProbe } from "../../../src/agent/capabilities.js";
import { parseAgentArgs } from "../../../src/agent/config.js";
import { CREDENTIAL_FILE, loadCredential, MACHINE_ID_FILE } from "../../../src/agent/credential-store.js";
import { Logger } from "../../../src/agent/log.js";
import { main } from "../../../src/agent/main.js";

const C4T_PORT = 8762;
const PORT = 8763;
const BASE = `http://127.0.0.1:${PORT}`;
const KEY = "enroll-owner-key-51b0a3";
const PAGE = { "x-requested-with": "ai-studio" };
const me = (id: string, role: string, permissions: readonly string[], organisationId: string | null = null) => ({
    data: { user: { id, email: `${id}@people.example`, role, status: "ACTIVE", firstName: id, lastName: "Person", emailVerified: true, permissions, organisationId } },
});
const ACCOUNTS: Record<string, unknown> = {
    "t-ada": me("ada", "ADMIN", []),
    "t-tess": me("tess", "TESTER", ["ai_studio.access", "ai_studio.tests.run"]),
    "t-cora": me("cora", "CUSTOMER", PERMISSIONS, "org-a"),
};
const M1 = "11111111-aaaa-4bbb-8ccc-000000000001";
const M2 = "22222222-aaaa-4bbb-8ccc-000000000002";

let c4t: http.Server;
let platform: Platform;
let app: Awaited<ReturnType<typeof buildServer>>;
let tmp = "";
const saved = { poll: process.env.AGENT_POLL_SECONDS, kit: process.env.RUNNER_KIT_DIR };

const call = async (headers: Record<string, string>, method: string, url: string, payload?: unknown) => {
    const r = await app.inject({ method: method as "GET", url, headers, ...(payload !== undefined ? { payload: payload as object } : {}) });
    return { status: r.statusCode, body: r.body && /^[[{]/.test(r.body) ? JSON.parse(r.body) : r.body, raw: r.rawPayload, headers: r.headers } as { status: number; body: any; raw: Buffer; headers: Record<string, unknown> };
};
const as = (token: string, method: string, url: string, payload?: unknown) => call({ cookie: `c4t_access=${token}`, ...(method === "GET" ? {} : PAGE) }, method, url, payload);
const asKey = (method: string, url: string, payload?: unknown) => call({ "x-api-key": KEY }, method, url, payload);
const enroll = async (code: string, machineId: string, extra: Record<string, string> = {}) => {
    const res = await fetch(`${BASE}/api/agent/enroll`, { method: "POST", headers: { "content-type": "application/json", ...extra }, body: JSON.stringify({ code, name: "Tess laptop", machineId }) });
    return { status: res.status, body: (await res.json().catch(() => ({}))) as any };
};
const hello = (token: string, over: Record<string, unknown> = {}) => new FakeAgent(viaFetch(BASE), token, { name: "Tess laptop", capabilities: defaultCaps({ runnerSwitches: true }) }).hello(over);
const rotate = async (token: string) => {
    const res = await fetch(`${BASE}/api/agent/rotate`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: "{}" });
    return { status: res.status, body: (await res.json().catch(() => ({}))) as any };
};
let tessId = "";
/** A one-time code as the download from Settings carries it (runner-kit/routes.ts makes it with the same store function). */
const personalCode = async () => {
    const { code, record } = getAgentServices(platform).store.createPersonalEnrollment({ ownerId: tessId, createdBy: "Tess" });
    return { id: record.id, code, expiresAt: new Date(record.expiresMs).toISOString() };
};

beforeAll(async () => {
    process.env.AGENT_POLL_SECONDS = "1";
    c4t = http.createServer((req, res) => {
        const auth = String(req.headers.authorization ?? "").replace(/^Bearer /, "");
        res.writeHead(ACCOUNTS[auth] ? 200 : 401, { "content-type": "application/json" });
        res.end(JSON.stringify(ACCOUNTS[auth] ?? { error: { message: "Invalid access token" } }));
    });
    await new Promise<void>((r) => c4t.listen(C4T_PORT, "127.0.0.1", r));
    for (const k of ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GOOGLE_GENERATIVE_AI_API_KEY", "LLM_API_KEY"]) process.env[k] = "";
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "aitp-enroll-"));
    // A stand-in runner bundle (the kit routes check its manifest and hashes; nothing here runs it).
    const bundle = path.join(tmp, "bundle");
    fs.mkdirSync(bundle);
    const files = ["runner.mjs", "task-child.mjs", "record-child.mjs", "package.json", "LICENSES.txt"].map((name) => {
        const bytes = Buffer.from(`// ${name}\n`);
        fs.writeFileSync(path.join(bundle, name), bytes);
        return { name, bytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") };
    });
    fs.writeFileSync(path.join(bundle, "manifest.json"), JSON.stringify({ format: 1, platformVersion: "0.0.0", hash: "a".repeat(64), kitVersion: "0.0.0+test", nodeMin: 20, files }));
    process.env.RUNNER_KIT_DIR = bundle;
    platform = bootstrap(loadConfig({ DATA_DIR: path.join(tmp, "data"), SCHEDULER_ENABLED: "false", WORKER_EMBEDDED: "false", API_KEY: KEY, SECRET_KEY: "enroll-test-secret-key-0123456789", PUBLIC_URL: "https://tests.example.com", C4T_API_ORIGIN: `http://127.0.0.1:${C4T_PORT}`, C4T_SITE_URL: "https://crowd4test.example" }));
    app = await buildServer(platform);
    await app.listen({ port: PORT, host: "127.0.0.1" });
    // Tess runs tests in one project, so she may add her own computer.
    const projectId = (await asKey("POST", "/api/projects", { name: "Tess's project" })).body.id as string;
    tessId = (await as("t-tess", "GET", "/api/auth/state")).body.me.id as string;
    accessControlOf(app).projects.store.addMember(projectId, tessId, { role: "owner", projectAdmin: false, source: "added", addedBy: "test" });
}, 60_000);

afterAll(async () => {
    // Long-polls and kept-alive connections of the runners above end now, so closing does not wait for them.
    app?.server.closeAllConnections();
    await app?.close();
    platform?.db.close();
    await new Promise((r) => c4t?.close(r));
    fs.rmSync(tmp, { recursive: true, force: true });
    for (const [k, v] of [["AGENT_POLL_SECONDS", saved.poll], ["RUNNER_KIT_DIR", saved.kit]] as const) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
    }
});

describe("enrollment codes", () => {
    it("are made for a person's own computer, used once, and say plainly when used, expired or unknown", async () => {
        const made = await personalCode();
        expect(made.code).toMatch(/^aite_[A-Za-z0-9_-]{40,}$/);
        expect(Date.parse(made.expiresAt) - Date.now()).toBeGreaterThan(29 * 60_000);
        // Never stored in plain text.
        expect(JSON.stringify(platform.db.all("SELECT * FROM runner_enrollments"))).not.toContain(made.code);

        const first = await enroll(made.code, M1);
        expect(first.status).toBe(201);
        expect(first.body).toMatchObject({ kind: "personal" });
        expect(first.body.token).toMatch(/^aitg_/);
        const again = await enroll(made.code, M2);
        expect(again.status).toBe(410);
        expect(again.body.error ?? again.body.message).toBe("This code was already used. Download the runner again from Settings.");

        const old = await personalCode();
        platform.db.run("UPDATE runner_enrollments SET expires_ms = ? WHERE id = ?", Date.now() - 1, old.id);
        const expired = await enroll(old.code, M1);
        expect(expired.status).toBe(410);
        expect(expired.body.error ?? expired.body.message).toBe("This code has expired. Download the runner again from Settings.");
        expect((await enroll(`aite_${"x".repeat(43)}`, M1)).status).toBe(404);
        // A runner credential is never accepted in place of a code.
        expect((await enroll((await personalCode()).code, M1, { authorization: `Bearer ${first.body.token}` })).status).toBe(400);
        // Its person sees that the computer connected; nobody else sees the code at all.
        expect((await as("t-tess", "GET", `/api/me/runner/enrollments/${made.id}`)).body).toEqual({ status: "connected" });
        expect((await as("t-cora", "GET", `/api/me/runner/enrollments/${made.id}`)).status).toBe(404);
    });

    // A repeat was once a fresh success for the same computer (a lost answer); a PC that could not keep its credential then traded one code
    // about 5 times a minute for 28 minutes (2026-11-24), each time a new credential. A code is now traded exactly once.
    it("a code is traded once: asking again, from the same computer or another, gets 'already used' and the first credential keeps working", async () => {
        const made = await personalCode();
        const one = await enroll(made.code, M1);
        expect(one.status).toBe(201);
        const two = await enroll(made.code, M1);
        expect(two.status).toBe(410);
        expect(two.body.error).toMatch(/already used/);
        expect((await enroll(made.code, M2)).status).toBe(410);
        expect((await hello(one.body.token, { machineId: M1 })).status).toBe(200);
    });

    it("binds the credential to the computer that first used it, and writes a refusal to Activity", async () => {
        const made = await personalCode();
        const got = await enroll(made.code, M1);
        expect((await hello(got.body.token, { machineId: M1 })).status).toBe(200);
        const other = await hello(got.body.token, { machineId: M2 });
        expect(other.status).toBe(409);
        expect(other.json.error ?? other.json.message).toContain("belongs to another computer");
        // A runner made with a code always sends its install id: without one it is refused too.
        expect((await hello(got.body.token)).status).toBe(409);
        const rows = platform.db.all<{ action: string; detail: string }>("SELECT action, detail FROM activity WHERE action = 'runner-refused'");
        expect(rows.length).toBeGreaterThanOrEqual(2);
        expect(JSON.stringify(rows)).not.toContain(got.body.token);
    });

    it("rotates with a grace: the old credential works until the new one is used, and a lost answer does not lock the runner out", async () => {
        const got = await enroll((await personalCode()).code, M1);
        const t1 = got.body.token as string;
        expect((await hello(t1, { machineId: M1 })).status).toBe(200);
        const r1 = await rotate(t1);
        expect(r1.status).toBe(200);
        const t2 = r1.body.token as string;
        expect(Date.parse(r1.body.previousValidUntil) - Date.now()).toBeGreaterThan(23 * 3_600_000);
        // The answer was lost: the runner still has t1, which works, and the platform asks it to rotate again.
        const still = await hello(t1, { machineId: M1 });
        expect(still.status).toBe(200);
        expect(still.json.rotate).toBe(true);
        const r2 = await rotate(t1);
        const t3 = r2.body.token as string;
        expect((await hello(t2, { machineId: M1 })).status).toBe(404); // the unused one from the lost answer is gone
        const fresh = await hello(t3, { machineId: M1 });
        expect(fresh.status).toBe(200);
        expect(fresh.json.rotate).toBeUndefined();
        // The new one was used: the old one stops at once.
        expect((await hello(t1, { machineId: M1 })).status).toBe(404);
    });
});

describe("old runners", () => {
    it("a protocol-1 agent with a person's old aitg_ token still connects and runs its owner's task, without an install id", async () => {
        const projectId = (await asKey("POST", "/api/projects", { name: "Old runner shop" })).body.id as string;
        const svc = getAgentServices(platform);
        const { secret } = svc.store.createPersonalToken({ ownerId: tessId, label: "Lab PC", createdBy: "test" });
        const agent = new FakeAgent(viaFetch(BASE), secret, { name: "lab-pc" });
        const h = await agent.hello();
        expect(h.status).toBe(200);
        expect(h.json.protocol).toBe(1);
        const taskId = randomUUID();
        const offer = TaskOffer.parse({ taskId, jobId: randomUUID(), adapterId: "playwright", leaseSeconds: 60, workers: 1, scripts: [], env: { baseUrl: "http://app.example", headless: true } });
        accessControlOf(app).projects.store.addMember(projectId, tessId, { role: "owner", projectAdmin: false, source: "added", addedBy: "test" });
        svc.store.enqueue({ id: taskId, projectId, jobId: offer.jobId, adapterId: "playwright", payloadEnc: svc.encrypt(offer), files: [], ownerId: tessId });
        const got = await agent.poll(1);
        expect(got.offer?.taskId).toBe(taskId);
        expect((await agent.result(taskId, { ok: true, runs: [] })).status).toBe(200);
    });
});

describe("the real agent program", () => {
    it("trades a code from a file for its credential, keeps it in a 0600 file (Linux), deletes the code, and connects bound to its install id", async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aitp-enroll-agent-"));
        try {
            const code = (await personalCode()).code;
            const file = path.join(dir, "runner.enroll");
            fs.writeFileSync(file, `${code}\n`, { mode: 0o600 });
            const parsed = parseAgentArgs(["--url", BASE, "--enroll-file", file, "--work-dir", path.join(dir, "work"), "--name", "Tess real laptop"], { AITP_CREDENTIAL_DIR: dir });
            expect(parsed.kind).toBe("run");
            if (parsed.kind !== "run") return;
            const lines: string[] = [];
            const agent = new Agent({
                config: parsed.config,
                log: new Logger({ out: (l) => lines.push(l), err: (l) => lines.push(l) }),
                env: { PATH: process.env.PATH ?? "", TAQWRIGHT_HOME: "/nonexistent-taqwright" },
                probe: new CapabilityProbe({ env: { TAQWRIGHT_HOME: path.join(dir, "no-taqwright") }, browsers: () => [], exec: async () => undefined }),
                backoff: { baseMs: 50, maxMs: 200 },
            });
            const running = agent.run();
            const until = Date.now() + 20_000;
            while (agent.status().state !== "connected" && Date.now() < until) await new Promise((r) => setTimeout(r, 100));
            expect(agent.status().state).toBe("connected");
            agent.stop();
            await running;
            const token = await loadCredential(dir, { platform: "linux" });
            expect(token).toMatch(/^aitg_/);
            expect(fs.statSync(path.join(dir, CREDENTIAL_FILE)).mode & 0o777).toBe(0o600);
            expect(fs.existsSync(file)).toBe(false);
            const machineId = fs.readFileSync(path.join(dir, MACHINE_ID_FILE), "utf8").trim();
            const t = getAgentServices(platform).store.findToken(token!)!;
            expect(t).toMatchObject({ machineId });
            // The real agent reports that it applies the platform's switches (code scripts, private addresses).
            expect(getAgentServices(platform).store.agentsOfToken(t.id)[0]?.capabilities.runnerSwitches).toBe(true);
            // Neither the code nor the credential reached the agent's output.
            expect(lines.join("\n")).not.toContain(code);
            expect(lines.join("\n")).not.toContain(token!);
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    }, 60_000);

    // Production, 2026-11-24: a Windows PC traded its code (201), could not keep the credential, exited 1, was started again by Setup 5 s later
    // and traded the same code again, about 5 times a minute for 28 minutes (each 201 a new credential), until the code expired. Never online.
    it("a computer that cannot keep its credential trades the code once, says so plainly and stops; a start after that never trades it again", async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aitp-enroll-nokeep-"));
        const svc = getAgentServices(platform);
        const original = svc.enroll.bind(svc);
        let enrolls = 0;
        svc.enroll = (...a: Parameters<typeof original>) => {
            enrolls++;
            return original(...a);
        };
        try {
            const code = (await personalCode()).code;
            const file = path.join(dir, "runner.enroll");
            fs.writeFileSync(file, `${code}\n`, { mode: 0o600 });
            // Windows PowerShell locked down by the company (Constrained Language Mode): DPAPI cannot be used, so nothing can be kept.
            const credentialStore = { platform: "win32" as const, run: async () => ({ code: 1, stdout: "", stderr: "Cannot add type. Definition of new types is not supported in this language mode." }) };
            const lines: string[] = [];
            const log = new Logger({ out: (l) => lines.push(l), err: (l) => lines.push(l) });
            const env = { PATH: process.env.PATH ?? "", TAQWRIGHT_HOME: "/nonexistent-taqwright" };
            // What Setup does (RunnerHost.cs): --enroll-file while runner.enroll exists, else no credential argument; a start after an exit.
            const start = async (): Promise<number> => {
                const argv = ["--url", BASE, "--work-dir", path.join(dir, "work"), "--name", "Tess locked laptop", ...(fs.existsSync(file) ? ["--enroll-file", file] : [])];
                if (!fs.existsSync(file)) return main(argv, { env: { ...env, AITP_CREDENTIAL_DIR: dir }, out: (l) => lines.push(l), err: (l) => lines.push(l), credentialStore });
                const parsed = parseAgentArgs(argv, { AITP_CREDENTIAL_DIR: dir });
                if (parsed.kind !== "run") throw new Error(parsed.kind);
                const agent = new Agent({ config: parsed.config, log, env, credentialStore, probe: new CapabilityProbe({ env: { TAQWRIGHT_HOME: path.join(dir, "no-taqwright") }, browsers: () => [], exec: async () => undefined }), backoff: { baseMs: 50, maxMs: 200 } });
                const ran = agent.run();
                const stopAt = setTimeout(() => agent.stop(), 15_000);
                return ran.finally(() => clearTimeout(stopAt));
            };
            const first = await start();
            const second = await start();
            expect(enrolls, lines.join("\n")).toBe(1);
            // Exit code 2 stops every launcher (Setup, start-runner.cmd/.sh, the Mac app); 1 makes them start it again.
            expect([first, second]).toEqual([2, 2]);
            expect(fs.existsSync(file)).toBe(false);
            expect(lines.join("\n")).toContain("could not keep its credential");
            expect(lines.join("\n")).toContain("Download the runner again from Settings");
            expect(lines.join("\n")).not.toContain("Trying again");
            expect(lines.join("\n")).not.toContain(code);
        } finally {
            svc.enroll = original;
            fs.rmSync(dir, { recursive: true, force: true });
        }
    }, 60_000);
});
