/**
 * The routes the Localization agent's screens call, browser-free: a run's row says which languages it was started with (its page shows
 * them while it runs and after it failed, before a report names them), and the saved settings refuse a tag or a source the engine
 * would refuse only after the run had crawled the site.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "../../../src/config.js";
import { bootstrap, type Platform } from "../../../src/platform/bootstrap.js";
import { buildServer } from "../../../src/platform/server.js";
import { seedLocalization, type L10nSeeded } from "../../fixtures/l10n-seed.js";

const KEY = "l10n-web-routes-key-7a1e";
let platform: Platform;
let app: Awaited<ReturnType<typeof buildServer>>;
let dir = "";
let s: L10nSeeded;
const call = async (method: "GET" | "PUT", url: string, payload?: unknown) => {
    const r = await app.inject({ method, url, headers: { "x-api-key": KEY }, ...(payload ? { payload: payload as object } : {}) });
    return { status: r.statusCode, body: JSON.parse(r.body) } as { status: number; body: any };
};

beforeAll(async () => {
    for (const k of ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GOOGLE_GENERATIVE_AI_API_KEY", "LLM_API_KEY"]) process.env[k] = "";
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "aitp-l10n-web-"));
    platform = bootstrap(loadConfig({ DATA_DIR: dir, SCHEDULER_ENABLED: "false", WORKER_EMBEDDED: "false", API_KEY: KEY, SECRET_KEY: "l10n-web-routes-0123456789abcdef" } as never));
    app = await buildServer(platform);
    await app.ready();
    s = await seedLocalization(platform);
}, 60_000);

afterAll(async () => {
    await app?.close();
    platform?.db.close();
    fs.rmSync(dir, { recursive: true, force: true });
});

describe("the Localization agent's routes", () => {
    it("each run's row says which languages it compares and which is the source", async () => {
        const r = await call("GET", `/api/projects/${s.pid}/workspace/localization/runs`);
        expect(r.status).toBe(200);
        expect(r.body.length).toBeGreaterThan(0);
        for (const row of r.body) expect(row.asked.languages).toEqual({ locales: ["en", "de"], source: "en" });
    });

    it("saving refuses a tag Intl cannot read, in words, and saves a source in another case as the chosen spelling", async () => {
        const put = (localizationSettings: unknown) => call("PUT", `/api/projects/${s.pid}/workspace/localization/settings`, { localizationSettings });
        expect(await put({ locales: ["en", "en-12"], baselineLocale: "en" })).toMatchObject({ status: 400, body: { error: "A language is written as a tag such as en, de-DE or pt-BR." } });
        const saved = await put({ locales: ["en", "de"], baselineLocale: "EN" });
        expect(saved.status).toBe(200);
        expect(JSON.stringify(saved.body)).toContain('"baselineLocale":"en"');
        expect(await put({ locales: ["en", "de"], baselineLocale: "fr" })).toMatchObject({ status: 400, body: { error: "The source language must be one of the chosen languages." } });
        expect((await put({ locales: ["en", "de-CH"], baselineLocale: "de-CH" })).status).toBe(200);
    });
});
