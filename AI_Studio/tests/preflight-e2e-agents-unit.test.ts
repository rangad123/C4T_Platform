/**
 * PF6, brief §8 "Universal preflight tests", for every registered agent: all present, a required one missing, an optional one missing,
 * invalid configuration, invalid permissions, a recoverable and a non-recoverable environment issue.
 *
 * Expected values come from the brief (PROGRAMME.md §2, §6, §7) and CONTRACT.md §2-§4, §6, never from a run of the code:
 *   - a required item that is not ready blocks the run; an optional one degrades it and names the coverage lost;
 *   - a conditional item that does not apply is "not needed", whatever its check says;
 *   - a failed dependency makes its dependants "skipped", never a second failure for one cause;
 *   - recovery counts only after a passing RE-check, never on the installer's word;
 *   - who must act: input, credentials, permission and AI provider are the user's; the rest the platform's.
 * The environment is a table of check outcomes keyed by requirement id, so the declarations are real and only the machine is pretended.
 * No browser, no network, no AI.
 */
import { describe, expect, it } from "vitest";
import { ENGINE_CHECKS, runPreflight } from "../src/engine/preflight/run.js";
import { PREFLIGHT_BLOCKED, type CheckAdapter, type CheckOutcome, type PreflightInput, type PreflightResult, type ProvisionAdapter, type Requirement } from "../src/engine/preflight/types.js";
import { AGENT_REQUIREMENTS, BASELINE_REQUIREMENTS } from "../src/platform/preflight/requirements.js";
import { TESTING_AGENTS } from "../src/platform/testing-agents.js";
import { friendlyError } from "../web/src/lib/labels.js";

const USER_KINDS = new Set(["input", "credentials", "permission", "ai-provider"]);
const BROWSER_CHAIN = ["browser.package", "browser.binary", "browser.executable", "browser.os-deps", "browser.launch"];
const RUNNABLE = TESTING_AGENTS.filter((a) => a.available).map((a) => a.id);

const input = (agentId: string | null, options: Record<string, unknown> = {}): PreflightInput => ({
    agentId,
    mode: "generate",
    targets: ["web"],
    platforms: ["web"],
    options,
    url: "http://localhost:5999/",
    apiBaseUrl: "http://localhost:5999/api",
    openApiUrl: "http://localhost:5999/openapi.json",
    headless: true,
});

/** The pretended machine: every check passes unless `outcomes` says otherwise for that requirement id. Counts each check call. */
function world(reqs: Requirement[], outcomes: Record<string, CheckOutcome | CheckOutcome[] | (() => never)> = {}) {
    const calls: Record<string, number> = {};
    const check: CheckAdapter = async (req) => {
        const n = (calls[req.id] = (calls[req.id] ?? 0) + 1);
        const o = outcomes[req.id];
        if (typeof o === "function") return o();
        if (Array.isArray(o)) return o[Math.min(n - 1, o.length - 1)]!;
        return o ?? { status: "pass", detected: "fine" };
    };
    const adapters: Record<string, CheckAdapter> = Object.fromEntries(reqs.map((r) => [r.check, check]));
    return { adapters, calls };
}
const fail = (reason = "It is not there.", extra: Partial<CheckOutcome> = {}): CheckOutcome => ({ status: "fail", reason, remediation: "Do the thing, then retry.", ...extra });
const run = (reqs: Requirement[], inp: PreflightInput, adapters: Record<string, CheckAdapter>, provisioners: Record<string, ProvisionAdapter> = {}) => runPreflight(reqs, inp, adapters, provisioners, new AbortController().signal);
const item = (r: PreflightResult, id: string) => {
    const i = r.items.find((x) => x.id === id);
    expect(i, `${id} in ${r.items.map((x) => x.id).join(", ")}`).toBeTruthy();
    return i!;
};
/** A requirement with a condition (conditional, or optional only for some runs: a variant's engine, AI screen review) counts only when it applies. */
const applies = (req: Requirement, inp: PreflightInput) => (req.level !== "conditional" && !req.condition) || Boolean(req.condition?.applies(inp));
/** Every requirement that (transitively) waits for `id`. */
function dependants(reqs: Requirement[], id: string): Set<string> {
    const out = new Set<string>();
    let grew = true;
    while (grew) {
        grew = false;
        for (const r of reqs) if (!out.has(r.id) && (r.after ?? []).some((a) => a === id || out.has(a))) (out.add(r.id), (grew = true));
    }
    return out;
}
const reqsOf = (id: string) => AGENT_REQUIREMENTS[id as keyof typeof AGENT_REQUIREMENTS] as Requirement[];

describe("every registered agent declares its requirements", () => {
    it.each(RUNNABLE)("%s starts from the baseline, checks the browser in five separate steps where it runs, and has unique ids", (id) => {
        const reqs = reqsOf(id);
        const ids = reqs.map((r) => r.id);
        expect(new Set(ids).size).toBe(ids.length);
        for (const b of BASELINE_REQUIREMENTS) expect(ids, id).toContain(b.id);
        for (const b of BROWSER_CHAIN) {
            const r = reqs.find((x) => x.id === b);
            expect(r, `${id} ${b}`).toBeTruthy();
            expect(r!.site).toBe("executor");
        }
        // Every after-dependency names a requirement of the same list.
        for (const r of reqs) for (const a of r.after ?? []) expect(ids, `${id}: ${r.id} waits for ${a}`).toContain(a);
        // A conditional requirement says when, in words.
        for (const r of reqs.filter((x) => x.level === "conditional")) expect(r.condition?.when, `${id} ${r.id}`).toBeTruthy();
    });

    it("declares what each agent's brief example needs: the API agent its API, accessibility its scanner, security its authorisation", () => {
        const kinds = (id: string) => reqsOf(id).map((r) => r.kind);
        expect(kinds("api")).toEqual(expect.arrayContaining(["api-reachable", "ai-provider", "input"]));
        expect(kinds("accessibility")).toEqual(expect.arrayContaining(["package", "app-reachable"]));
        expect(kinds("security")).toContain("permission");
        expect(kinds("responsive-ui")).toEqual(expect.arrayContaining(["storage", "app-reachable"]));
        for (const id of RUNNABLE) expect(kinds(id), id).toContain("ai-provider");
    });
});

describe.each(RUNNABLE)("preflight for the %s agent", (agentId) => {
    const reqs = reqsOf(agentId);
    const inp = input(agentId);
    const needed = reqs.filter((r) => applies(r, inp));

    it("all present: ready, nothing degraded, nobody has to act", async () => {
        const { adapters } = world(reqs);
        const r = await run(reqs, inp, adapters);
        expect(r.version).toBe(1);
        expect(r.agentId).toBe(agentId);
        expect(r.readiness).toBe("ready");
        expect(r.blockedBy).toBeUndefined();
        expect(r.reducedCoverage).toEqual([]);
        expect(r.items.map((i) => i.id).sort()).toEqual(reqs.map((q) => q.id).sort());
        for (const i of r.items) expect([i.id, i.result]).toEqual([i.id, applies(reqs.find((q) => q.id === i.id)!, inp) ? "ready" : "not-needed"]);
        for (const i of r.items) expect(i.recovery).toEqual({ attempted: false });
    });

    it("a required dependency missing: blocked by its owner, dependants skipped and never checked, everything else still checked", async () => {
        const required = needed.filter((q) => q.level !== "optional");
        expect(required.length).toBeGreaterThan(0);
        for (const q of required) {
            const { adapters, calls } = world(reqs, { [q.id]: fail(`${q.label} is missing.`) });
            const r = await run(reqs, inp, adapters);
            const owner = USER_KINDS.has(q.kind) ? "user" : "platform";
            expect(r.readiness, q.id).toBe("blocked");
            const got = item(r, q.id);
            expect(["missing", "incompatible"], q.id).toContain(got.result);
            expect(got.reason).toBe(`${q.label} is missing.`);
            expect(got.remediation).toBe("Do the thing, then retry.");
            expect(got.owner, q.id).toBe(owner);
            expect(r.blockedBy, q.id).toBe(owner);
            const after = dependants(reqs, q.id);
            for (const d of after) {
                if (!applies(reqs.find((x) => x.id === d)!, inp)) continue;
                expect([d, item(r, d).result]).toEqual([d, "skipped"]);
                expect(calls[d] ?? 0, `${d} must not be checked once ${q.id} failed`).toBe(0);
            }
            // Not one failure hidden behind the first: every other needed item was still judged.
            for (const o of needed.filter((x) => x.id !== q.id && !after.has(x.id))) expect([o.id, item(r, o.id).result]).toEqual([o.id, "ready"]);
        }
    });

    it("an optional dependency missing: the run may go on, degraded, and says what coverage is lost", async () => {
        for (const q of needed.filter((x) => x.level === "optional")) {
            const { adapters } = world(reqs, { [q.id]: fail(`${q.label} is not there.`) });
            const r = await run(reqs, inp, adapters);
            expect(r.readiness, q.id).toBe("degraded");
            expect(r.blockedBy).toBeUndefined();
            expect(item(r, q.id).result).toBe("degraded");
            expect(q.coverage, `${q.id} must say what it unlocks`).toBeTruthy();
            expect(r.reducedCoverage).toContain(q.coverage);
        }
    });

    it("invalid configuration (a wrong address, or a missing input): blocked, and the user must act", async () => {
        // The application address as the person typed it, judged by the real check: not a web address at all.
        const bad = input(agentId, {});
        bad.url = "http//shop example";
        const appReq = reqs.find((q) => q.kind === "app-reachable" && applies(q, bad));
        const inputs = needed.filter((q) => q.kind === "input" && q.level !== "optional");
        expect(Boolean(appReq) || inputs.length > 0, `${agentId} has no configuration to get wrong`).toBe(true);
        if (appReq) {
            const { adapters } = world(reqs);
            const r = await run(reqs, bad, { ...adapters, [appReq.check]: ENGINE_CHECKS[appReq.check]! });
            expect(r.readiness).toBe("blocked");
            expect(r.blockedBy).toBe("user");
            expect(item(r, appReq.id).owner).toBe("user");
            expect(String(item(r, appReq.id).remediation ?? "").trim()).not.toBe("");
        }
        for (const q of inputs) {
            const { adapters } = world(reqs, { [q.id]: fail("There is no API documentation yet.") });
            const r = await run(reqs, inp, adapters);
            expect(r.readiness).toBe("blocked");
            expect(r.blockedBy).toBe("user");
            expect(item(r, q.id).owner).toBe("user");
        }
    });

    it("invalid permissions: blocked, and the user must act, never the platform", async () => {
        const perms = needed.filter((q) => q.kind === "permission" || q.kind === "credentials");
        for (const q of perms.filter((x) => x.level !== "optional")) {
            const { adapters } = world(reqs, { [q.id]: fail("You may not run this agent on this project.") });
            const r = await run(reqs, inp, adapters);
            expect(r.readiness).toBe("blocked");
            expect(r.blockedBy).toBe("user");
        }
        // A user problem and a platform problem together: the platform must act too.
        const platformReq = needed.find((x) => x.level === "required" && !USER_KINDS.has(x.kind) && dependants(reqs, x.id).size === 0);
        const userReq = needed.find((x) => x.level === "required" && USER_KINDS.has(x.kind));
        if (platformReq && userReq) {
            const { adapters } = world(reqs, { [platformReq.id]: fail(), [userReq.id]: fail() });
            expect((await run(reqs, inp, adapters)).blockedBy).toBe("platform");
        }
    });

    it("a recoverable environment issue: provisioned once, re-checked, and ready only because the re-check passed", async () => {
        const fixable = needed.filter((q) => q.provision);
        expect(fixable.length, `${agentId}: the browser can be installed automatically`).toBeGreaterThan(0);
        for (const q of fixable) {
            const { adapters, calls } = world(reqs, { [q.id]: [fail("Chromium is not downloaded."), { status: "pass", detected: "Chromium 158" }] });
            let provisions = 0;
            const provisioners = { [q.provision!]: (async () => (provisions++, { ok: true })) as ProvisionAdapter };
            const r = await run(reqs, inp, adapters, provisioners);
            expect(provisions, q.id).toBe(1);
            expect(calls[q.id], `${q.id} re-checked`).toBe(2);
            expect(item(r, q.id).result).toBe("ready");
            expect(item(r, q.id).recovery).toMatchObject({ attempted: true, ok: true });
            expect(r.readiness).toBe("ready");
        }
    });

    it("a non-recoverable environment issue: the installer's 'ok' does not count when the re-check still fails", async () => {
        for (const q of needed.filter((x) => x.provision && x.level !== "optional")) {
            const { adapters, calls } = world(reqs, { [q.id]: fail("Chromium is not downloaded.") });
            const provisioners = { [q.provision!]: (async () => ({ ok: true })) as ProvisionAdapter };
            const r = await run(reqs, inp, adapters, provisioners);
            expect(calls[q.id]).toBe(2);
            expect(item(r, q.id).recovery).toMatchObject({ attempted: true, ok: false });
            expect(r.readiness).toBe("blocked");
            expect(r.blockedBy).toBe("platform");
        }
        // Without a safe automatic fix (OS libraries need the owner's sudo): nothing is attempted, and the remediation says what to run.
        const osDeps = reqs.find((x) => x.id === "browser.os-deps")!;
        expect(osDeps.provision).toBeUndefined();
        const { adapters } = world(reqs, { "browser.os-deps": fail("libnss3.so is missing.", { remediation: "sudo npx playwright install-deps chromium" }) });
        const r = await run(reqs, inp, adapters, {});
        expect(item(r, "browser.os-deps").recovery).toEqual({ attempted: false });
        expect(item(r, "browser.os-deps").remediation).toMatch(/install-deps/);
        expect(r.readiness).toBe("blocked");
    });
});

describe("conditional requirements follow the run's own options", () => {
    it("a requirements-only test case run needs no browser and no reachable app", async () => {
        const reqs = reqsOf("test-generation");
        const inp = input("test-generation", { requirementsOnly: true });
        const broken = Object.fromEntries(reqs.filter((q) => q.kind === "browser" || q.kind === "os-deps" || q.kind === "app-reachable").map((q) => [q.id, fail("Not here.")]));
        expect(Object.keys(broken)).toEqual(expect.arrayContaining(BROWSER_CHAIN));
        const { adapters } = world(reqs, broken);
        const r = await run(reqs, inp, adapters);
        for (const id of Object.keys(broken)) expect([id, item(r, id).result]).toEqual([id, "not-needed"]);
        expect(r.readiness).toBe("ready");
        // The same machine blocks a URL-based run.
        expect((await run(reqs, input("test-generation"), world(reqs, broken).adapters)).readiness).toBe("blocked");
    });

    it("every conditional that does not apply is 'not needed' even when its check fails, and shows its condition", async () => {
        for (const id of RUNNABLE) {
            const reqs = reqsOf(id);
            const inp = input(id);
            const off = reqs.filter((q) => q.level === "conditional" && !applies(q, inp));
            const { adapters } = world(reqs, Object.fromEntries(off.map((q) => [q.id, fail()])));
            const r = await run(reqs, inp, adapters);
            for (const q of off) {
                expect([id, q.id, item(r, q.id).result]).toEqual([id, q.id, "not-needed"]);
                expect(item(r, q.id).condition).toBe(q.condition!.when);
            }
            expect(r.readiness, id).toBe("ready");
        }
    });
});

describe("a blocked run, as the person sees it", () => {
    const error = `${PREFLIGHT_BLOCKED}Chromium isn't available on the computer that runs this agent (runner Asha's laptop).`;

    it("says the run did not start, not that it failed, and never that the app is broken", () => {
        expect(friendlyError(error).title).toBe("This run did not start");
        // An ordinary failure keeps its own words. (The workspace's "Did not start" status is web code the server tsc cannot import;
        // it is covered by the UI tier.)
        expect(friendlyError("Worker lost").title).not.toBe("This run did not start");
    });
});
