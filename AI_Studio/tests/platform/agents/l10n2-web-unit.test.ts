/**
 * Owner decision L2 (2026-12-24) and the Localization schedule lead, browser-free:
 *
 *   - an agent's Settings offer the AI model only where its run asks the AI something: never for a rule-based agent that explores no
 *     phone app on the project's platforms; the UX agent (screen review), Test Case Generation and the API agent keep it;
 *   - a schedule of the Localization agent with no languages saved is refused in words before a job is made, so it never crawls the site
 *     only to fail at its last stage; with languages saved it starts with them.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "../../../src/config.js";
import { getScheduleServices } from "../../../src/platform/automation/schedule-services.js";
import { startScheduledJob } from "../../../src/platform/automation/scheduler.js";
import { bootstrap, type Platform } from "../../../src/platform/bootstrap.js";
import { DEFAULT_JOB_OPTIONS } from "../../../src/platform/repo.js";
import { buildServer } from "../../../src/platform/server.js";
import { agentSettingKeys, NO_SAVED_LANGUAGES } from "../../../src/platform/testing-agents/agents.js";
import { testingAgentsOf } from "../../../src/platform/testing-agents/routes.js";

describe("the AI model is a setting only where the run asks the AI something", () => {
    it("a rule-based agent on a web project has none", () => {
        for (const id of ["localization", "security", "responsive-ui", "accessibility", "performance"] as const) expect(agentSettingKeys(id, ["web"]), id).not.toContain("model");
    });

    it("a rule-based agent that explores a phone app here keeps it; the UX, Test Case Generation and API agents always do", () => {
        expect(agentSettingKeys("accessibility", ["web", "android"])).toContain("model");
        expect(agentSettingKeys("performance", ["android"])).toContain("model");
        for (const id of ["ux", "test-generation", "api"] as const) expect(agentSettingKeys(id, ["web"]), id).toContain("model");
    });
});

const KEY = "l10n2-web-key-3f9b";
const SITE = "http://127.0.0.1:6534";
let platform: Platform;
let app: Awaited<ReturnType<typeof buildServer>>;
let dir = "";
const call = async (method: "GET" | "POST" | "PUT", url: string, payload?: unknown) => {
    const r = await app.inject({ method, url, headers: { "x-api-key": KEY }, ...(payload !== undefined ? { payload: payload as object } : {}) });
    return { status: r.statusCode, body: JSON.parse(r.body) } as { status: number; body: any };
};

beforeAll(async () => {
    for (const k of ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GOOGLE_GENERATIVE_AI_API_KEY", "LLM_API_KEY"]) process.env[k] = "";
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "aitp-l10n2-web-"));
    platform = bootstrap(loadConfig({ DATA_DIR: dir, SCHEDULER_ENABLED: "false", WORKER_EMBEDDED: "false", API_KEY: KEY, SECRET_KEY: "l10n2-web-secret-0123456789abcdef" } as never));
    app = await buildServer(platform);
    await app.ready();
}, 60_000);

afterAll(async () => {
    await app?.close();
    platform?.db.close();
    fs.rmSync(dir, { recursive: true, force: true });
});

describe("a schedule of the Localization agent", () => {
    async function scheduled(name: string, config: Record<string, unknown> = {}) {
        const pid = platform.repo.createProject({ name, platforms: ["web"], testingModes: ["agent"] }).id as string;
        await testingAgentsOf(platform).set(pid, ["localization"] as never, "test");
        platform.repo.createApplication(pid, SITE, { ...DEFAULT_JOB_OPTIONS, ...config });
        const made = await call("POST", `/api/projects/${pid}/schedules`, { kind: "generate", cadence: { type: "daily", time: "02:00" }, agentId: "localization" });
        expect(made.status, JSON.stringify(made.body)).toBe(201);
        return { pid, start: () => startScheduledJob(platform.repo, getScheduleServices(platform).store.get(made.body.id)!) };
    }

    it("with no languages saved is refused in words, and no job is made", async () => {
        const s = await scheduled("No languages");
        await expect(s.start()).rejects.toThrow(NO_SAVED_LANGUAGES);
        expect(platform.repo.listJobs(s.pid)).toEqual([]);
        expect(NO_SAVED_LANGUAGES).not.toMatch(/!/);
    });

    it("with languages saved starts with them, not with the languages an earlier run left in the application", async () => {
        // After every run the application's config holds that run's languages (server.ts); the Settings tab's languages still win.
        const s = await scheduled("Saved languages", { localizationSettings: { locales: ["en", "de"], baselineLocale: "de", localeStrategy: "path" } });
        const saved = { locales: ["en", "fr"], baselineLocale: "en", localeStrategy: "query" };
        expect((await call("PUT", `/api/projects/${s.pid}/workspace/localization/settings`, { localizationSettings: saved })).status).toBe(200);
        const job = await s.start();
        expect(job.options).toMatchObject({ agentId: "localization", localizationChecks: true, localizationSettings: saved });
    });

    it("its Settings answer has no AI model on a web project, and saving one is refused", async () => {
        const s = await scheduled("No model");
        expect((await call("GET", `/api/projects/${s.pid}/workspace/localization/settings`)).body.keys).toEqual(["level", "localizationSettings"]);
        expect(await call("PUT", `/api/projects/${s.pid}/workspace/localization/settings`, { model: { provider: "openai", model: "gpt-x" } })).toMatchObject({ status: 400, body: { error: 'The Localization Testing Agent has no setting "model".' } });
    });
});

describe("a saved AI model that is no setting of the agent on this project", () => {
    // A row saved before L2 (or by hand) may still hold a model; it must not reach a run that asks the AI nothing.
    for (const agentId of ["security", "accessibility"] as const) {
        it(`${agentId}: reads as the level alone, and a schedule's job gets that level and no AI model`, async () => {
            const pid = platform.repo.createProject({ name: `Old model ${agentId}`, platforms: ["web"], testingModes: ["agent"] }).id as string;
            const store = testingAgentsOf(platform);
            await store.set(pid, [agentId] as never, "test");
            platform.repo.createApplication(pid, SITE, { ...DEFAULT_JOB_OPTIONS });
            await store.setSettings(pid, agentId, { level: "deep", model: { provider: "openai", model: "gpt-x" } }, "test");
            expect(await store.settingsOf(pid, agentId)).toEqual({ level: "deep" });
            expect((await call("GET", `/api/projects/${pid}/workspace/${agentId}/settings`)).body.settings).toEqual({ level: "deep" });
            const made = await call("POST", `/api/projects/${pid}/schedules`, { kind: "generate", cadence: { type: "daily", time: "02:00" }, agentId });
            expect(made.status, JSON.stringify(made.body)).toBe(201);
            const job = await startScheduledJob(platform.repo, getScheduleServices(platform).store.get(made.body.id)!);
            expect(job.options).toMatchObject({ agentId, level: "deep" });
            expect(job.options.aiModel).toBeUndefined();
        });
    }
});
