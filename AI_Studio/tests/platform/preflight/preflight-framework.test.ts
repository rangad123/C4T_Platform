import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { ENGINE_CHECKS, runPreflight } from "../../../src/engine/preflight/run.js";
import { isPreflightBlocked, PREFLIGHT_BLOCKED, type CheckAdapter, type PreflightInput, type ProvisionAdapter, type Requirement } from "../../../src/engine/preflight/types.js";

// The service reads the per-agent lists (PF5's file); here a small known list stands in for them.
vi.mock("../../../src/platform/preflight/requirements.js", () => {
    const r = (id: string, check: string, kind: Requirement["kind"], site: Requirement["site"], extra: Partial<Requirement> = {}): Requirement => ({ id, label: id, kind, level: "required", check, site, ...extra });
    const base = [r("ai.provider", "ai.provider", "ai-provider", "server"), r("storage.writable", "storage.writable", "storage", "server"), r("app.reachable", "app.reachable", "app-reachable", "executor")];
    return { BASELINE_REQUIREMENTS: base, AGENT_REQUIREMENTS: { api: [...base, r("input.openapi", "input.present", "input", "server")] } };
});

const { Db } = await import("../../../src/platform/db/db.js");
const { Repo } = await import("../../../src/platform/repo.js");
const { SecretBox } = await import("../../../src/platform/secrets/secrets.js");
const { LocalDiskStore } = await import("../../../src/platform/storage/object-store.js");
const { loadConfig } = await import("../../../src/config.js");
const { mergePreflight, preflightForJob, preflightInputOf } = await import("../../../src/platform/preflight/service.js");
const { EnvironmentStore } = await import("../../../src/platform/environments/store.js");
const { blockedError } = await import("../../../src/engine/preflight/run.js");

const input: PreflightInput = { agentId: null, mode: "generate", targets: ["web"], platforms: ["web"], options: {}, headless: true };
const never = new AbortController().signal;
const req = (id: string, extra: Partial<Requirement> = {}): Requirement => ({ id, label: id, kind: "tool", level: "required", check: id, site: "executor", ...extra });
const pass: CheckAdapter = async () => ({ status: "pass" });
const fail: CheckAdapter = async () => ({ status: "fail", reason: "Not there." });

describe("runPreflight: levels", () => {
    it("a failing required item blocks; a failing optional one degrades and names its coverage", async () => {
        const blocked = await runPreflight([req("a"), req("b", { level: "optional", coverage: "Firefox layouts" })], input, { a: fail, b: pass }, {}, never);
        expect(blocked.readiness).toBe("blocked");
        expect(blocked.items.map((i) => i.result)).toEqual(["missing", "ready"]);

        const degraded = await runPreflight([req("a"), req("b", { level: "optional", coverage: "Firefox layouts" })], input, { a: pass, b: fail }, {}, never);
        expect(degraded.readiness).toBe("degraded");
        expect(degraded.items[1]!.result).toBe("degraded");
        expect(degraded.reducedCoverage).toEqual(["Firefox layouts"]);
        expect(degraded.blockedBy).toBeUndefined();

        const ready = await runPreflight([req("a"), req("b", { level: "optional" })], input, { a: pass, b: pass }, {}, never);
        expect(ready.readiness).toBe("ready");
        expect(ready.reducedCoverage).toEqual([]);
    });

    it("a conditional item is not checked when its condition does not apply, and is required when it does", async () => {
        const check = vi.fn(fail);
        const cond = req("c", { level: "conditional", condition: { when: "the run tests Firefox", applies: (o) => (o.options.variants as string[] | undefined)?.includes("firefox") === true } });
        const off = await runPreflight([cond], input, { c: check }, {}, never);
        expect(off.items[0]).toMatchObject({ result: "not-needed", condition: "the run tests Firefox" });
        expect(off.readiness).toBe("ready");
        expect(check).not.toHaveBeenCalled();

        const on = await runPreflight([cond], { ...input, options: { variants: ["firefox"] } }, { c: check }, {}, never);
        expect(on.items[0]!.result).toBe("missing");
        expect(on.readiness).toBe("blocked");
    });

    it("an optional item with a condition is not-needed when it does not apply, and degrades (not blocks) when it does", async () => {
        const opt = req("o", { level: "optional", coverage: "WebKit", condition: { when: "the run tests WebKit", applies: (o) => o.options.webkit === true } });
        expect((await runPreflight([opt], input, { o: fail }, {}, never)).items[0]!.result).toBe("not-needed");
        const on = await runPreflight([opt], { ...input, options: { webkit: true } }, { o: fail }, {}, never);
        expect(on.readiness).toBe("degraded");
        expect(on.reducedCoverage).toEqual(["WebKit"]);
    });

    it("an incompatible outcome is kept apart from a missing one", async () => {
        const r = await runPreflight([req("a")], input, { a: async () => ({ status: "fail", failure: "incompatible", reason: "Chromium 1243 is there; this Playwright needs 1254." }) }, {}, never);
        expect(r.items[0]!.result).toBe("incompatible");
    });

    it("a warning is ready, with what it says", async () => {
        const r = await runPreflight([req("a")], input, { a: async () => ({ status: "warn", detected: "Chrome 120", reason: "An older browser." }) }, {}, never);
        expect(r.items[0]).toMatchObject({ result: "ready", detected: "Chrome 120", reason: "An older browser." });
        expect(r.readiness).toBe("ready");
    });
});

describe("runPreflight: order", () => {
    it("an item whose dependency failed is skipped, never checked, and blames the dependency's owner", async () => {
        const later = vi.fn(pass);
        const r = await runPreflight([req("bin", { label: "Chromium" }), req("launch", { after: ["bin"] })], input, { bin: async () => ({ status: "fail", owner: "user" }), launch: later }, {}, never);
        expect(r.items[1]).toMatchObject({ result: "skipped", reason: "Not checked: Chromium is not ready.", owner: "user" });
        expect(later).not.toHaveBeenCalled();
    });

    it("a dependency that is not needed does not stop what comes after it", async () => {
        const deps = req("os-deps", { level: "conditional", condition: { when: "on Linux", applies: () => false } });
        const r = await runPreflight([deps, req("launch", { after: ["os-deps"] })], input, { "os-deps": fail, launch: pass }, {}, never);
        expect(r.items.map((i) => i.result)).toEqual(["not-needed", "ready"]);
    });

    it("a loop in `after` ends instead of waiting forever", async () => {
        const r = await runPreflight([req("a", { after: ["b"] }), req("b", { after: ["a"] })], input, { a: pass, b: pass }, {}, never);
        expect(r.readiness).toBe("blocked");
        expect(r.items.every((i) => i.result === "skipped")).toBe(true);
    });
});

describe("runPreflight: provisioning", () => {
    let dir: string;
    beforeAll(() => (dir = fs.mkdtempSync(path.join(process.env.TMPDIR ?? os.tmpdir(), "pf1-"))));
    afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

    // The check looks at the disk itself, so only a real change can turn it green.
    const fileCheck = (f: string): CheckAdapter => async () => (fs.existsSync(path.join(dir, f)) ? { status: "pass", detected: "installed" } : { status: "fail", reason: "Not installed." });

    it("provisions a failing item once, and the RE-CHECK says it recovered", async () => {
        const install = vi.fn<ProvisionAdapter>(async (_r, _i, _s, log) => {
            log("downloading");
            fs.writeFileSync(path.join(dir, "one"), "x");
            return { ok: true };
        });
        const r = await runPreflight([req("bin", { check: "bin", provision: "install" })], input, { bin: fileCheck("one") }, { install }, never);
        expect(install).toHaveBeenCalledTimes(1);
        expect(r.items[0]).toMatchObject({ result: "ready", detected: "installed", recovery: { attempted: true, ok: true } });
        expect(r.readiness).toBe("ready");
    });

    it("an installer that says ok but changed nothing is not a recovery", async () => {
        const r = await runPreflight([req("bin", { check: "bin", provision: "install" })], input, { bin: fileCheck("two") }, { install: async () => ({ ok: true }) }, never);
        expect(r.items[0]).toMatchObject({ result: "missing", recovery: { attempted: true, ok: false, reason: "Not installed." } });
        expect(r.readiness).toBe("blocked");
    });

    it("an installer that fails or throws still gets a re-check, and its reason is kept", async () => {
        const said = await runPreflight([req("bin", { check: "bin", provision: "install" })], input, { bin: fileCheck("three") }, { install: async () => ({ ok: false, reason: "No network." }) }, never);
        expect(said.items[0]!.recovery).toEqual({ attempted: true, ok: false, reason: "No network." });
        const threw = await runPreflight([req("bin", { check: "bin", provision: "install" })], input, { bin: fileCheck("three") }, { install: async () => { throw new Error("EACCES /home/x"); } }, never);
        expect(threw.items[0]!.recovery).toMatchObject({ attempted: true, ok: false });
        expect(threw.items[0]!.diagnostics).toContain("EACCES");
    });

    it("a passing item is never provisioned, and an item after a recovered one is checked", async () => {
        const install = vi.fn<ProvisionAdapter>(async () => (fs.writeFileSync(path.join(dir, "four"), "x"), { ok: true }));
        const r = await runPreflight([req("bin", { check: "bin", provision: "install" }), req("launch", { after: ["bin"] }), req("pkg", { provision: "install" })], input, { bin: fileCheck("four"), launch: pass, pkg: pass }, { install }, never);
        expect(install).toHaveBeenCalledTimes(1);
        expect(r.items.map((i) => i.result)).toEqual(["ready", "ready", "ready"]);
        expect(r.items[2]!.recovery).toEqual({ attempted: false });
    });

    it("check-only (the agent page's dry run) installs nothing: what the run would set up says so, and does not block", async () => {
        const install = vi.fn<ProvisionAdapter>(async () => (fs.writeFileSync(path.join(dir, "five"), "x"), { ok: true }));
        const launch = vi.fn(pass);
        const reqs = [req("bin", { check: "bin", provision: "install" }), req("launch", { after: ["bin"] }), req("other", { check: "other" })];
        const r = await runPreflight(reqs, input, { bin: fileCheck("five"), launch, other: fail }, { install }, never, { checkOnly: true });
        expect(install).not.toHaveBeenCalled();
        expect(fs.existsSync(path.join(dir, "five"))).toBe(false);
        expect(launch).not.toHaveBeenCalled(); // checked by the run, once the browser is there
        expect(r.items.map((i) => [i.id, i.result])).toEqual([["bin", "at-start"], ["launch", "at-start"], ["other", "missing"]]);
        expect(r.items[0]).toMatchObject({ reason: "Will be set up when the run starts.", recovery: { attempted: false } });
        expect(r.items[0]!.remediation).toBeUndefined();
        expect(r.blockedBy).toBe("platform"); // blocked by "other" only
        const alone = await runPreflight(reqs.slice(0, 2), input, { bin: fileCheck("five"), launch }, { install }, never, { checkOnly: true });
        expect(alone.readiness).toBe("ready");
    });
});

describe("runPreflight: never throws", () => {
    it("a throwing adapter, a missing adapter and a hung adapter are platform failures with diagnostics", async () => {
        vi.useFakeTimers();
        try {
            const going = runPreflight(
                [req("throws"), req("absent"), req("hangs", { kind: "app-reachable" })],
                input,
                { throws: async () => { throw new Error("boom"); }, hangs: () => new Promise(() => undefined) },
                {},
                never,
            );
            await vi.advanceTimersByTimeAsync(10_001);
            const r = await going;
            expect(r.items.map((i) => [i.result, i.owner])).toEqual([["missing", "platform"], ["missing", "platform"], ["missing", "platform"]]);
            expect(r.items[0]!.diagnostics).toBe("boom");
            expect(r.items[1]!.reason).toBe("This check is not available here.");
            expect(r.items[2]!.reason).toBe("The check did not finish in 10 seconds.");
            expect(r.blockedBy).toBe("platform");
        } finally {
            vi.useRealTimers();
        }
    });

    it("diagnostics are redacted and trimmed", async () => {
        const r = await runPreflight([req("a")], input, { a: async () => ({ status: "fail", diagnostics: `password=hunter2secret ${"x".repeat(5000)}` }) }, {}, never);
        expect(r.items[0]!.diagnostics!.length).toBeLessThanOrEqual(2000);
        expect(r.items[0]!.diagnostics).not.toContain("hunter2secret");
    });
});

describe("runPreflight: who must act", () => {
    it("blocked by the user only when every failing required item is the user's", async () => {
        const user = (await runPreflight([req("in", { kind: "input" }), req("ai", { kind: "ai-provider" })], input, { in: fail, ai: fail }, {}, never));
        expect(user).toMatchObject({ readiness: "blocked", blockedBy: "user" });
        const mixed = await runPreflight([req("in", { kind: "input" }), req("bin", { kind: "browser" })], input, { in: fail, bin: fail }, {}, never);
        expect(mixed).toMatchObject({ readiness: "blocked", blockedBy: "platform" });
        // The check's own owner wins over the kind's default.
        const told = await runPreflight([req("bin", { kind: "browser" })], input, { bin: async () => ({ status: "fail", owner: "user" }) }, {}, never);
        expect(told.blockedBy).toBe("user");
        // A failed optional item never decides who blocks.
        const opt = await runPreflight([req("in", { kind: "input" }), req("bin", { kind: "browser", level: "optional" })], input, { in: fail, bin: fail }, {}, never);
        expect(opt.blockedBy).toBe("user");
    });

    it("PREFLIGHT_BLOCKED is found also inside a runner's wrapped error", () => {
        expect(isPreflightBlocked(`${PREFLIGHT_BLOCKED}Chromium is missing.`)).toBe(true);
        expect(isPreflightBlocked(`The exploration could not finish: ${PREFLIGHT_BLOCKED}Chromium is missing.`)).toBe(true);
        expect(isPreflightBlocked("Chromium is missing.")).toBe(false);
        expect(isPreflightBlocked(null)).toBe(false);
    });
});

describe("reachability (portable)", () => {
    let server: http.Server;
    let base: string;
    beforeAll(async () => {
        server = http.createServer((q, s) => s.writeHead(q.url === "/down" ? 503 : 302, { location: "http://169.254.169.254/" }).end());
        await new Promise<void>((r) => server.listen(0, "localhost", r));
        base = `http://localhost:${(server.address() as AddressInfo).port}`;
    });
    afterAll(() => new Promise<void>((r) => server.close(() => r())));
    const app = (url?: string) => ENGINE_CHECKS["app.reachable"]!(req("app.reachable"), { ...input, ...(url ? { url } : {}) }, never);

    it("any answer is reachable, a redirect is not followed, a 5xx warns", async () => {
        expect(await app(`${base}/`)).toMatchObject({ status: "pass", detected: "HTTP 302" });
        expect(await app(`${base}/down`)).toMatchObject({ status: "warn" });
    });

    it("no address, a bad address and a closed port fail with the right owner", async () => {
        expect(await app()).toMatchObject({ status: "fail", owner: "user" });
        expect(await app("not a url")).toMatchObject({ status: "fail", owner: "user" });
        const closed = http.createServer();
        await new Promise<void>((r) => closed.listen(0, "localhost", r));
        const port = (closed.address() as AddressInfo).port;
        await new Promise<void>((r) => closed.close(() => r()));
        expect(await app(`http://localhost:${port}/`)).toMatchObject({ status: "fail", owner: "platform" });
    });

    it("package.resolve finds an installed package and fails on an absent one", async () => {
        expect(await ENGINE_CHECKS["package.resolve"]!(req("package.zod", { label: "zod" }), input, never)).toMatchObject({ status: "pass" });
        expect(await ENGINE_CHECKS["package.resolve"]!(req("package.no-such-pkg-pf1", { label: "x" }), input, never)).toMatchObject({ status: "fail", owner: "platform" });
    });
});

describe("preflightForJob (service)", () => {
    let dir: string;
    let server: http.Server;
    let url: string;
    beforeAll(async () => {
        dir = fs.mkdtempSync(path.join(process.env.TMPDIR ?? os.tmpdir(), "pf1-svc-"));
        server = http.createServer((_q, s) => s.writeHead(200).end("ok"));
        await new Promise<void>((r) => server.listen(0, "localhost", r));
        url = `http://localhost:${(server.address() as AddressInfo).port}/`;
    });
    afterAll(async () => {
        await new Promise<void>((r) => server.close(() => r()));
        fs.rmSync(dir, { recursive: true, force: true });
    });

    const setup = async (options: Record<string, unknown> = {}) => {
        const db = new Db(":memory:");
        const repo = new Repo(db, new SecretBox("", "a-test-secret-key-of-enough-length"));
        const projectId = String(repo.createProject({ name: "P" }).id);
        const appId = repo.createApplication(projectId, url, {});
        const job = await repo.createJob(projectId, appId, { maxPages: 1, maxDepth: 1, maxScenarios: 1, targets: ["web"], allowMutatingApiTests: false, ...options } as never);
        // A key that is never used: the server's own key counts as set up.
        const config = { ...loadConfig(), EXECUTION_MODE: "local", LLM_API_KEY: "test-key-never-sent" } as ReturnType<typeof loadConfig>;
        return { repo, config, store: new LocalDiskStore(dir), job };
    };
    const okAi = { billing: { owner: "server" }, source: "server" } as never;

    it("ready: runs both sites in-process for 'all', stores the result in progress and one preflight event", async () => {
        const p = await setup();
        const r = await preflightForJob(p, p.job, okAi, "all");
        expect(r.items.map((i) => [i.id, i.result])).toEqual([["ai.provider", "ready"], ["storage.writable", "ready"], ["app.reachable", "ready"]]);
        expect(r.readiness).toBe("ready");
        expect((p.repo.getJob(p.job.id)!.progress as unknown as { preflight: unknown }).preflight).toEqual(r);
        const events = p.repo.listEvents(p.job.id).filter((e) => e.kind === "preflight");
        expect(events).toHaveLength(1);
        expect(events[0]!.level).toBe("info");
        // The probe object is gone again.
        expect(await p.store.list(`${p.job.projectId}/_artifacts/_preflight`)).toEqual([]);
    });

    it("site 'server' leaves the executor items to the runner", async () => {
        const p = await setup();
        const r = await preflightForJob(p, p.job, okAi, "server");
        expect(r.items.map((i) => i.id)).toEqual(["ai.provider", "storage.writable"]);
    });

    it("blocked by the user: a blocked AI key and a missing API document, in the existing words", async () => {
        const p = await setup({ agentId: "api", targets: ["web", "api"] });
        const r = await preflightForJob(p, p.job, { billing: { owner: "server" }, source: "blocked", blocked: "You have no AI key." } as never, "server");
        expect(r).toMatchObject({ readiness: "blocked", blockedBy: "user" });
        expect(r.items.find((i) => i.id === "ai.provider")!.reason).toBe("You have no AI key.");
        expect(r.items.find((i) => i.id === "input.openapi")!.reason).toContain("OpenAPI document");
        expect(blockedError(r)).toBe(`${PREFLIGHT_BLOCKED}You have no AI key. Choose an AI key in Settings, AI keys, or ask an admin to assign one.`);
        expect(p.repo.listEvents(p.job.id).find((e) => e.kind === "preflight")!.level).toBe("error");
        // A refusal that already says where to add a key is not followed by the same advice again (audit r4-walk-11).
        const said = "You have no AI key. Add your own key in Settings, AI keys, or ask an admin to assign an organisational key.";
        const again = await preflightForJob(p, p.job, { billing: { owner: "server" }, source: "blocked", blocked: said } as never, "server");
        expect(blockedError(again)).toBe(`${PREFLIGHT_BLOCKED}${said}`);
    });

    it("blocked by the user: the server's own key is used but the server has none", async () => {
        const p = await setup();
        const noKey = { ...p, config: { ...p.config, LLM_PROVIDER: "anthropic", LLM_API_KEY: undefined } as ReturnType<typeof loadConfig> };
        const saved = process.env.ANTHROPIC_API_KEY;
        delete process.env.ANTHROPIC_API_KEY;
        try {
            const r = await preflightForJob(noKey, p.job, okAi, "server");
            expect(r).toMatchObject({ readiness: "blocked", blockedBy: "user" });
            expect(r.items.find((i) => i.id === "ai.provider")).toMatchObject({ result: "missing", reason: "This server has no AI key of its own." });
            // A run's own client says the same when it is the placeholder for no key.
            const r2 = await preflightForJob({ ...p, llm: { modelName: "unavailable" } as never }, p.job, okAi, "server");
            expect(r2.items.find((i) => i.id === "ai.provider")!.result).toBe("missing");
        } finally {
            if (saved !== undefined) process.env.ANTHROPIC_API_KEY = saved;
        }
    });

    it("blocked by the platform: storage that refuses writes", async () => {
        const p = await setup();
        const broken = { ...p, store: { kind: "local", put: async () => { throw new Error("EROFS"); } } as never };
        const r = await preflightForJob(broken, p.job, okAi, "server");
        expect(r).toMatchObject({ readiness: "blocked", blockedBy: "platform" });
        expect(r.items.find((i) => i.id === "storage.writable")).toMatchObject({ result: "missing", diagnostics: "EROFS" });
    });

    it("blocked by the platform: storage that keeps something other than what was written", async () => {
        const p = await setup();
        const lossy = { ...p, store: { kind: "local", put: async () => ({}), getBytes: async () => Buffer.from(""), delete: async () => true } as never };
        const r = await preflightForJob(lossy, p.job, okAi, "server");
        expect(r.items.find((i) => i.id === "storage.writable")).toMatchObject({ result: "missing", owner: "platform" });
    });

    it("the runner's result merges into the stored one: its items win, readiness is worked out again", async () => {
        const p = await setup();
        const server = await preflightForJob(p, p.job, okAi, "server");
        const runner = await runPreflight([req("browser.launch", { kind: "browser" })], input, { "browser.launch": fail }, {}, never, { where: "runner", runnerName: "Laptop" });
        const merged = mergePreflight(server, runner);
        expect(merged).toMatchObject({ where: "runner", runnerName: "Laptop", readiness: "blocked", blockedBy: "platform" });
        expect(merged.items.map((i) => i.id)).toEqual(["ai.provider", "storage.writable", "browser.launch"]);
        const fixed = mergePreflight(merged, { ...runner, items: [{ ...runner.items[0]!, result: "ready" }], readiness: "ready" });
        expect(fixed.readiness).toBe("ready");
        expect(fixed.blockedBy).toBeUndefined();
    });

    it("a run on a named environment checks that environment's addresses, not the project's", async () => {
        const p = await setup({ environment: "staging", apiBaseUrl: "https://api.main.example" });
        new EnvironmentStore(p.repo.db, new SecretBox("", "a-test-secret-key-of-enough-length")).create(p.job.projectId, { name: "staging", baseUrl: "https://staging.shop.example", apiBaseUrl: "https://api.staging.shop.example", production: false, useProjectAccounts: false, variables: {} });
        const i = preflightInputOf(p.repo, p.config, p.job);
        expect(i.url).toBe("https://staging.shop.example");
        expect(i.apiBaseUrl).toBe("https://api.staging.shop.example");
        const main = await setup();
        expect(preflightInputOf(main.repo, main.config, main.job).url).toBe(url);
    });
});
