/** Compliance control mapping: whole-word matching, path params ignored, web tests, report statuses, API. */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "../../../src/config.js";
import { CONTROLS } from "../../../src/engine/compliance/controls.js";
import { complianceReport, mapControls, words } from "../../../src/engine/compliance/map.js";
import { bootstrap, type Platform } from "../../../src/platform/bootstrap.js";
import { buildServer } from "../../../src/platform/server.js";

const api = (method: string, p: string, category = "API · General", title = "t") =>
    ({ title, category, tags: [] as string[], steps: [{ action: "request", method, path: p } as const] }) as never;
const ids = (spec: never, fw?: never) => mapControls(spec, fw).map((c) => c.id);

describe("mapping", () => {
    it("tokenizes words, camelCase and simple plurals", () => {
        expect([...words("/api/userAccounts")].sort()).toEqual(expect.arrayContaining(["api", "user", "account", "accounts"]));
    });
    it("matches whole words, not substrings", () => {
        // upstream's substring matching tags "catalog" as audit logging ("log") and "comments" as authentication ("me")
        const catalog = ids(api("GET", "/api/catalog"));
        expect(catalog).not.toContain("NIST-AU-2");
        const comments = ids(api("GET", "/api/comments"));
        expect(comments).not.toContain("NIST-IA-2");
    });
    it("maps authentication and audit topics", () => {
        expect(ids(api("POST", "/api/auth/login"))).toEqual(expect.arrayContaining(["NIST-IA-2"]));
        expect(ids(api("GET", "/api/audit/logs"))).toEqual(expect.arrayContaining(["NIST-AU-2"]));
    });
    // Owner decision 29: a control counts only tests that check it.
    describe("counts a control only for a test that checks it", () => {
        const web = (title: string, extra: Record<string, unknown> = {}) =>
            ({ title, category: "Authentication", tags: [], steps: [{ action: "navigate", url: "/login" }, { action: "fill", locator: { by: "label", value: "Password" }, value: "x" }, { action: "assert", check: "visible", expected: "Wrong password" }], ...extra }) as never;
        const heading = { title: "Home shows the shop heading", category: "General", tags: [], steps: [{ action: "navigate", url: "http://shop.example.com/" }, { action: "assert", check: "visible", expected: "Shop" }] } as never;
        const AUDIT = ["NIST-AU-2", "NIST-AU-3", "HIPAA-164.312.b", "ISO-A.12.4.1"];
        const TRANSMISSION = ["NIST-SC-8", "HIPAA-164.312.e.1"];

        it("a Log in test, an order history page or an events page is not audit logging", () => {
            const login = ids(web("Log in with a wrong password shows an error"));
            for (const id of AUDIT) expect(login).not.toContain(id);
            expect(login).toEqual(expect.arrayContaining(["ISO-A.9.4.2"])); // it is a log-on test
            for (const p of ["/order-history", "/events", "/track-order", "/reports"]) for (const id of AUDIT) expect(ids(api("GET", p))).not.toContain(id);
        });
        it("a test of the audit log or the logs page is audit logging", () => {
            for (const id of AUDIT) {
                expect(ids(api("GET", "/admin/logs"))).toContain(id);
                expect(ids(web("The audit trail records a password change"))).toContain(id);
            }
        });
        it("a heading test is not transmission security, system security testing or input validation", () => {
            const plain = ids(heading);
            for (const id of [...TRANSMISSION, "ISO-A.14.2.8", "NIST-SI-10"]) expect(plain).not.toContain(id);
            expect(ids(web("Sign in works"))).not.toContain("NIST-SI-10"); // typing is not checking validation
            expect(ids({ ...(heading as object), title: "Patient records list the visits" } as never)).not.toContain("HIPAA-164.312.e.1");
        });
        it("an https check is transmission security, a security test is security testing, an invalid-input test is input validation", () => {
            const tls = { title: "The HTTPS certificate is valid and not about to expire", category: "Security checks", tags: ["security", "passive"], type: "security", steps: [{ action: "request", method: "GET", path: "/" }, { action: "assertResponse", check: "tlsCertificate", expected: 14 }] } as never;
            expect(ids(tls)).toEqual(expect.arrayContaining([...TRANSMISSION, "ISO-A.14.2.8"]));
            const headers = (expected: string) => ({ title: "Browser security headers are set (/)", category: "Security checks", tags: ["security", "passive"], steps: [{ action: "request", method: "GET", path: "/" }, { action: "assertResponse", check: "securityHeaders", expected }] }) as never;
            expect(ids(headers("csp,frame,nosniff,referrer,hsts"))).toContain("NIST-SC-8"); // HSTS is checked on an https site
            expect(ids(headers("csp,frame,nosniff,referrer"))).not.toContain("NIST-SC-8");
            expect(ids(web("Sign in with an invalid email shows an error"))).toContain("NIST-SI-10");
            expect(ids(web("Sign in with an empty password", { type: "negative" }))).toContain("NIST-SI-10");
        });
    });
    it("ignores path parameters", () => {
        const a = ids(api("GET", "/api/products/{id}"));
        const b = ids(api("GET", "/api/products/{userId}"));
        expect(a).toEqual(b);
    });
    it("honours method filters", () => {
        for (const c of CONTROLS.filter((c) => c.methods.length)) {
            const wrong = ["GET", "POST", "PUT", "PATCH", "DELETE"].find((m) => !c.methods.includes(m))!;
            const hit = mapControls(api(wrong, "/" + (c.pathKeywords[0] ?? "x")), [c.framework]).some((x) => x.id === c.id);
            // a method outside the filter never maps, whatever the path says
            expect(hit).toBe(false);
        }
    });
    it("maps web tests from their title, area and submitted input", () => {
        const login = {
            title: "Login fails with an incorrect password",
            category: "Authentication",
            tags: [],
            steps: [{ action: "navigate", url: "/login" }, { action: "fill", target: { role: "textbox", name: "Password" }, value: "x" }],
        } as never;
        expect(ids(login)).toEqual(expect.arrayContaining(["NIST-IA-2"]));
    });
    it("respects the framework filter", () => {
        expect(mapControls(api("POST", "/api/auth/login"), ["HIPAA"]).every((c) => c.framework === "HIPAA")).toBe(true);
    });
});

describe("coverage report", () => {
    const test = (id: string, spec: never, validationStatus: string) => ({ id, testKey: id.toUpperCase(), spec, validationStatus });
    it("derives covered / attention / gap per control", () => {
        const login = api("POST", "/api/auth/login");
        const control = (r: ReturnType<typeof complianceReport>, id: string) => r.flatMap((f) => f.controls).find((c) => c.id === id)!;

        expect(control(complianceReport([test("a", login, "VALIDATED")]), "NIST-IA-2").status).toBe("covered");
        expect(control(complianceReport([test("a", login, "VALIDATED"), test("b", login, "NEEDS_REVIEW")]), "NIST-IA-2").status).toBe("attention");
        expect(control(complianceReport([test("a", login, "FAILED_VALIDATION")]), "NIST-IA-2").status).toBe("attention");
        expect(control(complianceReport([test("a", login, "PENDING")]), "NIST-IA-2").status).toBe("gap");
        expect(control(complianceReport([]), "NIST-IA-2").status).toBe("gap");
    });
    it("summarises each framework", () => {
        const r = complianceReport([test("a", api("POST", "/api/auth/login"), "VALIDATED")]);
        for (const f of r) expect(f.summary.total).toBe(f.summary.covered + f.summary.attention + f.summary.gap);
    });
});

describe("API", () => {
    let platform: Platform;
    let server: Awaited<ReturnType<typeof buildServer>>;
    let dir: string;
    beforeAll(async () => {
        for (const k of ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GOOGLE_GENERATIVE_AI_API_KEY", "LLM_API_KEY"]) process.env[k] = "";
        dir = fs.mkdtempSync(path.join(os.tmpdir(), "aitp-compl-"));
        platform = bootstrap(loadConfig({ DATA_DIR: dir, LLM_PROVIDER: "anthropic" }));
        server = await buildServer(platform);
    });
    afterAll(async () => {
        await server.close();
        platform.db.close();
        fs.rmSync(dir, { recursive: true, force: true });
    });
    const call = async (method: string, url: string, payload?: unknown) => {
        const r = await server.inject({ method: method as "GET", url, payload: payload as never });
        return { status: r.statusCode, body: r.json() as any };
    };

    it("reports coverage, validates the framework filter and tags test detail", async () => {
        const project = (await call("POST", "/api/projects", { name: "Compliance" })).body;
        expect((await call("GET", `/api/projects/${project.id}/compliance`)).body.testCount).toBe(0);

        const spec = { title: "Login rejects a bad password", kind: "api", category: "API · Authentication", steps: [{ action: "request", method: "POST", path: "/api/auth/login" }, { action: "assertResponse", check: "statusClass", expected: "4xx" }] };
        expect((await call("POST", `/api/projects/${project.id}/specs`, { specs: [spec], baseUrl: "http://127.0.0.1:9", validate: false })).status).toBe(202);

        const report = (await call("GET", `/api/projects/${project.id}/compliance`)).body;
        expect(report.testCount).toBe(1);
        expect(report.disclaimer).toMatch(/not a compliance/i);
        const ia2 = report.frameworks.flatMap((f: any) => f.controls).find((c: any) => c.id === "NIST-IA-2");
        expect(ia2.tests.total).toBe(1);
        expect(ia2.status).toBe("gap"); // mapped, but not validated yet

        const hipaaOnly = (await call("GET", `/api/projects/${project.id}/compliance?frameworks=HIPAA`)).body;
        expect(hipaaOnly.frameworks.map((f: any) => f.framework)).toEqual(["HIPAA"]);
        expect((await call("GET", `/api/projects/${project.id}/compliance?frameworks=SOX`)).status).toBe(400);

        const tests = (await call("GET", `/api/projects/${project.id}/tests`)).body;
        const detail = (await call("GET", `/api/tests/${tests[0].id}`)).body;
        expect(detail.controls.map((c: any) => c.id)).toContain("NIST-IA-2");
    });
});
