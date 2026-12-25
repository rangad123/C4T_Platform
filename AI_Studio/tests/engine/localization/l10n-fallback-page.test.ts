/**
 * Engine E8 (vendored aistudio-v4): during an outage a site answers two German addresses with one English "temporarily unavailable"
 * page and HTTP 200 (www.mozilla.org did, 2026-12-25). The scan must not report "page declares English" on them: the Localization
 * outcome has no finding and no German cell for those pages and says they were not checked and why; the real German page is checked.
 * A real scan of a local site through the adapter, then the outcome read from its saved report. Local only, no AI.
 */
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "../../../src/config.js";
import { runLocalizationChecks } from "../../../src/engine/localization/index.js";
import { outcome as l10nOutcome } from "../../../src/platform/agent-outcomes/localization.js";
import { bootstrap, type Platform } from "../../../src/platform/bootstrap.js";
import { seedL10nReports } from "../../fixtures/l10n-seed.js";

const html = (lang: string, title: string, body: string) => `<!doctype html><html lang="${lang}"><head><meta charset="utf-8"><title>${title}</title></head><body><h1>${title}</h1><p>${body}</p></body></html>`;
const OUTAGE = html("en", "shop.test is temporarily unavailable", "We're working to fix the problem. Please check back soon.");
const PAGES: Record<string, string> = {
    "/en/": html("en", "Garden shop", "Seeds, tools and plants for every season."),
    "/en/about": html("en", "About the garden shop", "A family shop since 1990."),
    "/en/contact": html("en", "Contact the garden shop", "Write to us or call us on weekdays."),
    "/de/": html("de", "Gartenladen", "Samen, Werkzeuge und Pflanzen für jede Jahreszeit."),
    "/de/about": OUTAGE,
    "/de/contact": OUTAGE,
};

let server: http.Server;
let site = "";
let platform: Platform;
let dir = "";
beforeAll(async () => {
    server = http.createServer((req, res) => {
        const body = PAGES[new URL(req.url ?? "/", "http://x").pathname];
        if (!body) return void res.writeHead(404, { "content-type": "text/plain" }).end("not found");
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(body);
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    site = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    for (const k of ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GOOGLE_GENERATIVE_AI_API_KEY", "LLM_API_KEY"]) process.env[k] = "";
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "aitp-l10n-fallback-"));
    platform = bootstrap(loadConfig({ DATA_DIR: dir, SCHEDULER_ENABLED: "false", WORKER_EMBEDDED: "false", API_KEY: "l10n-fallback-key-7d1e", SECRET_KEY: "l10n-fallback-secret-0123456789abcd" } as never));
}, 60_000);
afterAll(async () => {
    await new Promise<void>((r) => server.close(() => r()));
    platform?.db.close();
    fs.rmSync(dir, { recursive: true, force: true });
});

const sink = { saveTextArtifact: async () => undefined, saveImageArtifact: async () => "art" };
const ctx = { config: { HEADLESS: true }, emit: () => undefined, llm: {} } as never;

describe("a site that answers two German pages with its outage page", () => {
    it("has no false language finding for them; the outcome shows them as not checked, with the reason", async () => {
        const report = await runLocalizationChecks(ctx, { url: `${site}/en/`, paths: ["/", "/about", "/contact"], settings: { locales: ["en", "de"], baselineLocale: "en", localeStrategy: "path" }, sink } as never);
        expect(report.findings.filter((f) => f.detector.startsWith("checks/page-language@"))).toEqual([]);
        expect(report.scan.errors.map((e) => e.split(": ")[0]).sort()).toEqual([`${site}/de/about`, `${site}/de/contact`]);

        const { runs } = await seedL10nReports(platform, "Outage", [report]);
        const o = await l10nOutcome.outcome({ p: platform, runs: [platform.repo.getJob(runs[0]!)!] } as never);
        expect(o.findings.filter((f) => f.locales.includes("de") && /declares/.test(f.title))).toEqual([]);
        const cells = Object.fromEntries(o.pages.map((p) => [p.page, p.cells]));
        // Not checked: no German cell for the outage pages; the real German page and every English page are checked.
        expect(cells["/about"]?.de).toBeUndefined();
        expect(cells["/contact"]?.de).toBeUndefined();
        expect(cells["/"]?.de?.status).toBe("checked");
        expect(["/", "/about", "/contact"].map((p) => cells[p]?.en?.status)).toEqual(["checked", "checked", "checked"]);
        const note = o.notes.map((n) => n.text).join("\n");
        expect(note).toContain("2 of 6 were not checked");
        expect(note).toContain(`${site}/de/about: the site showed the same page ("shop.test is temporarily unavailable") at ${site}/de/contact, not this page, so it was not checked`);
    }, 120_000);
});
