/**
 * Owner decisions of rounds 8 and 9 (2026-12-25, "go with your suggestions"), proven without a browser:
 *   r8-1 a confirmed security finding is said next to the pass count; r8-2 a 429 in the API speed check is noted and passes;
 *   r8-3 the same IP address or localhost on any port is the app's own site; r9-3 a rule check is reproduced only by the same problem;
 *   r9-4 a novalidate form's required field is reported only when the form sent empty is accepted; r9-5 one page health problem on
 *   several pages is one issue listing its pages; r9-6 a keyboard trap is rated high; 34 no email / web-address advice on a form whose
 *   browser checks are switched off.
 */
import { describe, expect, it } from "vitest";
import { keyboardChecks } from "../../../src/engine/a11y/keyboard.js";
import { isReproduced, reproduction } from "../../../src/engine/findings/classify.js";
import { dedupe } from "../../../src/engine/findings/dedupe.js";
import { AttemptSchema, FindingViewSchema, type FindingView, type FindingViewInput } from "../../../src/engine/findings/view.js";
import { HEALTH_FAILURE_PREFIX, HEALTH_HELPER_SOURCE } from "../../../src/engine/health/checks.js";
import { loadInputRuntime } from "../../../src/engine/inputs/checks.js";
import { loadLatencyRuntime } from "../../../src/engine/performance/latency.js";
import { assessSeverity } from "../../../src/engine/validation/severity.js";
import { outcome as securityOutcome } from "../../../src/platform/agent-outcomes/security.js";
import { buildFindingReport } from "../../../src/platform/issues/content.js";

type Attempt = NonNullable<FindingViewInput["attempts"]>[number];

describe("r8-1: a confirmed security finding next to the pass count", () => {
    const check = (testId: string, result: string) => ({ testId, result, area: "access", problems: [] }) as never;
    const finding = (testId: string) => ({ id: `f-${testId}`, testId }) as never;
    const base = { runs: 1, counts: { critical: 0, high: 0, medium: 0, low: 0, notVerified: 0 } };

    it("says the confirmed finding whose check passes now, instead of only '1 of 1 check passed'", () => {
        expect(securityOutcome.headline({ ...base, checks: [check("t1", "passed")], findings: [finding("t1")] } as never)).toBe("1 of 1 check passed, 1 confirmed finding still open");
    });

    it("says nothing more when there is no confirmed finding, or when its check fails now (counted by severity already)", () => {
        expect(securityOutcome.headline({ ...base, checks: [check("t1", "passed")], findings: [] } as never)).toBe("1 of 1 check passed");
        const failing = { ...base, counts: { ...base.counts, high: 1 }, checks: [check("t1", "problem"), check("t2", "passed")], findings: [finding("t1")] };
        expect(securityOutcome.headline(failing as never)).toBe("Problems: 1 high. 1 of 2 checks passed");
    });
});

describe("r8-2: a 429 during the API speed check", () => {
    const rt = loadLatencyRuntime();

    it("is noted and the check passes, as the load check does, and measuring stops there", async () => {
        let sent = 0;
        const attached: Array<{ name: string; body: string }> = [];
        await expect(rt.latencyAssert(async () => ({ status: ++sent >= 3 ? 429 : 200 }), "runs:10", (name, body) => void attached.push({ name, body }))).resolves.toBeUndefined();
        expect(sent).toBe(3);
        const note = attached.find((a) => a.name === "notes");
        expect(JSON.parse(note!.body)[0]).toMatch(/limits how often it can be called \(HTTP 429\).*speed was not measured/);
    });

    it("still fails on a 5xx", async () => {
        await expect(rt.latencyAssert(async () => ({ status: 503 }), "runs:5")).rejects.toThrow("fails instead of answering (HTTP 503)");
    });
});

describe("r8-3: the app's own site on an IP address or localhost", () => {
    const healthSite = new Function(`${HEALTH_HELPER_SOURCE}\nreturn healthSite;`)() as (u: string) => string;

    it("counts the same IP address or localhost on any port as the app's own site", () => {
        expect(healthSite("http://1.2.3.4:4000/api/cart")).toBe(healthSite("http://1.2.3.4:5174/"));
        expect(healthSite("http://localhost:4000/api")).toBe(healthSite("http://localhost:3000/"));
        expect(healthSite("http://[::1]:4000/api")).toBe(healthSite("http://[::1]:5174/"));
    });

    it("keeps another address another site", () => {
        expect(healthSite("http://1.2.3.5:4000/")).not.toBe(healthSite("http://1.2.3.4:5174/"));
        expect(healthSite("http://127.0.0.1:4000/")).not.toBe(healthSite("http://localhost:4000/"));
    });
});

describe("r9-3: a rule check is reproduced only by the same kind of problem", () => {
    const health = (lines: string[]): Attempt => ({ outcome: "failed", failedStep: 3, check: "noFailedRequests", error: [`${HEALTH_FAILURE_PREFIX} ${lines.length} request to this site failed`, ...lines].join("\n"), requests: [], stack: [] });
    const parse = (a: Attempt) => AttemptSchema.parse(a);

    it("a 503 from another endpoint does not confirm a finding about the cart's 500", () => {
        const r = reproduction([health(["- [high] GET /api/cart returned HTTP 500"]), health(["- [high] GET /api/recommendations returned HTTP 503"]), health(["- [high] GET /api/recommendations returned HTTP 503"])].map(parse));
        expect(r.same).toBe(2);
        // The cart's 500 came back only once: the replays showed another problem.
        const cart = reproduction([health(["- [high] GET /api/cart returned HTTP 500"]), health(["- [high] GET /api/cart returned HTTP 503"])].map(parse));
        expect(isReproduced(cart)).toBe(false);
    });

    it("the same problem with a run's own numbers, or beside another one, is still the same", () => {
        const same = reproduction([health(["- [high] GET /api/orders/1795 returned HTTP 500 (2 times)"]), health(["- [high] GET /api/orders/1802 returned HTTP 500", "- [medium] GET /api/me returned HTTP 404"])].map(parse));
        expect(isReproduced(same)).toBe(true);
        const a11y = (n: number): Attempt => ({ outcome: "failed", failedStep: 2, check: "a11y", error: `Accessibility audit failed: 1 rule broken\n- color-contrast [serious]: Elements must have sufficient color contrast (${n} nodes: ${Array.from({ length: n }, (_, i) => `.c${i}`).join(", ")})`, requests: [], stack: [] });
        expect(isReproduced(reproduction([a11y(3), a11y(2)].map(parse)))).toBe(true);
    });

    it("the same 500 with a new cart or request id each attempt is still the same (review of PR #65)", () => {
        const uuid = reproduction([health(["- [high] GET /api/cart/8b1e4c2a-77f0-4d1e-9a3b-0c6e2d5f1a90 returned HTTP 500"]), health(["- [high] GET /api/cart/c3d9af10-2e4b-4a7c-b1d2-9e8f7a6b5c4d returned HTTP 500"])].map(parse));
        expect(uuid.same).toBe(2);
        const token = reproduction([health(["- [high] GET /api/session/a3f9c2e81b7d4f returned HTTP 500"]), health(["- [high] GET /api/session/ffe1b2c3d4a5e6 returned HTTP 500"])].map(parse));
        expect(token.same).toBe(2);
        // Another endpoint is still another problem.
        expect(isReproduced(reproduction([health(["- [high] GET /api/cart/8b1e4c2a-77f0-4d1e-9a3b-0c6e2d5f1a90 returned HTTP 500"]), health(["- [high] GET /api/orders/8b1e4c2a-77f0-4d1e-9a3b-0c6e2d5f1a90 returned HTTP 500"])].map(parse)))).toBe(false);
    });
});

describe("r9-4: a required field of a novalidate form", () => {
    const rt = loadInputRuntime();
    type Emit = (status: number, type?: string) => void;
    function novalidatePage(onEmpty: (emit: Emit) => void, form: object = { noValidate: true, querySelectorAll: () => [{ formNoValidate: false }] },
        field: object = { tagName: "INPUT", getAttribute: (k: string) => (k === "type" ? "text" : null), required: true, name: "q", validity: { valueMissing: true }, willValidate: true }) {
        const handlers: Array<(x: unknown) => void> = [];
        const emit: Emit = (status, type = "document") =>
            handlers.forEach((h) => h({ status: () => status, url: () => "http://shop.test/search?q=", request: () => ({ timing: () => ({ startTime: Date.now() }), resourceType: () => type, method: () => "GET" }) }));
        // Angular and React Hook Form add novalidate to every form and check the field in script.
        let value = "x";
        const loc: Record<string, unknown> = {
            nth: () => loc,
            first: () => loc,
            waitFor: async () => undefined,
            locator: () => loc,
            count: async () => 1,
            isVisible: async () => true,
            isEnabled: async () => true,
            isEditable: async () => true,
            fill: async (v: string) => void (value = v),
            press: async () => undefined,
            inputValue: async () => "",
            click: async () => (value === "" ? onEmpty(emit) : emit(200)),
            evaluate: async (fn: (el: unknown, a?: unknown) => unknown, a?: unknown) => fn(form, a),
            evaluateAll: async (fn: (els: unknown[], a?: unknown) => unknown, a?: unknown) => fn([field], a),
        };
        let evaluations = 0;
        return {
            url: () => "http://shop.test/search",
            on: (k: string, h: (x: unknown) => void) => void (k === "response" && handlers.push(h)),
            off: () => undefined,
            goto: async () => undefined,
            waitForLoadState: async () => undefined,
            waitForTimeout: async () => undefined,
            locator: () => loc,
            evaluate: async () => (++evaluations === 1 ? [{ index: 0, method: "get", label: "q", text: true, upload: false }] : evaluations === 2 ? false : { markup: false, blank: false }),
        } as never;
    }

    it("is not reported when the app's script stops the form sent empty, or the server refuses it", async () => {
        await expect(rt.inputAssert(novalidatePage(() => undefined), "safe")).resolves.toBeUndefined();
        await expect(rt.inputAssert(novalidatePage((emit) => emit(422)), "safe")).resolves.toBeUndefined();
        // A background read answered while the empty form went nowhere is no acceptance.
        await expect(rt.inputAssert(novalidatePage((emit) => emit(200, "fetch")), "safe")).resolves.toBeUndefined();
    });

    it("is reported when the server accepts the form sent empty", async () => {
        await expect(rt.inputAssert(novalidatePage((emit) => emit(200)), "safe")).rejects.toThrow(/- \[low\] In the form with the “q” field, the “q” field is marked required, but the form can be submitted with it empty \(the form switches off the browser’s own checks\); the site accepted the form sent empty/);
    });

    // 34: an email field that the browser would stop ("not-an-email" is a type mismatch) but the form's switched-off checks let through.
    // The element stand-in answers el.validity for the field and el.noValidate / querySelectorAll for the form.
    const email = (typeMismatch: boolean, form: object) => novalidatePage((emit) => emit(200),
        { ...form, validity: { typeMismatch } }, { tagName: "INPUT", getAttribute: (k: string) => (k === "type" ? "email" : null), required: false, name: "mail" });
    it("34: gives no email advice when the form has novalidate or every submit button has formnovalidate", async () => {
        await expect(rt.inputAssert(email(true, { noValidate: true, querySelectorAll: () => [{ formNoValidate: false }] }), "safe")).resolves.toBeUndefined();
        await expect(rt.inputAssert(email(true, { noValidate: false, querySelectorAll: () => [{ formNoValidate: true }] }), "safe")).resolves.toBeUndefined();
    });

    it("34: still says so when the browser itself accepts the wrong value", async () => {
        await expect(rt.inputAssert(email(false, { noValidate: false, querySelectorAll: () => [{ formNoValidate: false }] }), "safe")).rejects.toThrow(/“mail” is an email field but “not-an-email” is accepted as it is/);
    });
});

describe("r9-5: one page health problem on several pages is one issue", () => {
    const pageCheck = (id: string, path: string, lines: string[], check = "pageBasics"): FindingView =>
        FindingViewSchema.parse({
            id,
            projectId: "p1",
            source: { kind: "execution", id },
            state: "confirmed",
            title: `Page is healthy (${path})`,
            testId: `t-${id}`,
            detectedAt: "2026-12-25T10:00:00.000Z",
            expected: { text: "The page has a title, a language, a viewport setting and exactly one main heading", source: "rule:health-check", stated: "explicit" },
            observed: "x",
            steps: [{ action: "navigate", url: path }, { action: "assert" }, { action: "assert" }],
            attempts: Array.from({ length: 2 }, () => ({ outcome: "failed", failedStep: 3, check, error: [`${HEALTH_FAILURE_PREFIX} ${lines.length} basic detail missing or wrong on this page`, ...lines].join("\n"), requests: [], stack: [] })),
        });
    const noLang = "- [low] The page does not say its language (no lang on <html>)";

    it("groups the same problem on three pages, and keeps a page with other problems apart", () => {
        const groups = dedupe([pageCheck("a", "/", [noLang]), pageCheck("b", "/about", [noLang]), pageCheck("c", "/contact", [noLang]), pageCheck("d", "/faq", [noLang, "- [low] The page has no title"])]);
        expect(groups.map((g) => g.memberIds)).toEqual([["a", "b", "c"], ["d"]]);
    });

    it("keeps the same console error on two pages apart: it may come from two components (review of PR #65)", () => {
        const typeError = "- [high] TypeError: Cannot read properties of undefined (reading 'map') (at /static/js/main.js:2)";
        const groups = dedupe([pageCheck("a", "/cart", [typeError], "noConsoleErrors"), pageCheck("b", "/orders", [typeError], "noConsoleErrors")]);
        expect(groups.map((g) => g.memberIds)).toEqual([["a"], ["b"]]);
    });

    it("its report lists the pages", () => {
        const report = buildFindingReport({ members: [pageCheck("a", "/", [noLang]), pageCheck("b", "/about", [noLang]), pageCheck("c", "/contact", [noLang])], environment: {} });
        expect(report.actual).toContain("Seen on 3 pages: /, /about, /contact");
        expect(buildFindingReport({ members: [pageCheck("a", "/", [noLang])], environment: {} }).actual.join(" ")).not.toContain("Seen on");
    });
});

describe("r9-6: a keyboard trap", () => {
    /** A page whose focus stays on #code whatever key is pressed. */
    const trapPage = {
        keyboard: { press: async () => undefined },
        evaluate: async (fn: () => unknown) => {
            const src = String(fn);
            if (src.includes("getBoundingClientRect") && src.includes("activeElement")) return { at: 0, frame: false, modal: false };
            if (src.includes("parts.unshift")) return [{ target: ["#code"] }];
            return [];
        },
    } as never;

    it("is rated critical, so its finding is high, not medium", async () => {
        const [trap] = await keyboardChecks(trapPage);
        expect(trap).toMatchObject({ id: "keyboard-trap", impact: "critical" });
        const reason = `Accessibility audit failed: 1 rule broken\n- keyboard-trap [${trap!.impact}]: ${trap!.help} (1 node: #code)`;
        expect(assessSeverity({ type: "accessibility" } as never, "NEEDS_REVIEW", reason)?.severity).toBe("high");
    });
});
