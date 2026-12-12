/**
 * Phase 5 F4: severity and confidence, kept apart. Severity is the worst of business, security, data integrity, scope and
 * availability; confidence is the weakest of evidence, reproduction and expectation, and an AI-chosen class caps it at medium. Pairs of
 * fixtures move one and not the other. V6 rules: nothing below high confidence is labelled "Confirmed"; a critical or high security
 * finding without H5 reproduction is "possible …, needs review".
 */
import { describe, expect, it } from "vitest";
import { confidenceScore, label, severityOf } from "../../../src/engine/findings/score.js";
import { FindingViewSchema, type FindingView, type FindingViewInput } from "../../../src/engine/findings/view.js";
import { FINDING_STATES } from "../../../src/engine/findings/lifecycle.js";
import { CandidateFindingSchema } from "../../../src/engine/explore/finding.js";
import { TestSpecSchema } from "../../../src/engine/spec/schema.js";
import { executionFinding, fromCandidate } from "../../../src/platform/findings/adapters.js";

type AttemptIn = NonNullable<FindingViewInput["attempts"]>[number];
const fail = (o: Partial<AttemptIn> = {}): AttemptIn => ({ outcome: "failed", failedStep: 3, check: "text", target: "Name", ...o });

function view(extra: Partial<FindingViewInput> = {}): FindingView {
    return FindingViewSchema.parse({
        id: "f1",
        projectId: "p1",
        source: { kind: "execution", id: "t1" },
        state: "confirmed",
        title: "Profile name is saved",
        testId: "t1",
        detectedAt: "2026-11-21T10:00:00.000Z",
        expected: { text: "The new name is shown after saving", source: "R-1", stated: "explicit" },
        observed: "The old name was shown",
        steps: [],
        attempts: [fail(), fail(), fail()],
        priority: "medium",
        ...extra,
    });
}

describe("severity", () => {
    it("is the business factor alone for a plain functional failure, whatever words its title uses", () => {
        const s = severityOf(view());
        expect(s.severity).toBe("medium");
        expect(s.factors.security.value).toBe("none");
        expect(s.basis).toMatch(/^business: a medium-priority journey/);
        // Owner 2026-12-11: a heading typo on an Account page is as severe as its journey, not one step more.
        const typo = severityOf(view({ priority: "high", title: "Account settings heading", expected: { text: "The heading reads 'Account settings'", source: "R-1", stated: "explicit" } }));
        expect(typo.severity).toBe("high");
        expect(severityOf(view({ title: "Order total includes the discount" })).severity).toBe("medium");
        expect(severityOf(view({ baseSeverity: { severity: "low", basis: "visual change from the approved baseline" } })).basis).toMatch(/visual change/);
    });

    it("takes the worst of the five factors, each with its reason", () => {
        expect(severityOf(view({ attempts: [fail({ requests: [{ method: "POST", path: "/api/profile", status: 500, own: true }] })] })).factors.availability).toEqual({
            value: "high",
            reason: "a server error (5xx) or crash",
        });
        expect(severityOf(view({ priority: "critical", attempts: [fail({ error: "page crashed" })] })).severity).toBe("critical");
        // A failed text check quoting "unavailable" or "crash" is a content bug, not an outage.
        const soldOut = severityOf(view({ attempts: [fail({ error: 'Expected string: "Currently unavailable"\nReceived string: "Add to cart"' }), fail({ error: "Expected: Crash report sent" })] }));
        expect(soldOut.severity).toBe("medium");
        expect(soldOut.factors.availability.value).toBe("none");
        expect(severityOf(view({ layer: "storedData" })).basis).toMatch(/^data integrity: the storedData layer/);
        expect(severityOf(view({ scope: { roles: 0, public: true } })).factors.scope.value).toBe("high");
        expect(severityOf(view({ scope: { roles: 1, public: false } })).factors.scope.value).toBe("medium");
        expect(severityOf(view({ security: { severity: "critical", category: "access-control", confidence: "low" } })).severity).toBe("critical");
        expect(severityOf(view({ origin: "access-check" })).factors.security.value).toBe("high");
        // Another origin's 5xx is not the application being down.
        expect(severityOf(view({ attempts: [fail({ requests: [{ method: "GET", path: "/cdn.js", status: 503, own: false }] })] })).factors.availability.value).toBe("none");
    });
});

describe("severity of a stored finding", () => {
    const record = (finding: unknown, attempts: unknown[] = []) =>
        ({ id: "f1", projectId: "p1", testId: "t1", state: "candidate", firstSeenAt: "2026-12-11T10:00:00.000Z", attempts, fingerprint: (finding as { fingerprint: string }).fingerprint, finding: CandidateFindingSchema.parse(finding) }) as never;
    const checkTest = (origin: string, type: string, priority: string) => {
        const spec = TestSpecSchema.parse({ testId: "CHK-001", title: "A check", kind: "api", type, priority, source: { origin }, expectedResults: ["No problem"], steps: [{ action: "request", method: "GET", path: "/" }, { action: "assertResponse", check: "status", expected: 200 }] });
        return { id: "t1", title: spec.title, spec };
    };
    const ofCheck = (test: ReturnType<typeof checkTest>, error: string, attempted = true) => {
        const run = { testId: "CHK-001", status: "failed" as const, durationMs: 1, error, failedStepIndex: 1, steps: [{ index: 1, title: "2. check", status: "failed" as const, error }], artifacts: [], responses: [] };
        return severityOf(fromCandidate(record(executionFinding(test, run), attempted ? [{ outcome: "failed", failedStep: 2, error, requests: [] }] : []), test));
    };

    it("is the check's own rating: a [low] header problem is low, an [high] one high, minor accessibility problems low", () => {
        const sec = checkTest("security-check", "security", "medium");
        expect(ofCheck(sec, "Security check failed: 1 detail about the server is exposed\n- [low] The X-Powered-By header reveals the technology").severity).toBe("low");
        expect(ofCheck(sec, "Security check failed: 1 detail about the server is exposed\n- [high] The server answers with its stack trace").severity).toBe("high");
        expect(ofCheck(checkTest("a11y-audit", "accessibility", "critical"), "Accessibility audit failed: 1 violation\n- [minor] image-alt: an image has no text").severity).toBe("low");
    });

    it("is not rated from the stored first line alone: an unverified security finding stays high", () => {
        const sec = checkTest("security-check", "security", "medium");
        expect(ofCheck(sec, "Security check failed: 1 detail about the server is exposed\n- [high] The server answers with its stack trace", false).severity).toBe("high");
    });

    it("counts a server error the exploration saw before any replay", () => {
        // A fetch call's line ("answered 500") and the browser session's own ("answered HTTP 500", discovery/browser.ts).
        for (const line of ["PUT /api/profile answered 500: {\"error\":\"boom\"}", "POST /checkout answered HTTP 500"]) {
            const f = {
                objective: null, actions: { stepCount: 2 }, expected: { text: "The profile is saved", source: null }, observed: "Nothing changed",
                evidence: { screenshots: [], requests: [line], console: [] },
                capture: "observed_only", independence: "not_run", confidence: "low", fingerprint: "f".repeat(64), modelVersion: null, replays: [],
            };
            const s = severityOf(fromCandidate(record(f)));
            expect(s.severity).toBe("high");
            expect(s.factors.availability.value).toBe("high");
        }
    });
});

describe("confidence", () => {
    it("is high only for a sourced, captured check reproduced at H5", () => {
        const c = confidenceScore(view());
        expect(c.confidence).toBe("high");
        expect(c.factors.reproduction.reason).toBe("the same failure in 3 of 3 attempts");
        expect(confidenceScore(view({ attempts: [fail(), fail({ outcome: "passed" }), fail({ outcome: "passed" })] })).confidence).toBe("low");
        expect(confidenceScore(view({ attempts: [fail()] })).factors.reproduction.value).toBe("medium");
        expect(confidenceScore(view({ expected: { text: "x", source: null, stated: "inferred" } })).confidence).toBe("low");
        expect(confidenceScore(view({ expected: { text: "x", source: "R-1", stated: "explicit", contradictedBy: "R-2" } })).basis).toBe("R-2 states otherwise");
        expect(confidenceScore(view({ independence: "not_on_clean_state" })).confidence).toBe("medium");
    });

    it("counts disagreeing Phase 4 layers as evidence, and caps an AI-chosen class at medium", () => {
        const described = view({ capture: "observed_only" });
        expect(confidenceScore(described).factors.evidence.value).toBe("low");
        expect(confidenceScore({ ...described, correlated: { disagreed: ["page", "api"] } }).factors.evidence.value).toBe("high");
        expect(confidenceScore({ ...described, correlated: { disagreed: ["api"] } }).factors.evidence.value).toBe("medium");
        expect(confidenceScore({ ...described, correlated: { disagreed: ["page", "api"] } }).factors.signals.value).toBe(2);
        const ai = confidenceScore(view(), { aiClass: true });
        expect(ai.confidence).toBe("medium");
        expect(ai.basis).toMatch(/AI's choice/);
    });

    it("moves independently of severity (fixture pairs)", () => {
        // Same evidence, worse impact: severity up, confidence unchanged.
        const [a, b] = [view(), view({ layer: "database", attempts: [fail({ requests: [{ method: "POST", path: "/api/p", status: 500, own: true }] }), fail(), fail()] })];
        expect(severityOf(b).severity).not.toBe(severityOf(a).severity);
        expect(confidenceScore(b).confidence).toBe(confidenceScore(a).confidence);
        // Same impact, weaker evidence: confidence down, severity unchanged.
        const c = view({ attempts: [fail(), fail({ outcome: "passed" }), fail({ outcome: "passed" })] });
        expect(confidenceScore(c).confidence).not.toBe(confidenceScore(a).confidence);
        expect(severityOf(c)).toEqual(severityOf(a));
    });
});

describe("label (V6)", () => {
    it("never says Confirmed below high confidence, in any state", () => {
        for (const state of FINDING_STATES)
            for (const confidence of ["low", "medium"] as const)
                for (const security of [false, true]) expect(label({ state, severity: "critical", confidence, security, reproduced: true })).not.toMatch(/Confirmed/);
        expect(label({ state: "confirmed", severity: "high", confidence: "high", security: false, reproduced: true })).toBe("Confirmed high bug");
        expect(label({ state: "confirmed", severity: "high", confidence: "medium", security: false, reproduced: true })).toBe("Possible high bug, needs review");
        expect(label({ state: "flaky", severity: "high", confidence: "high", security: false, reproduced: false })).toBe("Flaky");
    });

    it("never says confirmed critical or high for a security finding without H5 reproduction", () => {
        for (const severity of ["critical", "high"] as const)
            expect(label({ state: "confirmed", severity, confidence: "high", security: true, reproduced: false })).toBe(`Possible ${severity} security issue, needs review`);
        expect(label({ state: "confirmed", severity: "critical", confidence: "high", security: true, reproduced: true })).toBe("Confirmed critical security issue");
        expect(label({ state: "reported", severity: "medium", confidence: "high", security: true, reproduced: false })).toBe("Confirmed medium security issue");
    });
});
