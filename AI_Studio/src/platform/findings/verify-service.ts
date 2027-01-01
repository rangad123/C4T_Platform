/**
 * Finding verification after a run (testing-engine Phase 5 V1, spec §5.1 item 2, Q4–Q6): the run's new candidate findings are each run
 * again `attempts` times (validation/runner.ts, hook H1), each attempt in a fresh browser and, where the test signs in as the project's
 * account and the project allows tests that change data, as a newly registered account; no video. The verdict (findings/reproduce.ts)
 * moves the finding out of Verification pending, with the attempts, the class and the confidence; each attempt keeps an evidence package
 * (masked JSON) and its screenshot and scrubbed trace as artifacts of the finding's test, so the retention hold keeps them while the
 * finding is open.
 *
 * A run of saved tests (mode validate) also writes its failed tests into candidate_findings first: a failure that is not the test's own
 * step is an execution (or, with test meta `layer`, a layer) finding. Budget: at most 30 findings per run, 10 minutes each; the rest wait.
 * Facts and measurements (notReplayed) are not replayed; a screen review's screenshots are judged again by the model.
 * AI: only with a model given (`llm`), one explanation (findings/explain.ts) per duplicate group whose class the rules left open, and
 * one root cause hypothesis call per verified group whose run reached code in the project's connected repository (kept on the finding).
 */
import fs from "node:fs/promises";
import path from "node:path";
import { cleanReplayPlan, signupPathOf } from "../../engine/explore/clean-account.js";
import { dedupe } from "../../engine/findings/dedupe.js";
import { runTagOf } from "../../engine/cleanup/helper.js";
import { makeRunTag } from "../../engine/testdata/generate.js";
import { attemptIndependence, attemptsSetting, carriedOver, resetHookProblem, verdictOf, withinBudget, VERIFY_BUDGET, type AttemptAccount, type BudgetRun, type Verdict, type VerifyBudget } from "../../engine/findings/reproduce.js";
import { confidenceScore, severityOf } from "../../engine/findings/score.js";
import { concurrencyAllowed, riskyGateFor } from "../../engine/api/concurrency.js";
import { hasCurrentAuthorization } from "../../security/authorization-gate.js";
import { explainGroup, forMember, type Explanation } from "../../engine/findings/explain.js";
import type { Browser } from "playwright";
import type { EngineContext } from "../../engine/context.js";
import { A11Y_FAILURE_PREFIX } from "../../engine/a11y/audit.js";
import { launchChromium } from "../../engine/discovery/browser.js";
import { PERFORMANCE_FAILURE_PREFIX } from "../../engine/performance/checks.js";
import { LATENCY_FAILURE_PREFIX } from "../../engine/performance/latency.js";
import { LOAD_FAILURE_PREFIX } from "../../engine/performance/load.js";
import { SECURITY_FAILURE_PREFIX } from "../../engine/security/checks.js";
import { applyVisionJudgement } from "../../engine/vision/judge.js";
import { VISION_UNAVAILABLE_PREFIX } from "../../engine/vision/verdict.js";
import { areaOf } from "../agent-outcomes/security.js";
import { localPathOf } from "../storage/object-store.js";
import type { LlmClient } from "../../engine/llm/provider.js";
import type { CodeSource } from "../../engine/findings/code-source.js";
import { projectCodeSource, rootCauseWith } from "../code-host/source.js";
import { responseBodiesInTrace, secretsInTrace } from "../../engine/evidence/trace-scrub.js";
import type { Attempt } from "../../engine/findings/view.js";
import { getAdapter, hasAdapter, renderWithAdapter, type ExecutionBatch, type ExecutionEnv, type ExecutionOptions } from "../../engine/frameworks/index.js";
import type { RenderContext } from "../../engine/generators/types.js";
import { savedSignInRanOut } from "../../engine/auth/captcha-run.js";
import { hostOf, parseEvidence, stepRequests, type Evidence } from "../../engine/evidence/model.js";
import { roleLane } from "../../engine/validation/lanes.js";
import { attemptNote, parseAttemptNote, type RunEnv, type ScriptRun } from "../../engine/validation/runner.js";
import { testStepFault } from "../../engine/validation/test-fault.js";
import { startingIdsOf } from "../../engine/web/leftovers.js";
import { clip, HIDDEN, redactText } from "../../shared/redact-text.js";
import { namesASecret, runSecretValues } from "../../engine/evidence/secret-policy.js";
import { maskText, maskValue } from "../secrets/redact-text.js";
import { tryExpandBlocks } from "../../engine/blocks/expand.js";
import { localExecutor } from "../../engine/frameworks/index.js";
import { tryResolveSpecRefs } from "../../engine/locators/refs.js";
import { blocksFor } from "../authoring/block-store.js";
import type { Platform } from "../bootstrap.js";
import { CANDIDATE_FINDINGS_LIST_MAX, CandidateFindingStore, type CandidateFindingRecord } from "./candidate-finding-store.js";
import { IdentityStore } from "../environments/identity-store.js";
import { LocatorStore } from "../authoring/locator-store.js";
import { DEFAULT_JOB_OPTIONS, type JobRow } from "../repo.js";
import { SecretBox } from "../secrets/secrets.js";
import { ResetHookStore, sendResetRequest, testFilesFor } from "../environments/test-data-reset-store.js";
import { ReviewStore } from "../reviews/store.js";
import { attemptOf, executionFinding, fromCandidate, type TestOf } from "./adapters.js";
import { citedRequirements, cutByMaxlength, fieldLimits, judgePageCheck, judgeRepeatRefusal, ownCheckFault, writtenExpectation } from "../../engine/findings/expectation.js";
import { AppIntelStore } from "../knowledge/app-intel-store.js";
import { ANALYSIS_BLAMES_TEST } from "../../engine/validation/repair.js";
import { prepareJobSignIn, signsInByItself } from "../environments/hard-signin-service.js";

/** A test the verification can run: its key, steps and framework. */
export interface VerifyTest extends TestOf {
    testKey: string;
    framework: string;
    /** Why its run left it as it is (validation's reason): a failure analysis that blamed the test keeps the finding from confirming. */
    validationReason?: string | null;
    /** It passed before (validated, or a passed run): a page it opens that now answers 404 is the application's regression. */
    validated?: boolean;
}

/** One attempt's evidence package (plan V1), every text masked; artifact ids name the stored screenshot and trace. */
export interface EvidencePackage {
    attempt: number;
    of: number;
    account: string;
    cleanState: boolean;
    outcome: Attempt["outcome"];
    failedStep?: number;
    steps: Array<{ index: number; title: string; status: string; error?: string }>;
    preconditions: string[];
    data: Record<string, string>;
    appVersion: string;
    browser: string;
    environment: { appUrl: string; ranOn: string };
    /** "GET /api/cart -> 200" lines of the failing step (else the attempt's last ones). */
    requests: string[];
    /** Masked response bodies (each at most 8 KB, `cut` when longer) of the failing step's requests, from the attempt's scrubbed trace. */
    responseBodies: Array<{ request: string; body: string; cut?: true }>;
    console: string[];
    screenshot?: string;
    trace?: string;
    video: "off";
    notes: string[];
}

export interface VerifyDeps {
    store: CandidateFindingStore;
    projectId: string;
    findings: readonly CandidateFindingRecord[];
    testOf: (testId: string) => VerifyTest | undefined;
    appUrl: string;
    env: RunEnv;
    render: RenderContext;
    scratchDir: string;
    /** Where the attempts run (the job's executor: this machine, or the starter's runner). */
    execute: (adapterId: string, batch: ExecutionBatch, env: ExecutionEnv, opts: ExecutionOptions) => Promise<ScriptRun[]>;
    ranOn: string;
    /** The project's setting (1-5, default 3). */
    attempts?: number;
    /** The project allows tests that change data (needed to register a new account). */
    dataChanges: boolean;
    signupPath?: string;
    loginPath?: string;
    startingIds?: ReadonlySet<string>;
    /** The project's reset request, sent before each finding's attempts when it passes resetHookProblem. */
    reset?: { hook: { method: string; url: string }; send: (signal: AbortSignal) => Promise<{ ok: boolean; message: string }> };
    appVersion?: () => Promise<string | null>;
    /** Stores one attempt's file (screenshot, trace, package): its artifact id, or undefined when it could not be kept. */
    keep?: (f: CandidateFindingRecord, test: VerifyTest, attempt: number, file: { kind: string; path?: string; json?: unknown; name: string }) => Promise<string | undefined>;
    emit: (message: string, level?: "info" | "warn") => void;
    budget?: VerifyBudget;
    signal?: AbortSignal;
    /** The project's model: explains a verified finding whose class the rules left open, and writes root cause's hypotheses. */
    llm?: LlmClient;
    /** The longest text each form field takes (findings/expectation.ts fieldLimits), from the project's latest application model. */
    fieldLimits?: () => Promise<ReadonlyMap<string, number>>;
    /** The project's requirements' text by ref key (requirement-store.ts refKey): an address check is judged against the ones it cites. */
    requirements?: () => Promise<ReadonlyMap<string, string>>;
    /** The project's code source for root cause (code-host/source.ts); without it, root cause says none is connected. */
    code?: () => Promise<{ code?: CodeSource; why?: string }>;
    /** A test's approved baseline screenshots and upload files, sent with each attempt as a run sends them (repo-sink.ts baselinesOf). */
    baselines?: (test: VerifyTest) => Array<{ name: string; path: string }>;
    /** A browser to shrink a screen review's screenshots before the model judges them again (vision/image.ts); unset: none. */
    browser?: () => Promise<Browser>;
    /** `execute` starts scripts that do not sign in by themselves signed in with the project's saved sign-in (hard-signin-service.ts). */
    savedSignIn?: boolean;
}

export interface VerifyResult {
    verified: Array<{ id: string; to: string; reason: string }>;
    skipped: Array<{ id: string; why: string }>;
    stopped?: string;
}

const isVerifiable = (state: string) => state === "candidate" || state === "verification_pending";

/** Verifies the given findings within the budget. Never throws for one finding: its reason is recorded and the next one goes on. */
export async function verifyFindings(d: VerifyDeps): Promise<VerifyResult> {
    const out: VerifyResult = { verified: [], skipped: [] };
    const attempts = attemptsSetting(d.attempts);
    type Ready = { f: CandidateFindingRecord; test: VerifyTest; adapterId: string };
    const ready: Ready[] = [];
    for (const f of d.findings) {
        if (!isVerifiable(f.state)) continue;
        const test = f.testId ? d.testOf(f.testId) : undefined;
        const why = !test
            ? "its test no longer exists"
            : !hasAdapter(test.framework) || getAdapter(test.framework).runtime !== "playwright"
              ? `${test.spec.kind} tests are not verified yet (web and API tests are)`
              : undefined;
        if (why) out.skipped.push({ id: f.id, why });
        else ready.push({ f, test: test!, adapterId: getAdapter(test!.framework).id });
    }
    const resetWhy = d.reset ? resetHookProblem(d.reset.hook, d.appUrl) : undefined;
    if (resetWhy) d.emit(`Verification does not reset the application: ${resetWhy}`, "warn");
    let run: BudgetRun<Ready, { to: string; reason: string }>;
    // P1-#12: one AI explanation per duplicate group in this verification; the group's other members reuse it.
    const explained = new Map<string, Explanation>();
    try {
        run = await withinBudget(ready, (r, signal) => verifyOne(d, r, attempts, resetWhy ? undefined : d.reset, signal, explained), d.budget ?? VERIFY_BUDGET, d.signal);
    } catch (e) {
        // Stopped part way (the run was stopped, the platform shuts down): the finding cut short says so instead of waiting silently.
        for (const { f } of ready) if ((await d.store.get(d.projectId, f.id).catch(() => undefined))?.state === "verification_pending") await settle(d, f, "unconfirmed", "Verification was stopped before its attempts finished (the run was stopped or the platform shut down).");
        throw e;
    }
    for (const { item, result } of run.done) out.verified.push({ id: item.f.id, ...result });
    for (const { item, why } of run.timedOut) out.verified.push({ id: item.f.id, ...(await settle(d, item.f, "unconfirmed", why)) });
    if (run.stopped) {
        out.stopped = run.stopped;
        d.emit(run.stopped, "warn");
        await noteNotVerified(d.store, d.projectId, run.left.map((r) => r.f), run.stopped);
    }
    await confirmAndGroup(d, out);
    await keepRootCauses(d, out.verified.map((v) => v.id));
    return out;
}

/**
 * The likely cause of each group a finding verified here belongs to (findings/root-cause.ts: the project's code source, then the job's
 * model for hypotheses over what the run reached), once per group and kept on every member, so the findings card, an issue and the report
 * read it and make no AI call. A failure keeps the findings as they are.
 */
export async function keepRootCauses(d: Pick<VerifyDeps, "store" | "projectId" | "testOf" | "code" | "llm" | "emit">, ids: readonly string[]): Promise<void> {
    if (!ids.length) return;
    try {
        const all = await d.store.list(d.projectId);
        const groups = new Map<string, CandidateFindingRecord[]>();
        for (const id of ids) {
            const r = all.find((x) => x.id === id);
            if (r && !groups.has(r.groupId ?? r.id)) groups.set(r.groupId ?? r.id, r.groupId ? all.filter((x) => x.groupId === r.groupId) : [r]);
        }
        const src = (await d.code?.().catch((e: unknown) => ({ why: `The code source could not be read: ${redactText(e instanceof Error ? e.message : String(e), 300)}` }))) ?? {};
        for (const members of groups.values()) {
            const views = members.map((r) => {
                const t = r.testId ? d.testOf(r.testId) : undefined;
                return fromCandidate(r, t ? { id: t.id, title: t.title, spec: t.spec, meta: t.meta, reason: t.validationReason } : undefined);
            });
            const rc = await rootCauseWith(src, views, d.llm).catch(() => undefined);
            if (rc) await d.store.setRootCause(d.projectId, members.map((m) => m.id), rc);
        }
    } catch (e) {
        d.emit(`The likely causes were not worked out: ${redactText(e instanceof Error ? e.message : String(e), 300)}`, "warn");
    }
}

/**
 * After the attempts: the engine confirms each finding it reproduced at high confidence (the lifecycle refuses it below) and sends one
 * below high to a person (Needs manual review), and each finding in no group yet joins its duplicates (findings/dedupe.ts: same source
 * and two strong signals, never on the message alone): the group they are in, else a new one. A person's split is kept. Grouping is a
 * convenience: a failure to group leaves each finding alone.
 */
async function confirmAndGroup(d: VerifyDeps, out: VerifyResult): Promise<void> {
    for (const v of out.verified) {
        if (v.to !== "reproduced") continue;
        const r = await d.store.get(d.projectId, v.id);
        if (r?.state !== "reproduced") continue;
        const level = r.confidenceDetail?.confidence;
        if (level !== "high") {
            const reason = `Reproduced, but at ${level ?? "no"} confidence: the engine confirms only at high, so a person checks it. ${v.reason}`;
            if (await d.store.transition(d.projectId, v.id, { to: "needs_manual_review", by: "engine", reason }).catch(() => undefined)) Object.assign(v, { to: "needs_manual_review", reason });
            continue;
        }
        const t = r.testId ? d.testOf(r.testId) : undefined;
        // A confirmed finding carries its severity (V10: it was null on every one), from the same rules the card shows, scored again on
        // each confirmation (a reopened finding's new attempts can show a 5xx); no person sets it.
        const severity = severityOf(fromCandidate(r, t ? { id: t.id, title: t.title, spec: t.spec, meta: t.meta, reason: t.validationReason } : undefined)).severity;
        await d.store.transition(d.projectId, v.id, { to: "confirmed", by: "engine", reason: `Confirmed at high confidence. ${v.reason}`, set: { severity } });
    }
    await groupDuplicates(d);
}

/**
 * Each finding of the project in no group yet joins its duplicates. Runs after a job whether or not its findings are verified (P1-#2:
 * findings over the budget, not replayed, or with VERIFY_FINDINGS off), and again after verification, whose attempts add signals.
 */
export async function groupDuplicates(d: Pick<VerifyDeps, "store" | "projectId" | "testOf" | "emit">): Promise<void> {
    try {
        const all = await d.store.list(d.projectId);
        if (all.every((r) => r.groupId)) return;
        // A person's split (findings/routes.ts: the finding's new group names the one it left) keeps those findings apart from then on.
        const stored = await d.store.groups(d.projectId);
        const members = new Map(stored.map((g) => [g.id, g.findingIds]));
        const apart: Array<[string, string]> = [];
        for (const g of stored) {
            const from = (g.signature as { splitFrom?: unknown } | null)?.splitFrom;
            if (typeof from === "string") for (const x of g.findingIds) for (const y of members.get(from) ?? []) apart.push([x, y]);
        }
        const views = all.map((r) => {
            const t = r.testId ? d.testOf(r.testId) : undefined;
            return fromCandidate(r, t ? { id: t.id, title: t.title, spec: t.spec, meta: t.meta, reason: t.validationReason } : undefined);
        });
        const groupOf = new Map(all.map((r) => [r.id, r.groupId]));
        for (const g of dedupe(views, apart)) {
            const loose = g.memberIds.filter((m) => !groupOf.get(m));
            if (!loose.length) continue;
            // A new sighting joins the group its first grouped match is in; findings that match only each other form a new group.
            const home = g.memberIds.map((m) => groupOf.get(m)).find((x): x is string => Boolean(x));
            if (home) await d.store.addToGroup(d.projectId, home, loose);
            else if (loose.length > 1) await d.store.group(d.projectId, loose, { why: g.why });
        }
    } catch (e) {
        d.emit(`The findings were not grouped as duplicates: ${redactText(e instanceof Error ? e.message : String(e), 300)}`, "warn");
    }
}

/** V3: a finding left out (the budget, a stop) still says why it waits, in its own history; its state stays as it is until a run verifies it. */
async function noteNotVerified(store: CandidateFindingStore, projectId: string, left: readonly CandidateFindingRecord[], why: string): Promise<void> {
    for (const f of left) await store.note(projectId, f.id, { by: "engine", reason: `Not verified yet. ${why} It waits for a later run's verification.` }).catch(() => undefined);
}

/** Moves a finding that waits in Verification pending to `to` with only a reason (an attempt that could not run). */
async function settle(d: VerifyDeps, f: CandidateFindingRecord, to: "unconfirmed", reason: string): Promise<{ to: string; reason: string }> {
    await d.store.transition(d.projectId, f.id, { to, by: "engine", reason }).catch(() => undefined);
    return { to, reason };
}

/**
 * Runs a finding's test `attempts` times as V1 does (a fresh browser each, a new account where it is safe, no video) and judges them.
 * Changes no finding. Also the regression service's check of a claimed fix (regression-service.ts). Throws when the attempts cannot run.
 */
export async function attemptsOn(d: Omit<VerifyDeps, "findings">, f: CandidateFindingRecord, test: VerifyTest, signal: AbortSignal, attempts = attemptsSetting(d.attempts), reset?: VerifyDeps["reset"]) {
    const { spec } = test;
    const adapterId = getAdapter(test.framework).id;
    // Who the attempts run as: a new account per attempt where it is safe (explore/clean-account.ts), else the reason it is not.
    // A named account with the project's own sign-in is that account, so a new account stands in for it as for the project's (N2 WEB-041).
    const own = d.env.credentials?.username;
    const roleAccount = spec.tags.some((t) => t.startsWith("role:") && !(own && d.env.roles?.some((r) => roleLane(r.name) === roleLane(t.slice(5)) && r.username === own)));
    const plan = cleanReplayPlan({ steps: spec.steps, roleAccount, dataChanges: d.dataChanges, ...(d.signupPath ? { signupPath: d.signupPath } : {}), ...(d.startingIds ? { startingIds: d.startingIds } : {}) });
    const script = renderWithAdapter(spec, adapterId, d.render);
    // A visual check compares against its approved baseline: without it the replay fails on a missing snapshot, not on the page.
    const baselines = d.baselines?.(test) ?? [];
    // A test that makes records types a run tag of its own in each attempt: the stored one is the writer's, and one shared tag would meet
    // "already exists" from the attempt before it.
    const tagged = Boolean(runTagOf(spec));
    const run = (n: number, s: { filename: string; content: string } = script) =>
        d.execute(adapterId, { scratchDir: d.scratchDir, scripts: [{ testId: spec.testId, filename: s.filename, content: s.content, ...(baselines.length ? { baselines } : {}) }] }, { run: d.env }, {
            workers: 1,
            signal,
            attempts: n,
            video: false,
            ...(plan.register ? { freshAccount: { signupPath: plan.signupPath, ...(d.loginPath ? { loginPath: d.loginPath } : {}) } } : {}),
        });
    let runs: ScriptRun[] = [];
    if (reset || tagged) {
        // Q5: the application is reset before each attempt, so a test that changes data starts every attempt from the same data (V10 R3).
        for (let i = 1; i <= attempts; i++) {
            if (reset) {
                const sent = await reset.send(signal);
                if (!sent.ok) throw new Error(`the application could not be reset before attempt ${i} (${sent.message})`);
            }
            const one = await run(1, tagged ? renderWithAdapter(spec, adapterId, { ...d.render, runTag: makeRunTag() }) : script);
            const note = parseAttemptNote(one[0]?.notes?.[0]);
            runs.push(...one.map((x) => ({ ...x, notes: [attemptNote(i, attempts, note?.clean !== undefined ? { clean: note.clean, note: note.note } : undefined), ...(x.notes ?? []).slice(1)] })));
        }
    } else runs = await run(attempts);
    if (signal.aborted) throw signal.reason ?? new Error("stopped");
    await judgeScreensAgain(d, runs, signal);
    const notes = runs.map((x) => parseAttemptNote(x.notes?.[0]));
    const account: AttemptAccount = plan.register
        ? { clean: notes.every((n) => n?.clean === true), note: notes.find((n) => n?.clean === false)?.note ?? "on a newly registered account each time" }
        : plan.clean && d.savedSignIn && !signsInByItself(script.content)
          ? { clean: true, note: "signed in as the project's test account (its saved sign-in)", asTestAccount: true }
          : { clean: plan.clean, note: plan.why, ...(plan.testAccount ? { asTestAccount: true as const } : {}) };
    const secrets = runSecretValues(d.env);
    const tried = await Promise.all(
        runs.map(async (x) => {
            const file = x.artifacts.find((a) => a.kind === "evidence");
            const ev = file ? parseEvidence(await fs.readFile(file.path, "utf8").catch(() => ""), secrets) : undefined;
            const a = attemptOf(x, spec, ev, hostOf(d.env.apiBaseUrl));
            const who = parseAttemptNote(x.notes?.[0])?.note;
            return who ? { ...a, account: who } : a;
        }),
    );
    // Without a reset, an attempt that began from an earlier attempt's changes is not a reproduction (findings/reproduce.ts).
    if (!reset) tried.splice(0, tried.length, ...carriedOver(tried));
    // A value longer than the field's maxlength never reached the application: the browser cut it, so the failing check is the test's own.
    const cut = cutByMaxlength(spec, tried.find((a) => a.outcome === "failed" && !a.stepFault)?.failedStep, await d.fieldLimits?.().catch(() => undefined), f.finding.expected.text ?? "");
    if (cut) tried.splice(0, tried.length, ...tried.map((a) => (a.outcome === "failed" ? { ...a, stepFault: cut } : a)));
    const judged = judgeAttempts(f, test, tried, account, await d.requirements?.().catch(() => undefined), cut);
    return { runs, notes, account, tried: judged.tried, view: judged.view, verdict: judged.verdict };
}

/** A screen review the model could not do again: the finding goes to a person instead of being judged on unjudged screenshots. */
export class ScreenReviewNotRepeated extends Error {}

/**
 * P#1: a screen review's replay only takes the screenshots (vision/capture.ts), so it always passes; the model judges each attempt's
 * screenshots again, as validation does (vision/judge.ts), and the vote counts its verdicts. Throws ScreenReviewNotRepeated when it cannot.
 */
async function judgeScreensAgain(d: Omit<VerifyDeps, "findings">, runs: ScriptRun[], signal: AbortSignal): Promise<void> {
    if (!runs.some((r) => r.vision?.length)) return;
    const no = (why: string) => new ScreenReviewNotRepeated(`the screen review could not be done again: ${why}`);
    if (!d.llm) throw no("no AI model is available to this verification");
    const browser = await d.browser?.().catch(() => undefined);
    // Owner's rule: each attempt is judged by the model again, never by the verdict the response cache kept for the same picture
    // (llm-response-cache.ts): without `cacheAs` the cache neither reads nor writes, and the call is still metered like any other.
    const ask = d.llm.imageObject;
    const llm: LlmClient = Object.create(d.llm);
    if (ask) llm.imageObject = ((args: { cacheAs?: unknown }) => ask.call(d.llm, { ...args, cacheAs: undefined } as never)) as typeof ask;
    // Judging reads only the model (and its image budget, kept per context: here per finding) and the events.
    const ctx = { llm, signal, emit: () => undefined } as unknown as EngineContext;
    try {
        for (const r of runs) {
            await applyVisionJudgement(ctx, browser, r);
            if (r.visionJudged === "unavailable") throw no(clip((r.error ?? "").split("\n")[0]!.replace(VISION_UNAVAILABLE_PREFIX, "").trim(), 300));
        }
    } finally {
        await browser?.close().catch(() => undefined);
    }
}

/**
 * P#1: why a finding is not replayed, or undefined when it is. An axe rule result, and a security header, cookie, CORS, certificate or
 * exposed-file result, is a fixed rule over what the page or server answered: a fact, which the outcomes and reports count at once
 * (agent-outcomes/accessibility.ts; security.ts isStateful: only access and behaviour wait for a replay). A timing result is a
 * measurement, already the median of several loads (a load check sends up to 300 requests a round, and validation never repeats it); one
 * replay cannot reproduce it (two alike are needed), three re-send the load, and the Performance outcome reads the run's metrics, not the
 * finding. Each stays a candidate and is still grouped with its duplicates.
 */
export function notReplayed(f: Pick<CandidateFindingRecord, "finding">, test: Pick<TestOf, "spec" | "meta"> | undefined): string | undefined {
    const seen = f.finding.observed ?? "";
    if (seen.includes(A11Y_FAILURE_PREFIX)) return "an accessibility rule result is a fact";
    const area = test && seen.includes(SECURITY_FAILURE_PREFIX) ? areaOf({ generationMeta: test.meta ?? null, spec: test.spec }) : undefined;
    if (area === "headers" || area === "exposure") return "a security rule result is a fact";
    if ([PERFORMANCE_FAILURE_PREFIX, LATENCY_FAILURE_PREFIX, LOAD_FAILURE_PREFIX].some((p) => seen.includes(p))) return "a timing result is a measurement";
    return undefined;
}

/**
 * The judge once the attempts ran: the expectation check, the vote, and what sends a reproduced failure to a person. Pure and without
 * AI, so stored attempts can be judged again.
 */
export function judgeAttempts(f: CandidateFindingRecord, test: VerifyTest, tried: readonly Attempt[], account: AttemptAccount, requirements?: ReadonlyMap<string, string>, cut?: string): { tried: Attempt[]; view: ReturnType<typeof fromCandidate>; verdict: Verdict } {
    // A check no page could pass, or a page the application does not have, is the test's own step (findings/expectation.ts).
    const own = ownCheckFault(test.spec, tried, { validated: test.validated === true });
    const judged = own ? tried.map((a) => (a.outcome === "failed" ? { ...a, stepFault: a.stepFault ?? own } : a)) : [...tried];
    const view = judgedView(fromCandidate(f, test, judged), f, test, judged, requirements);
    let verdict = verdictOf(view.view, judged, account);
    if (cut) verdict = { ...verdict, reason: `${verdict.reason} ${cut}` };
    // An amount no API answer was compared with, or a check whose own failure analysis says the application is right (WEB-002), is never
    // confirmed by the vote alone: a person checks it.
    const disputed = test.validationReason?.includes(ANALYSIS_BLAMES_TEST) ? `When the test was made, ${clip(test.validationReason, 600)}` : undefined;
    const review = view.review ?? disputed;
    if (review && verdict.to === "reproduced")
        verdict = { to: "needs_manual_review", reason: `${verdict.reason} ${review}`, classification: { ...verdict.classification, class: "open", candidates: ["app_defect", "incorrect_expectation"] } };
    return { tried: judged, view: view.view, verdict };
}

/** The view with the expectation check before the vote (findings/expectation.ts): an unstated or API-contradicted expectation, or why a person checks it. */
function judgedView(view: ReturnType<typeof fromCandidate>, f: CandidateFindingRecord, test: VerifyTest, tried: readonly Attempt[], requirements?: ReadonlyMap<string, string>): { view: ReturnType<typeof fromCandidate>; review?: string } {
    const failedStep = tried.find((a) => a.outcome === "failed" && !a.stepFault)?.failedStep;
    const correlated = Boolean(f.finding.evidence.layers?.length || view.correlated?.disagreed.length);
    // An exploration finding stores the expected result it cites; an execution finding's text also holds the check's own value.
    const cited = view.source.kind === "exploration" ? view.expected.text : writtenExpectation(test.spec, failedStep);
    const required = citedRequirements(cited, requirements);
    const j = judgePageCheck({ spec: test.spec, ...(failedStep !== undefined ? { failedStep } : {}), cited, ...(required ? { required } : {}), apiAmount: test.meta?.apiAmount, correlated }) ?? judgeRepeatRefusal(test.spec, failedStep);
    if (!j) return { view };
    const expected = { ...view.expected, ...(j.unstated ? { stated: "none" as const } : {}), ...(j.contradictedBy ? { contradictedBy: j.contradictedBy.slice(0, 300) } : {}) };
    return { view: { ...view, expected }, ...(j.review ? { review: j.review } : {}) };
}

/** The class and confidence verification stores: the rules' class, or the AI's pick among the classes they left open. Pure but for the AI call. */
export async function classOf(llm: LlmClient | undefined, view: ReturnType<typeof fromCandidate>, tried: Attempt[], account: AttemptAccount, c: Verdict["classification"], group?: { key: string; explained: Map<string, Explanation> }) {
    const seen = { ...view, attempts: tried, independence: account.clean ? ("independent" as const) : ("not_on_clean_state" as const) };
    // The AI's pick is guarded against the same replays the rules saw (explain.ts unsupportedPick); the confidence keeps the attempts' account.
    const shown = { ...seen, independence: attemptIndependence(account, view.independence) };
    // Spec §5.1 item 3: the AI explains a class the rules left open and may pick only among its candidates; it never moves the state.
    // One call per duplicate group: a member after the first reuses the group's explanation, its pick checked against its own facts.
    const prior = c.class === "open" && group ? group.explained.get(group.key) : undefined;
    const ex = prior ? forMember(prior, shown, c) : c.class === "open" && llm ? await explainGroup(llm, [shown], c).catch(() => undefined) : undefined;
    if (group && !prior && ex?.explanation) group.explained.set(group.key, ex);
    const confidence = ex?.aiClass ? ex.confidence : confidenceScore(seen);
    // An open class is stored as open: null is left for a finding verification never classed (V4 counts open as not an app defect).
    const findingClass = ex?.aiClass ? ex.class : c.class;
    return { ex, confidence, findingClass, shared: Boolean(prior) };
}

async function verifyOne(d: VerifyDeps, r: { f: CandidateFindingRecord; test: VerifyTest; adapterId: string }, attempts: number, reset: VerifyDeps["reset"], signal: AbortSignal, explained: Map<string, Explanation>): Promise<{ to: string; reason: string }> {
    const { f, test } = r;
    if (f.state === "candidate") await d.store.transition(d.projectId, f.id, { to: "verification_pending", by: "engine" });
    try {
        const { runs, notes, account, tried: raw, view, verdict } = await attemptsOn(d, f, test, signal, attempts, reset);
        const tried = maskValue(raw, runSecretValues(d.env));
        const appVersion = (await d.appVersion?.().catch(() => null)) ?? null;
        for (const [i, x] of runs.entries()) await keepEvidence(d, f, test, x, tried[i]!, i + 1, runs.length, account, notes[i]?.note, appVersion);
        const c = verdict.classification;
        const { ex, confidence, findingClass, shared } = await classOf(d.llm, view, tried, account, c, f.groupId ? { key: f.groupId, explained } : undefined);
        await d.store.transition(d.projectId, f.id, { to: verdict.to, by: "engine", reason: verdict.reason, set: { attempts: tried, findingClass, confidence, appVersion } });
        if (ex?.explanation) {
            const picked = ex.aiClass ? ` It reads this as ${ex.class.replace(/_/g, " ")} (the rules left ${c.candidates.join(", ")} open).` : "";
            await d.store.note(d.projectId, f.id, { by: "engine", reason: `AI explanation${shared ? " of its duplicate group" : ""}: ${ex.explanation}${picked} Next: ${ex.next ?? ""}` }).catch(() => undefined);
        }
        d.emit(`${test.testKey}: ${verdict.to === "reproduced" ? "reproduced" : verdict.to.replace(/_/g, " ")}. ${verdict.reason}`, verdict.to === "reproduced" ? "warn" : "info");
        return { to: verdict.to, reason: verdict.reason };
    } catch (e) {
        if (signal.aborted) throw e;
        // An older runner, a runner that is off, a script that cannot be made: the finding says why it is not verified.
        const why = clip(maskText(e instanceof Error ? e.message.split("\n")[0]! : String(e), runSecretValues(d.env)), 600);
        if (e instanceof ScreenReviewNotRepeated) {
            const reason = `It could not be verified: ${why}. A person looks at its screenshots.`;
            await d.store.transition(d.projectId, f.id, { to: "needs_manual_review", by: "engine", reason }).catch(() => undefined);
            return { to: "needs_manual_review", reason };
        }
        return await settle(d, f, "unconfirmed", `It could not be verified: ${why}`);
    }
}

async function keepEvidence(d: VerifyDeps, f: CandidateFindingRecord, test: VerifyTest, run: ScriptRun, attempt: Attempt, i: number, n: number, account: AttemptAccount, note: string | undefined, appVersion: string | null): Promise<void> {
    if (!d.keep) return;
    const secrets = runSecretValues(d.env);
    const line = (s: string, max = 300) => clip(maskText(s, secrets), max);
    const shot = run.artifacts.find((a) => a.kind === "screenshot");
    const trace = run.artifacts.find((a) => a.kind === "trace");
    const evidenceFile = run.artifacts.find((a) => a.kind === "evidence");
    let ev: Evidence | undefined;
    if (evidenceFile) ev = parseEvidence(await fs.readFile(evidenceFile.path, "utf8").catch(() => ""), secrets);
    const step = attempt.failedStep;
    const own = ev?.requests.filter((q) => step !== undefined && q.step === step) ?? [];
    const requests = (own.length ? own : (ev?.requests ?? []).slice(-20)).slice(0, 20).map((q) => line(`${q.method} ${q.path} -> ${q.status ?? q.failed ?? "no answer"}`));
    const responseBodies = trace ? await bodiesOf(trace.path, attempt.requests, secrets) : [];
    const pkg: EvidencePackage = {
        attempt: i,
        of: n,
        account: line(note ?? account.note),
        cleanState: account.clean && !account.asTestAccount,
        outcome: attempt.outcome,
        ...(attempt.failedStep ? { failedStep: attempt.failedStep } : {}),
        steps: run.steps.map((s) => ({ index: s.index, title: line(s.title), status: s.status, ...(s.error ? { error: line(s.error, 800) } : {}) })),
        preconditions: test.spec.preconditions.map((p) => line(p)),
        data: Object.fromEntries(Object.entries(test.spec.testData).map(([k, v]) => [line(k, 100), namesASecret(k) ? HIDDEN : line(v)])),
        appVersion: appVersion ?? "unknown",
        browser: "Chromium (headless)",
        environment: { appUrl: line(d.appUrl), ranOn: d.ranOn },
        requests: requests.length ? requests : run.responses.slice(-20).map((x) => line(`${x.method} ${x.path} -> ${x.status}`)),
        responseBodies,
        console: (ev?.console ?? []).slice(-20).map((c) => line(`${c.type}: ${c.text}`, 600)),
        video: "off",
        notes: (run.notes ?? []).slice(0, 10).map((x) => line(x, 500)),
    };
    if (shot) pkg.screenshot = await d.keep(f, test, i, { kind: "screenshot", path: shot.path, name: `screenshot${path.extname(shot.path)}` });
    if (trace) pkg.trace = await d.keep(f, test, i, { kind: "trace", path: trace.path, name: `trace${path.extname(trace.path)}` });
    await d.keep(f, test, i, { kind: "evidence", json: pkg, name: "package.json" });
}

/** Response bodies kept per attempt, and the most of one body. */
const BODIES_MAX = 5;
const BODY_MAX_BYTES = 8 * 1024;

/**
 * The response bodies of the failing step's requests (the attempt's own requests, adapters.ts attemptOf), read from its trace,
 * which is scrubbed of the run's secrets before it reaches here (trace-scrub.ts). Each body is masked again with the run's secrets, the
 * values the trace itself marks secret (cookies, secret-named JSON keys and headers: secretsInTrace) and the shared redaction (e-mails,
 * phones, cards, credentials after a key word), then cut to 8 KB; masked first, so a cut never halves a secret.
 */
async function bodiesOf(tracePath: string, wanted: Attempt["requests"], secrets: readonly string[]): Promise<EvidencePackage["responseBodies"]> {
    const own = wanted.filter((r) => r.own);
    if (!own.length) return [];
    const data = await fs.readFile(tracePath).catch(() => undefined);
    if (!data) return [];
    const masks = [...secrets, ...(await secretsInTrace(data).catch(() => []))];
    const pathOf = (p: string) => p.replace(/^[a-z][a-z0-9+.-]*:\/\/[^/]+/i, "").split(/[?#]/)[0] || "/";
    const out: EvidencePackage["responseBodies"] = [];
    for (const r of (await responseBodiesInTrace(data, 64 * BODY_MAX_BYTES).catch(() => [])).reverse()) {
        const q = own.find((w) => w.method.toUpperCase() === r.method.toUpperCase() && pathOf(w.path) === pathOf(r.url));
        const request = q && clip(maskText(`${q.method} ${pathOf(q.path)} -> ${r.status}`, masks), 300);
        if (!request || out.some((x) => x.request === request)) continue;
        const masked = maskText(r.body, masks);
        const whole = Buffer.from(masked);
        // A cut at a byte inside a character drops that character.
        const body = whole.length > BODY_MAX_BYTES ? whole.subarray(0, BODY_MAX_BYTES).toString("utf8").replace(/\uFFFD$/, "") : masked;
        out.unshift({ request, body, ...(whole.length > BODY_MAX_BYTES ? { cut: true as const } : {}) });
        if (out.length >= BODIES_MAX) break;
    }
    return out;
}

/**
 * A run of saved tests: each failed test whose failure is not its own step becomes an execution (or layer) finding, one row per project
 * and test (its fingerprint, adapters.ts executionFinding), counted seen again when it fails again. Returns the findings it wrote.
 */
export async function harvestExecutionFindings(
    store: CandidateFindingStore,
    x: { projectId: string; jobId: string | null; failed: ReadonlyArray<{ test: VerifyTest; run: ScriptRun; requests?: Attempt["requests"]; signedOut?: boolean }> },
): Promise<CandidateFindingRecord[]> {
    const out: CandidateFindingRecord[] = [];
    for (const { test, run, requests, signedOut } of x.failed) {
        // The saved sign-in ran out during the run (auth/captcha-run.ts): nothing about the application.
        if (run.status === "passed" || run.status === "skipped" || signedOut) continue;
        const step = run.failedStepIndex >= 0 ? test.spec.steps[run.failedStepIndex] : undefined;
        if (testStepFault(run, step, requests)) continue;
        const finding = executionFinding(test, run);
        out.push((await store.upsert({ projectId: x.projectId, jobId: x.jobId, testId: test.id, finding })).finding);
    }
    return out;
}

/** The engine-side inputs of a project the verification needs from its discovery model (sign-up page, starting records). */
export function modelFacts(model: unknown): { signupPath?: string; loginPath?: string; startingIds: Set<string> } {
    const m = model as { authentication?: { signupPath?: string; loginPath?: string }; pages?: Array<{ path: string; type?: string }> } | null | undefined;
    const signupPath = m ? signupPathOf(m as never) : undefined;
    return { ...(signupPath ? { signupPath } : {}), ...(m?.authentication?.loginPath ? { loginPath: m.authentication.loginPath } : {}), startingIds: startingIdsOf(model) };
}


/**
 * After a job (schedule-services.ts onJobFinished, when VERIFY_FINDINGS is on): an exploration's new candidate findings, and a run's
 * failed tests (written as findings first), are verified by a verification job (mode "verify", job-runner.ts), on the project's runner or
 * on the platform as its tests run. A job of its own, because repo.ts claimNextJob keeps it apart from the project's other jobs: attempts
 * beside the next run would reset that run's data, and read what it changed. That job calls this again with its executor (`execute`) and
 * `harvested`, the failed tests being findings already. Undefined when there is nothing to do.
 */
export async function verifyAfterJob(p: Platform, job: JobRow, o: VerifyAfterOptions = {}): Promise<(VerifyResult & { queuedJobId?: string }) | undefined> {
    // One verification of a project at a time: two runs that finish close together would each pick up the same waiting finding, and the
    // second's refused move settled it Unconfirmed while the first's attempts were still going. The next one reads the states afresh.
    // shortcut: in this process only; a second worker process could still overlap, upgrade with a claim on the finding row.
    const mine = (verifying.get(job.projectId) ?? Promise.resolve()).then(() => verifyAfterJobNow(p, job, o));
    // The turn's end, never its result or error: one settled promise per project is all that stays.
    verifying.set(job.projectId, mine.then(() => undefined, () => undefined));
    return mine;
}

const verifying = new Map<string, Promise<void>>();

/** With VERIFY_FINDINGS off nothing is verified, but the project's findings are still grouped as duplicates (P1-#2). */
export const groupAfterJob = (p: Platform, job: JobRow): Promise<void> =>
    groupDuplicates({ store: new CandidateFindingStore(p.sql), projectId: job.projectId, testOf: testsOf(p, job.projectId), emit: jobEmitter(p, job.id) });

type VerifyAfterOptions = {
    budget?: VerifyBudget;
    signal?: AbortSignal;
    attempts?: number;
    execute?: VerifyDeps["execute"];
    ranOn?: string;
    harvested?: boolean;
    /** The tests a creation job left as findings, when their statuses have changed since (the benchmark reruns and replays first). */
    findingTests?: ReadonlySet<string>;
    /** A reset of the application in place of the project's saved one (the benchmark's own app reset). */
    reset?: VerifyDeps["reset"];
    /** The job's model (a verification job's, the benchmark's), for the explanation of open classes; without it, no AI call. */
    llm?: LlmClient;
    /** `execute` starts the scripts signed in with the project's saved sign-in (VerifyDeps.savedSignIn). */
    savedSignIn?: boolean;
    /** Verify in this process, now, instead of queuing a verification job: the benchmark, which waits for the result. */
    inProcess?: boolean;
};

async function verifyAfterJobNow(p: Platform, job: JobRow, o: VerifyAfterOptions): Promise<(VerifyResult & { queuedJobId?: string }) | undefined> {
    const mode = job.options.mode ?? "generate";
    if ((mode !== "validate" && mode !== "generate") || job.options.planOnly || job.error === "Cancelled") return undefined;
    const app = p.repo.getApplication(job.applicationId);
    if (!app || app.projectId !== job.projectId) return undefined;
    const emit = jobEmitter(p, job.id);
    const store = new CandidateFindingStore(p.sql);
    const testOf = testsOf(p, job.projectId);
    // A run's failed tests are findings; a creation job's are only the ones it left as findings (Needs review: Phase 4 layer checks among
    // them), not the tests it could not make pass for their own reasons.
    const isFinding = (id: string) => (o.findingTests ? o.findingTests.has(id) : p.repo.getTest(id)?.validationStatus === "NEEDS_REVIEW");
    const failed = o.harvested ? [] : (await failedRunsOf(p, job, testOf)).filter((x) => mode === "validate" || isFinding(x.test.id));
    if (failed.length) await harvestExecutionFindings(store, { projectId: job.projectId, jobId: job.id, failed });
    // An Unconfirmed finding this run found again is verified again (its attempts passed, or could not run, last time). The verification
    // job's own call (harvested) skips this: the run's call already did it.
    if (!o.harvested)
        for (const f of await store.list(job.projectId, { jobId: job.id }))
            if (f.state === "unconfirmed" && f.lastJobId === job.id)
                await store.transition(job.projectId, f.id, { to: "verification_pending", by: "engine", reason: `Run ${job.id.slice(0, 8)} found it again, so it is verified again.` }).catch(() => undefined);
    // Grouped before the attempts too, so a group gets one AI explanation, and findings left unverified are grouped all the same.
    await groupDuplicates({ store, projectId: job.projectId, testOf, emit });
    // This run's new findings first, then older ones still waiting, oldest first. withinBudget caps the whole list; findings it cannot
    // verify (another kind of test) cost no budget, so the older ones are read past them. Facts and measurements are not replayed.
    const replayed = (f: CandidateFindingRecord) => isVerifiable(f.state) && f.testId && !notReplayed(f, testOf(f.testId));
    const own = (await store.list(job.projectId, { jobId: job.id })).filter(replayed);
    const older = (await store.waiting(job.projectId, CANDIDATE_FINDINGS_LIST_MAX)).filter((f) => replayed(f) && !own.some((x) => x.id === f.id));
    const findings = [...own, ...older];
    if (findings.length === 0) return undefined;
    if (!o.execute && !o.inProcess) {
        const cap = Math.max(0, Math.floor((o.budget ?? VERIFY_BUDGET).findingsPerRun));
        const batch = findings.slice(0, cap);
        const n = `${batch.length} finding${batch.length === 1 ? "" : "s"}`;
        if (findings.length > cap) await noteNotVerified(store, job.projectId, findings.slice(cap), `The verification budget of ${cap} finding${cap === 1 ? "" : "s"} per run was used.`);
        try {
            // The run's starter's runner does the attempts, as it ran the run (agent-services.ts assertJobAllowed picks it), or the platform.
            const testIds = [...new Set(batch.map((f) => f.testId!))];
            const queued = await p.repo.createJob(job.projectId, job.applicationId, { ...DEFAULT_JOB_OPTIONS, mode: "verify", verifyJobId: job.id, testIds, ...(job.options.startedBy ? { startedBy: job.options.startedBy } : {}) });
            emit(`${n} will be verified in verification run ${queued.id.slice(0, 8)}.`);
            return { verified: [], skipped: [], queuedJobId: queued.id };
        } catch (e) {
            const why = redactText(e instanceof Error ? e.message : String(e), 400);
            emit(`${n} wait${batch.length === 1 ? "s" : ""} for verification: the verification run could not start. ${why}`, "warn");
            return { verified: [], skipped: batch.map((f) => ({ id: f.id, why })) };
        }
    }
    // In this process (the benchmark) the attempts get the run's saved sign-in and test mailbox, as its tests did (a verification job's executor has them).
    let execute = o.execute;
    let savedSignIn = o.savedSignIn === true;
    if (!execute) {
        const ctx = { emit: (e: { message: string; level?: string }) => emit(e.message, e.level === "info" || !e.level ? "info" : "warn"), executor: localExecutor } as unknown as EngineContext;
        const signIn = await prepareJobSignIn(ctx, p.repo.db, p.config, job.projectId, app.url);
        if (signIn.stop) {
            emit(`The findings were not verified: ${signIn.stop}`, "warn");
            await noteNotVerified(store, job.projectId, findings, signIn.stop);
            return { verified: [], skipped: findings.map((f) => ({ id: f.id, why: signIn.stop! })) };
        }
        const wrapped = ctx.executor!;
        execute = (a, b, e, x) => wrapped.execute(a, b, e, x);
        savedSignIn = Boolean(signIn.savedSession);
    }
    return verifyFindings({
        ...verifyDepsOf(p, job, { emit, execute, ...(o.ranOn ? { ranOn: o.ranOn } : {}) }),
        savedSignIn,
        ...(o.reset ? { reset: o.reset } : {}),
        findings,
        ...(o.attempts !== undefined ? { attempts: o.attempts } : {}),
        ...(o.budget ? { budget: o.budget } : {}),
        ...(o.signal ? { signal: o.signal } : {}),
        ...(o.llm ? { llm: o.llm } : {}),
    });
}

/** Why a verification job's findings are Unconfirmed when the job was given up (repo.ts reclaimStaleJobs, after three lost workers). */
export const VERIFY_LOST =
    "It could not be verified: the platform lost track of its verification run three times (the process looking after it stopped each time). A later run that finds it again verifies it again.";

/** A verification job given up: the findings it had moved to Verification pending are Unconfirmed with why, never left waiting. */
export async function settleGivenUpVerification(p: Platform, jobId: string): Promise<number> {
    const job = p.repo.getJob(jobId);
    if (!job || job.options.mode !== "verify") return 0;
    const tests = new Set(job.options.testIds ?? []);
    const store = new CandidateFindingStore(p.sql);
    let n = 0;
    for (const f of await store.inStates(job.projectId, ["verification_pending"])) {
        if (!f.testId || !tests.has(f.testId)) continue;
        if (await store.transition(job.projectId, f.id, { to: "unconfirmed", by: "engine", reason: VERIFY_LOST }).catch(() => undefined)) n++;
    }
    return n;
}

/** The job's events say what verification did; an event is a convenience. */
const jobEmitter = (p: Platform, jobId: string) => (message: string, level: "info" | "warn" = "info") => {
    try {
        p.repo.addEvent(jobId, { stage: "validation", kind: "finding_verification", level, message: redactText(message, 2000) });
    } catch {
        /* an event is a convenience */
    }
};

/** A project's tests as verification runs them: shared steps and elements put in place as a run does; one that cannot be is undefined. */
export function testsOf(p: Pick<Platform, "repo">, projectId: string): (id: string) => VerifyTest | undefined {
    const blocks = blocksFor(p.repo.db, projectId);
    const objects = new LocatorStore(p.repo.db).index(projectId);
    const versions = new ReviewStore(p.repo.db);
    return (id) => {
        const t = p.repo.getTest(id);
        if (!t || t.projectId !== projectId || t.unreadable) return undefined;
        // The version runs run (review-store.ts pinRunVersions): a newer draft, such as a repair waiting for review, is not what the
        // finding's runs and replays ran, so it is not verified either. A test with no approved version yet keeps its only steps.
        const approved = versions.approved(id);
        const spec = approved && versions.latest(id)?.id !== approved.id ? (approved.spec as typeof t.spec) : t.spec;
        // As job-runner.ts resolveRefs.
        const expanded = tryExpandBlocks(spec, blocks);
        const r = expanded.ok ? tryResolveSpecRefs(expanded.spec, objects) : undefined;
        if (!r?.ok) return undefined;
        const validated = t.validationStatus === "VALIDATED" || Boolean(p.repo.db.get("SELECT 1 AS x FROM test_executions WHERE test_case_id = ? AND status = 'passed' LIMIT 1", id));
        return { id: t.id, title: t.title, spec: r.spec, meta: t.generationMeta, testKey: t.testKey, framework: t.framework, validationReason: t.validationReason, validated };
    };
}

/**
 * What verification needs to run a project's tests again for `job` (the run whose findings, or the verification job itself): the
 * application's address and accounts, its reset request, its sign-up page, and where the evidence is kept. Throws when the job's
 * application is not the project's.
 */
export function verifyDepsOf(p: Platform, job: JobRow, o: { execute?: VerifyDeps["execute"]; ranOn?: string; emit?: VerifyDeps["emit"] } = {}): Omit<VerifyDeps, "findings"> {
    const app = p.repo.getApplication(job.applicationId);
    if (!app || app.projectId !== job.projectId) throw new Error("The run's application is not this project's.");
    const origin = new URL(app.url).origin;
    const c = app.credentials;
    const roles = new IdentityStore(p.repo.db, new SecretBox(p.config.dataDir, p.config.SECRET_KEY)).get(job.projectId);
    const apiBaseUrl = (app.config.apiBaseUrl as string | undefined) ?? origin;
    const dataChanges = job.options.allowMutatingApiTests === true || app.config.allowMutatingApiTests === true;
    // The risky-checks gate a run of these tests had (job-runner.ts riskyChecksGateOf): without it an access write skips itself, and its
    // attempts verify nothing (V10 R7, R9).
    const gate = riskyGateFor(p.config.BENCH_RISKY_CHECKS ? "bench" : hasCurrentAuthorization(p.db, job.projectId, app.url) ? "authorization" : undefined, app.url, apiBaseUrl);
    const riskyChecks = gate && concurrencyAllowed({ dataChanges, appUrl: apiBaseUrl, gate }).allowed ? gate : undefined;
    const env: RunEnv = {
        baseUrl: origin,
        apiBaseUrl,
        ...(c?.username && c.password ? { credentials: { username: c.username, password: c.password, ...(c.totpSecret ? { totpSecret: c.totpSecret } : {}) } } : {}),
        ...(roles.length ? { roles } : {}),
        ...(c?.apiToken ? { apiToken: c.apiToken } : {}),
        ...(c?.apiAuthHeader ? { apiAuthHeader: c.apiAuthHeader } : {}),
        headless: true,
        ...(riskyChecks ? { riskyChecks } : {}),
    };
    const hook = new ResetHookStore(p.repo.db, new SecretBox(p.config.dataDir, p.config.SECRET_KEY)).secret(job.projectId, "");
    const facts = modelFacts(app.model ?? p.repo.getLatestAppModel(job.projectId));
    return {
        store: new CandidateFindingStore(p.sql),
        projectId: job.projectId,
        testOf: testsOf(p, job.projectId),
        appUrl: app.url,
        env,
        render: { baseUrl: origin, apiBaseUrl: env.apiBaseUrl },
        scratchDir: p.config.scratchDir,
        execute: o.execute ?? ((a, b, e, x) => localExecutor.execute(a, b, e, x)),
        ranOn: o.ranOn ?? "the platform",
        dataChanges,
        ...(facts.signupPath ? { signupPath: facts.signupPath } : {}),
        ...(facts.loginPath ? { loginPath: facts.loginPath } : {}),
        startingIds: facts.startingIds,
        ...(hook?.enabled ? { reset: { hook, send: async (signal: AbortSignal) => sendResetRequest(hook, app.url, signal) } } : {}),
        keep: async (f, test, attempt, file) => {
            // One folder per verification (the finding and the run it verifies for: report-facts.ts verificationFiles reads the newest).
            const rel = path.posix.join(job.projectId, "_artifacts", test.testKey, `verify-${f.id.slice(0, 8)}-${job.id.slice(0, 8)}`, `attempt-${attempt}`, file.name);
            try {
                const saved = file.json !== undefined
                    ? await p.store.put(rel, Buffer.from(JSON.stringify(file.json)), { contentType: "application/json" })
                    : await p.store.putFile(rel, file.path!);
                // Kept with the finding's test: the retention hold keeps a test's run-less files while a finding on it is open. A verification
                // done again (a retried verification job) overwrites the file, so its one row replaces the old one.
                return p.repo.replaceArtifact({ projectId: job.projectId, jobId: job.id, testId: test.id, kind: file.kind, path: rel, size: saved.size });
            } catch {
                return undefined;
            }
        },
        emit: o.emit ?? jobEmitter(p, job.id),
        // As repo-sink.ts baselinesOf: the stored baselines on this machine's disk, then the upload steps' files.
        baselines: (test) => [
            ...p.repo.listArtifacts({ testId: test.id }).filter((a) => a.kind === "baseline").flatMap((a) => {
                const file = localPathOf(p.store, a.path as string);
                return file ? [{ name: path.posix.basename(a.path as string), path: file }] : [];
            }),
            ...testFilesFor(p.repo, p.store, job.projectId, test.id),
        ],
        // EXECUTION_MODE=runners: the platform opens no browser (runner-only.ts); a large screenshot then cannot be judged again.
        ...(p.config.EXECUTION_MODE === "runners" ? {} : { browser: () => launchChromium(true) }),
        code: () => projectCodeSource(p, job.projectId),
        // Which build showed it: a fix check's deployment head, else the version the application's latest analysis recorded.
        appVersion: async () => job.options.fixCheck?.headSha || (await new AppIntelStore(p.sql).latest(job.projectId))?.appVersion.label || null,
        requirements: async () =>
            new Map(
                (await p.sql.all<{ ref_key: string; title: string; description: string | null; acceptance_criteria: string | null }>("SELECT ref_key, title, description, acceptance_criteria FROM requirements WHERE project_id = ? AND status <> 'retired'", job.projectId)).map((r) => [
                    r.ref_key,
                    [r.title, r.description, r.acceptance_criteria].filter(Boolean).join(" "),
                ]),
            ),
        fieldLimits: async () => fieldLimits((await new AppIntelStore(p.sql).latest(job.projectId))?.model ?? app.model ?? p.repo.getLatestAppModel(job.projectId)),
    };
}

/** The last run of each test in this job that failed, rebuilt from its stored execution (the steps' results and request summaries, not the files). */
async function failedRunsOf(p: Platform, job: JobRow, testOf: (id: string) => VerifyTest | undefined): Promise<Array<{ test: VerifyTest; run: ScriptRun; requests: Attempt["requests"]; signedOut: boolean }>> {
    const rows = p.repo.db.all<{ id: string; test_case_id: string; status: string; error: string | null; attempt: number }>(
        "SELECT e.id, e.test_case_id, e.status, e.error, e.attempt FROM test_executions e JOIN test_cases t ON t.id = e.test_case_id WHERE e.job_id = ? AND t.project_id = ? ORDER BY e.attempt, e.started_at",
        job.id,
        job.projectId,
    );
    const last = new Map<string, (typeof rows)[number]>();
    for (const r of rows) last.set(r.test_case_id, r);
    const out: Array<{ test: VerifyTest; run: ScriptRun; requests: Attempt["requests"]; signedOut: boolean }> = [];
    const app = p.repo.getApplication(job.applicationId);
    const apiHost = hostOf((app?.config.apiBaseUrl as string | undefined) ?? app?.url);
    for (const r of last.values()) {
        if (r.status !== "failed" && r.status !== "timedOut") continue;
        const test = testOf(r.test_case_id);
        if (!test) continue;
        const steps = p.repo.db.all<{ idx: number; title: string; status: string; error: string | null }>("SELECT idx, title, status, error FROM test_execution_steps WHERE execution_id = ? ORDER BY idx", r.id);
        const failed = steps.find((s) => s.status === "failed");
        const kept = p.repo.db.get<{ path: string }>("SELECT path FROM artifacts WHERE execution_id = ? AND kind = 'responses'", r.id);
        const list: unknown = kept ? await p.store.getBytes(kept.path).then((b) => JSON.parse(b.toString("utf8")) as unknown).catch(() => []) : [];
        const responses = (Array.isArray(list) ? list : []).filter((x): x is ScriptRun["responses"][number] => typeof x?.method === "string" && typeof x.path === "string" && typeof x.status === "number");
        // The failing step's requests (an own 5xx before a missing element makes it the application's: test-fault.ts).
        const evidence = p.repo.db.get<{ path: string }>("SELECT path FROM artifacts WHERE execution_id = ? AND kind = 'evidence'", r.id);
        const ev = evidence ? parseEvidence(await p.store.getBytes(evidence.path).then((b) => b.toString("utf8")).catch(() => "")) : undefined;
        out.push({
            test,
            requests: stepRequests(ev, failed ? Number(failed.idx) + 1 : undefined, apiHost),
            signedOut: savedSignInRanOut(test.spec, ev) !== undefined,
            run: {
                testId: test.testKey,
                status: r.status as ScriptRun["status"],
                durationMs: 0,
                ...(r.error ? { error: r.error } : {}),
                failedStepIndex: failed ? Number(failed.idx) : -1,
                steps: steps.map((s) => ({ index: Number(s.idx), title: s.title, status: s.status === "failed" ? "failed" : "passed", ...(s.error ? { error: s.error } : {}) })),
                artifacts: [],
                responses,
            },
        });
    }
    return out;
}
