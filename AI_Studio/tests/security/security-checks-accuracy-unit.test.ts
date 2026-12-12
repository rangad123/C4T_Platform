/**
 * Accuracy of the passive assessment's findings (quality round 2026-12-11, audit security-checks 1, 2, 5, 6, 7, 9): a retest never closes
 * a finding it did not look at again, a redirect that sets only a non-session cookie does not end the assessment, and a meta CSP, a cookie
 * deletion, a long session-cookie name and CORS levels are reported as they are. Database-only, no browser, no network.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { evaluateSecurity, type SecurityCall, type SecurityCheck } from "../../src/engine/security/checks.js";
import { Db } from "../../src/platform/db/db.js";
import { Repo } from "../../src/platform/repo.js";
import { SecretBox } from "../../src/platform/secrets/secrets.js";
import { emptyDiscovery } from "../../src/security/assessment/discover.js";
import { scan } from "../../src/security/assessment/scan.js";
import type { Guard, GuardedAnswer } from "../../src/security/assessment/types.js";
import { fromCheckFailure, ingest, type RawResult } from "../../src/security/findings/ingest.js";
import { normalize } from "../../src/security/findings/normalize.js";
import { SecurityStore } from "../../src/security/store.js";

const call = (url: string, over: Partial<SecurityCall> = {}): SecurityCall => ({ status: 200, headers: { "content-type": "text/html" }, text: "<html><body>ok</body></html>", url, ...over });
async function results(check: SecurityCheck, c: SecurityCall, expected?: string): Promise<RawResult[]> {
    const msg = await evaluateSecurity(check, [c], expected);
    return msg ? fromCheckFailure(check, msg, c) : [];
}

describe("a retest closes only what it checked again (security-checks-1)", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "aitp-secacc-"));
    const db = new Db(path.join(tmp, "db.sqlite"));
    const repo = new Repo(db, new SecretBox(tmp, "x".repeat(32)));
    repo.ensureDefaultUser();
    const projectId = String(repo.createProject({ name: "Client" }).id);
    const store = new SecurityStore(db);
    const app = store.createApplication(projectId, { name: "Shop", targetUrl: "http://shop.test/", environment: "staging", excludedPaths: [] });
    const auth = store.addAuthorization(app.id, { basis: "client-permission", approverName: "Jane", approverEmail: "jane@example.test", documentReference: "SOW", restrictions: "", statement: "I confirm.", confirmedByName: "Tester" });
    const assessment = (retestOf?: string) => store.createAssessment({ applicationId: app.id, authorizationId: auth.id, startedBy: "Tester", retestOf });
    afterAll(() => {
        db.close();
        fs.rmSync(tmp, { recursive: true, force: true });
    });
    const custom = (key: string, scanner?: string): RawResult => ({
        check: "other",
        url: `http://shop.test/${key}`,
        custom: { key, title: key, category: scanner ? "xss" : "access-control", severity: "high", description: "d", impact: "i", remediation: "r", ...(scanner ? { scanner: { id: scanner, ruleId: "40012" } } : {}) },
    });

    it("a ZAP finding stays open after a retest no scanner ran in; a built-in one that is gone is fixed", async () => {
        const original = assessment();
        await ingest(store, original, [custom("search", "zap"), ...(await results("cookieFlags", call("http://shop.test/", { setCookies: ["sid=abc"] })))]);
        const s = await ingest(store, assessment(original.id), []);
        expect(s.markedFixed).toBe(1);
        const zap = store.listFindings({ projectId }).find((f) => f.checkId === "zap")!;
        expect(zap.validation).toBe("needs-review");
        expect(store.findingHistory(zap.id).at(-1)?.comment ?? "").not.toMatch(/Not seen again/);
    });

    it("a cross-account finding is fixed only when the retest ran the cross-account step again", async () => {
        const original = assessment();
        await ingest(store, original, [custom("notes-n2")]);
        expect((await ingest(store, assessment(original.id), [])).markedFixed).toBe(0);
        expect((await ingest(store, assessment(original.id), [], { rechecked: ["cookieFlags", "other"] })).markedFixed).toBe(1);
    });
});

describe("judging what the assessment saw", () => {
    it("a probe redirected to an outside sign-in that sets only a non-session cookie does not stop the scan (security-checks-2)", async () => {
        const guard: Guard = {
            requestsSent: () => 0,
            refusal: async () => undefined,
            fetch: async (url): Promise<GuardedAnswer> => {
                const redirect = new URL(url).pathname === "/uploads/";
                return {
                    url,
                    status: redirect ? 302 : 404,
                    headers: redirect ? { location: "https://sso.example/login", "content-type": "text/html" } : { "content-type": "text/html" },
                    setCookies: redirect ? ["__cf_bm=abc; Path=/; HttpOnly"] : [],
                    body: Buffer.from(""),
                    text: "",
                    blockedRedirect: redirect ? { url: "https://sso.example/login", reason: "out of scope" } : null,
                };
            },
        };
        const out = await scan(guard, emptyDiscovery("http://app.test/"), { signal: new AbortController().signal, excludedPaths: [] });
        expect(out.results).toEqual([]);
        // A retest that re-requests a redirecting page judges no headers on it either.
        const retest = await scan(guard, emptyDiscovery("http://app.test/"), { signal: new AbortController().signal, excludedPaths: [], only: { urls: ["http://app.test/uploads/"], categories: ["headers", "cookies"] } });
        expect(retest.results).toEqual([]);
        // ...and counts as incomplete, so the page's findings are not marked fixed (review api-cases-security 1).
        expect(retest.outcomes.some((o) => !o.ok)).toBe(true);
    });

    it("a Content-Security-Policy in a meta tag counts; framing is still judged on the header only (security-checks-5)", async () => {
        const page = call("http://shop.test/", { text: `<html><head><meta http-equiv="Content-Security-Policy" content="default-src 'self'; frame-ancestors 'none'"></head></html>` });
        const lines = (await results("securityHeaders", page, "csp,frame")).map((r) => r.line);
        expect(lines.some((l) => /Content-Security-Policy is missing/.test(l ?? ""))).toBe(false);
        expect(lines.some((l) => /in a frame/.test(l ?? ""))).toBe(true);
    });

    it("CORS: * with credentials is info, an echoed origin without credentials is low (security-checks-6, owner decision)", async () => {
        const sent = { origin: "https://untrusted-origin.example" };
        const cors = async (headers: Record<string, string>) => normalize((await results("corsPolicy", call("http://shop.test/api/x", { sent, headers })))[0]!)!;
        expect(await cors({ "access-control-allow-origin": "*", "access-control-allow-credentials": "true" })).toMatchObject({ severity: "info", category: "cors", rule: "any-origin-credentials" });
        expect(await cors({ "access-control-allow-origin": sent.origin })).toMatchObject({ severity: "low", rule: "echo" });
        expect(await cors({ "access-control-allow-origin": sent.origin, "access-control-allow-credentials": "true" })).toMatchObject({ severity: "high" });
    });

    it("a Set-Cookie that deletes the session cookie is not an unprotected cookie (security-checks-7)", async () => {
        for (const header of ["session=; Max-Age=0; Path=/", "session=x; Expires=Thu, 01 Jan 1970 00:00:00 GMT", 'session=""; Path=/']) {
            expect(await results("cookieFlags", call("http://shop.test/", { setCookies: [header] })), header).toEqual([]);
        }
        // Max-Age wins over a past Expires: that cookie lives, and is judged.
        expect(await results("cookieFlags", call("http://shop.test/", { setCookies: ["session=x; Max-Age=3600; Expires=Thu, 01 Jan 1970 00:00:00 GMT"] }))).toHaveLength(1);
    });

    it("a long session-cookie name keeps its evidence and its full name in the title (security-checks-9)", async () => {
        // Over the old 40-character clip, like Laravel's app-name prefix. No digit: the redaction hides 32+ character runs with one as keys.
        const name = "my_storefront_application_production_sid_main";
        const [r] = await results("cookieFlags", call("https://shop.test/", { setCookies: [`${name}=v; Path=/`] }));
        const d = normalize(r!)!;
        expect(d.title).toBe(`Session cookie "${name}" missing protective flags`);
        expect(d.evidence.some((e) => e.kind === "cookie")).toBe(true);
    });
});
