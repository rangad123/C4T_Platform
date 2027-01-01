/**
 * AI Orchestrator: URL → discovery → understanding → planning → generation → validation.
 *
 * Pure engine logic. All persistence goes through `GenerationSink`, so the same pipeline can be
 * driven by the platform's job worker (platform/runs/repo-sink.ts) or by any other host.
 * Phases fail independently where possible: e.g. if the web path fails because no LLM is
 * configured, deterministic OpenAPI-driven API tests can still be generated and validated.
 */
import { resolveApiToken, type OAuth2ClientCredentials } from "./api/oauth.js";
import type { Browser, Page } from "playwright";
import { shootPage } from "./frames/shoot.js";
import { fillPath as fillApiPath, generateApiSpecs, templateMatches, type DraftSpec } from "./api/test-specs.js";
import { probeOpenApi } from "./api/openapi.js";
import { mapLanes, throwIfAborted, type EngineContext } from "./context.js";
import { budgetTokens, isBudgetExceeded } from "./llm/usage.js";
import { LlmNotConfiguredError } from "./llm/provider.js";
import { login, type Credentials } from "./discovery/auth.js";
import { BrowserSession, browserLocaleIn, launchChromium, settle, withBrowserLocale } from "./discovery/browser.js";
import { addSignedOutPages, crawl, normalizeUrl } from "./discovery/crawler.js";
import { documentedApiModels, scrapeDocumentationPages } from "./discovery/docs.js";
import type { Framework, RenderContext, RenderedScript } from "./generators/index.js";
import { renderWithAdapter } from "./frameworks/index.js";
import { deleteOperationsOf, runTagOf } from "./cleanup/helper.js";
import type { FinishedItem } from "./cleanup/ledger.js";
import { cleanupHeaders, type CleanupRequest } from "./cleanup/run.js";
import { barePath, checkedPath, generateA11ySpecs, generateSignedInA11ySpecs, journeyEndA11ySpecs, journeyEndRender, journeyEnds, notReachedReason, selectKeyPages, type JourneyEnd } from "./a11y/specs.js";
import { followSameSiteRedirect, sameSiteLanding } from "./discovery/start-url.js";
import { generateHealthSpecs, generateSignedInHealthSpecs, journeyEndHealthSpecs } from "./health/specs.js";
import { generateAccessSpecs, generateApiAccessSpecs, generateApiListSpecs, rolePageBudget, signedInRequests, surveyAccess, surveyApiRoles, surveyEndpoint, type ApiAccessRow, type ApiListRow, type Reach, type RoleLogin } from "./identity/access.js";
import { generateIdentityWriteSpecs } from "./identity/identity-writes.js";
import { generateSessionEndSpecs } from "./identity/session-end.js";
import { generateInputSpecs } from "./inputs/specs.js";
import { generateVisionSpecs } from "./vision/specs.js";
import { generateLatencySpecs } from "./performance/latency.js";
import { generateLoadSpecs, LOAD_MAX_ENDPOINTS, LOAD_MAX_REQUESTS } from "./performance/load.js";
import { planSignedIn, projectAccount, type SignedInPlan } from "./identity/signed-in.js";
import { generatePerformanceSpecs, generateSignedInPerformanceSpecs } from "./performance/specs.js";
import { generateSecuritySpecs } from "./security/specs.js";
import { generateSignedInVisualSpecs, generateVisualSpecs } from "./visual/baseline.js";
import { generateApiWorkflowSpecs } from "./api/workflows.js";
import { fetchClient, probeInvariant, requesterClient, type ProbeEnv, type ProbeHttp } from "./api/probes.js";
import { listedRecords, MAX_SEQUENCES, runSequences, stateCheckSpecs, stateModels } from "./api/stateful.js";
import { maskSecrets } from "./frameworks/plugin.js";
import { concurrencyAllowed, generateConcurrencySpecs, riskyGateFor, type ConcurrencyGate } from "./api/concurrency.js";
import { confirmShapeHits, handOverLine, rateLimitSpec, readAnswers, sensitiveFields, sensitiveFieldSpecs, sensitiveShapes, storedInjectionSpec, type SensitiveHit } from "./security/functional.js";
import { planScenarios, requirementsCoverage, rulesForScenario } from "./planning/planner.js";
import type { StoredPlan } from "./planning/preview.js";
import { openMemory, secretValues, type MemoryStorage } from "./memory/session.js";
import { scrubSecretValues } from "./spec/secret-values.js";
import { reuseMessage } from "./memory/reuse.js";
import { ProbeReuse, type KnownApis, type KnownPages } from "./memory/probe-reuse.js";
import { EVENT_PAGES_REUSED, explorationReuseOn } from "./llm/without-ai.js";
import { levelSettings, visionOn, type ExplorationBudgets, type ExploreLevel } from "./levels.js";
import { buildScreenMap, coverWithTests, rolePagesOf, type CrawlTransition, type RoleCrawl } from "./screenmap/map.js";
import { asRole, handOverAccounts, roleCredentials, roleDifferences, switchableAccounts } from "./identity/role-differences.js";
import { refusedBy } from "./memory/notes.js";
import { createTestData, makeRunTag } from "./testdata/generate.js";
import { parseRequirements, parseRequirementsDeterministic, type Requirement } from "./requirements/parse.js";
import { assertCredentialsStayHome } from "./spec/credential-origin.js";
import { TestSpecSchema, type Scenario, type Step, type TestSpec } from "./spec/schema.js";
import { mergeLanes, roleLane, scenarioAccountLane } from "./validation/lanes.js";
import { analyzeApplication } from "./understanding/analyzer.js";
import type { ApiEndpointModel, AppModel } from "./understanding/app-model.js";
import { validateBatch, type TestUnderValidation, type ValidationOutcome } from "./validation/validator.js";
import { isKeyTest, isSizeVariant, runVariantChecks, type VariantRecord } from "./validation/variants.js";
import { localizationPaths, runLocalizationChecks } from "./localization/index.js";
import { runResponsiveChecks } from "./responsive/index.js";
import type { BrowserLocale, ScriptRun } from "./validation/runner.js";
import { authorWebSpec, NOT_A_BUG, statedSource, toSpec, type ActionGate, type AuthorOutcome } from "./web/author.js";
import { findLeftoverUse, leftoverReason, scenarioWords, startingIdsOf } from "./web/leftovers.js";
import { checkStrength } from "./mutation/strength.js";
import { plannedObjective } from "./explore/finding-objective.js";
import { CANDIDATE_FINDING_LIMITS, CandidateFindingSchema, checkOf, confidenceOf, explorationFingerprint, findingFingerprint, type CandidateFinding, type CaptureState, type FindingConfidence } from "./explore/finding.js";
import { checkIndependence, replayOwnSteps, type IndependenceCheck, type IndependenceReplay } from "./explore/independence.js";
import { cleanAuthoringPlan, cleanReplayPlan, freshAccountScenario, registerFreshAccount, replayAccountPreparer, signupPathOf, type ReplayCredentials } from "./explore/clean-account.js";
import type { KnowledgeRule } from "./planning/planner.js";
import type { MobileTarget } from "./mobile/target.js";
import { createHash } from "node:crypto";
import { wrapLanguageModel, type LanguageModel } from "ai";
import type { LlmClient } from "./llm/provider.js";
import { inputClassesFor } from "./explore/input-classes.js";
import { maskAction, maskActionArgs, maskActionLog, withoutQuery } from "./explore/action-mask.js";
import { runExploration, type ActionLogRow, type Budgets, type ExplorationResult, type LoopObjective, type ObjectiveContext, type ObjectiveOutcome, type ObjectiveRun, type StopReason } from "./explore/loop.js";
import { MAX_EXPLORED, OBJECTIVE_REF_MAX, objectivesFrom, type Objective, type ObjectiveField, type ObjectiveOperator } from "./explore/objectives.js";
import { operatorApplied, scenariosFor, type OperatorCheck, type PerturbOptions } from "./explore/perturb.js";
import { coverageOf, pursuitKey, type CoverageModel, type CoverageRecord, type CoverageTest, type SkippedOperator } from "./explore/coverage.js";
import { addressState, pathPattern } from "./explore/state.js";
import { senderName } from "./explore/request-target.js";
import { objectiveInputsOf, usableRules, type AppKnowledge, type ObjectiveInputs } from "./planning/planner.js";
import { fragmentFromExploration } from "./intel/from-exploration.js";
import { runMobileGeneration } from "./mobile/explore/pipeline.js";
import { createThumbnailer } from "./discovery/thumbnails.js";
import { layerOfSpec, layerReport, layersOfSpec, type Layer, type LayerReport } from "./validation/layers.js";
import { withStatedSources } from "./api/stated-source.js";
import { proposeInvariants, type Invariant, type InvariantReport } from "./validation/invariants.js";
import { apiOnAmount, authoredCheckFault } from "./findings/expectation.js";
import { benchProbeFor } from "./database/bench-data.js";
import { DB_CHECKS_MAX, duplicateChecksOf, integrityChecks, webPersistenceChecks, withDatabaseChecks } from "./database/checks.js";
import type { DbSchema } from "./database/probe.js";
import { proposeRowRelations, type RowRelationReport } from "./database/propose.js";
import { dbServiceFor, type DbCheckService } from "./database/service.js";
import { maskValue } from "../platform/secrets/redact-text.js";

/** The event a job emits when the test cases it wrote were not run (runTestCases false), and its sentence. */
/** C11 stored-markup tests a run makes at most (each is a written workflow run again). */
const INJECTION_TESTS_MAX = 3;
export const TEST_CASES_NOT_RUN = "test_cases_not_run";
/** Whether a request also runs the test cases it writes: only when it says so (runTestCases true, evaluation only). */
export const runsTestCases = (req: Pick<GenerationRequest, "runTestCases">): boolean => req.runTestCases === true;
export const testCasesNotRun = (n: number) => `${n} test case${n === 1 ? " was" : "s were"} written and not run. Run ${n === 1 ? "it" : "them"} from Test scripts when you choose.`;

export type JobStatusName = "DISCOVERING" | "ANALYZING" | "PLANNING" | "GENERATING" | "VALIDATING";
export type PhaseName = "discovery" | "understanding" | "planning" | "generation" | "validation";

export interface GenerationRequest {
    url: string;
    /** How much to explore (./levels): sets how many key pages and endpoints get each check. Absent: thorough. */
    level?: ExploreLevel;
    maxPages: number;
    maxDepth: number;
    maxScenarios: number;
    scope?: string;
    includePaths?: string[];
    /** "mobile": the AI explores the project's Android app on a phone or emulator (see ./mobile/explore). Alone or together with web and API. */
    targets: Array<"web" | "api" | "mobile">;
    /** The app the "mobile" target explores (package, optional APK and emulator). */
    mobile?: MobileTarget;
    allowMutatingApiTests: boolean;
    /**
     * Phase 4 Q4: who allows the risky checks (C8 concurrency, C3e writes as another identity). "bench" or "fixture" only for an application
     * on loopback; "authorization" for a current client authorization. Set by the platform from its own setting, never from a job's
     * options (job-runner.ts riskyChecksGateOf). Absent: those checks are not generated.
     */
    riskyChecksGate?: ConcurrencyGate;
    /** The language and time zone saved with the project (its first exploration's). Absent: this browser's own, which the model then carries. */
    browserLocale?: BrowserLocale;
    openApiUrl?: string;
    /** Where the project's OpenAPI document was last found (platform http-reuse.ts): tried first when there is no openApiUrl. */
    openApiHint?: string;
    apiBaseUrl?: string;
    credentials?: { username?: string; password?: string; totpSecret?: string; apiToken?: string; apiAuthHeader?: string; oauth2?: OAuth2ClientCredentials };
    /** Named test accounts (user, admin...): used to survey what each can reach and to generate access-control checks. */
    roles?: RoleLogin[];
    /** Generate access-control checks when the project has test accounts. Default true. */
    accessChecks?: boolean;
    /** Plan and write functional test cases for the journeys (web target). Default true; false: only the checks are generated. */
    functionalTests?: boolean;
    /**
     * A rule-based agent's run: its web pages are not read by the AI at all (the crawl's page types pick the pages to check). A runner from
     * before that still reads them, and its failed reading only reduces coverage (MM-LIVE B13).
     */
    aiReadingOptional?: boolean;
    /**
     * true (evaluation only): also run the journeys' test cases (web and phone) once they are written, with repair and flakiness checks.
     * Absent or false, for every product caller: they are saved as written, "Not run yet", and a person runs them when they choose;
     * repair and flakiness checks happen on that first run. The checks of the other kinds still run: running them is what makes them checks.
     */
    runTestCases?: boolean;
    /** Generate axe-core accessibility audits for key pages (web target). Default true. */
    accessibility?: boolean;
    /** The audits keep every rule they find, at every impact (an Accessibility agent's run, a11y/audit.ts A11Y_ALL_RULES_TAG). */
    a11yAllRules?: boolean;
    /** Generate page health checks (JavaScript errors, failed requests, broken links...) for key pages (web target). Default true. */
    healthChecks?: boolean;
    /** Generate passive, read-only security checks (headers, cookies, CORS, exposed files, TLS) for the application origin. Default true. */
    securityChecks?: boolean;
    /** Generate page-speed checks (median of 3 cold loads vs budgets) for key pages (web target). Default false. */
    performanceChecks?: boolean;
    /** Basic load check for up to 3 safe GET endpoints (API target). Default false: it sends up to 300 requests per endpoint. */
    loadChecks?: boolean;
    /** Lower limits for the load check, e.g. "p95:500 users:5"; clamped to the caps. */
    loadBudgets?: string;
    /** Probe the safe forms of key pages with harmless unusual input (web target). Default true. */
    inputChecks?: boolean;
    /**
     * AI judgement (needs a vision-capable model): the authoring agent may ask whether a screen looks right, and key pages get a
     * replayable "looks right" check. Absent: the level decides (on at deep and everything when the model can read images, see
     * levels.ts visionOn); an explicit false always wins. Every screenshot is a paid model call and the verdict is a judgement.
     */
    visionChecks?: boolean;
    /** Check API responses against the documented schema (OpenAPI). Default true. */
    contractChecks?: boolean;
    /** False: the API target is explored for the speed and load checks only, and the API tests (cases, invariants, sequences, database checks, workflows) are not made. Default true. */
    apiTests?: boolean;
    /** Budget overrides, e.g. "lcp:3000 weight:5000000 slow-4g". */
    performanceBudgets?: string;
    /** Generate visual-regression baselines for key pages (web target). Default false: noisy on dynamic pages. */
    visual?: boolean;
    /** Compare each key page across languages (engine/localization). Default false; needs localizationSettings. */
    localizationChecks?: boolean;
    localizationSettings?: import("./localization/settings.js").LocalizationSettings;
    /** Requirements document (already converted to text) that planning must cover. */
    requirements?: { name: string; text: string };
    /** Extra browsers / screen sizes to re-run validated web tests on after the main validation (opt-in). */
    variants?: string[];
    /** Start the analysis from what earlier analyses of this application learned, and save what this one learns. Default true. */
    useMemory?: boolean;
    /** The project's notes for the AI (memory/notes.ts): the analysis, the plan and the test writers read them; a "never" note is a hard rule. */
    siteNotes?: import("./memory/notes.js").SiteNote[];
    /** false: crawl without the page understanding additions (what an older runner sends). Default true. */
    pageUnderstanding?: boolean;
    /** What is known about the application (its latest model version): the plan and the test writers read its usable rules and workflows. */
    appKnowledge?: import("./planning/planner.js").AppKnowledge;
    /**
     * Explore everything again: nothing is reused from earlier explorations (no page skips the AI, its probes or the usual sign-in search,
     * and the crawl does not start from the known pages). Default false.
     */
    fullExploration?: boolean;
    /**
     * Reuse earlier runs (memory/probe-reuse.ts): this project's latest application model, as known pages. The crawl starts from them and
     * an unchanged page takes its probe results instead of being probed again. Used only with memory and exploration reuse on, and only
     * for the same origin. The host hands over its own project's model only.
     */
    knownPages?: KnownPages;
    /** An API-only run (no "web" target): the calls this project's earlier explorations captured (memory/probe-reuse.ts knownApisOf), tested too. Same origin only. */
    knownApis?: KnownApis;
    /**
     * Keep a covered thumbnail of each page the crawl opens (discovery/thumbnails.ts), stored through `GenerationSink.savePageThumbnail`.
     * The host decides (the project's "Keep page thumbnails" switch); absent or false: none is taken. A host without that method keeps none.
     */
    pageThumbnails?: boolean;
    /** Remove the records data-changing API tests create once the run ends (see ./cleanup). Absent: scripts remove their own records. */
    cleanup?: CleanupRequest;
    /** A saved signed-in session (hard sign-ins, see ./auth/*): exploration starts signed in with it and does not fill the sign-in form. */
    savedSession?: { storageState: import("./auth/storage-state.js").StorageState; landingUrl: string };
    /**
     * Explore and plan, then stop: nothing is generated or run. The plan comes back in `GenerationSummary.plan` so a person can look at it
     * and choose what to create. Absent: the whole pipeline runs, exactly as before.
     */
    planOnly?: boolean;
    /** Start from the plan an earlier `planOnly` run returned: discovery, understanding and planning are not repeated. */
    plan?: StoredPlan;
    /** With `plan`: test ideas (scenarioIds) the person left out. */
    excludeIdeas?: string[];
    /**
     * Continue an exploration that was stopped: start from what it had already found (its last checkpoint), so the pages it crawled are not
     * crawled again and, when its AI reading of the application had finished, that is not repeated either. Planning is one AI pass whose
     * partial answer is not kept, so it starts again from its beginning.
     */
    resume?: ExploreCheckpoint;
    /**
     * With `plan`: the tests earlier creations from the same plan made before they were stopped. None is made a second time; the ones that
     * have no result yet are run by this creation.
     */
    carry?: CarriedTest[];
    /**
     * Explore by objectives (Phase 3): after planning, the objectives of `appKnowledge.objectiveInputs` are pursued one operator at a time
     * by the test writer inside the level's session budgets (levels.ts `exploration`, explore/loop.ts). Only a runner that lists the
     * "objectives" explore mode gets it; absent or false: the job is exactly what it was before.
     */
    objectives?: boolean;
    /**
     * The server allows data-changing operators (EXPLORE_DATA_OPERATORS=true, Decision 6). Boundary input, double submit, repeat and
     * cancel run only with this and `allowMutatingApiTests` both true; the form-submitting "as stated" and "invalid input" need only
     * `allowMutatingApiTests` (owner, 2026-11-21). A skipped operator's reason names the setting that is off (explore/perturb.ts).
     */
    dataOperators?: boolean;
    /**
     * With `objectives`: the source refs of the objectives the project's last exploration by objectives pursued (the platform reads them
     * from that job's record, exploration-store.ts `exploredSources`). The others get priority.ts's "not explored yet" points. Absent:
     * nothing is known about earlier sessions, so no objective gets them.
     */
    exploredObjectives?: string[];
}

/** Where an exploration had got to, saved as it goes (artifact CHECKPOINT_ARTIFACT of its job) so a stopped one can continue. */
export interface ExploreCheckpoint {
    version: 1;
    /** "discovered": the crawl and the API discovery had finished. "understood": the AI's reading of the application had finished too. */
    stage: "discovered" | "understood";
    model: AppModel;
    specBaseTrusted: boolean;
    accessReach: Reach[];
    apiAccess: ApiAccessRow[];
    /** Each account's ids from documented list endpoints (same-level API checks); older checkpoints have none. */
    apiLists?: ApiListRow[];
}
export const CHECKPOINT_ARTIFACT = "explore-checkpoint";
export const CHECKPOINT_FILE = "explore-checkpoint.json";

/** A test an earlier, stopped creation from the same plan made (see GenerationRequest.carry). */
export interface CarriedTest {
    handle: TestHandle;
    spec: TestSpec;
    framework: Framework;
    /** It has a result already (passed, failed or needs a look): it is kept as it is. Otherwise this creation runs it. */
    hasResult: boolean;
    /** The plan's test idea it was written for (functional tests only). */
    scenario?: Scenario;
}

/** What makes two checks the same check: the generators make the same kind, category and title from the same plan (a repair changes steps only). */
export const checkIdentity = (s: Pick<TestSpec, "kind" | "title" | "category">): string => JSON.stringify([s.kind, s.category, s.title]);

export interface TestHandle {
    id: string;
    testId: string;
}

/**
 * Everything the orchestrator needs persisted. Every method that reads or writes returns a promise and the engine awaits it, so the stores
 * behind it can become asynchronous (POSTGRES_S3_MIGRATION.md 3.2). `agentAction` alone stays synchronous: it is called from inside an
 * agent's tool loop, and the host queues it in order with the job's events (platform/db/job-write-queue.ts).
 */
export interface GenerationSink {
    phase(status: JobStatusName, phase: PhaseName, state: "running" | "done" | "skipped" | "failed"): Promise<void>;
    counters(patch: Partial<Record<string, number>>, add?: boolean): Promise<void>;
    saveModel(model: AppModel): Promise<void>;
    nextTestKey(prefix: string): Promise<string>;
    createTest(args: { spec: TestSpec; framework: Framework; validation: "PENDING" | "NEEDS_REVIEW"; reason?: string; meta?: Record<string, unknown> }): Promise<TestHandle>;
    updateTest(h: TestHandle, patch: { spec?: TestSpec; validation?: "VALIDATING" | "VALIDATED" | "FAILED_VALIDATION" | "NEEDS_REVIEW"; reason?: string | null; attempts?: number; meta?: Record<string, unknown> }): Promise<void>;
    /**
     * Put a test back as it was before this run began validating it: the job was cancelled before the test could run, so it has no
     * result and its stored status, reason and history stay exactly as they were. Hosts without persistence may leave it out.
     */
    restoreTest?(h: TestHandle): Promise<void>;
    saveScript(h: TestHandle, script: RenderedScript, executable: boolean): Promise<string>;
    recordExecution(h: TestHandle, scriptId: string | null, attempt: number, run: ScriptRun, startedAt: string): Promise<void>;
    /** Store one browser / screen-size compatibility result next to (never instead of) the test's base runs. */
    recordVariant?(h: TestHandle, scriptId: string | null, r: VariantRecord, startedAt: string): Promise<void>;
    /** Store one run against a named environment (staging, production...), tagged with it, next to the test's own runs. */
    recordEnvironment?(h: TestHandle, scriptId: string | null, r: import("./environments/run.js").EnvironmentRecord, startedAt: string): Promise<void>;
    saveTextArtifact(kind: string, name: string, content: string): Promise<void>;
    /**
     * Keep an exploration's coverage record (GenerationSummary.exploration) as soon as its session ends, so a run cancelled or stopped
     * at its budget after that point still has it (row 231). Absent: the host keeps it from the summary (a runner sends it in its result).
     */
    saveExploration?(e: ExplorationSummary): Promise<void>;
    /** Store one covered page thumbnail (a JPEG named `thumb-<n>.jpg`) with this job; answers its id, or null when the host did not keep it. */
    savePageThumbnail?(name: string, jpeg: Uint8Array): Promise<string | null>;
    /**
     * Store one picture of the job (a JPEG of at most FRAME_LIMITS.maxBytes, or a PNG of at most PNG_PICTURE_MAX_BYTES under a .png name; its secret fields already covered) and answer its artifact
     * id, or undefined when it was not stored (a platform that refused it: the picture is simply left out, never the job's failure).
     * A candidate finding's screenshot, referenced by that id. Hosts without persistence may leave it out (no pictures are taken).
     */
    saveImageArtifact?(kind: "screenshot", name: string, jpeg: Uint8Array): Promise<string | undefined>;
    /** Store (or clear) the locator-repair suggestion for a test that failed because an element was missing. Suggestions only; never applied by the engine. */
    saveHealing?(h: TestHandle, result: import("./healing/heal.js").HealResult): Promise<void>;
    /** Store the ledger of records the run's tests created and what became of each (test-data cleanup). */
    saveCleanup?(items: FinishedItem[]): Promise<void>;
    /** Site memory (optional: hosts without persistence simply have none). */
    loadMemory?(origin: string): Promise<import("./memory/types.js").MemoryLoad>;
    saveMemory?(...args: Parameters<NonNullable<MemoryStorage["saveMemory"]>>): Promise<void>;
    /** Store/replace a test's approved baseline screenshots (visual regression). */
    saveBaselines(h: TestHandle, files: Array<{ name: string; path: string }>): Promise<void>;
    /** A test's approved baselines, as absolute file paths. */
    loadBaselines(h: TestHandle): Promise<Array<{ name: string; path: string }>>;
    startAgentRun(role: string, subject: string): Promise<string>;
    agentAction(runId: string, a: { tool: string; args: unknown; ok: boolean; observation: string }): void;
    finishAgentRun(runId: string, status: string, summary?: string): Promise<void>;
    /** Optional: keep what a phone exploration or run learned about the device with the project's mobile app (platform/mobile/phone-run-store.ts). */
    rememberPhone?(d: PhoneMemory): Promise<void>;
}

/** What a phone exploration or run learned: the device it used, and the screen that opens the app there. */
export interface PhoneMemory {
    exploredOn?: import("./mobile/phone-settings.js").ExploredOn;
    appActivity?: { appPackage: string; activity: string };
}

export interface GenerationSummary {
    model: AppModel | null;
    testsGenerated: number;
    testsValidated: number;
    testsFailedValidation: number;
    testsNeedingReview: number;
    errors: string[];
    /** Set by a `planOnly` run. */
    plan?: StoredPlan;
    /** Tests an earlier, stopped creation made that this one ran (GenerationRequest.carry); counted with testsValidated and the rest, never with testsGenerated. */
    testsCarried?: number;
    /** Set when the job explored by objectives (`GenerationRequest.objectives`): how the session ended and what each pursuit did. */
    exploration?: ExplorationSummary;
    /** C12 (Phase 4): per layer, checked with how many tests, or not checked and why. Older summaries have none. */
    layers?: LayerReport;
}

/** One objective-driven exploration session, as the job keeps it. */
export interface ExplorationSummary {
    stopReason: StopReason;
    stopDetail: string;
    /** The session budgets used (from the level, never from the request or a page). */
    budgets: Budgets & { steps: number };
    objectives: Array<Pick<Objective, "id" | "kind" | "priority" | "reason" | "operators"> & { source: string }>;
    /** Objectives the session cap left out. */
    overCap: number;
    /** Operators that did not become a pursuit, and why (e.g. "data changes off"). */
    skipped: SkippedOperator[];
    outcomes: Array<ObjectiveOutcome<PursuitResult>>;
    usage: ExplorationResult["usage"];
    /** What the session exercised and what it left (explore/coverage.ts), from the whole action log and the tests it saved. */
    coverage: CoverageRecord;
    /** The loop's action log, its first ACTION_LOG_CAP rows; `actionLogOmitted` counts the rows left out. */
    actionLog: ActionLogRow[];
    actionLogOmitted: number;
}

/** At most this many action-log rows are kept in the job summary. */
export const ACTION_LOG_CAP = 2_000;

/**
 * The action log as the job summary keeps it: the first ACTION_LOG_CAP rows, masked (explore/action-mask.ts: typed values, addresses'
 * query strings, the run's `secrets`), and how many were left out.
 */
export function boundedActionLog(rows: readonly ActionLogRow[], secrets: readonly string[] = []): { actionLog: ActionLogRow[]; actionLogOmitted: number } {
    return { actionLog: maskActionLog(rows.slice(0, ACTION_LOG_CAP), secrets), actionLogOmitted: Math.max(0, rows.length - ACTION_LOG_CAP) };
}

/** The objective inputs of this run's own exploration, made as the application's analysis makes them from it (app-analysis.ts): no source is read. */
export function explorationObjectiveInputs(model: AppModel): ObjectiveInputs {
    const explored = fragmentFromExploration({ model, ref: model.url, now: new Date().toISOString() }).model;
    // Journeys the exploration found are guesses no source states: their pages may be explored, nothing more (planner.ts usableWorkflows).
    return objectiveInputsOf(explored, [], explored.workflows);
}

/**
 * The model coverage is measured against: the crawled pages with their named elements (a page the objectives know by id keeps that id,
 * so workflow steps naming it match), objective pages the crawl did not reach, the endpoints, and the knowledge's transitions and
 * workflow steps.
 */
export function coverageModelOf(model: Pick<AppModel, "pages">, inputs: NonNullable<AppKnowledge["objectiveInputs"]>, apis: ReadonlyArray<Pick<ApiEndpointModel, "method" | "path">>): CoverageModel {
    const idOf = new Map(inputs.pages.map((p) => [p.path, p.id]));
    const crawled = new Set(model.pages.map((p) => p.path));
    return {
        pages: [
            ...model.pages.map((p) => ({ id: idOf.get(p.path) ?? p.path, path: p.path, elements: p.components.map((c) => ({ role: c.role, name: c.name })) })),
            ...inputs.pages.filter((p) => !crawled.has(p.path)).map((p) => ({ id: p.id, path: p.path })),
        ],
        workflows: inputs.workflowSteps.map((w) => ({ id: w.workflowId, steps: w.steps })),
        transitions: inputs.transitions.map((t) => ({ entity: t.entity, from: t.from, to: t.to })),
        endpoints: apis.map((a) => ({ method: a.method, path: a.path })),
    };
}

/** What one pursuit left: the saved test, or why nothing was saved. */
export interface PursuitResult {
    /** False: the recorded steps did not apply the operator, so nothing was saved for it. */
    applied?: boolean;
    authoring?: AuthorOutcome["status"];
    testKey?: string;
    /** Why the pursuit ended without a saved test. */
    ended?: string;
}

const NOISE_PATH = /^\/(_next|static|assets|cdn-cgi|__|favicon|sockjs|hot-update)/i;

const templateKey = (e: Pick<ApiEndpointModel, "method" | "path" | "graphql">) => `${e.method} ${e.path.replace(/\{[^}]*\}/g, "{}")}${e.graphql ? `#${e.graphql.operation}` : ""}`;

export function mergeApis(openapi: ApiEndpointModel[], observed: ApiEndpointModel[], allowedOrigins: Set<string>): ApiEndpointModel[] {
    const out = [...openapi];
    for (const o of observed) {
        if (!allowedOrigins.has(o.origin) || NOISE_PATH.test(o.path)) continue;
        const k = templateKey(o);
        // The same operation: same template first (a documented /products/featured before /products/{slug}), then a documented template.
        const same = out.find((x) => templateKey(x) === k) ?? openapi.find((x) => x.method === o.method && !x.graphql && x.path.includes("{") && templateMatches(x.path, o.path));
        if (same) {
            // Only the pages that call it: whether it needs sign-in stays the document's, since apps send their token to public calls too.
            same.usedIn = [...new Set([...same.usedIn, ...o.usedIn])];
            // A document often calls a stream plain JSON (a framework's default): what was seen decides.
            if (o.stream) same.stream = true;
            continue;
        }
        out.push(o);
    }
    return out;
}

export async function runGeneration(ctx: EngineContext, req: GenerationRequest, sink: GenerationSink): Promise<GenerationSummary> {
    if (!req.targets.includes("mobile")) return runWebAndApiGeneration(ctx, req, sink);
    const webAndApi = req.targets.filter((t): t is "web" | "api" => t !== "mobile");
    // Phone only: no browser is started at all.
    if (webAndApi.length === 0) return runMobileGeneration(ctx, req, sink);
    // Website or API together with the phone app: the website and API first (exactly as before), then the phone.
    const first = await runWebAndApiGeneration(ctx, { ...req, targets: webAndApi }, sink);
    const phone = await runMobileGeneration(ctx, req, sink);
    const merged: GenerationSummary = {
        // The phone's map rides along, as in the plan: the platform's app file check reads it (job-runner.ts).
        model: first.model && phone.model?.mobile ? { ...first.model, mobile: phone.model.mobile } : (first.model ?? phone.model),
        testsGenerated: first.testsGenerated + phone.testsGenerated,
        testsValidated: first.testsValidated + phone.testsValidated,
        testsFailedValidation: first.testsFailedValidation + phone.testsFailedValidation,
        testsNeedingReview: first.testsNeedingReview + phone.testsNeedingReview,
        errors: [...first.errors, ...phone.errors],
    };
    if (first.plan && phone.plan) {
        merged.plan = { ...first.plan, model: { ...first.plan.model, ...(phone.plan.model.mobile ? { mobile: phone.plan.model.mobile } : {}) }, scenarios: [...first.plan.scenarios, ...phone.plan.scenarios], mobile: phone.plan.mobile, warnings: [...first.plan.warnings, ...phone.plan.warnings] };
    }
    return merged;
}

async function runWebAndApiGeneration(ctx: EngineContext, req: GenerationRequest, sink: GenerationSink): Promise<GenerationSummary> {
    const started = Date.now();
    const summary: GenerationSummary = { model: null, testsGenerated: 0, testsValidated: 0, testsFailedValidation: 0, testsNeedingReview: 0, errors: [] };
    const wantWeb = req.targets.includes("web");
    // AI screen review: the request's own choice, else the level's default when the model can read images.
    const wantVision = visionOn(req, typeof ctx.llm.imageObject === "function" && ctx.llm.modelName !== "unavailable");
    // Data-changing tests on: one generator for the run, so every value it gives carries the same run tag (testdata/generate.ts).
    // The project's "Include API tests that change data": the form-submitting checks, the data operators' first condition, and orders
    // and payments while authoring (row 206) all follow it.
    const dataChanges = req.allowMutatingApiTests === true;
    const testData = req.allowMutatingApiTests ? createTestData() : undefined;
    const wantApi = req.targets.includes("api");
    // An emailed one-time code is read from the project's IMAP test mailbox (Credentials.mailbox).
    const creds: Credentials | undefined = req.credentials?.username && req.credentials.password ? { username: req.credentials.username, password: req.credentials.password, ...(req.credentials.totpSecret ? { totpSecret: req.credentials.totpSecret } : {}), ...(ctx.testMailbox ? { mailbox: ctx.testMailbox.source } : {}) } : undefined;

    const launched = await launchChromium(ctx.config.HEADLESS);
    // Every page and run of this job in the project's saved language and time zone, or in this browser's own, which the model carries so
    // the platform saves it with the project for the runs that follow (owner 2026-12-18).
    const browserLocale = req.browserLocale ?? (await browserLocaleIn(launched));
    const browser = browserLocale ? withBrowserLocale(launched, browserLocale) : launched;
    const runLocale = browserLocale ? { browserLocale } : {};
    // An address the site moves to on the same host (http to https, "www."): explored there, or every page counts as another site's.
    // A run from a plan or a checkpoint (Retry) goes where that exploration landed, or its tests would aim at the address it left.
    const earlier = req.plan ?? req.resume;
    const landed = !wantWeb ? undefined : earlier ? sameSiteLanding(req.url, earlier.model.origin) : await followSameSiteRedirect(browser, req.url);
    if (landed && !earlier) ctx.emit({ stage: "discovery", kind: "start_redirected", message: `${req.url} sends visitors to ${landed}, so the application is explored there.`, data: { from: req.url, to: landed } });
    if (landed) req = { ...req, url: landed };
    const origin = new URL(req.url).origin;
    /** C10: the run's database check service, while its tests validate. */
    let dbService: DbCheckService | undefined;
    try {
        let authState: AppModel["authentication"] = { required: false, mechanisms: [], loggedIn: false };
        let pages: AppModel["pages"] = [];
        let navigation: AppModel["navigation"] = [];
        /** Links and controls the crawls saw, and each test account's crawl (the screen map). */
        let crawlTransitions: CrawlTransition[] = [];
        const roleCrawls: RoleCrawl[] = [];
        let skipped = 0;
        let landingUrl: string | undefined;
        /** The session discovery signed in with (the project's credentials): memory only, for this run's layout checks of signed-in pages. */
        let discoveryState: import("./auth/storage-state.js").StorageState | undefined;
        let apis: ApiEndpointModel[] = [];
        let openApiInfo: AppModel["openApi"];
        /** Whether the spec's own `servers` URL may receive test traffic (see below). */
        let specBaseTrusted = false;
        /** What the app shows to visitors and to each named test account (access-control checks). */
        let accessReach: Reach[] = [];
        /** What each account is answered by privileged-looking API endpoints (access-control checks of the API). */
        let apiAccess: ApiAccessRow[] = [];
        /** Record ids each account's documented list endpoints hold (same-level API checks). */
        let apiLists: ApiListRow[] = [];
        /** The accounts a planned test may hand over between: with data changes on, those that can sign in (as far as the access survey tried). */
        const handOverTo = () => (dataChanges ? handOverAccounts(req.roles?.filter((r) => !accessReach.length || accessReach.some((a) => a.who === r.name)), authState.loggedIn ? creds : undefined) : []);
        const from = req.plan ?? req.resume;
        // Site memory informs the prompts below and the change summary, and (reuse on) where the sign-in page is.
        const memory = await openMemory(ctx, sink, { origin, enabled: req.useMemory !== false, secrets: secretValues(req) });
        // Reuse earlier runs: switched off per run by "explore everything again", by memory off, or by the exploration reuse setting.
        const reuseOn = !from && wantWeb && req.useMemory !== false && !req.fullExploration && explorationReuseOn(ctx.config) && req.pageUnderstanding !== false;
        const known = reuseOn && req.knownPages?.origin === origin && req.knownPages.pages.length ? new ProbeReuse(req.knownPages, (u) => normalizeUrl(u, req.url)) : undefined;
        const rememberedLogin = reuseOn && memory.loginPath && !/[{}]/.test(memory.loginPath.path) ? memory.loginPath : undefined;
        if (from) {
            // The exploration was done and approved earlier (a plan), or a stopped one had got this far (a checkpoint): start from what it
            // found (nothing is explored again).
            const stored = from.model;
            pages = stored.pages;
            navigation = stored.navigation;
            apis = stored.apis;
            openApiInfo = stored.openApi;
            authState = stored.authentication;
            specBaseTrusted = from.specBaseTrusted;
            accessReach = from.accessReach;
            apiAccess = from.apiAccess;
            apiLists = from.apiLists ?? [];
            await sink.counters({ pagesDiscovered: pages.length, apisDiscovered: apis.length });
            await sink.saveModel(stored);
            summary.model = stored;
            await sink.phase("DISCOVERING", "discovery", "done");
            if (req.plan) ctx.emit({ stage: "discovery", kind: "plan_reused", message: `Starting from the plan you approved: ${pages.length} pages and ${apis.length} API endpoints (nothing is explored again)` });
            else ctx.emit({ stage: "discovery", kind: "exploration_resumed", message: `Continuing the earlier run: the ${pages.length} pages and ${apis.length} API endpoints it found are not explored again.`, data: { pages: pages.length, apis: apis.length, stage: req.resume!.stage } });
        } else {
            // ── 1. DISCOVERY ───────────────────────────────────────────────────────
            await sink.phase("DISCOVERING", "discovery", "running");
            ctx.emit({ stage: "discovery", kind: "application_discovered", message: `Starting discovery of ${req.url}` });

            // The project's API credential rides on the browser's own calls to the app and its API base only (never logged).
            const exploreAuth = cleanupHeaders({ apiToken: req.credentials?.apiToken || req.credentials?.oauth2 ? await resolveApiToken(ctx, req.credentials) : undefined, apiAuthHeader: req.credentials?.apiAuthHeader });
            const session = await BrowserSession.launch(browser, {
                startUrl: req.url,
                allowedHosts: req.apiBaseUrl ? [new URL(req.apiBaseUrl).host] : [],
                ...(req.savedSession ? { storageState: req.savedSession.storageState } : {}),
                authHeaders: { headers: exploreAuth, origins: [origin, ...(req.apiBaseUrl ? [req.apiBaseUrl] : [])] },
                ...(req.siteNotes?.length ? { notes: req.siteNotes } : {}),
                secrets: authoringSecretsOf(req),
            });
            try {
                if (req.savedSession) {
                    // Signed in by hand earlier and checked just before this job: no form to fill.
                    authState = { required: true, mechanisms: ["saved-session"], loggedIn: true };
                    landingUrl = req.savedSession.landingUrl;
                    ctx.emit({ stage: "discovery", kind: "auth_succeeded", message: "Exploring signed in with the saved sign-in" });
                } else if (creds) {
                    const r = await login(session, req.url, creds, ctx.frames, rememberedLogin ? { loginPath: rememberedLogin.path } : {});
                    authState = { required: true, loginPath: r.loginPath, mechanisms: r.mechanisms, loggedIn: r.ok, loginError: r.error };
                    if (r.remembered === "used") ctx.emit({ stage: "discovery", kind: "signin_reused", message: `reused: went straight to the sign-in page known since ${rememberedLogin!.since.slice(0, 10)} (${rememberedLogin!.path}); the form was filled and the sign-in checked as usual.`, data: { path: rememberedLogin!.path, since: rememberedLogin!.since } });
                    else if (r.remembered) ctx.emit({ stage: "discovery", kind: "signin_reuse_failed", level: "warn", message: `The sign-in page known since ${rememberedLogin!.since.slice(0, 10)} (${rememberedLogin!.path}) ${r.remembered === "not-found" ? "no longer shows a sign-in form" : "did not sign in"}, so the sign-in page was looked for as usual.` });
                    landingUrl = r.ok ? r.landingUrl : undefined;
                    if (r.ok) discoveryState = (await session.context.storageState().catch(() => undefined)) as typeof discoveryState;
                    ctx.emit({ stage: "discovery", kind: r.ok ? "auth_succeeded" : "auth_failed", level: r.ok ? "info" : "warn", message: r.ok ? `Logged in via ${r.loginPath}` : `Login failed: ${r.error}` });
                }

                if (wantWeb) {
                    const result = await crawl(session, ctx, {
                        startUrl: req.url,
                        maxPages: req.maxPages,
                        maxDepth: req.maxDepth,
                        maxPerPattern: levelSettings(req).perPattern,
                        includePaths: req.includePaths,
                        seedUrls: landingUrl ? [landingUrl] : undefined,
                        // Signed in with the project's credentials: a session that ends mid-crawl is renewed (checked against the page the sign-in opened).
                        ...(creds && authState.loggedIn ? { relogin: async () => (await login(session, req.url, creds, undefined, authState.loginPath ? { loginPath: authState.loginPath } : {})).ok, ...(landingUrl ? { signedInUrl: landingUrl } : {}) } : {}),
                        ...(req.siteNotes?.length ? { refuse: refusedBy(req.siteNotes) } : {}),
                        ...(req.pageUnderstanding === false ? { pageUnderstanding: false } : {}),
                        ...(known ? { known } : {}),
                        ...(req.pageThumbnails && sink.savePageThumbnail ? { thumbnails: createThumbnailer({ save: (name, jpeg) => sink.savePageThumbnail!(name, jpeg), secrets: authoringSecretsOf(req) }) } : {}),
                    });
                    // Signed in: the sign-in page and the public pages are read in one short pass signed out, within the same page cap.
                    if (authState.loggedIn) {
                        await addSignedOutPages(result, ctx, {
                            launch: () => BrowserSession.launch(browser, { startUrl: req.url, ...(req.siteNotes?.length ? { notes: req.siteNotes } : {}), secrets: authoringSecretsOf(req) }),
                            startUrl: req.url,
                            ...(authState.loginPath ? { signInPath: authState.loginPath } : {}),
                            maxPages: req.maxPages,
                            maxPerPattern: levelSettings(req).perPattern,
                            ...(req.includePaths ? { includePaths: req.includePaths } : {}),
                            ...(req.siteNotes?.length ? { refuse: refusedBy(req.siteNotes) } : {}),
                            ...(req.pageUnderstanding === false ? { pageUnderstanding: false } : {}),
                        });
                    }
                    pages = result.pages;
                    navigation = result.navigation;
                    crawlTransitions = result.transitions;
                    skipped = result.skipped;
                    if (!authState.required) {
                        const loginPage = pages.find((p) => p.type === "login");
                        if (loginPage) authState = { ...authState, required: true, loginPath: loginPage.path, mechanisms: ["form"] };
                        const signup = pages.find((p) => p.type === "register");
                        if (signup) authState.signupPath = signup.path;
                    }
                }

                // Who can reach what: a small crawl as a visitor and as each named test account.
                if (wantWeb && req.accessChecks !== false && req.roles?.length) {
                    try {
                        // Each viewer gets its share of the level's page budget (at least 20) and the level's depth.
                        accessReach = await surveyAccess(ctx, browser, req.url, req.roles, {
                            maxPages: rolePageBudget(req.maxPages, req.roles.length),
                            maxDepth: req.maxDepth,
                            perPattern: levelSettings(req).perPattern,
                            ...(req.siteNotes?.length ? { refuse: refusedBy(req.siteNotes) } : {}),
                            ...(req.apiBaseUrl ? { apiHosts: [req.apiBaseUrl] } : {}),
                            onCrawl: (who, r) => {
                                if (who !== "anonymous") roleCrawls.push({ who, pages: r.pages, transitions: r.transitions });
                            },
                        });
                        ctx.emit({ stage: "discovery", kind: "access_survey_done", message: `Access survey: ${accessReach.map((r) => `${r.who} reaches ${r.pages.length} pages`).join(", ")}` });
                    } catch (e) {
                        ctx.emit({ stage: "discovery", kind: "access_survey_failed", level: "warn", message: `Access survey failed: ${e instanceof Error ? e.message : String(e)}` });
                    }
                }

                if (!wantWeb) {
                    // API-only jobs still load the start page once so traffic (and any spec fetch) is observed.
                    session.network.setCurrentPage(req.url);
                    await session.page.goto(req.url, { waitUntil: "domcontentloaded" }).catch(() => undefined);
                    await settle(session.page);
                }

                // API discovery: OpenAPI/Swagger documents + traffic observed while crawling.
                const apiOrigin = req.apiBaseUrl ? new URL(req.apiBaseUrl).origin : origin;
                let probe = wantApi || wantWeb ? await probeOpenApi(session.context.request, req.apiBaseUrl ?? apiOrigin, req.openApiUrl, req.openApiHint) : null;
                if (!probe && !req.openApiUrl) {
                    // Swagger-UI style apps fetch their own spec; try spec-looking URLs seen on the wire.
                    const ours = new Set([origin, apiOrigin]);
                    for (const ep of session.network.getDiscoveredEndpoints().filter((e) => e.method === "GET" && ours.has(e.origin) && /openapi|swagger|api-docs/i.test(e.path)).slice(0, 3)) {
                        probe = await probeOpenApi(session.context.request, ep.origin, ep.origin + (ep.examplePath ?? ep.path));
                        if (probe) break;
                    }
                }
                if (probe) {
                    // A spec's `servers` URL is attacker/third-party controlled input: if it points anywhere other
                    // than the app under test (or the explicit apiBaseUrl), test traffic — and the user's API token —
                    // would follow it there (production, cloud metadata endpoints...). Only trust same-origin.
                    specBaseTrusted = [origin, apiOrigin].includes(new URL(probe.parsed.baseUrl).origin);
                    if (!specBaseTrusted) {
                        ctx.emit({
                            stage: "discovery",
                            kind: "api_base_ignored",
                            level: "warn",
                            message: `OpenAPI servers URL ${probe.parsed.baseUrl} is not the application's origin; API tests will target ${apiOrigin} instead (set apiBaseUrl to override)`,
                        });
                    }
                    openApiInfo = { url: probe.url, version: probe.parsed.version, title: probe.parsed.title, operationCount: probe.parsed.operations.length, baseUrl: probe.parsed.baseUrl };
                    ctx.emit({ stage: "discovery", kind: "api_discovered", message: `OpenAPI document found at ${probe.url} (${probe.parsed.operations.length} operations)` });
                }
                const allowed = new Set([origin, apiOrigin, ...(probe && specBaseTrusted ? [new URL(probe.parsed.baseUrl).origin] : [])]);
                const specPath = probe ? new URL(probe.url).pathname : undefined;
                apis = mergeApis(probe?.parsed.operations ?? [], session.network.getDiscoveredEndpoints(), allowed).filter(
                    // The API description document itself is not an endpoint under test.
                    (a) => a.path !== specPath && !/\/(openapi|swagger)(\.json|\.ya?ml)?$|\/api-docs$/i.test(a.path),
                );
                // Pages whose probes were reused did not call what their menus and tabs call: those endpoints come from the last exploration.
                // An API-only run crawls no pages: the calls earlier explorations captured on this site are its calls too (Agent Workspace D4).
                const carriedApis = [...(known?.reused.length ? known.reusedApis() : []), ...(!wantWeb && req.knownApis?.origin === origin ? req.knownApis.apis : [])];
                if (carriedApis.length) {
                    const have = new Set(apis.map((a) => templateKey(a)));
                    for (const a of carriedApis) {
                        if (!allowed.has(a.origin) || have.has(templateKey(a))) continue;
                        have.add(templateKey(a));
                        apis.push(a);
                    }
                }
                // Who is answered by privileged-looking endpoints: one GET each as a visitor and per account (with its API token, else
                // signed in with a session of its own). The same accounts read the documented lists.
                if (wantApi && req.accessChecks !== false && req.roles?.length) {
                    try {
                        const callable = apis.flatMap((a) => surveyEndpoint(a) ?? []);
                        const signIn = (roles: RoleLogin[]) => signedInRequests(ctx, browser, req.url, roles).catch((e: unknown) => (ctx.emit({ stage: "discovery", kind: "api_access_survey_failed", level: "warn", message: `Signing in the test accounts for the API access checks failed: ${e instanceof Error ? e.message : String(e)}` }), undefined));
                        // The project's own sign-in reads the lists too (as "main", the name its scripts sign it in by): its records are
                        // compared with the test accounts' (bench-practice-7). Not when a test account is the same person.
                        const main = creds && !req.roles.some((r) => r.name === "main" || r.username === creds.username) ? [{ name: "main", ...creds }] : [];
                        const got = await surveyApiRoles(session.context.request, apiOrigin, callable, apis.map((a) => ({ method: a.method, path: a.path, called: a.path, statuses: a.statuses })), req.roles, signIn, main);
                        if (got) {
                            apiAccess = got.access;
                            apiLists = got.lists;
                            ctx.emit({ stage: "discovery", kind: "api_access_survey_done", message: `API access survey: ${apiAccess.length} privileged-looking endpoints and ${apiLists.length} lists called as ${["a visitor", ...got.viewers.map((v) => (v === "main" ? "the project's sign-in" : v))].join(", ")}` });
                        }
                    } catch (e) {
                        ctx.emit({ stage: "discovery", kind: "api_access_survey_failed", level: "warn", message: `API access survey failed: ${e instanceof Error ? e.message : String(e)}` });
                    }
                }
                for (const a of apis.filter((x) => x.source === "network")) {
                    ctx.emit({ stage: "discovery", kind: "api_discovered", message: `Observed ${a.method} ${a.path}${a.graphql ? ` ${a.graphql.operation}` : ""} → ${a.statuses.join("/")}` });
                }
                if (authState.loggedIn === false && session.network.getAuthSchemes().length) authState.mechanisms = [...new Set([...authState.mechanisms, ...session.network.getAuthSchemes()])];

                // Tests/APIs the site documents about itself (/test_cases, /api_list). Documented
                // endpoints only fill gaps: OpenAPI and observed traffic are more precise.
                let documentedTestCases: AppModel["documentedTestCases"] = [];
                if (wantWeb) {
                    const docs = await scrapeDocumentationPages(session, ctx, origin, pages.flatMap((p) => p.links));
                    documentedTestCases = docs.testCases;
                    const have = new Set(apis.map((a) => templateKey(a)));
                    for (const a of documentedApiModels(docs.apis, origin)) {
                        const k = templateKey(a);
                        if (!allowed.has(a.origin) || have.has(k)) continue;
                        have.add(k);
                        apis.push(a);
                    }
                }

                const external = session.network.getExternalHosts();
                // The model is stored and sent to the AI: what it took from the app (page text, link and request addresses, request samples,
                // console lines) has the run's secrets and the shared redaction's kinds masked (e-mails, phone numbers, cards, credentials,
                // secret query values). The API tests below are made from the endpoints as observed (`apis`), so they still call real paths.
                const base: Omit<AppModel, "siteType" | "purpose" | "features" | "journeys"> = maskValue({
                    url: req.url,
                    origin,
                    ...runLocale,
                    pages,
                    navigation,
                    apis,
                    openApi: openApiInfo,
                    authentication: authState,
                    externalDependencies: external,
                    ...(session.network.getWebSockets().length ? { webSockets: session.network.getWebSockets() } : {}),
                    documentedTestCases,
                    stats: { pagesVisited: pages.length, pagesSkipped: skipped, apisFound: apis.length, durationMs: Date.now() - started },
                    ...(wantWeb && pages.length ? { screenMap: buildScreenMap({ pages, transitions: crawlTransitions }, roleCrawls) } : {}),
                    // The pages only a test account reached: the model of the application holds them, with who can open them.
                    ...((rolePages) => (rolePages.length ? { rolePages } : {}))(wantWeb ? rolePagesOf(pages, roleCrawls) : []),
                }, authoringSecretsOf(req));
                await sink.counters({ pagesDiscovered: pages.length, apisDiscovered: apis.length });
                await sink.saveModel({ ...base, siteType: "unknown", purpose: "", features: [], journeys: [] });
                summary.model = { ...base, siteType: "unknown", purpose: "", features: [], journeys: [] };
                await sink.phase("DISCOVERING", "discovery", "done");

                if (wantWeb && pages.length === 0) throw new Error(`Discovery found no loadable pages at ${req.url}`);
            } finally {
                await session.close();
            }
            // Checkpoint: a stop or a failure from here on keeps what the crawl found (GenerationRequest.resume: Continue, or Retry of a failed run).
            if (summary.model) await saveCheckpoint(ctx, sink, { version: 1, stage: "discovered", model: summary.model, specBaseTrusted, accessReach, apiAccess, apiLists });
        }
        throwIfAborted(ctx.signal);

        // ── 2-3. UNDERSTANDING + PLANNING (LLM, web) ──────────────────────────
        let scenarios: Scenario[] = [];
        /** The ids of the job's requirements, as the planner keeps them: an expected result naming one its scenario covers is stated (author.ts statedSource). */
        let requirementIds: string[] = [];
        /** The job's requirements as parsed for planning (C5 invariants cite them); unset when planning did not parse them here. */
        let parsedRequirements: Requirement[] | undefined;
        let model: AppModel = summary.model!;
        const validatedScenarioIds = new Set<string>();
        /** Planned scenarios whose test ran in this job (passed or not). */
        const ranScenarioIds = new Set<string>();
        /** Whether the AI understanding step ran (site memory is only updated after it). */
        let analysed = Boolean(req.plan?.analysed);
        /** A stopped exploration whose AI reading of the application had finished: that reading is used again. */
        const understood = !req.plan && req.resume?.stage === "understood";
        /** Why planning failed, when it did after the understanding step answered. */
        let planningFailed: string | undefined;
        /** Why the AI could not read the application, when an AI model is set up but the understanding call failed. */
        let readingFailed: string | undefined;
        if (req.plan) {
            // The test ideas were planned and shown earlier; the person may have left some out.
            const left = new Set(req.excludeIdeas ?? []);
            // Test ideas for a phone app (M-01...) belong to the phone branch, never to the browser.
            scenarios = wantWeb ? req.plan.scenarios.filter((x) => !left.has(x.scenarioId) && !/^M-\d+$/.test(x.scenarioId)) : [];
            // Parsed in the plan job: without them no expected result citing a requirement is stated here (row 234).
            requirementIds = req.plan.requirementIds ?? [];
            // The project's testing agents may have dropped the Test Case Generation Agent since the plan was made: its ideas are left out.
            if (req.functionalTests === false && scenarios.length) {
                ctx.emit({ stage: "planning", kind: "functional_tests_off", message: `No functional test cases are created: this project's testing agents do not include the Test Case Generation Agent any more, so the plan's ${scenarios.length} test idea(s) are left out.` });
                scenarios = [];
            }
            if (analysed) memory.analysed(model);
            await sink.counters({ journeysIdentified: model.journeys.length, scenariosPlanned: scenarios.length });
            await sink.phase("ANALYZING", "understanding", analysed ? "done" : "skipped");
            await sink.phase("PLANNING", "planning", analysed ? "done" : "skipped");
        } else if (wantWeb && pages.length > 0 && req.aiReadingOptional) {
            // A rule-based agent's checks use only each page's type, to pick the pages (a11y/specs.ts selectKeyPages): the crawl gives one
            // (discovery/crawler.ts classifyPage), and a page unchanged since an earlier AI reading keeps that reading's type, at no cost.
            // So no understanding call: no AI key needed, no tokens spent. Journeys are not asked for; no check uses them.
            const reuse = explorationReuseOn(ctx.config) && !req.fullExploration ? memory.reusable(model) : undefined;
            if (reuse?.pages.size) model = { ...model, pages: model.pages.map((p) => ({ ...p, ...reuse.pages.get(p.path) })) };
            summary.model = model;
            ctx.emit({ stage: "analysis", kind: "understanding_skipped", message: "The pages were not sent to the AI: these checks are rules, and the pages to check are chosen from what the crawl found." });
            await sink.phase("ANALYZING", "understanding", "skipped");
            await sink.phase("PLANNING", "planning", "skipped");
        } else if (wantWeb && pages.length > 0) {
            try {
                await sink.phase("ANALYZING", "understanding", "running");
                memory.noteCrawl(model);
                if (understood) {
                    ctx.emit({ stage: "analysis", kind: "understanding_resumed", message: `The earlier run had already read the application (${model.journeys.length} user journeys): that reading is used, not asked for again.` });
                } else {
                    const { siteType: _s, purpose: _p, features: _f, journeys: _j, ...base } = model;
                    // Exploration reuse (memory/reuse.ts): pages unchanged since the last exploration are not sent to the AI again.
                    const reuse = explorationReuseOn(ctx.config) && !req.fullExploration ? memory.reusable(model) : undefined;
                    if (req.fullExploration && memory.hasPrevious) ctx.emit({ stage: "analysis", kind: "full_exploration", message: "Exploring every page again, as asked: nothing is reused from the last exploration." });
                    if (reuse?.pages.size) ctx.emit({ stage: "analysis", kind: EVENT_PAGES_REUSED, message: reuseMessage(reuse, model.pages.length), data: { pages: reuse.pages.size, of: model.pages.length } });
                    model = await analyzeApplication(ctx, base, { memory: memory.context("understanding", model.pages.map((p) => p.path)), notes: req.siteNotes, digestElementsPerPage: levelSettings(req).digestElementsPerPage, ...(reuse?.pages.size ? { reuse } : {}), ...(req.pageUnderstanding === false ? { linkSteps: false } : {}) });
                }
                memory.analysed(model);
                analysed = true;
                summary.model = model;
                await sink.saveModel(model);
                await sink.counters({ journeysIdentified: model.journeys.length });
                await sink.phase("ANALYZING", "understanding", "done");
                throwIfAborted(ctx.signal);
                // Checkpoint: a stop or a failure from here on keeps the AI's reading of the application too.
                if (!understood) await saveCheckpoint(ctx, sink, { version: 1, stage: "understood", model, specBaseTrusted, accessReach, apiAccess, apiLists });

                await sink.phase("PLANNING", "planning", "running");
                const warningsBefore = summary.errors.length;
                const requirements = req.requirements ? await parseRequirements(ctx, req.requirements.text) : undefined;
                requirementIds = requirements?.map((r) => r.id) ?? [];
                parsedRequirements = requirements;
                if (req.requirements) {
                    ctx.emit({ stage: "planning", kind: "requirements_parsed", message: `${requirements!.length} requirements extracted from ${req.requirements.name}` });
                }
                // The project's testing agents leave out the Test Case Generation Agent: no journeys are planned, only the checks run.
                if (req.functionalTests === false) ctx.emit({ stage: "planning", kind: "functional_tests_off", message: "No functional test cases are planned: this project's testing agents do not include the Test Case Generation Agent." });
                const handOver = handOverTo().map((a) => a.name);
                scenarios =
                    req.functionalTests === false
                        ? []
                        : await planScenarios(ctx, model, {
                              maxScenarios: req.maxScenarios,
                              hasCredentials: Boolean(creds && authState.loggedIn),
                              scope: req.scope,
                              requirements,
                              memory: memory.context("planning", model.pages.map((p) => p.path)),
                              notes: req.siteNotes,
                              ...(req.appKnowledge ? { knowledge: req.appKnowledge } : {}),
                              digestElementsPerPage: levelSettings(req).digestElementsPerPage,
                              roles: req.roles?.map((r) => r.name),
                              roleDifferences: roleDifferences(accessReach),
                              ...(handOver.length ? { handOver } : {}),
                              warnings: summary.errors,
                              ...(testData ? { testData: { tag: testData.tag } } : {}),
                              allowPurchases: dataChanges,
                              writtenCases: req.planOnly === true,
                          });
                // A planning call that did not finish is said as a warning when the others answered (planner.ts).
                if (summary.errors.length > warningsBefore) planningFailed = summary.errors[summary.errors.length - 1];
                await sink.counters({ scenariosPlanned: scenarios.length });
                if (requirements?.length) {
                    const coverage = requirementsCoverage(requirements, scenarios);
                    await sink.counters({ requirementsTotal: requirements.length, requirementsCovered: coverage.covered.length });
                    for (const u of coverage.uncovered) {
                        ctx.emit({ stage: "planning", kind: "requirement_uncovered", level: "warn", message: `${u.id} not covered by any scenario: ${u.text.slice(0, 160)}` });
                    }
                    await sink.saveTextArtifact(
                        "requirements-coverage",
                        "requirements-coverage.json",
                        JSON.stringify({ document: req.requirements!.name, requirements, ...coverage, scenarios: scenarios.map((s) => ({ scenarioId: s.scenarioId, title: s.title, requirements: s.requirements })) }, null, 2),
                    );
                }
                await sink.phase("PLANNING", "planning", "done");
            } catch (err) {
                // Stopped while reading or planning: that is a stop, not a failed stage (the job ends cancelled, and a continue carries on).
                if (ctx.signal?.aborted) throw err;
                const msg = err instanceof Error ? err.message : String(err);
                // A reached AI limit is reported in its own plain words (see engine/llm/usage.ts), not as a failure of the analysis.
                if (analysed) planningFailed = msg;
                // No AI model or key on purpose keeps today's way (checks only); a model that is set up but failed to read the app fails the job.
                // A reached AI limit is not a failed reading: the job stops with the limit's own words (the usage meter's stop).
                else if (!(err instanceof LlmNotConfiguredError || (err instanceof Error && err.name === "LlmNotConfiguredError")) && !isBudgetExceeded(err)) readingFailed = msg;
                summary.errors.push(isBudgetExceeded(err) ? msg : readingFailed && req.aiReadingOptional ? `AI understanding unavailable: ${msg}` : `Web analysis/planning failed: ${msg}`);
                ctx.emit({ stage: "analysis", kind: "stage_failed", level: isBudgetExceeded(err) ? "warn" : "error", message: msg });
                await sink.phase("ANALYZING", "understanding", "failed");
                await sink.phase("PLANNING", "planning", "failed");
            }
        } else {
            await sink.phase("ANALYZING", "understanding", "skipped");
            await sink.phase("PLANNING", "planning", "skipped");
        }
        throwIfAborted(ctx.signal);
        // An AI model is set up but reading the application failed: the job fails and says why, rather than ending with only its checks.
        if (readingFailed && !req.aiReadingOptional) throw new Error(`The application could not be read with AI: ${readingFailed.trim().replace(/\.+$/, "")}.`);
        // Functional test cases were wanted, planning failed and nothing was planned: the job fails and says why, rather than ending
        // with only its checks. An empty plan on purpose (functional test cases off) or one where nothing failed goes on as before.
        if (planningFailed && !scenarios.length && req.functionalTests !== false) {
            throw new Error(`No test ideas were planned because planning failed: ${planningFailed.trim().replace(/\.+$/, "")}.`);
        }

        // A plan-only run that explores by objectives (the Test Case Generation agent's, owner 2026-12-18) goes on to step 4a2 after its
        // plan, and to nothing else: the plan's ideas are not written and nothing else is made or run.
        const objectivesAfterPlan = req.planOnly === true && wantWeb && req.objectives === true;
        const planReady = async (): Promise<GenerationSummary> => {
            // What was learned is saved now: a plan run explores and understands as fully as any. Nothing was run, so journeys keep the
            // validated tests known before (a creation from this plan, or a person's Run, updates them).
            await memory.remember([]);
            // The person looks at the plan and chooses; nothing is generated or run until they do.
            await sink.phase("GENERATING", "generation", objectivesAfterPlan ? "done" : "skipped");
            await sink.phase("VALIDATING", "validation", "skipped");
            summary.plan = { version: 1, createdAt: new Date().toISOString(), model, scenarios, analysed, ...(requirementIds.length ? { requirementIds } : {}), specBaseTrusted, accessReach, apiAccess, apiLists, warnings: [...summary.errors] };
            await sink.counters({ llmInputTokens: ctx.llm.usage.inputTokens, llmOutputTokens: ctx.llm.usage.outputTokens });
            const made = summary.testsGenerated ? `Exploring by objectives saved ${summary.testsGenerated} test(s).` : "Nothing was created yet.";
            ctx.emit({ stage: "orchestration", kind: "plan_ready", message: `Plan ready: ${pages.length} pages, ${apis.length} API endpoints and ${scenarios.length} journeys planned. ${made}` });
            return summary;
        };
        if (req.planOnly && !objectivesAfterPlan) return planReady();

        // ── 4. GENERATION ─────────────────────────────────────────────────────
        await sink.phase("GENERATING", "generation", "running");
        const pending: TestUnderValidation[] = [];
        const handles = new Map<string, TestHandle>();
        /** Current script row per test, so executions always reference the script version that ran. */
        const scriptIds = new Map<string, string>();
        // The job's own tag (as validate-only.ts): its validation must not type the tag the writer already used (bench-seeded-9, "already exists").
        const renderCtx = { baseUrl: origin, apiBaseUrl: req.apiBaseUrl ?? (specBaseTrusted ? model.openApi?.baseUrl : undefined) ?? origin, deleteOps: deleteOperationsOf(model.apis), ...(req.siteNotes?.length ? { notes: req.siteNotes } : {}), runTag: makeRunTag() };

        /** What each new test was created with, so later additions (its strength) keep the rest. */
        const metas = new Map<string, Record<string, unknown>>();
        /** C5: the invariants kept for the probe, and the proposal's report for summary.layers. */
        let invariants: Invariant[] = [];
        let invariantReport: InvariantReport | undefined;
        /**
         * C10: the database layer, on when a person set up read-only access for this application (the benchmark's --db, or the project's
         * probe): its schema, the absence checks every data-changing test ends with, the run's remaining checks, and what was made.
         */
        const dbProbe = ctx.dbProbe ?? benchProbeFor(origin);
        let db: { schema: DbSchema; absence: Array<{ name: string; source?: string }>; budget: { left: number } } | undefined;
        let dbLayer: { checks: number } | { unavailable: string } | undefined = dbProbe ? { checks: 0 } : undefined;
        let dbTests = 0;
        /** The run's database checks left (DB_CHECKS_MAX in all), shared by the web tests' persistence checks and the API stage. */
        const dbBudget = { left: DB_CHECKS_MAX };
        let dbSchemaRead: Promise<DbSchema | undefined> | undefined;
        /** The schema for the web tests' persistence checks (C10 after a C4 write), read once; the API stage reports a failure to read it. */
        const dbSchemaOnce = () => (dbSchemaRead ??= dbProbe && dataChanges ? dbProbe.schema().catch(() => undefined) : Promise.resolve(undefined));
        /** T25: functional security checks made from what authoring captured, by title (one each), and the stored-markup tests left. */
        const securityMade = new Set<string>();
        /** A GET reader as the project's account: by its API credential, else signed in through the browser (undefined when that fails), else as a visitor. */
        const projectReader = async (): Promise<{ reader?: ProbeHttp; close(): Promise<void> }> => {
            const headers = cleanupHeaders({ apiToken: req.credentials?.apiToken || req.credentials?.oauth2 ? await resolveApiToken(ctx, req.credentials) : undefined, apiAuthHeader: req.credentials?.apiAuthHeader });
            if (Object.keys(headers).length || !creds) return { reader: fetchClient(renderCtx.apiBaseUrl, headers, req.cleanup?.fetch), close: async () => {} };
            const signed = await signedInRequests(ctx, browser, req.url, [{ name: "project", ...creds }]).catch(() => undefined);
            const viaBrowser = signed?.sessions.get("project");
            return { reader: viaBrowser ? requesterClient(viaBrowser, renderCtx.apiBaseUrl) : undefined, close: async () => void (await signed?.close()) };
        };
        let injectionLeft = INJECTION_TESTS_MAX;
        /** C3 list checks (identity/access.ts generateApiListSpecs): a failed one is a finding the cross-account hand-over names. */
        const listCheckKeys = new Set<string>();
        /** New tests per layer, for summary.layers (C12). */
        const layerTests: Partial<Record<Layer, number>> = {};
        const persistNew = async (spec: TestSpec, framework: Framework, validation: "PENDING" | "NEEDS_REVIEW", reason?: string, meta?: Record<string, unknown>) => {
            // Stopped: nothing more is created (the authoring agents and the checks below all come through here).
            throwIfAborted(ctx.signal);
            // Stored sign-in details only go to the application's own site: refused before anything is created.
            assertCredentialsStayHome(spec, renderCtx);
            // No written value or title holds one of the run's secrets (L12: a "wrong" password built from the real one).
            scrubSecretValues(spec, authoringSecretsOf(req));
            // Each check names what states its expectation (the API document, the test's requirement), so verification can tell stated from inferred.
            withStatedSources(spec, model.apis);
            // Which model version of the application the test was made from, when the exploration had one.
            if (req.appKnowledge) meta = { ...meta, modelVersion: req.appKnowledge.modelVersionId };
            meta = { ...meta, layer: layerOfSpec(spec) };
            // A test counts in every layer it checks: a read-back is an API test that also reads stored data back.
            for (const l of layersOfSpec(spec)) layerTests[l] = (layerTests[l] ?? 0) + 1;
            const h = await sink.createTest({ spec, framework, validation, reason, meta });
            // The host takes the key at save (another scenario may have saved under the one asked for): the spec, its script and
            // everything after go by the key the test was saved under.
            spec.testId = h.testId;
            handles.set(spec.testId, h);
            metas.set(spec.testId, meta ?? {});
            const script = renderWithAdapter(spec, framework, renderCtx);
            scriptIds.set(spec.testId, await sink.saveScript(h, script, true));
            await sink.counters({ testsGenerated: 1 }, true);
            summary.testsGenerated++;
            return h;
        };

        // Continuing a stopped creation (req.carry): what it made is used, never made again. A functional test it wrote is run here when it has
        // no result yet; a check is matched by its identity below, as the check generators come to it.
        const carriedChecks = new Map<string, CarriedTest[]>();
        let carriedRun = 0;
        /** Journeys written and left for a person to run (runTestCases not true), the carried ones included. */
        let notRun = 0;
        const runCarried = async (c: CarriedTest, extra: Partial<TestUnderValidation> = {}) => {
            if (c.hasResult) return;
            // A journey is written, not run, unless the creation asks (runTestCases): a carried one without a result stays "Not run yet".
            if (c.scenario && !runsTestCases(req)) return void notRun++;
            handles.set(c.spec.testId, c.handle);
            scriptIds.set(c.spec.testId, await sink.saveScript(c.handle, renderWithAdapter(c.spec, c.framework, renderCtx), true));
            pending.push({ spec: c.spec, framework: c.framework, ...(c.scenario ? { scenario: c.scenario } : {}), ...extra });
            carriedRun++;
        };
        for (const c of req.carry ?? []) {
            if (c.scenario) await runCarried(c);
            else carriedChecks.set(checkIdentity(c.spec), [...(carriedChecks.get(checkIdentity(c.spec)) ?? []), c]);
        }
        /** A check the stopped creation already made: true, and it is run when it has no result yet; false: create it. */
        const carried = async (d: object, extra: Partial<TestUnderValidation> = {}): Promise<boolean> => {
            if (!carriedChecks.size) return false;
            // The draft as a spec (its defaults filled in), as the stopped creation stored it.
            const same = carriedChecks.get(checkIdentity(TestSpecSchema.parse({ ...d, testId: "X-000" })));
            const c = same?.shift();
            if (!c) return false;
            await runCarried(c, extra);
            return true;
        };
        if (req.carry?.length) {
            const kept = req.carry.filter((c) => c.hasResult).length;
            ctx.emit({ stage: "generation", kind: "creation_resumed", message: `Continuing the stopped creation: its ${req.carry.length} test(s) are kept and not made again${req.carry.length - kept ? `; the ${req.carry.length - kept} without a result yet are run now` : ""}.`, data: { carried: req.carry.length, toRun: req.carry.length - kept } });
        }
        // The ideas this job writes, for the progress tree (web/src/features/explore/explore-tree.ts): each then starts and ends with an event.
        if (scenarios.length && !req.planOnly) ctx.emit({ stage: "generation", kind: "scenarios_queued", message: `${scenarios.length} test idea(s) to write`, data: { scenarios: scenarios.slice(0, 500).map((x) => ({ scenarioId: x.scenarioId, title: x.title })) } });
        /**
         * Row 235 (fix 2): the account a test is written as. A test that changes cart, orders or account state, and every objective
         * pursuit, is written as a newly registered account when row 229's conditions hold (explore/clean-account.ts cleanAuthoringPlan),
         * told that the account starts empty; otherwise, or when registering fails, as the shared account as before.
         */
        const authoringAccount = async (scenario: Scenario, o: { objective: boolean; roleAccount: boolean; signsInAsMain: boolean }): Promise<{ scenario: Scenario; credentials?: ReplayCredentials }> => {
            const signupPath = signupPathOf(model) ?? authState.signupPath;
            const plan = cleanAuthoringPlan({ scenario, ...o, dataChanges, ...(signupPath ? { signupPath } : {}), startingIds: startingIdsOf(model) });
            if (!plan.register) return { scenario };
            const r = await registerFreshAccount(browser, origin, plan.signupPath, { ...(authState.loginPath ? { loginPath: authState.loginPath } : {}), ...(req.siteNotes?.length ? { notes: req.siteNotes } : {}) }).catch((e: unknown) => ({
                ok: false as const,
                why: `registering failed: ${(e instanceof Error ? e.message : String(e)).split("\n")[0]!.slice(0, 200)}`,
            }));
            if (!r.ok) {
                ctx.emit({ stage: "generation", kind: "authoring_account", level: "warn", message: `${scenario.scenarioId}: written on the shared test account, because a new account could not be registered (${r.why}).`, data: { scenarioId: scenario.scenarioId, fresh: false } });
                return { scenario };
            }
            ctx.emit({ stage: "generation", kind: "authoring_account", message: `${scenario.scenarioId}: written as a newly registered account, so what it checks comes from its own steps.`, data: { scenarioId: scenario.scenarioId, fresh: true } });
            return { scenario: freshAccountScenario(scenario), credentials: r.credentials };
        };
        /**
         * T25 (C11) from what a test's writing captured: a GET that answered with a credential field becomes its own check, and a complete
         * workflow that saved typed text is tried again with markup in that text (at most INJECTION_TESTS_MAX a run).
         */
        const securityFromAuthoring = async (written: { title: string; steps: Step[]; testData: Record<string, string> }, outcome: Exclude<AuthorOutcome, { status: "blocked" }>, asAccount: ReturnType<typeof roleCredentials>) => {
            const calls = outcome.calls ?? [];
            if (!calls.length) return;
            const drafts = sensitiveFieldSpecs(sensitiveFields(calls), requirementList);
            if (outcome.status === "complete" && injectionLeft > 0) {
                const injection = storedInjectionSpec({ title: written.title, steps: written.steps, calls, requirements: requirementList, dataChanges, ...(written.testData.runTag ? { runTag: written.testData.runTag } : {}) });
                if (injection) {
                    injectionLeft--;
                    // The workflow's own test data goes with its steps.
                    const withData = { ...injection, testData: written.testData };
                    drafts.push(asAccount ? asRole(withData, asAccount.name) : withData);
                }
            }
            for (const d of drafts) {
                if (securityMade.has(d.title)) continue;
                securityMade.add(d.title);
                if (await carried(d)) continue;
                const web = d.kind === "web";
                const spec = TestSpecSchema.parse({ ...d, testId: await sink.nextTestKey(web ? "WEB" : "API") });
                await persistNew(spec, web ? "playwright" : "playwright-api", "PENDING", undefined, { security: "functional" });
                pending.push({ spec, framework: web ? "playwright" : "playwright-api" });
            }
        };
        /**
         * Saves what the test writer made of a scenario: a defect test with its candidate finding (S1, replayed twice in fresh browsers
         * without AI) for review, or a complete test for validation. Returns the saved test's key.
         */
        const keepOne = async (
            scenario: Scenario,
            outcome: Exclude<AuthorOutcome, { status: "blocked" }>,
            asAccount: ReturnType<typeof roleCredentials>,
            scenarioRules: KnowledgeRule[],
            /** In objective-driven exploration: asked before each replay without AI (counted against the session's actions, CP2 M-5); false skips it. */
            replayAllowed: (steps: number, what: string) => boolean = () => true,
        ): Promise<string> => {
            const key = await sink.nextTestKey("WEB");
            const written = toSpec(scenario, outcome, key);
            const spec = TestSpecSchema.parse(asAccount ? asRole(written, asAccount.name) : written);
            await securityFromAuthoring(written, outcome, asAccount);
            const meta = { model: ctx.llm.modelName, scenario, authoring: outcome.status, explanation: outcome.explanation, ...(outcome.observations?.length ? { visionObservations: outcome.observations } : {}) };
            // The leftover check (web/leftovers.ts, no AI): a test that still acts on or checks an item its own steps never added or opened,
            // after its second try, leans on what the account held. Saved for review, never validated, and never a finding.
            const leftovers = findLeftoverUse(written.steps, startingIdsOf(model), scenarioWords(scenario));
            if (leftovers.length) {
                const why = leftoverReason(leftovers);
                const h = await persistNew(spec, "playwright", "NEEDS_REVIEW", `${outcome.status === "defect" ? "Not reported as a finding" : "Not validated"}: ${why.replace(/\.$/, "")}. The test writer's account: ${outcome.explanation.trim().replace(/\.+$/, "").slice(0, 1_000)}.`, { ...meta, leftovers });
                summary.testsNeedingReview++;
                await sink.counters({ testsNeedingReview: 1 }, true);
                ctx.emit({ stage: "generation", kind: "depends_on_earlier_state", level: "warn", message: `${h.testId} ${spec.title}: saved for review; ${why}`, data: { testKey: h.testId, steps: leftovers.map((u) => u.step) } });
                return h.testId;
            }
            if (outcome.status === "defect") {
                // S1: a captured defect is replayed twice in fresh browsers (no AI), and the test carries its candidate finding.
                const capture = outcome.capture ?? "observed_only";
                // The captured check is the test's own fault (findings/expectation.ts, no AI): a test to fix, never a finding.
                const notReported = async (fault: string) => {
                    const h = await persistNew(spec, "playwright", "PENDING", undefined, { ...meta, capture, ...(outcome.capturedCheck ? { capturedCheck: outcome.capturedCheck } : {}) });
                    await sink.updateTest(h, { validation: "FAILED_VALIDATION", reason: `Not reported as a finding: ${fault.replace(/\.+$/, "")}. The test writer's account: ${outcome.explanation.trim().replace(/\.+$/, "").slice(0, 1_000)}.` });
                    summary.testsFailedValidation++;
                    await sink.counters({ testsFailedValidation: 1 }, true);
                    ctx.emit({ stage: "generation", kind: "defect_unverified", level: "warn", message: `${h.testId} ${spec.title}: not reported as a finding; ${fault}`, data: { testKey: h.testId, capture, failedStep: null } });
                    return h.testId;
                };
                const fault = capture === "captured" ? authoredCheckFault(spec, outcome.capturedCheck) : undefined;
                if (fault) return notReported(fault);
                const replayed = {
                    steps: written.steps,
                    testData: written.testData,
                    ...(outcome.status === "defect" && outcome.capturedCheck ? { capturedSource: outcome.capturedCheck.source, capturedObserved: outcome.capturedCheck.observed } : {}),
                    ...(asAccount ? { credentials: asAccount.credentials } : creds && authState.loggedIn ? { credentials: creds } : {}),
                    // A hand-off or mailbox test replays its continueAs and email steps as the writer ran them (workflows-3, workflows-8).
                    ...(written.steps.some((s) => s.action === "continueAs") ? { accounts: switchableAccounts(req.roles, creds) } : {}),
                    // A continueAs reads an emailed sign-in code from it too.
                    ...(ctx.testMailbox && written.steps.some((s) => s.action === "email" || s.action === "continueAs") ? { mailbox: ctx.testMailbox.source } : {}),
                };
                // An observed-only defect test holds only steps that passed while authoring: replayed once (no AI), a step it stops at means
                // the test cannot pass its own steps, so it is a broken test, not a finding. Saved as a failed test, without a candidate finding.
                // A replay that throws or cannot start did not pass either (N-9): the test is not reported as a finding, and the reason says why.
                const replaySecrets = [replayed.credentials?.password ?? "", replayed.credentials?.totpSecret ?? "", ...(replayed.accounts ?? []).map((a) => a.password)].filter(Boolean);
                // Row 229 (1b): a replay that signs in as the main account does so as a newly registered account, when the project allows
                // tests that change data and the exploration found a sign-up page (explore/clean-account.ts); otherwise it runs on the shared
                // account and its verdict says it was not checked on clean state (never independent / high).
                const signupPath = signupPathOf(model) ?? authState.signupPath;
                const cleanPlan = cleanReplayPlan({ steps: written.steps, roleAccount: Boolean(asAccount), dataChanges, ...(signupPath ? { signupPath } : {}), startingIds: startingIdsOf(model) });
                const prepare = replayAccountPreparer(cleanPlan, () =>
                    registerFreshAccount(browser, origin, signupPath ?? "/", { ...(authState.loginPath ? { loginPath: authState.loginPath } : {}), ...(req.siteNotes?.length ? { notes: req.siteNotes } : {}) }),
                );
                const ownAllowed = capture !== "observed_only" || replayAllowed(written.steps.length, "the replay of the test's own steps");
                // Row 213: the exploration's limits refused the replay that checks it, so it is unverified: saved for review, not a finding.
                if (!ownAllowed) {
                    const h = await persistNew(spec, "playwright", "NEEDS_REVIEW", "Not reported as a finding: the exploration's limits did not allow the replay that checks it", { ...meta, capture });
                    summary.testsNeedingReview++;
                    await sink.counters({ testsNeedingReview: 1 }, true);
                    ctx.emit({
                        stage: "generation",
                        kind: "defect_unverified",
                        level: "warn",
                        message: `${h.testId} ${spec.title}: not reported as a finding; the exploration's limits did not allow the replay of its own steps`,
                        data: { testKey: h.testId, capture, failedStep: null },
                    });
                    return h.testId;
                }
                // Row 173: where a replay stops (or, for the own-steps replay, its last page), a picture with the secret fields covered (as the
                // Explorer view's) is kept as the finding's evidence. Taken in the replay's own fresh browser: nothing of the tool is on the page.
                const shoot = sink.saveImageArtifact ? findingShooter(sink.saveImageArtifact.bind(sink), authoringSecretsOf(req), key) : undefined;
                const own: (IndependenceReplay & { screenshot?: string }) | undefined =
                    capture === "observed_only"
                        ? await replayOwnSteps(browser, origin, replayed, { prepare, ...(shoot ? { shoot } : {}) }).catch((e: unknown) => {
                              let m = (e instanceof Error ? e.message : String(e)).split("\n")[0]!.trim().slice(0, 300);
                              for (const s of replaySecrets) m = m.split(s).join("***");
                              return { label: "Replay of the saved test in a fresh browser", outcome: "error" as const, summary: `the replay threw: ${m}` };
                          })
                        : undefined;
                if (own && own.outcome !== "passed") {
                    const why = own.outcome === "failed" ? `the saved test did not pass a replay of its own steps (${own.summary.replace(/\.+$/, "")})` : `the replay of the saved test's own steps could not be run (${own.summary.replace(/\.+$/, "")})`;
                    const h = await persistNew(spec, "playwright", "PENDING", undefined, { ...meta, capture, ownReplay: own });
                    await sink.updateTest(h, {
                        validation: "FAILED_VALIDATION",
                        reason: `Not reported as a finding: ${why}, so it does not show the problem the test writer reported: ${outcome.explanation.trim().replace(/\.+$/, "").slice(0, 1_000)}.`,
                    });
                    summary.testsFailedValidation++;
                    await sink.counters({ testsFailedValidation: 1 }, true);
                    ctx.emit({
                        stage: "generation",
                        kind: "defect_unverified",
                        level: "warn",
                        message: `${h.testId} ${spec.title}: not reported as a finding; ${own.outcome === "failed" ? `its saved test stopped at step ${own.failedStep} when replayed on its own` : "the replay of its own steps could not be run"}`,
                        data: { testKey: h.testId, capture, failedStep: own.failedStep ?? null },
                    });
                    return h.testId;
                }
                const checked: IndependenceCheck =
                    // Two fresh replays of the saved steps.
                    capture === "captured" && replayAllowed(2 * written.steps.length, "the two fresh replays of the independence check")
                        ? await checkIndependence(browser, origin, replayed, { prepare, ...(shoot ? { shoot } : {}) }).catch(() => ({ independence: "not_run" as const, replays: [] }))
                        : { independence: "not_run" as const, replays: [] };
                // The pages the replays loaded: a page the test opened that answered 404 at the captured check is the test's fault too.
                const pageFault = "attempts" in checked && checked.attempts ? authoredCheckFault({ ...spec, steps: written.steps }, outcome.capturedCheck, checked.attempts) : undefined;
                if (pageFault) return notReported(pageFault);
                // No picture yet (an observed-only test, or the independence check did not run or kept none): the own-steps replay's, else one
                // more replay of the saved steps that only takes it, when the exploration's limits allow it.
                const picture = checked.screenshots?.length
                    ? undefined
                    : (own?.screenshot ??
                      (shoot && capture === "captured" && replayAllowed(written.steps.length, "the replay that takes the finding's picture")
                          ? (await replayOwnSteps(browser, origin, replayed, { prepare, shoot }).catch(() => undefined))?.screenshot
                          : undefined));
                const independence = picture ? { ...checked, screenshots: [picture] } : checked;
                const found = defectFinding({ scenario, rules: scenarioRules, requirementIds, outcome, capture, independence, stepCount: spec.steps.length, modelVersion: req.appKnowledge?.modelVersionId ?? null, knowledge: req.appKnowledge });
                // What the API's own answers say about an amount the failing check expects (findings/expectation.ts, read at verification).
                const apiAmount = apiOnAmount(written.steps, outcome.capturedCheck?.source, outcome.calls);
                const defectMeta = { ...meta, capture, ...(outcome.capturedCheck ? { capturedCheck: outcome.capturedCheck } : {}), ...(found.finding ? { finding: found.finding } : {}), ...(apiAmount ? { apiAmount } : {}) };
                const saved = (await persistNew(spec, "playwright", "NEEDS_REVIEW", `The application did not behave as expected: ${outcome.explanation.trim().replace(/\.+$/, "")}. ${found.basis}`, defectMeta)).testId;
                if (!found.finding) ctx.emit({ stage: "generation", kind: "finding_invalid", level: "warn", message: `${saved} ${spec.title}: its candidate finding could not be built (${found.problem}); the test is saved for review without it.` });
                summary.testsNeedingReview++;
                await sink.counters({ testsNeedingReview: 1 }, true);
                ctx.emit({
                    stage: "generation",
                    kind: "possible_defect",
                    level: "warn",
                    message: `${saved} ${spec.title}: ${outcome.explanation}`,
                    data: { scenarioId: scenario.scenarioId, testId: saved, testKey: saved, capture, confidence: found.confidence, independence: independence.independence, source: found.source },
                });
                return saved;
            }
            // C10 after a C4 write: what the page saved is in the database (the test's own typed values only).
            const dbSchema = outcome.calls?.length ? await dbSchemaOnce() : undefined;
            const stored = dbSchema ? webPersistenceChecks(spec.steps, outcome.calls!, dbSchema, dbBudget) : [];
            if (stored.length) {
                spec.steps = [...spec.steps, ...stored];
                if (dbLayer && "checks" in dbLayer) dbLayer.checks += stored.length;
                dbTests++;
            }
            await persistNew(spec, "playwright", "PENDING", undefined, meta);
            // Written, not run, unless the request asks (runTestCases, evaluation only): the same rule for an objective's pursuit.
            if (!runsTestCases(req)) notRun++;
            else pending.push({ spec, framework: "playwright", scenario, ...(scenarioRules.length ? { rules: scenarioRules } : {}), ...(requirementIds.length ? { requirementIds } : {}) });
            ctx.emit({ stage: "generation", kind: "script_generated", message: `${spec.testId} ${spec.title} (${spec.steps.length} steps)`, data: { scenarioId: scenario.scenarioId, testId: spec.testId } });
            return spec.testId;
        };
        /** keepOne, and a UI–API disagreement beside the writer's own defect as a test of its own (web/author.ts `correlation`). */
        const keepAuthored = async (...args: Parameters<typeof keepOne>): Promise<string> => {
            const key = await keepOne(...args);
            const [scenario, outcome, ...rest] = args;
            if (outcome.status === "defect" && outcome.correlation) await keepOne(scenario, outcome.correlation, ...rest);
            return key;
        };

        /** The job's requirements (C5 invariants, C10 rules and C11 checks cite them). */
        const requirementList = parsedRequirements ?? (req.requirements ? parseRequirementsDeterministic(req.requirements.text) : []);

        // C7 (4b0b): the state models, and the project's account's records they check, read before any test below can move one (a test
        // that finds BS-05 cancels the Shipped order it opened, and the check would then be written for Cancelled).
        const states = !req.planOnly && wantApi && req.apiTests !== false && dataChanges ? stateModels(apis, req.appKnowledge?.objectiveInputs?.transitions ?? []) : [];
        let listedBefore: ProbeHttp | undefined;
        // Only as the project's account: a visitor has no records of its own to check.
        if (states.some((sm) => sm.list) && (creds || req.credentials?.apiToken || req.credentials?.oauth2 || req.credentials?.apiAuthHeader)) {
            const p = await projectReader();
            try {
                listedBefore = p.reader ? await listedRecords(states, p.reader) : undefined;
            } catch {
                listedBefore = undefined;
            } finally {
                await p.close();
            }
        }

        // 4a. Web: author every scenario in a real browser, one agent run per scenario (a plan's ideas wait for the person's choice).
        if (scenarios.length && !req.planOnly) {
            // One lane per account: scenarios that sign in as the same account share its state on the server (cart, discount,
            // profile), so they are written one at a time; signed-out ones and other accounts' run beside them, up to CONCURRENCY.
            const laneOf = (scenario: Scenario): string | undefined => scenarioAccountLane(scenario, roleCredentials(scenario, req.roles, creds?.username)?.name, Boolean(creds && authState.loggedIn));
            // A hand-over holds the lane of each of its accounts.
            const lanes = mergeLanes(scenarios.map((s) => (s.handOver ? s.handOver.map((p) => roleLane(p.account)) : [laneOf(s)])));
            const sharing = lanes.filter((l, _, all) => l !== undefined && all.filter((o) => o === l).length > 1).length;
            if (sharing) ctx.emit({ stage: "generation", kind: "account_lanes", message: `${sharing} scenarios that sign in as the same account are written one at a time` });
            const results = await mapLanes(scenarios, ctx.config.CONCURRENCY, (_s, i) => lanes[i], async (scenario) => {
                throwIfAborted(ctx.signal);
                ctx.emit({ stage: "generation", kind: "scenario_started", message: `${scenario.scenarioId} ${scenario.title}`, data: { scenarioId: scenario.scenarioId } });
                const runId = await sink.startAgentRun("web-authoring", `${scenario.scenarioId} ${scenario.title}`);
                try {
                    // A role scenario is written signed in as its own test account, and its script runs as that account.
                    const asAccount = scenario.handOver ? undefined : roleCredentials(scenario, req.roles, creds?.username);
                    // A hand-over signs in only with continueAs, as the project's own accounts (never a newly registered one the other knows nothing of).
                    const accounts = scenario.handOver ? handOverTo().filter((a) => scenario.handOver!.some((p) => p.account === a.name)) : [];
                    const missing = scenario.handOver?.find((p) => !accounts.some((a) => a.name === p.account));
                    const scenarioRules = rulesForScenario(scenario, req.appKnowledge);
                    const as = scenario.handOver ? { scenario } : await authoringAccount(scenario, { objective: false, roleAccount: Boolean(asAccount), signsInAsMain: laneOf(scenario) === "main" });
                    const outcome: AuthorOutcome = missing ? { status: "blocked", steps: [], testData: {}, explanation: dataChanges ? `It needs the test account “${missing.account}”, which is not set up or could not sign in. Check it in Settings → Sign-in, then create the test again.` : "It changes data as more than one person, and this project does not allow tests that change data." } : await authorWebSpec({
                        ctx,
                        browser,
                        baseUrl: origin,
                        model,
                        scenario: as.scenario,
                        ...(accounts.length ? { accounts } : {}),
                        credentials: scenario.handOver ? undefined : as.credentials ?? (asAccount ? asAccount.credentials : creds && authState.loggedIn ? creds : undefined),
                        onAction: (a) => sink.agentAction(runId, a),
                        vision: wantVision,
                        maxSteps: levelSettings(req).authoringMaxSteps,
                        review: true,
                        retryBlocked: true,
                        leftoverCheck: true,
                        ...(testData ? { testData } : {}),
                        allowPurchases: dataChanges,
                        readOnly: !dataChanges,
                        ...(req.siteNotes?.length ? { notes: req.siteNotes } : {}),
                        ...(scenarioRules.length ? { rules: scenarioRules } : {}),
                        ...(requirementIds.length ? { requirementIds } : {}),
                        // Masking only: what the application shows the AI is cleaned of every secret of the run, not just the sign-in password.
                        secrets: authoringSecretsOf(req),
                    });
                    await sink.finishAgentRun(runId, outcome.status, outcome.explanation);
                    if (outcome.status === "blocked") {
                        await sink.counters({ scenariosSkipped: 1 }, true);
                        // Planned coverage was not delivered, so the job must not report COMPLETED.
                        summary.errors.push(`Scenario ${scenario.scenarioId} "${scenario.title}" could not be authored`);
                        ctx.emit({ stage: "generation", kind: "scenario_skipped", level: "warn", message: `${scenario.scenarioId} "${scenario.title}" could not be authored: ${outcome.explanation}`, data: { scenarioId: scenario.scenarioId, title: scenario.title, reason: outcome.explanation } });
                        return;
                    }
                    await keepAuthored(as.scenario, outcome, asAccount, scenarioRules);
                } catch (err) {
                    await sink.finishAgentRun(runId, "error", err instanceof Error ? err.message : String(err));
                    throw err;
                }
            });
            // Stopped while writing: the ideas the stop came before were not skipped or failed, they were not reached (a continue writes them).
            throwIfAborted(ctx.signal);
            for (const r of results) {
                if (!r.ok) {
                    await sink.counters({ scenariosSkipped: 1 }, true);
                    const msg = r.error instanceof Error ? r.error.message : String(r.error);
                    if (isBudgetExceeded(r.error)) {
                        // One line for the whole job, however many scenarios were still waiting when the limit was reached.
                        if (!summary.errors.includes(msg)) summary.errors.push(msg);
                        ctx.emit({ stage: "generation", kind: "scenario_skipped", level: "warn", message: `${r.item.scenarioId} was not authored: ${msg}`, data: { scenarioId: r.item.scenarioId, title: r.item.title, reason: msg } });
                        continue;
                    }
                    summary.errors.push(`Authoring "${r.item.title}": ${msg}`);
                    ctx.emit({ stage: "generation", kind: "scenario_failed", level: "error", message: `${r.item.scenarioId}: ${msg}`, data: { scenarioId: r.item.scenarioId, title: r.item.title, reason: msg } });
                }
            }
        }

        // 4a2. Objective-driven exploration (Phase 3, only when asked): the objectives of the application's model, one operator at a
        // time, written by the test writer inside the level's session budgets. Objectives and budgets are fixed here, before any page of
        // the session is read; the loop (explore/loop.ts) counts actions and AI calls itself and ends the session with one stop reason.
        if (wantWeb && req.objectives === true) {
            let inputs = req.appKnowledge?.objectiveInputs;
            // A project's first run: its application's analysis is saved only after the run, so the objectives come from what this run
            // explored (its pages' forms; the journeys it found as pages to explore only), as that analysis would make them.
            if (!inputs) {
                try {
                    inputs = explorationObjectiveInputs(model);
                } catch (e) {
                    ctx.emit({ stage: "generation", kind: "objectives_unavailable", level: "warn", message: `Exploring by objectives was skipped: the objectives could not be made from what this run explored (${e instanceof Error ? e.message : String(e)}).` });
                }
            }
            if (inputs) {
                const knowledge = { modelVersionId: "", rules: [], workflows: [], ...req.appKnowledge, objectiveInputs: inputs };
                const lv = levelSettings(req);
                const b = lv.exploration;
                const dataOperators = req.dataOperators === true && dataChanges;
                const requiresAuth = Boolean(creds && authState.loggedIn);
                // The project's own sign-in and its test accounts, two people or more: a pursuit may hand off between them (workflows-3).
                const accounts = requiresAuth ? switchableAccounts(req.roles, creds) : [];
                const built = objectivePursuits(knowledge, { maxObjectives: b.objectives, steps: lv.authoringMaxSteps, perObjective: b.perObjective, dataChanges, dataOperators, requiresAuth, accounts: accounts.map((a) => a.name), ...(req.exploredObjectives ? { explored: req.exploredObjectives } : {}) });
                const budgets = sessionBudgets(b, built.pursuits.length, built.objectives.length);
                ctx.emit({
                    stage: "generation",
                    kind: "objectives_planned",
                    message: `${built.objectives.length} objective(s) to explore as ${built.pursuits.length} pursuit(s); ${built.skipped.length} operator(s) not run${built.overCap ? `; ${built.overCap} objective(s) over the session's limit of ${b.objectives}` : ""}.`,
                    data: { objectives: built.objectives.length, pursuits: built.pursuits.length, skipped: built.skipped.length, overCap: built.overCap, budgets: { ...budgets, steps: lv.authoringMaxSteps } },
                });
                // The run's own AI counter: every call the test writer makes in this stage goes through `gatedLlm` and is counted there.
                const calls = { n: 0 };
                // The tests this stage saved, for the coverage record.
                const saved: CoverageTest[] = [];
                const tokensNow = () => explorationTokens(ctx.llm);
                const pursue = async (p: ObjectivePursuit, loop: ObjectiveContext): Promise<ObjectiveRun<PursuitResult>> => {
                    const startedAt = Date.now();
                    const tokensAt = tokensNow();
                    const gate = () => {
                        const stop = loop.check();
                        if (stop) throw new ExplorationStopped(`The session stopped (${stop}).`);
                        if (loop.signal.aborted) throw new ExplorationStopped("The exploration ended this pursuit.");
                        if (Date.now() - startedAt >= p.objective.budget.minutes * 60_000) throw new ObjectiveLimitReached(`The objective's time limit of ${p.objective.budget.minutes} minutes was reached.`);
                        if (tokensNow() - tokensAt >= p.objective.budget.tokens) throw new ObjectiveLimitReached(`The objective's limit of ${p.objective.budget.tokens} AI tokens was reached.`);
                        calls.n += 1;
                    };
                    const signal = ctx.signal ? AbortSignal.any([ctx.signal, loop.signal]) : loop.signal;
                    // The run's own sign-in page (where the engine signed in): its sign-in form may be submitted again by every pass.
                    const tracker = actionTracker(new URL(p.scenario.startPath, origin).href, authoringSecretsOf(req), requiresAuth && authState.loginPath ? { signInPath: authState.loginPath } : {});
                    // Asked before each action reaches the application (CP2 H-2): a refused one is not performed. Every pass of the pursuit
                    // (a review's fix, the leftover redo) starts its own repeat and depth tracking; the session's totals are shared (M-5).
                    // The request bound is the pursuit's, across every pass (CP3b R-2).
                    const actionGate: ActionGate = {
                        before: (a) => loop.act(tracker.before(a)),
                        request: (target) => tracker.request(target),
                        limitReached: () => tracker.limitReached(),
                        signedIn: (s) => tracker.signedIn(s),
                        after: (a) => tracker.after(a),
                        freshPass: (start) => {
                            tracker.freshPass(start);
                            loop.freshPass();
                        },
                        replay: (steps, what) => loop.replay(steps, what).allowed,
                    };
                    const rules = p.objective.kind === "rule" ? usableRules(knowledge.rules).filter((r) => r.ref === p.objective.source.ref) : rulesForScenario(p.scenario, knowledge);
                    const runId = await sink.startAgentRun("web-authoring", `${p.scenario.scenarioId} ${p.scenario.title}`);
                    // A page only another test account reached: the pursuit signs in as that account, and its test runs as it (asRole).
                    const accountName = requiresAuth ? pursuitAccount(pursuitPaths(p, knowledge.objectiveInputs!), knowledge.objectiveInputs!.accountPages ?? [], req.roles, creds?.username) : undefined;
                    const roleAs = accountName ? roleCredentials({ role: accountName }, req.roles, creds?.username) : undefined;
                    // A hand-off is written on the project's own accounts, never a newly registered one: "main" is then the same person while
                    // writing, validating and replaying, and the other account can see what it did (a manager has no stranger in their team).
                    const as = p.handOff ? { scenario: p.scenario } : await authoringAccount(p.scenario, { objective: true, roleAccount: Boolean(roleAs), signsInAsMain: requiresAuth && !roleAs });
                    let outcome: AuthorOutcome;
                    let written = as.scenario;
                    // The objective's step budget holds across every pass of this pursuit, not per pass (CP2 M-5).
                    const stepBudget = { left: Math.min(lv.authoringMaxSteps, p.objective.budget.steps) };
                    try {
                        const write = (scenario: Scenario, credentials: ReplayCredentials | undefined) => authorWebSpec({
                            ctx: { ...ctx, llm: gatedLlm(ctx.llm, gate), signal },
                            browser,
                            baseUrl: origin,
                            model,
                            scenario,
                            credentials,
                            onAction: (a) => sink.agentAction(runId, a),
                            gate: actionGate,
                            stepBudget,
                            vision: wantVision,
                            maxSteps: Math.min(lv.authoringMaxSteps, p.objective.budget.steps),
                            review: true,
                            leftoverCheck: true,
                            ...(testData ? { testData } : {}),
                            allowPurchases: dataChanges,
                            ...(req.siteNotes?.length ? { notes: req.siteNotes } : {}),
                            ...(rules.length ? { rules } : {}),
                            secrets: authoringSecretsOf(req),
                            ...(p.handOff ? { accounts } : {}),
                        });
                        const shared = { scenario: p.scenario, credentials: roleAs?.credentials ?? (requiresAuth ? creds : undefined) };
                        const r = await writeFreshThenShared(p, as, shared, write, () => loop.signal.aborted);
                        ({ outcome, scenario: written } = r);
                        if (r.retried) ctx.emit({ stage: "generation", kind: "authoring_account", message: `${p.scenario.scenarioId}: not finished as a newly registered account, so written again on the shared test account, not checked on clean state.`, data: { scenarioId: p.scenario.scenarioId, fresh: false } });
                    } catch (err) {
                        const msg = err instanceof Error ? err.message : String(err);
                        await sink.finishAgentRun(runId, "error", msg);
                        // Ended by the loop or by the objective's own limits: an ended pursuit, not a broken environment.
                        const ended = endedPursuit(err, loop.signal.aborted);
                        if (ended) return ended;
                        if (isBudgetExceeded(err) && !summary.errors.includes(msg)) summary.errors.push(msg);
                        return { status: "environment_failure", reason: msg };
                    }
                    await sink.finishAgentRun(runId, outcome.status, outcome.explanation);
                    const unsaved = unsavedPursuit(outcome, p, loop.signal.aborted);
                    if (unsaved?.status === "writer_stopped" && unsaved.reason === OPERATOR_NOT_APPLIED) {
                        ctx.emit({ stage: "generation", kind: "operator_not_applied", level: "warn", message: `${p.scenario.scenarioId}: the recorded steps do not apply the operator "${p.operator}", so no test was saved for it.` });
                        return unsaved;
                    }
                    // A blocked outcome always comes back unsaved; the second test only narrows the type for keepAuthored.
                    if (unsaved || outcome.status === "blocked") {
                        ctx.emit({ stage: "generation", kind: "objective_not_written", message: `${p.scenario.scenarioId}: no test was saved (${loop.signal.aborted ? "the exploration ended this pursuit" : outcome.explanation}).` });
                        return unsaved!;
                    }
                    const testKey = await keepAuthored(written, outcome, roleAs, rules, actionGate.replay);
                    saved.push({ objective: { id: p.objective.id, operator: p.operator }, steps: outcome.steps });
                    return { status: "completed", result: { applied: true, authoring: outcome.status, testKey } };
                };
                const session = await runExploration<ObjectivePursuit, PursuitResult>({
                    objectives: built.pursuits,
                    budgets,
                    runObjective: pursue,
                    now: Date.now,
                    usage: () => ({ aiCalls: calls.n, tokens: tokensNow() }),
                    // Each pursuit's test writer opens a new browser context of its own; the reset checks the browser is still there.
                    reset: async () => {
                        if (!browser.isConnected()) throw new Error("The browser is no longer running.");
                    },
                    ...(ctx.signal ? { cancel: ctx.signal } : {}),
                    // Row 173: the run page's live list. Ids and operator names only: no page text, no prompts.
                    onPursuit: (p, done) => {
                        const data = { objectiveId: p.objective.id, operator: p.operator, ...(done ? { outcome: done.status } : {}) };
                        ctx.emit({ stage: "generation", kind: done ? "objective_finished" : "objective_started", message: `${p.objective.id} ${p.operator}: ${done ? `finished (${done.status})` : "started"}`, data });
                    },
                });
                summary.exploration = {
                    stopReason: session.stopReason,
                    stopDetail: session.stopDetail,
                    budgets: { ...budgets, steps: lv.authoringMaxSteps },
                    objectives: built.objectives.map((o) => ({ id: o.id, kind: o.kind, source: o.source.ref, priority: o.priority, reason: o.reason, operators: o.operators })),
                    overCap: built.overCap,
                    skipped: built.skipped,
                    outcomes: session.outcomes,
                    usage: session.usage,
                    coverage: coverageOf({ model: coverageModelOf(model, knowledge.objectiveInputs, apis), objectives: built.objectives, outcomes: session.outcomes, actionLog: session.actionLog, tests: saved, skipped: built.skipped }),
                    ...boundedActionLog(session.actionLog, authoringSecretsOf(req)),
                };
                // Kept now: a cancel or a budget stop from here on throws, and the summary never reaches the host (row 231).
                try {
                    await sink.saveExploration?.(summary.exploration);
                } catch (e) {
                    ctx.emit({ stage: "orchestration", kind: "exploration_record_failed", level: "warn", message: `The coverage record could not be kept: ${e instanceof Error ? e.message : String(e)}` });
                }
                ctx.emit({
                    stage: "generation",
                    kind: "exploration_stopped",
                    level: session.stopReason === "objectives_done" ? "info" : "warn",
                    message: `Exploring by objectives stopped: ${session.stopDetail}`,
                    data: { stopReason: session.stopReason, pursued: session.usage.objectives, actions: session.usage.actions, aiCalls: session.usage.aiCalls },
                });
                throwIfAborted(ctx.signal);
            }
        }

        if (req.planOnly) return planReady();

        // 4b. API: deterministic from OpenAPI / observed traffic.
        if (wantApi && apis.length) {
            // Agent Workspace: a Performance agent run keeps the API target for its speed and load checks (4b2, 4b3), not the API tests.
            const ownApiTests = req.apiTests !== false;
            const { specs, skippedMutating, skipped, capped } = generateApiSpecs(ownApiTests ? apis : [], { allowMutating: req.allowMutatingApiTests, maxPerEndpoint: 6, contractChecks: req.contractChecks !== false, signedIn: authState.loggedIn, ...(req.requirements ? { requirementsText: req.requirements.text } : {}) });
            if (skippedMutating) {
                ctx.emit({ stage: "generation", kind: "api_mutating_skipped", message: `Skipped ${skippedMutating} state-changing endpoints (enable allowMutatingApiTests to include them)` });
            }
            for (const k of skipped) ctx.emit({ stage: "generation", kind: "api_endpoint_skipped", message: `${k.endpoint} is not tested: ${k.reason}`, data: { endpoint: k.endpoint } });
            for (const c of capped) ctx.emit({ stage: "generation", kind: "api_cases_capped", message: `${c.endpoint}: ${c.titles.length} more checks not generated (limit of 6 per call): ${c.titles.join("; ")}`, data: { endpoint: c.endpoint } });
            // 4b0c. C10 database checks: from the schema's declared keys, plus one AI proposal of rules over rows (names only). Data changes only:
            // every check follows a write.
            if (ownApiTests && dbProbe && dataChanges) {
                try {
                    const schema = await dbProbe.schema();
                    // A customer's probe runs the key and persistence checks only: no relation over rows is proposed for it.
                    const rows = dbProbe.rowRelations === false ? { report: { proposed: 0, kept: 0, dropped: [] } as RowRelationReport, checks: [] } : await proposeRowRelations(ctx, { requirements: requirementList, schema, secrets: authoringSecretsOf(req), probe: dbProbe });
                    if (rows.report.proposed || rows.report.error || rows.report.notShown) ctx.emit({ stage: "generation", kind: "db_rules_proposed", ...(rows.report.error ? { level: "warn" as const } : {}), message: rows.report.error ?? `${rows.report.kept} of ${rows.report.proposed} proposed stored-data rules kept (${rows.report.dropped.length} dropped)${rows.report.notShown ? `; ${rows.report.notShown.requirements} requirement(s) and ${rows.report.notShown.tables} table(s) were left out of the proposal for length` : ""}`, ...(rows.report.notShown ? { data: { notShown: rows.report.notShown } } : {}) });
                    db = { schema, absence: [...integrityChecks(schema).map((name) => ({ name })), ...rows.checks], budget: dbBudget };
                } catch (e) {
                    const why = `the database could not be read (${(e instanceof Error ? e.message : String(e)).slice(0, 200)})`;
                    dbLayer = { unavailable: why };
                    ctx.emit({ stage: "generation", kind: "db_checks_skipped", level: "warn", message: `Database checks skipped: ${why}` });
                }
            }

            const docs = new Map(apis.map((a) => [`${a.method} ${a.path}`, a]));
            for (const d of specs as DraftSpec[]) {
                const endpointKey = d.title.split(":")[0]!;
                const ep = docs.get(endpointKey);
                const endpointDoc = ep ? { method: ep.method, path: ep.path, statuses: ep.statuses, requiresAuth: ep.requiresAuth, summary: ep.summary, spec: ep.spec } : undefined;
                if (await carried(d, { endpointDoc })) continue;
                const key = await sink.nextTestKey("API");
                // A documented 409 (a repeat, the same email in other letter case) gets the database's duplicate checks over the fields it
                // sends, before its 409 assertion: an accepted repeat then fails at the database layer.
                // Its source is the API document's 409, as withStatedSources names it (persistNew adds those later, so not yet on the step).
                const doc409 = ep?.spec?.responses.some((r) => r.status === "409") ? `API document: ${ep.method.toUpperCase()} ${ep.path} 409` : undefined;
                const dup = db && d.steps.some((x) => x.action === "assertResponse" && x.check === "status" && Number(x.expected) === 409) ? duplicateChecksOf(d.steps, db.absence, doc409) : [];
                const steps = db && dup.length ? withDatabaseChecks(d.steps, db.schema, dup, db.budget) : d.steps;
                if (steps.length > d.steps.length && dbLayer && "checks" in dbLayer) {
                    dbLayer.checks += steps.length - d.steps.length;
                    dbTests++;
                }
                const spec = TestSpecSchema.parse({ ...d, steps, testId: key });
                await persistNew(spec, "playwright-api", "PENDING", undefined, { endpoint: endpointKey });
                pending.push({ spec, framework: "playwright-api", endpointDoc });
            }
            if (ownApiTests) ctx.emit({ stage: "generation", kind: "api_tests_generated", message: `${specs.length} API tests generated from ${apis.length} endpoints` });

            // 4b0. C5 invariants: one AI call proposes them from the stated requirements, and code keeps only the checkable ones.
            if (ownApiTests && requirementList.length) {
                const proposal = await proposeInvariants(ctx, { requirements: requirementList, apis, origins: new Set([origin, new URL(renderCtx.apiBaseUrl).origin]), dataChanges, secrets: authoringSecretsOf(req) });
                invariants = proposal.invariants;
                invariantReport = proposal.report;
                ctx.emit({ stage: "generation", kind: "invariants_proposed", ...(proposal.report.error ? { level: "warn" as const } : {}), message: proposal.report.error ?? `${proposal.report.kept} of ${proposal.report.proposed} proposed invariants kept (${proposal.report.dropped.length} dropped)` });
            }

            // 4b0a. C5 probes: each kept invariant is tried on a fresh account with generated writes; the case is saved with its seed.
            if (invariants.length && dataChanges) {
                const headers = cleanupHeaders({ apiToken: req.credentials?.apiToken || req.credentials?.oauth2 ? await resolveApiToken(ctx, req.credentials) : undefined, apiAuthHeader: req.credentials?.apiAuthHeader });
                const env: ProbeEnv = { apis, dataChanges, newClient: async (credential) => fetchClient(renderCtx.apiBaseUrl, credential ? headers : {}, req.cleanup?.fetch) };
                for (const inv of invariants) {
                    throwIfAborted(ctx.signal);
                    const r = await probeInvariant(inv, env).catch((e: unknown) => ({ outcome: "skipped" as const, reason: `the probe could not reach the application: ${maskSecrets(e instanceof Error ? e.message : String(e), authoringSecretsOf(req)).slice(0, 200)}`, spec: undefined, held: 0, seed: 0 }));
                    ctx.emit({
                        stage: "generation",
                        kind: "invariant_probed",
                        ...(r.outcome === "skipped" ? { level: "warn" as const } : {}),
                        message: `Requirement ${inv.requirementId}: ${r.outcome === "failed" ? `the relation failed (held ${r.held} time${r.held === 1 ? "" : "s"} before), seed ${r.seed}` : r.outcome === "held" ? `the relation held ${r.held} times, seed ${r.seed}` : `not probed: ${r.reason}`}`,
                        data: { requirementId: inv.requirementId, outcome: r.outcome, held: r.held, seed: r.seed },
                    });
                    if (!r.spec || (await carried(r.spec))) continue;
                    const spec = TestSpecSchema.parse({ ...r.spec, testId: await sink.nextTestKey("API") });
                    await persistNew(spec, "playwright-api", "PENDING", undefined, { invariant: { requirementId: inv.requirementId, seed: r.seed, held: r.held, outcome: r.outcome } });
                    pending.push({ spec, framework: "playwright-api" });
                }
            }

            // 4b0b. C7 stateful sequences on a fresh account, then the states a new account cannot reach, on the project's account's records as they were before 4a.
            if (states.length) {
                const headers = cleanupHeaders({ apiToken: req.credentials?.apiToken || req.credentials?.oauth2 ? await resolveApiToken(ctx, req.credentials) : undefined, apiAuthHeader: req.credentials?.apiAuthHeader });
                const env: ProbeEnv = { apis, dataChanges, newClient: async (credential) => fetchClient(renderCtx.apiBaseUrl, credential ? headers : {}, req.cleanup?.fetch) };
                const made: DraftSpec[] = [];
                let left = MAX_SEQUENCES;
                for (const sm of states) {
                    throwIfAborted(ctx.signal);
                    if (left <= 0) break;
                    const r = await runSequences(sm, env, { maxSequences: left }).catch((e: unknown) => ({ outcome: "skipped" as const, reason: `the sequences could not reach the application: ${maskSecrets(e instanceof Error ? e.message : String(e), authoringSecretsOf(req)).slice(0, 200)}`, sequences: 0, seed: 0, seen: [] as string[], spec: undefined }));
                    left -= r.sequences;
                    ctx.emit({ stage: "generation", kind: "sequences_run", ...(r.outcome === "skipped" ? { level: "warn" as const } : {}), message: `${sm.entity}: ${r.outcome === "skipped" ? `no sequence run: ${r.reason}` : `${r.sequences} sequences, ${r.outcome === "failed" ? "one broke the documented states" : "all followed the documented states"} (seed ${r.seed})`}`, data: { entity: sm.entity, outcome: r.outcome, sequences: r.sequences, seed: r.seed } });
                    if (r.spec) made.push(r.spec);
                    if (listedBefore) made.push(...(await stateCheckSpecs(sm, listedBefore, r.seen, dataChanges).catch(() => [])));
                }
                for (const d of made) {
                    if (await carried(d)) continue;
                    const spec = TestSpecSchema.parse({ ...d, testId: await sink.nextTestKey("API") });
                    await persistNew(spec, "playwright-api", "PENDING", undefined, { stateful: true });
                    pending.push({ spec, framework: "playwright-api" });
                }
            }

            // 4b1. Access control for API endpoints (deterministic): a visitor or a lesser account must be refused.
            if (req.accessChecks !== false && (apiAccess.length || apiLists.length)) {
                // A check made signed in without a token runs in a browser script (kind web); one with a token is an API script.
                const apiHost = req.apiBaseUrl ? new URL(req.apiBaseUrl).origin : undefined;
                const offHost = apiHost && apiHost !== new URL(req.url).origin ? { origin: apiHost } : {};
                const tokens = (req.roles ?? []).filter((r) => r.apiToken).map((r) => r.name);
                const lists = generateApiListSpecs(apiLists, { tokens, ...offHost });
                const access = [
                    ...generateApiAccessSpecs(apiAccess, { maxSpecs: 8, reach: accessReach, ...offHost }),
                    ...lists,
                    // C3e: writes as another or a lesser identity, only behind the Q4 gate (identity/identity-writes.ts).
                    ...generateIdentityWriteSpecs({ apis, lists: apiLists, access: apiAccess, ...offHost, dataChanges, appUrl: renderCtx.apiBaseUrl, gate: riskyGateFor(req.riskyChecksGate, origin, renderCtx.apiBaseUrl) }),
                ];
                for (const d of access) {
                    if (await carried(d)) continue;
                    const web = d.kind === "web";
                    const spec = TestSpecSchema.parse({ ...d, testId: await sink.nextTestKey(web ? "WEB" : "API") });
                    await persistNew(spec, web ? "playwright" : "playwright-api", "PENDING", undefined, { access: true });
                    if (lists.includes(d)) listCheckKeys.add(spec.testId);
                    pending.push({ spec, framework: web ? "playwright" : "playwright-api" });
                }
                if (access.length) ctx.emit({ stage: "generation", kind: "api_access_tests_generated", message: `${access.length} API access-control checks generated` });
            }

            // 4b2. API latency (opt-in): a few safe GET endpoints, called one at a time.
            if (req.performanceChecks === true) {
                const lat = generateLatencySpecs(apis, { maxEndpoints: levelSettings(req).apiEndpoints, budgets: req.performanceBudgets });
                for (const d of lat) {
                    if (await carried(d)) continue;
                    const spec = TestSpecSchema.parse({ ...d, testId: await sink.nextTestKey("API") });
                    await persistNew(spec, "playwright-api", "PENDING", undefined, { performance: true, endpoint: d.title.split(":")[0]! });
                    pending.push({ spec, framework: "playwright-api" });
                }
                if (lat.length) ctx.emit({ stage: "generation", kind: "latency_tests_generated", message: `${lat.length} API speed checks generated` });
            }

            // 4b3. Basic load check (opt-in, strictly `true`): up to 3 safe GET endpoints, a small fixed profile (see performance/load.ts).
            if (req.loadChecks === true) {
                const c = req.credentials;
                const load = generateLoadSpecs(apis, { maxEndpoints: LOAD_MAX_ENDPOINTS, budgets: req.loadBudgets, hasCredential: Boolean(c?.apiToken || c?.apiAuthHeader || c?.oauth2) });
                for (const d of load) {
                    if (await carried(d)) continue;
                    const spec = TestSpecSchema.parse({ ...d, testId: await sink.nextTestKey("API") });
                    await persistNew(spec, "playwright-api", "PENDING", undefined, { performance: true, load: true, endpoint: d.title.split(":")[0]! });
                    pending.push({ spec, framework: "playwright-api" });
                }
                if (load.length) ctx.emit({ stage: "generation", kind: "load_tests_generated", message: `${load.length} load checks generated (up to ${LOAD_MAX_REQUESTS} requests each)` });
                else ctx.emit({ stage: "generation", kind: "load_tests_skipped", message: "No safe GET endpoint to put under load was found (sign-in, payment and data-changing endpoints are never used)" });
            }

            // 4c. Multi-request workflows (list → detail, create → read → delete, login → secured call).
            const wf = generateApiWorkflowSpecs(ownApiTests ? apis : [], { allowMutating: req.allowMutatingApiTests, maxWorkflows: levelSettings(req).apiEndpoints });
            for (const d of wf.specs) {
                if (await carried(d)) continue;
                const steps = db ? withDatabaseChecks(d.steps, db.schema, db.absence, db.budget) : d.steps;
                const checks = steps.length - d.steps.length;
                if (checks && dbLayer && "checks" in dbLayer) {
                    dbLayer.checks += checks;
                    dbTests++;
                }
                const spec = TestSpecSchema.parse({ ...d, steps, testId: await sink.nextTestKey("API") });
                await persistNew(spec, "playwright-api", "PENDING", undefined, { workflow: true });
                pending.push({ spec, framework: "playwright-api" });
            }
            if (wf.specs.length || wf.skippedMutating) {
                ctx.emit({
                    stage: "generation",
                    kind: "api_workflows_generated",
                    message: `${wf.specs.length} API workflow tests generated${wf.skippedMutating ? `; ${wf.skippedMutating} state-changing workflows skipped` : ""}`,
                });
            }

            // 4c1. C8 controlled concurrency (lane D slot, T24): k identical writes at once, only behind the Q4 gate (api/concurrency.ts).
            const cc = generateConcurrencySpecs(ownApiTests ? apis : [], { dataChanges, appUrl: renderCtx.apiBaseUrl, gate: riskyGateFor(req.riskyChecksGate, origin, renderCtx.apiBaseUrl) });
            for (const d of cc.specs) {
                if (await carried(d)) continue;
                const spec = TestSpecSchema.parse({ ...d, testId: await sink.nextTestKey("API") });
                await persistNew(spec, "playwright-api", "PENDING", undefined, { concurrency: true });
                pending.push({ spec, framework: "playwright-api" });
            }
            if (cc.specs.length) ctx.emit({ stage: "generation", kind: "concurrency_tests_generated", message: `${cc.specs.length} concurrency checks generated` });
            else if (cc.refused) ctx.emit({ stage: "generation", kind: "concurrency_tests_skipped", message: `Concurrency checks ${cc.refused}` });

            // The Security agent's run: its security checks on, the API tests (and so the test writing that feeds T25) off.
            const securityRun = !ownApiTests && req.securityChecks !== false;
            // 4c2. C11 sign-in limit (T25): once a run, only from a stated limit, behind the same gate as the concurrency checks, in a run that
            // owns the API tests or the Security agent's. There it tries only the sign-in the application itself called (the project's sign-in).
            // Not in another check agent's run (Performance): not asked at all there, so no reason for a check never on offer lands in its log.
            const limit: ReturnType<typeof rateLimitSpec> =
                ownApiTests || securityRun ? rateLimitSpec({ apis, requirements: requirementList, gate: concurrencyAllowed({ dataChanges, appUrl: renderCtx.apiBaseUrl, gate: riskyGateFor(req.riskyChecksGate, origin, renderCtx.apiBaseUrl) }).allowed, calledOnly: securityRun }) : {};
            if (limit.spec && !(await carried(limit.spec))) {
                const spec = TestSpecSchema.parse({ ...limit.spec, testId: await sink.nextTestKey("API") });
                await persistNew(spec, "playwright-api", "PENDING", undefined, { security: "functional" });
                pending.push({ spec, framework: "playwright-api" });
                ctx.emit({ stage: "generation", kind: "rate_limit_test_generated", message: `${spec.testId} ${spec.title}` });
            } else if (limit.skipped && requirementList.length) ctx.emit({ stage: "generation", kind: "rate_limit_test_skipped", message: limit.skipped });

            // 4c3. T25 sensitive fields in the Security agent's run: it writes no test, so it reads the safe GET answers itself (read-only),
            // signed in as the project's account by its API credential, else through the sign-in form, as the stateful stage does.
            if (securityRun && (creds || req.credentials?.apiToken || req.credentials?.apiAuthHeader || req.credentials?.oauth2)) {
                const { reader, close } = await projectReader();
                try {
                    const paths = apis.flatMap((a) => {
                        const called = a.method === "GET" ? (a.source === "openapi" ? fillApiPath(a.path, a) : (a.examplePath ?? a.path)) : undefined;
                        return called && called.startsWith("/") && !called.includes("{") ? [called] : [];
                    });
                    const calls = reader ? await readAnswers(reader, paths) : [];
                    const drafts = sensitiveFieldSpecs(sensitiveFields(calls), requirementList);
                    for (const d of drafts) {
                        if (securityMade.has(d.title)) continue;
                        securityMade.add(d.title);
                        if (await carried(d)) continue;
                        const spec = TestSpecSchema.parse({ ...d, testId: await sink.nextTestKey("API") });
                        await persistNew(spec, "playwright-api", "PENDING", undefined, { security: "functional" });
                        pending.push({ spec, framework: "playwright-api" });
                    }
                    ctx.emit({ stage: "generation", kind: "sensitive_fields_read", message: reader ? `${calls.length} API answers read signed in for passwords and other sign-in secrets; ${drafts.length} held one` : "The project's account could not sign in, so API answers were not read for passwords and other sign-in secrets." });
                } finally {
                    await close();
                }
            }
        }

        // 4d3a. Pages behind a login (when speed, visual, accessibility or page health checks are on and someone can sign in): which pages need a
        // sign-in, so those get signed-in specs (not checks made as a visitor) and the anonymous ones leave them out.
        let signedIn: SignedInPlan | undefined;
        if (wantWeb && model.pages.length && (req.performanceChecks === true || req.visual || req.accessibility !== false || req.healthChecks !== false) && (creds || accessReach.length > 1)) {
            try {
                signedIn = await planSignedIn(ctx, browser, {
                    model,
                    defaultAccount: creds && authState.loggedIn ? projectAccount(authState.mechanisms) : undefined,
                    roles: req.roles ?? [],
                    reach: accessReach,
                });
            } catch (e) {
                ctx.emit({ stage: "generation", kind: "signed_in_failed", level: "warn", message: `Checks as a signed-in account were skipped: ${e instanceof Error ? e.message : String(e)}` });
            }
        }

        // 4d. Accessibility audits (deterministic, axe-core) for key discovered pages.
        if (wantWeb && req.accessibility !== false && model.pages.length) {
            const allRules = req.a11yAllRules === true;
            const a11y = [...generateA11ySpecs(model, { maxPages: levelSettings(req).checkPages, perTypeScale: levelSettings(req).perTypeScale, allRules, excludePaths: signedIn?.gated, signsIn: Boolean(signedIn) }), ...(signedIn ? generateSignedInA11ySpecs(signedIn, { allRules }) : [])];
            for (const d of a11y) {
                if (await carried(d)) continue;
                const spec = TestSpecSchema.parse({ ...d, testId: await sink.nextTestKey("WEB") });
                await persistNew(spec, "playwright", "PENDING", undefined, { accessibility: true, ...(d.tags.includes("signed-in") ? { signedIn: true } : {}) });
                pending.push({ spec, framework: "playwright" });
            }
            if (a11y.length) ctx.emit({ stage: "generation", kind: "a11y_tests_generated", message: `${a11y.length} accessibility audits generated` });
        }

        // 4d2. Page health checks (deterministic): script errors, failed requests, broken links, mixed content, basics.
        if (wantWeb && req.healthChecks !== false && model.pages.length) {
            const health = [...generateHealthSpecs(model, { maxPages: levelSettings(req).checkPages, perTypeScale: levelSettings(req).perTypeScale, excludePaths: signedIn?.gated, signsIn: Boolean(signedIn) }), ...(signedIn ? generateSignedInHealthSpecs(signedIn) : [])];
            for (const d of health) {
                if (await carried(d)) continue;
                const spec = TestSpecSchema.parse({ ...d, testId: await sink.nextTestKey("WEB") });
                await persistNew(spec, "playwright", "PENDING", undefined, { health: true, ...(d.tags.includes("signed-in") ? { signedIn: true } : {}) });
                pending.push({ spec, framework: "playwright" });
            }
            if (health.length) ctx.emit({ stage: "generation", kind: "health_tests_generated", message: `${health.length} page health checks generated` });
        }

        // 4d3. Passive security checks (deterministic, GET-only) for the application origin.
        // 4d2a. Access control (deterministic): pages some account reached that a lesser account (or a visitor) may not open.
        if (wantWeb && req.accessChecks !== false && accessReach.length > 1) {
            const apiHost = req.apiBaseUrl ? new URL(req.apiBaseUrl).origin : undefined;
            const access = [
                ...generateAccessSpecs(accessReach, { maxSpecs: 8, maxOrdinary: 3, appUrl: req.url, ...(req.apiBaseUrl ? { apiHosts: [req.apiBaseUrl] } : {}) }),
                // The session ends on sign-out: needs a sign-out the app documents or shows (identity/session-end.ts).
                ...generateSessionEndSpecs({ apis, reach: accessReach, ...(apiHost && apiHost !== new URL(req.url).origin ? { origin: apiHost } : {}) }),
            ];
            for (const d of access) {
                if (await carried(d)) continue;
                const spec = TestSpecSchema.parse({ ...d, testId: await sink.nextTestKey("WEB") });
                await persistNew(spec, "playwright", "PENDING", undefined, { access: true });
                pending.push({ spec, framework: "playwright" });
            }
            if (access.length) ctx.emit({ stage: "generation", kind: "access_tests_generated", message: `${access.length} access-control checks generated` });
        }

        // 4d2b. Input handling (deterministic): harmless unusual input in search-type forms (data-sending forms only if allowed).
        if (wantWeb && req.inputChecks !== false && model.pages.length) {
            const inputs = generateInputSpecs(model, { maxPages: levelSettings(req).inputPages, allowMutating: req.allowMutatingApiTests });
            for (const d of inputs) {
                if (await carried(d)) continue;
                const spec = TestSpecSchema.parse({ ...d, testId: await sink.nextTestKey("WEB") });
                await persistNew(spec, "playwright", "PENDING", undefined, { input: true });
                pending.push({ spec, framework: "playwright" });
            }
            if (inputs.length) ctx.emit({ stage: "generation", kind: "input_tests_generated", message: `${inputs.length} input-handling checks generated` });
        }

        // 4d2c. AI judgement (opt-in): "does this screen look right?" for the most important pages. The checks are generated even
        // without a usable model — they then fail validation with a plain reason instead of silently doing nothing.
        if (wantWeb && wantVision && model.pages.length) {
            const vision = generateVisionSpecs(model, { maxPages: levelSettings(req).visionPages, perTypeScale: levelSettings(req).perTypeScale });
            for (const d of vision) {
                if (await carried(d)) continue;
                const spec = TestSpecSchema.parse({ ...d, testId: await sink.nextTestKey("WEB") });
                await persistNew(spec, "playwright", "PENDING", undefined, { vision: true });
                pending.push({ spec, framework: "playwright" });
            }
            if (vision.length) ctx.emit({ stage: "generation", kind: "vision_tests_generated", message: `${vision.length} AI "looks right" checks generated` });
            if (ctx.llm.modelName === "unavailable") ctx.emit({ stage: "generation", kind: "vision_unavailable", level: "warn", message: "AI judgement is switched on but no AI model is set up: those checks cannot run and will be reported as not validated." });
        }

        // 4d3. Page speed (opt-in): median of 3 cold loads per key page against budgets.
        if (wantWeb && req.performanceChecks === true && model.pages.length) {
            const perf = [...generatePerformanceSpecs(model, { maxPages: levelSettings(req).speedPages, perTypeScale: levelSettings(req).perTypeScale, budgets: req.performanceBudgets, excludePaths: signedIn?.gated }), ...(signedIn ? generateSignedInPerformanceSpecs(signedIn, { budgets: req.performanceBudgets }) : [])];
            for (const d of perf) {
                if (await carried(d)) continue;
                const spec = TestSpecSchema.parse({ ...d, testId: await sink.nextTestKey("WEB") });
                await persistNew(spec, "playwright", "PENDING", undefined, { performance: true, ...(d.tags.includes("signed-in") ? { signedIn: true } : {}) });
                pending.push({ spec, framework: "playwright" });
            }
            if (perf.length) ctx.emit({ stage: "generation", kind: "performance_tests_generated", message: `${perf.length} page speed checks generated` });
        }

        if (req.securityChecks !== false) {
            const security = generateSecuritySpecs(model, req.apiBaseUrl ? { apiOrigin: new URL(req.apiBaseUrl).origin } : {});
            for (const d of security) {
                if (await carried(d)) continue;
                const spec = TestSpecSchema.parse({ ...d, testId: await sink.nextTestKey("API") });
                await persistNew(spec, "playwright-api", "PENDING", undefined, { security: true });
                pending.push({ spec, framework: "playwright-api" });
            }
            ctx.emit({ stage: "generation", kind: "security_tests_generated", message: `${security.length} passive security checks generated` });
        }

        // 4e. Visual regression baselines (opt-in): captured on this run, compared on later validations.
        if (wantWeb && req.visual && model.pages.length) {
            const visual = [...generateVisualSpecs(model, { maxPages: levelSettings(req).checkPages, perTypeScale: levelSettings(req).perTypeScale, excludePaths: signedIn?.gated }), ...(signedIn ? generateSignedInVisualSpecs(signedIn) : [])];
            for (const d of visual) {
                if (await carried(d)) continue;
                const spec = TestSpecSchema.parse({ ...d, testId: await sink.nextTestKey("WEB") });
                await persistNew(spec, "playwright", "PENDING", undefined, { visual: true, ...(d.tags.includes("signed-in") ? { signedIn: true } : {}) });
                pending.push({ spec, framework: "playwright" });
            }
            if (visual.length) ctx.emit({ stage: "generation", kind: "visual_tests_generated", message: `${visual.length} visual baseline tests generated` });
        }
        if (carriedRun) {
            summary.testsCarried = carriedRun;
            await sink.counters({ testsCarried: carriedRun });
        }
        // A Localization run writes no test: its step is the checks after validation, so nothing made here is no failure.
        const l10nOnly = Boolean(wantWeb && req.localizationChecks && model.pages.length) && pending.length === 0;
        await sink.phase("GENERATING", "generation", summary.testsGenerated + carriedRun > 0 ? "done" : l10nOnly ? "skipped" : "failed");
        if (notRun) ctx.emit({ stage: "generation", kind: TEST_CASES_NOT_RUN, message: testCasesNotRun(notRun) });
        throwIfAborted(ctx.signal);

        // ── 5. VALIDATION ─────────────────────────────────────────────────────
        /** Pages a visitor reaches only through a validated journey, with the journey that reaches each. */
        let journeyPages: JourneyEnd[] = [];
        if (pending.length) {
            await sink.phase("VALIDATING", "validation", "running");
            const validationStartedAt = new Date().toISOString();
            for (const t of pending) await sink.updateTest(handles.get(t.spec.testId)!, { validation: "VALIDATING" });

            dbService = await dbServiceFor(dbProbe, pending.map((t) => t.spec), ctx.executor?.remote === true);
            // The run's gate for risky checks (validation/risky.ts): the scripts skip themselves without it.
            const riskyGate = riskyGateFor(req.riskyChecksGate, origin, renderCtx.apiBaseUrl);
            const runRiskyGate = concurrencyAllowed({ dataChanges, appUrl: renderCtx.apiBaseUrl, gate: riskyGate }).allowed ? riskyGate : undefined;
            /** T25 from the GET answers the API tests received (field names only): no request of its own. */
            const leaked = new Map<string, SensitiveHit>();
            const deps: Parameters<typeof validateBatch>[1] = {
                browser,
                scratchDir: ctx.config.scratchDir,
                env: { baseUrl: origin, apiBaseUrl: renderCtx.apiBaseUrl, credentials: creds, roles: req.roles, apiToken: await resolveApiToken(ctx, req.credentials), apiAuthHeader: req.credentials?.apiAuthHeader, headless: ctx.config.HEADLESS, ...runLocale, ...(dbService ? { dbCheck: { url: dbService.url, token: dbService.token } } : {}), ...(runRiskyGate ? { riskyChecks: runRiskyGate } : {}) },
                render: renderCtx,
                model,
                // The level decides; a setting below the default (tests, the local CLI) lowers it.
                maxRepairAttempts: ctx.config.MAX_REPAIR_ATTEMPTS < 2 ? ctx.config.MAX_REPAIR_ATTEMPTS : levelSettings(req).repairAttempts,
                // A new test that still fails runs once more, so its reason says flaky or broken.
                confirmFailures: true,
                // A new test that passed runs the level's number of times more; any failure makes it flaky.
                repeatPasses: levelSettings(req).repeatPasses,
                workers: ctx.config.CONCURRENCY,
                cleanup: req.cleanup,
                allowPurchases: dataChanges,
            };
            const hooks: Parameters<typeof validateBatch>[3] = {
                onCleanup: sink.saveCleanup ? (items) => sink.saveCleanup!(items) : undefined,
                async onAttempt(t, attempt, _script, run) {
                    if (t.framework === "playwright-api") for (const hit of sensitiveShapes(run.responses ?? [])) if (!leaked.has(hit.path)) leaked.set(hit.path, hit);
                    const h = handles.get(t.spec.testId)!;
                    await sink.recordExecution(h, scriptIds.get(t.spec.testId) ?? null, attempt, run, attempt === 1 ? validationStartedAt : new Date(Date.now() - run.durationMs).toISOString());
                    await sink.updateTest(h, { attempts: attempt });
                },
                async onRepaired(t, spec) {
                    const h = handles.get(t.spec.testId)!;
                    scrubSecretValues(spec, authoringSecretsOf(req));
                    await sink.updateTest(h, { spec });
                    const script = renderWithAdapter(spec, t.framework, renderCtx);
                    scriptIds.set(t.spec.testId, await sink.saveScript(h, script, true));
                },
                async onFinal(t, outcome) {
                    const h = handles.get(t.spec.testId)!;
                    await sink.updateTest(h, { validation: outcome.status, reason: outcome.reason ?? null, attempts: outcome.attempts, spec: outcome.spec });
                },
                async onNewBaselines(t, files) {
                    await sink.saveBaselines(handles.get(t.spec.testId)!, files);
                },
                onNotRun: async (t) => await sink.restoreTest?.(handles.get(t.spec.testId)!),
            };
            const validate = async (tests: TestUnderValidation[], render: RenderContext = renderCtx) => validateBatch(ctx, render === renderCtx ? deps : { ...deps, render }, tests, hooks);
            const outcomes: ValidationOutcome[] = await validate(pending);
            // An API test's GET answer that held a sign-in secret becomes the same check a written test's capture makes, run here (at most
            // SENSITIVE_SPECS_MAX): the API tests read those answers anyway, and nothing else would look at their fields.
            const leaks: TestUnderValidation[] = [];
            let confirmed: SensitiveHit[] = [];
            if (leaked.size) {
                const { reader, close } = await projectReader();
                try {
                    confirmed = reader ? await confirmShapeHits(reader, [...leaked.values()]) : [];
                } finally {
                    await close();
                }
            }
            for (const d of sensitiveFieldSpecs(confirmed, requirementList)) {
                if (securityMade.has(d.title)) continue;
                securityMade.add(d.title);
                if (await carried(d)) continue;
                const spec = TestSpecSchema.parse({ ...d, testId: await sink.nextTestKey("API") });
                await persistNew(spec, "playwright-api", "PENDING", undefined, { security: "functional" });
                leaks.push({ spec, framework: "playwright-api" });
            }
            if (leaks.length) {
                ctx.emit({ stage: "validation", kind: "sensitive_fields_read", message: `${leaks.length} API answer${leaks.length === 1 ? "" : "s"} the API tests received held a password or other sign-in secret; ${leaks.length === 1 ? "its check runs" : "their checks run"} now` });
                pending.push(...leaks);
                for (const t of leaks) await sink.updateTest(handles.get(t.spec.testId)!, { validation: "VALIDATING" });
                outcomes.push(...(await validate(leaks)));
            }
            // Pages a visitor reaches only through a validated journey (a11y/specs.ts journeyEnds): the Accessibility and UX agents check each
            // through its journey (the Responsive UI agent measures it below); the checks are validated here like the others.
            // Reached by address: a page check that got there, or a page the crawl landed on directly; first, those a page check could not reach.
            const pageChecks = outcomes.filter((o) => o.status !== "NOT_RUN" && (o.spec.source.origin === "a11y-audit" || o.spec.source.origin === "health-check"));
            const unreached = new Set(pageChecks.flatMap((o) => (notReachedReason(o.spec, o.lastRun) ? [barePath(checkedPath(o.spec.steps))] : [])));
            journeyPages = journeyEnds(
                outcomes.flatMap((o) => (o.status === "VALIDATED" && o.spec.kind === "web" && pending.find((t) => t.spec.testId === o.spec.testId)?.scenario ? [o.spec] : [])),
                origin,
                new Set([...pageChecks.flatMap((o) => (notReachedReason(o.spec, o.lastRun) ? [] : [barePath(checkedPath(o.spec.steps))])), ...model.pages.flatMap((p) => (p.status > 0 && p.status < 400 ? [barePath(p.path || "/")] : []))].filter((p) => !unreached.has(p))),
                unreached,
            );
            const throughJourneys: TestUnderValidation[] = [];
            for (const [d, meta] of [
                ...(req.accessibility !== false ? journeyEndA11ySpecs(journeyPages, { allRules: req.a11yAllRules === true }).map((d) => [d, { accessibility: true }] as const) : []),
                ...(req.healthChecks !== false ? journeyEndHealthSpecs(journeyPages).map((d) => [d, { health: true }] as const) : []),
            ]) {
                const spec = TestSpecSchema.parse({ ...d, testId: await sink.nextTestKey("WEB") });
                await persistNew(spec, "playwright", "PENDING", undefined, meta);
                await sink.updateTest(handles.get(spec.testId)!, { validation: "VALIDATING" });
                throughJourneys.push({ spec, framework: "playwright" });
            }
            if (throughJourneys.length) {
                ctx.emit({ stage: "validation", kind: "journey_end_checks", message: `${journeyPages.length} page(s) reached only through a journey are checked through it: ${journeyPages.map((j) => j.path).join(", ")}` });
                // A check through a journey that makes records signs up again under a new run tag of its own (one batch each), so it does
                // not meet "already exists" from the journey's own runs.
                const tagged = throughJourneys.filter((t) => runTagOf(t.spec));
                const plain = throughJourneys.filter((t) => !runTagOf(t.spec));
                if (plain.length) outcomes.push(...(await validate(plain)));
                for (const t of tagged) outcomes.push(...(await validate([t], journeyEndRender(renderCtx, t.spec))));
            }
            for (const o of outcomes) {
                if (o.status === "NOT_RUN") continue;
                const ranFor = pending.find((t) => t.spec.testId === o.spec.testId)?.scenario;
                if (ranFor) ranScenarioIds.add(ranFor.scenarioId);
                if (o.status === "VALIDATED") {
                    const planned = pending.find((t) => t.spec.testId === o.spec.testId)?.scenario;
                    if (planned) validatedScenarioIds.add(planned.scenarioId);
                }
                if (o.status === "VALIDATED") summary.testsValidated++;
                else if (o.status === "NEEDS_REVIEW") summary.testsNeedingReview++;
                else summary.testsFailedValidation++;
            }
            await sink.counters({
                testsValidated: summary.testsValidated,
                testsFailedValidation: summary.testsFailedValidation,
                testsNeedingReview: summary.testsNeedingReview,
            });
            // C11 hand-over (T25): the two-account list evidence becomes a draft cross-account check in Security (written by the security
            // module, never applied without a person); the list checks that found a problem carry the line that says so.
            if (ctx.handOverCrossAccount && apiLists.length) {
                const found = outcomes.filter((o) => o.status === "NEEDS_REVIEW" && listCheckKeys.has(o.spec.testId)).slice(0, 20);
                let kept: { applicationName: string } | undefined;
                try {
                    kept = ctx.handOverCrossAccount({ origin, rows: apiLists, findings: found.map((o) => o.spec.testId) });
                } catch (e) {
                    ctx.emit({ stage: "validation", kind: "cross_account_hand_over_failed", level: "warn", message: `The cross-account draft for Security was not kept: ${(e instanceof Error ? e.message : String(e)).slice(0, 200)}` });
                }
                if (kept) {
                    ctx.emit({ stage: "validation", kind: "cross_account_handed_over", message: handOverLine(kept.applicationName) });
                    for (const o of found) await sink.updateTest(handles.get(o.spec.testId)!, { reason: `${o.reason ?? ""}\n${handOverLine(kept.applicationName)}`.trim() });
                }
            }
            // Opt-in: repeat the validated web tests on other browsers / screen sizes. Never changes a test's own status.
            if (req.variants?.length) {
                throwIfAborted(ctx.signal);
                await runVariantChecks(
                    ctx,
                    { scratchDir: ctx.config.scratchDir, env: { baseUrl: origin, credentials: creds, roles: req.roles, headless: ctx.config.HEADLESS, ...runLocale }, render: renderCtx, workers: ctx.config.CONCURRENCY, sink },
                    outcomes.flatMap((o) => (o.status === "NOT_RUN" ? [] : [{ handle: handles.get(o.spec.testId)!, spec: o.spec, validationStatus: o.status, scriptId: scriptIds.get(o.spec.testId) }])),
                    req.variants,
                );
            }
            // Deep and Everything: the key validated web tests also run under the level's conditions (dark mode, another locale), unless asked for already.
            const levelConditions = levelSettings(req).conditionVariants.filter((v) => !req.variants?.includes(v));
            if (levelConditions.length) {
                throwIfAborted(ctx.signal);
                await runVariantChecks(
                    ctx,
                    { scratchDir: ctx.config.scratchDir, env: { baseUrl: origin, credentials: creds, roles: req.roles, headless: ctx.config.HEADLESS, ...runLocale }, render: renderCtx, workers: ctx.config.CONCURRENCY, sink },
                    outcomes.flatMap((o) => (o.status === "NOT_RUN" || !isKeyTest(o.spec) ? [] : [{ handle: handles.get(o.spec.testId)!, spec: o.spec, validationStatus: o.status, scriptId: scriptIds.get(o.spec.testId) }])),
                    levelConditions,
                );
            }
            // Testing the tests: validated web tests replayed with deliberate faults in their browser; one that misses some is given a stronger check once.
            throwIfAborted(ctx.signal);
            const strength = await checkStrength(
                ctx,
                { scratchDir: ctx.config.scratchDir, env: { baseUrl: origin, apiBaseUrl: renderCtx.apiBaseUrl, credentials: creds, roles: req.roles, headless: ctx.config.HEADLESS, ...runLocale }, render: renderCtx, workers: ctx.config.CONCURRENCY, browser, baseUrl: origin, model, credentials: creds && authState.loggedIn ? creds : undefined, maxSteps: levelSettings(req).authoringMaxSteps, secrets: authoringSecretsOf(req), dataChanges, limit: levelSettings(req).strengthTests, webSockets: Boolean(model.webSockets?.length) },
                outcomes.flatMap((o) => (o.status === "NOT_RUN" ? [] : [{ spec: o.spec, validationStatus: o.status, scenario: pending.find((t) => t.spec.testId === o.spec.testId)?.scenario }])),
                {
                    async onStrengthened(testId, spec, run) {
                        const h = handles.get(testId)!;
                        await sink.updateTest(h, { spec });
                        scriptIds.set(testId, await sink.saveScript(h, renderWithAdapter(spec, "playwright", renderCtx), true));
                        await sink.recordExecution(h, scriptIds.get(testId) ?? null, 1, run, new Date(Date.now() - run.durationMs).toISOString());
                    },
                    async onScored(testId, s) {
                        const meta = { ...(metas.get(testId) ?? {}), strength: s };
                        metas.set(testId, meta);
                        await sink.updateTest(handles.get(testId)!, { meta });
                    },
                },
            );
            if (strength.checked) await sink.counters({ strengthChecked: strength.checked, faultsCaught: strength.caught, faultsInjected: strength.total, testsStrengthened: strength.strengthened });
            await sink.phase("VALIDATING", "validation", "done");
        } else if (!l10nOnly) {
            await sink.phase("VALIDATING", "validation", "skipped");
        }
        // Responsive UI (PF3): layout defects measured at each chosen size on the key anonymous pages (engine/responsive). No size chosen: Laptop only.
        // Measured whenever pages were explored, also when no test script was made (sheet row 35.5).
        if (wantWeb && req.visual && model.pages.length) {
            throwIfAborted(ctx.signal);
            const sizes = (req.variants ?? []).filter(isSizeVariant);
            // A page reached only through a journey is measured through it (the journey's state), not by its address.
            const viaJourney = new Set(journeyPages.map((j) => j.path));
            const paths = selectKeyPages(model, Math.min(levelSettings(req).checkPages, 20), levelSettings(req).perTypeScale).map(({ page }) => page.path || "/").filter((p) => !signedIn?.gated.has(p) && !viaJourney.has(barePath(p)));
            // A role's journey signs in with that role's details, which the layout checks do not have: its page is left to the other agents.
            const journeys = journeyPages.filter((j) => !j.journey.tags.some((t) => t.startsWith("role:"))).map(({ path, journey }) => ({ path, title: journey.title, steps: journey.steps, testData: journey.testData, ...(creds ? { credentials: creds } : {}) }));
            // Signed-in key pages: measured with the run's saved sign-in when there is one (no new sign-in), else named as not measured.
            const behindSignIn = [...(signedIn?.gated ?? []), ...(model.authentication.loggedIn ? model.pages.filter((p) => p.type === "account" || p.type === "dashboard").map((p) => p.path || "/") : [])];
            await runResponsiveChecks(ctx, { baseUrl: origin, paths, sink, browser, headless: ctx.config.HEADLESS, viewports: sizes.length ? sizes : ["laptop"], secrets: authoringSecretsOf(req), signedIn: { paths: behindSignIn, ...(req.savedSession || discoveryState ? { storageState: req.savedSession?.storageState ?? discoveryState } : {}) }, pressPlainButtons: dataChanges, ...(journeys.length ? { journeys } : {}) });
        }

        // Localization: the key pages opened in each chosen language and compared (engine/localization, rules only). The crawl supplies the
        // pages; with the run's saved sign-in (or the one the exploration used) the pages behind it are included, else they are left out.
        // A page reached only through a journey is left to the other agents (the scan cannot replay the journey).
        if (wantWeb && req.localizationChecks && model.pages.length) {
            throwIfAborted(ctx.signal);
            const state = req.savedSession?.storageState ?? discoveryState;
            const paths = localizationPaths(model, { maxPages: Math.min(levelSettings(req).checkPages, 20), perTypeScale: levelSettings(req).perTypeScale, signedIn: Boolean(state), ...(signedIn ? { gated: signedIn.gated } : {}), viaJourney: new Set(journeyPages.map((j) => j.path)) });
            // With no test to run, checking each page in each language is the run's validation step (the run page names it so).
            if (l10nOnly) await sink.phase("VALIDATING", "validation", "running");
            const report = await runLocalizationChecks(ctx, { url: req.url, paths, settings: req.localizationSettings, sink, secrets: authoringSecretsOf(req), ...(state ? { storageState: state } : {}), ...(req.apiBaseUrl ? { apiBaseUrl: req.apiBaseUrl } : {}) });
            if (l10nOnly) await sink.phase("VALIDATING", "validation", report.checkedScopes.length ? "done" : "failed");
        }

        // The screen map: which transitions the authored web tests follow (and the ones they took that the crawl did not see).
        if (model.screenMap) {
            const web = pending.filter((t) => t.scenario).map((t) => t.spec);
            if (web.length) {
                coverWithTests(model.screenMap, web, origin);
                await sink.saveModel(model);
            }
        }
        await sink.counters({ llmInputTokens: ctx.llm.usage.inputTokens, llmOutputTokens: ctx.llm.usage.outputTokens });
        // Cancellation during validation: results so far are recorded truthfully, but the job ends as cancelled.
        throwIfAborted(ctx.signal);
        // Site memory: save what this analysis learned (and what changed since the last one). A cancelled run saved nothing
        // (its validation was partial); never fails the job.
        await memory.remember(scenarios.map((s) => ({ title: s.title, journey: s.journey, startPath: s.startPath, validated: validatedScenarioIds.has(s.scenarioId), ran: ranScenarioIds.has(s.scenarioId) })));
        summary.layers = { ...layerReport({ ...layerTests, database: dbTests }, { web: wantWeb, api: wantApi, apiEndpoints: apis.length, dataChanges, ...(dbLayer ? { database: dbLayer } : {}) }), ...(invariantReport ? { invariants: invariantReport } : {}) };
        ctx.emit({
            stage: "orchestration",
            kind: "job_summary",
            message: `${summary.testsGenerated} tests generated, ${summary.testsValidated} validated, ${summary.testsNeedingReview} need review, ${summary.testsFailedValidation} failed validation`,
        });
        return summary;
    } finally {
        await dbService?.close();
        await closeBrowser(browser);
    }
}

/**
 * Keep where an exploration that stops at a plan has got to, so a stop can continue from there (GenerationRequest.resume). Never fails
 * the exploration: without a checkpoint a continue starts from the beginning, as before.
 */
async function saveCheckpoint(ctx: EngineContext, sink: GenerationSink, c: ExploreCheckpoint): Promise<void> {
    try {
        await sink.saveTextArtifact(CHECKPOINT_ARTIFACT, CHECKPOINT_FILE, JSON.stringify(c));
    } catch (e) {
        ctx.emit({ stage: "orchestration", kind: "checkpoint_failed", level: "warn", message: `Where the exploration got to could not be kept, so a stop now means starting again: ${e instanceof Error ? e.message : String(e)}` });
    }
}

async function closeBrowser(b: Browser): Promise<void> {
    await b.close().catch(() => undefined);
}

/** Every secret of an exploration the authoring agent could see echoed by the application (masked before the AI or a record sees it). */
function authoringSecretsOf(req: Pick<GenerationRequest, "credentials" | "roles">): string[] {
    const c = req.credentials;
    const list = [c?.password, c?.totpSecret, c?.apiToken, c?.apiAuthHeader, ...(req.roles ?? []).flatMap((r) => [r.password, r.totpSecret, r.apiToken])];
    return list.filter((v): v is string => typeof v === "string" && v.length >= 4);
}

/**
 * Row 173: the `shoot` of a defect test's independence check. A picture of the page where a replay stopped, taken as the Explorer view
 * takes one (frames/shoot.ts: secret fields and fields holding one of `secrets` covered, small JPEG), stored through `save`; the answer
 * is the stored picture's reference, never its bytes.
 */
export function findingShooter(save: NonNullable<GenerationSink["saveImageArtifact"]>, secrets: readonly string[], testKey: string): (page: Page) => Promise<string | undefined> {
    let n = 0;
    return async (page) => {
        const shot = await shootPage(page, secrets);
        return shot ? await save("screenshot", `${testKey}-finding-${++n}.jpg`, shot.jpeg) : undefined;
    };
}

const EXPECTED_SOURCE = /^expected:([1-9]\d{0,2})$/;
/** A candidate finding keeps at most this many screenshot references (the spec names no number). */
export const FINDING_SCREENSHOTS_MAX = 3;
const cut = (s: string, max: number) => (s.length > max ? `${s.slice(0, max - 1)}…` : s);

/**
 * The candidate finding of a defect test (explore/finding.ts, Decision 9), the sentence its review reason ends with, and what the
 * possible_defect event says. The expected result comes from the captured check's source (the scenario's n-th expected result, or a
 * rule given to the scenario), never from what the application did; an observed-only defect has no source and its scenario's expected
 * results as the expected text. Parsed with the contract (redacted, cut) before it goes on the test; no AI calls.
 */
export function defectFinding(p: {
    scenario: Scenario;
    rules: readonly KnowledgeRule[];
    /** The ids of the job's requirements (statedSource): an expected result naming one its scenario covers is stated. */
    requirementIds?: readonly string[];
    outcome: Extract<AuthorOutcome, { status: "defect" }>;
    capture: CaptureState;
    independence: IndependenceCheck;
    stepCount: number;
    modelVersion: string | null;
    /** The job's knowledge: a planned test's finding names the objective its source is (explore/finding-objective.ts, E7). */
    knowledge?: AppKnowledge;
}): { finding?: CandidateFinding; problem?: string; basis: string; confidence: FindingConfidence; source: string | null } {
    const L = CANDIDATE_FINDING_LIMITS;
    // Only a stated source captures (author.ts statedSource, the rule the author applied): a check of the planner's own expected result does not.
    const cited = p.capture === "captured" ? (p.outcome.capturedCheck?.source ?? null) : null;
    const source = cited && statedSource(cited, p.scenario, p.rules, p.requirementIds) ? cited : null;
    const n = source ? EXPECTED_SOURCE.exec(source) : null;
    const rule = source && !n ? p.rules.find((r) => r.ref === source) : undefined;
    const expected = n ? (p.scenario.expectedResults[Number(n[1]) - 1] ?? "") : rule ? rule.expected || rule.description : p.scenario.expectedResults.join("; ");
    const capture: CaptureState = source ? p.capture : "observed_only";
    const confidence = confidenceOf({ sourced: source !== null, capture, independence: p.independence.independence });
    const named = n ? `expected result ${n[1]} (${cut(expected, 200)})` : rule ? `rule ${source}` : source ? `${source}` : "";
    const independent = { independent: "both fresh replays failed at it", state_dependent: "the fresh replays did not fail at it the same way", not_run: "the fresh replays could not be run", not_on_clean_state: "both fresh replays failed at it, but on the shared test account, so it was not checked on clean state" }[p.independence.independence];
    const basis = source
        ? `The failing check is of ${named}; ${independent} (confidence ${confidence}).`
        : `No failing check of a stated expectation was kept, so it was seen, not kept as a check (confidence ${confidence}).`;
    const problems = p.outcome.evidence ?? [];
    const isConsole = (line: string) => /^(Console error|Page error):/.test(line) || !/^[A-Z]+ \S+ (answered|failed)/.test(line);
    // The requests of the last step that made any (the action the failing check checks), with their answers, masked when captured (web/author.ts);
    // they replace the same requests' summary lines.
    const calls = p.outcome.calls ?? [];
    const last = Math.max(-1, ...calls.map((c) => c.step ?? -1));
    const sent = calls.filter((c) => c.step === last).map((c) => `${c.method} ${c.path} answered ${c.status}${c.body ? `: ${c.body}` : ""}`);
    const o = p.scenario.objective;
    const checked = source ? checkOf((p.outcome.steps.findLast((s) => s.action === "assert" && s.source === source) ?? {}) as Parameters<typeof checkOf>[0]) : undefined;
    const input = {
        objective: o ? { id: o.id, kind: o.kind, source: cut(o.source, L.refMax), ...(o.operator ? { operator: o.operator } : {}) } : plannedObjective(p.scenario, p.knowledge, source),
        actions: { stepCount: Math.min(p.stepCount, L.stepsMax) },
        expected: { text: expected, source },
        observed: p.outcome.explanation,
        evidence: { screenshots: (p.independence.screenshots ?? []).slice(0, FINDING_SCREENSHOTS_MAX), requests: [...problems.filter((l) => !isConsole(l) && !sent.some((s) => s.startsWith(l))), ...sent].slice(0, L.requestsMax), console: problems.filter(isConsole).slice(0, L.consoleMax), ...(p.outcome.layers ? { layers: p.outcome.layers } : {}) },
        capture,
        independence: p.independence.independence,
        confidence,
        // Set below from the parsed (redacted, cut) finding, so slot 83 and a later run compute it from the same stored facts.
        fingerprint: "0".repeat(64),
        page: cut(p.scenario.startPath, L.refMax),
        ...(checked ? { check: checked } : {}),
        modelVersion: p.modelVersion,
        replays: p.independence.replays.slice(0, L.replaysMax),
    };
    const parsed = CandidateFindingSchema.safeParse(input);
    if (parsed.success) parsed.data.fingerprint = explorationFingerprint(parsed.data) ?? findingFingerprint({ source: parsed.data.expected.source, expected: parsed.data.expected.text, scenario: p.scenario.title });
    const problem = parsed.success ? undefined : parsed.error.issues.map((i) => `${i.path.join(".") || "finding"}: ${i.message}`).join("; ");
    return { ...(parsed.success ? { finding: parsed.data } : { problem }), basis, confidence, source };
}

// ---------------------------------------------------------------------------------------------------------------------------------------
// Objective-driven exploration (Phase 3): what the stage above pursues, and the bounds it runs the test writer in.

/** One operator of one objective, as the loop pursues it. */
export interface ObjectivePursuit extends LoopObjective {
    objective: Objective;
    operator: ObjectiveOperator;
    scenario: Scenario;
    check: OperatorCheck;
    /** Written as more than one test account (perturb.ts): the writer may switch with continueAs. */
    handOff?: boolean;
}

const normRef = (t: string) => t.replace(/\s+/g, " ").trim();
const refOf = (t: string) => {
    const s = normRef(t);
    return s.length <= 500 ? s : `${s.slice(0, 499).trimEnd()}…`;
};

/**
 * The address of a workflow step's page: the path the objective inputs carry for it, else the path of the page with that id, else the
 * id itself when it is a path or a "page:<path>" id. Nothing when it names no address (a pursuit then starts elsewhere).
 */
function pageAddressOf(step: { page?: string; path?: string }, pages: ReadonlyArray<{ id: string; path: string }>): { page?: string } {
    const id = step.page?.trim();
    const path = step.path?.trim() || (id ? pages.find((p) => p.id === id)?.path : undefined) || (id?.startsWith("page:/") ? id.slice("page:".length) : id?.startsWith("/") ? id : undefined);
    return path ? { page: path } : {};
}

/**
 * The objectives of a model version and their pursuits, without AI or a browser: objectives (explore/objectives.ts) from the objective
 * inputs, rules and workflows; each allowed operator as a scenario (explore/perturb.ts), its workflow steps or its field's input classes
 * from the same inputs. A pursuit's fingerprint is the objective's with the scenario (operator, cancel step), so the loop pursues each
 * operator of an objective once and never takes the second operator for a repeat of the first. Operators that cannot run are listed
 * with their reason. Every number comes from `opts` (the level), nothing from the model's text.
 */
export function objectivePursuits(
    k: Pick<AppKnowledge, "rules" | "workflows" | "objectiveInputs">,
    opts: { maxObjectives: number; steps: number; perObjective: { minutes: number; tokens: number }; /** The project's "Include API tests that change data". */ dataChanges?: boolean; dataOperators: boolean; requiresAuth: boolean; /** GenerationRequest.exploredObjectives. */ explored?: readonly string[]; /** The test accounts a pursuit may switch between (`switchableAccounts`). */ accounts?: readonly string[] },
): { objectives: Objective[]; overCap: number; pursuits: ObjectivePursuit[]; skipped: SkippedOperator[] } {
    const inputs = k.objectiveInputs ?? { pages: [], transitions: [], workflowSteps: [] };
    // From the request: only refs an objective could have (a longer one names nothing), at most MAX_EXPLORED.
    const explored = opts.explored ? { explored: opts.explored.filter((r) => typeof r === "string" && r.length <= OBJECTIVE_REF_MAX).slice(0, MAX_EXPLORED) } : {};
    const { objectives, overCap } = objectivesFrom(inputs, k.rules, k.workflows, { maxObjectives: opts.maxObjectives, budget: { steps: opts.steps, minutes: opts.perObjective.minutes, tokens: opts.perObjective.tokens }, ...explored });
    const fields = new Map<string, ObjectiveField>();
    for (const page of inputs.pages) for (const form of page.forms) for (const field of form.fields) fields.set(refOf(`${page.id}/${form.name?.trim() || "form"}/${field.name}`), field);
    const pursuits: ObjectivePursuit[] = [];
    const skipped: SkippedOperator[] = [];
    for (const o of objectives) {
        const options: PerturbOptions = { dataChanges: opts.dataChanges === true, dataOperators: opts.dataOperators, requiresAuth: opts.requiresAuth, ...(opts.accounts ? { accounts: opts.accounts } : {}) };
        if (o.kind === "workflow") {
            const wf = k.workflows.find((w) => normRef(w.id) === normRef(o.source.ref));
            const paged = inputs.workflowSteps.find((w) => normRef(w.workflowId) === normRef(o.source.ref))?.steps;
            // Steps name pages by the model's id; the scenario's start and a direct URL need the page's address.
            if (wf) options.workflow = { preconditions: wf.preconditions ?? [], postconditions: wf.postconditions ?? [], steps: paged ? paged.map((s) => ({ order: s.order, action: s.action, ...pageAddressOf(s, inputs.pages) })) : wf.steps, ...(wf.roles?.length ? { roles: wf.roles } : {}) };
        }
        if (o.kind === "rule") {
            // A rule about a page only another test account reached ("The People page lets an admin change each role") starts there, so
            // its pursuit signs in as that account (pursuitAccount) instead of looking for the page as the project's own account.
            const rule = k.rules.find((r) => r.ref === o.source.ref);
            const at = rule ? ruleStartPath(`${rule.description} ${rule.expected}`, inputs.accountPages ?? []) : undefined;
            if (at) options.startPath = at;
        }
        if (o.kind === "constraint") {
            const field = fields.get(o.source.ref);
            if (field) options.inputClasses = inputClassesFor(field, o.source.ref);
        }
        for (const r of scenariosFor(o, options)) {
            if (r.status === "skipped") {
                skipped.push({ objectiveId: o.id, operator: r.operator, reason: r.reason });
                continue;
            }
            pursuits.push({
                id: pursuitKey(o.id, r.operator),
                share: o.id,
                priority: o.priority,
                fingerprint: createHash("sha256").update(JSON.stringify(["pursuit", o.fingerprint, r.scenario.scenarioId])).digest("hex"),
                objective: o,
                operator: r.operator,
                scenario: r.scenario,
                check: r.check,
                ...(r.handOff ? { handOff: true } : {}),
            });
        }
    }
    return { objectives, overCap, pursuits, skipped };
}

/**
 * The test account a pursuit signs in as when a page it works on (its start and, for a workflow, its steps' pages) is one the project's own
 * account did not reach but other test accounts did (objective inputs `accountPages`: an admin's People page when the project signs in as
 * a user): the first of the project's accounts that reached every such page. Undefined when the project's own account reaches them, when
 * it is not one of the test accounts (who reaches what is then not known for it), or when no single account reaches them all.
 */
export function pursuitAccount(paths: readonly string[], accountPages: ReadonlyArray<{ path: string; reachableBy: readonly string[] }>, roles: ReadonlyArray<{ name: string; username: string }> | undefined, mainUsername: string | undefined): string | undefined {
    const main = roles?.find((r) => r.username === mainUsername)?.name;
    if (!roles || !main) return undefined;
    const at = new Set(paths.map((p) => pathPattern(p)));
    const away = accountPages.filter((a) => at.has(pathPattern(a.path)) && !a.reachableBy.includes(main));
    if (!away.length) return undefined;
    return roles.find((r) => r.name !== main && away.every((a) => a.reachableBy.includes(r.name)))?.name;
}

/**
 * The page a rule is about when its words name a page only some test accounts reached, by a link that leads there ("the People page"):
 * that page's address when exactly one such page is named; undefined otherwise. Names are page data, matched as whole words, never run.
 */
export function ruleStartPath(text: string, accountPages: ReadonlyArray<{ path: string; names?: readonly string[] }>): string | undefined {
    const t = text.toLowerCase();
    const named = (n: string) => {
        const w = n.trim().toLowerCase();
        if (w.length < 3 || w.length > 60) return false;
        const i = t.indexOf(w);
        const word = (c: string | undefined) => c === undefined || !/[\p{L}\p{N}]/u.test(c);
        for (let k = i; k >= 0; k = t.indexOf(w, k + 1)) if (word(t[k - 1]) && word(t[k + w.length])) return true;
        return false;
    };
    const hits = accountPages.filter((p) => (p.names ?? []).some(named));
    return hits.length === 1 ? hits[0]!.path : undefined;
}

/** The addresses a pursuit works on: where it starts and, for a workflow, the page of each stated step. */
function pursuitPaths(p: ObjectivePursuit, inputs: NonNullable<AppKnowledge["objectiveInputs"]>): string[] {
    const steps = p.objective.kind === "workflow" ? (inputs.workflowSteps.find((w) => normRef(w.workflowId) === normRef(p.objective.source.ref))?.steps ?? []) : [];
    return [p.scenario.startPath, ...steps.flatMap((s) => (s.path ? [s.path] : []))];
}

/**
 * The loop's budgets for one objective session. The level's `objectives` caps the objectives when the list is built (objectivePursuits);
 * the loop then runs every pursuit built from them (one objective with one operator each), so its pursuit count is the number built.
 * Time, actions, AI calls and tokens are the level's own and still bound the session. No pursuit built (every operator skipped, for
 * example with data changes off) still gives a budget of 1, which the loop requires: the empty session then ends at once.
 */
export function sessionBudgets(b: Omit<ExplorationBudgets, "perObjective">, pursuits: number, objectives: number): Budgets {
    return { objectives: Math.max(1, pursuits), actions: b.actions, aiCalls: b.aiCalls, tokens: b.tokens, minutes: b.minutes, depth: b.depth, objectiveActions: objectiveActionShare(b.actions, objectives) };
}

/** The AI tokens the session's and each objective's token limits count: cache reads and writes at their weight, as every other limit. */
export const explorationTokens = (llm: Pick<LlmClient, "usage">): number => budgetTokens(llm.usage);

/** No objective's share of the session's actions is below this (fix 4 of ROW233-ROOT-CAUSE.md). */
export const OBJECTIVE_ACTIONS_FLOOR = 20;
/**
 * Each objective's share of the session's actions: an equal split, so the four money rules can no longer take the 750 actions before the
 * other objectives start (row 230: 18-29 of 92-124 pursuits ran, the top four objectives took 36-53% of the actions). Split by objective,
 * not by pursuit: a workflow's seven operators share one turn. The floor is what a pursuit that saved a test usually needed (row 230: the
 * writer's own actions were 15 at the median, 20 at about the 70th percentile) plus a fresh account's sign-in. Replays do not count.
 */
const objectiveActionShare = (actions: number, objectives: number): number => Math.max(OBJECTIVE_ACTIONS_FLOOR, Math.floor(actions / Math.max(1, objectives)));

/** A model call refused because the session or the objective has spent its budget. */
export class ExplorationStopped extends Error {
    override name = "ExplorationStopped";
}

/** The pursuit's own time or token limit was reached (not the session's): the objective is not finished. */
export class ObjectiveLimitReached extends ExplorationStopped {
    override name = "ObjectiveLimitReached";
}

export const OPERATOR_NOT_APPLIED = "The recorded steps do not apply the operator, so no test was saved for it.";

/**
 * The pursuit's result when its test is not kept, else undefined. Only a test the writer finished counts the pursuit as done: one ended by
 * the loop, or a defect the reviews judged not a real bug. Any other "blocked" ending (the steps or time ran out, a page did not open, the
 * writer gave up) and a passing test whose steps do not apply the operator leave it not finished (explore/coverage.ts), so the next session
 * pursues it again first. A defect is kept whatever the operator check says (its captured check is one of the workflow's stated results, and
 * a bug found before the operator's step is still a bug), except for an input operator: its expected results are about the listed values,
 * so a failing check without one of them typed shows nothing.
 */
export function unsavedPursuit(outcome: AuthorOutcome, p: Pick<ObjectivePursuit, "operator" | "check">, ended: boolean): ObjectiveRun<PursuitResult> | undefined {
    if (outcome.status === "blocked" || ended) {
        const result = { authoring: outcome.status, ended: ended ? "The exploration ended this pursuit." : outcome.explanation };
        return ended || outcome.explanation.startsWith(NOT_A_BUG) ? { status: "completed", result } : { status: "writer_stopped", reason: outcome.explanation, result };
    }
    const mustApply = outcome.status === "complete" || p.operator === "invalid_input" || p.operator === "boundary_input";
    if (mustApply && !operatorApplied(outcome.steps, p.operator, { ...p.check, ...(outcome.addresses ? { addresses: outcome.addresses } : {}) })) {
        return { status: "writer_stopped", reason: OPERATOR_NOT_APPLIED, result: { applied: false, authoring: outcome.status } };
    }
    return undefined;
}

/**
 * Writes a pursuit's test as a newly registered account (`fresh.credentials`) and, when that ends unsaved (blocked, or the operator was
 * not applied), once more on the shared test account: a state only time, a back office or another role makes (a shipped order) is never
 * on a new, empty account. The objective's own budgets hold across both passes. Without a new account it writes once.
 */
export async function writeFreshThenShared(
    p: Pick<ObjectivePursuit, "operator" | "check">,
    fresh: { scenario: Scenario; credentials?: ReplayCredentials },
    shared: { scenario: Scenario; credentials?: ReplayCredentials },
    write: (scenario: Scenario, credentials: ReplayCredentials | undefined) => Promise<AuthorOutcome>,
    ended: () => boolean,
): Promise<{ outcome: AuthorOutcome; scenario: Scenario; retried: boolean }> {
    const first = await write(fresh.scenario, fresh.credentials ?? shared.credentials);
    if (!fresh.credentials || ended() || unsavedPursuit(first, p, false)?.status !== "writer_stopped") return { outcome: first, scenario: fresh.scenario, retried: false };
    return { outcome: await write(shared.scenario, shared.credentials), scenario: shared.scenario, retried: true };
}

/**
 * The pursuit's result when the test writer threw because the pursuit was ended, else undefined. Ended by its own limit: not finished,
 * and it says the steps so far were not saved (the writer keeps no partial test). Ended by the session or the loop: completed with the
 * reason (the loop records the session's stop itself).
 */
export function endedPursuit(err: unknown, aborted: boolean): ObjectiveRun<PursuitResult> | undefined {
    const limit = err instanceof ObjectiveLimitReached ? err : err instanceof Error && err.cause instanceof ObjectiveLimitReached ? err.cause : undefined;
    if (limit && !aborted) {
        const reason = `${limit.message.replace(/\.$/, "")} before its test was finished; the steps done so far were not saved.`;
        return { status: "writer_stopped", reason, result: { ended: reason } };
    }
    if (aborted || err instanceof ExplorationStopped || (err instanceof Error && err.cause instanceof ExplorationStopped)) return { status: "completed", result: { ended: err instanceof ExplorationStopped ? err.message : "The exploration ended this pursuit." } };
    return undefined;
}

/**
 * The run's AI client for one pursuit: every call (each test-writer step, review and verdict) first passes `gate`, which counts it and
 * throws when a budget is spent. The usage object stays the run's own, so tokens are counted where they always were.
 */
export function gatedLlm(base: LlmClient, gate: () => void): LlmClient {
    let wrapped: LanguageModel | undefined;
    const gated: LlmClient = {
        get modelName() {
            return base.modelName;
        },
        get model() {
            if (wrapped === undefined) {
                const m = base.model;
                // Only an AI SDK v3 model can be wrapped so each call passes the gate; any other (an older interface, a bare model id)
                // would make calls the session never counts, so it is refused instead of handed out ungated.
                if (typeof m !== "object" || m?.specificationVersion !== "v3") throw new Error(`The AI model "${base.modelName}" cannot be counted against the exploration's limits, so it is not used for exploring by objectives.`);
                wrapped = wrapLanguageModel({
                    model: m,
                    middleware: {
                        specificationVersion: "v3",
                        wrapGenerate: async ({ doGenerate }) => {
                            gate();
                            return doGenerate();
                        },
                        wrapStream: async ({ doStream }) => {
                            gate();
                            return doStream();
                        },
                    },
                });
            }
            return wrapped;
        },
        get usage() {
            return base.usage;
        },
        set usage(u) {
            base.usage = u;
        },
        text: async (a) => {
            gate();
            return base.text(a);
        },
        object: async (a) => {
            gate();
            return base.object(a);
        },
        ...(base.imageObject
            ? {
                  imageObject: (async (a: Parameters<NonNullable<LlmClient["imageObject"]>>[0]) => {
                      gate();
                      return base.imageObject!(a);
                  }) as LlmClient["imageObject"],
              }
            : {}),
        ...(base.setEventSink ? { setEventSink: (e: Parameters<NonNullable<LlmClient["setEventSink"]>>[0]) => base.setEventSink!(e) } : {}),
    };
    return gated;
}

/**
 * The loop's view of the test writer's actions, asked before each one runs (CP2 H-2): each as a stable key on a state. The state is the
 * address pattern of the page with the last action that was not a read. The action key names the element the action resolves to on the
 * page (role, accessible name and a digest of its form and landmark ancestry, when the test writer found it), not the locator text, so the
 * same button spelled another way is the same action (M-1). Neither holds a value typed or chosen (N-3): the same submit after another
 * quantity is the same action on the same state, so it is a repeat, and no typed value (a password) is kept in the log. A read (a wait, a check)
 * does not change the state, so alternating no-ops does not make a repeat look new. The same click twice in a row is two states (a
 * double submit); the same action again on the same state is a repeat the loop refuses. `freshPass` starts again from a start page.
 * The key is also the action log's row text, so what is left of its arguments is masked before it is built (explore/action-mask.ts: a
 * key pressed into a field named like a secret one, one of the run's `secrets`, or text that looks like a key is never in it; CP3 N-2).
 *
 * The request bound (CP3b R-2), which names the page cannot change: the page controls an element's name and what lies between two
 * clicks, so the tracker also counts, for the whole pursuit (no state, read, navigation or fresh pass resets it), the state-changing
 * requests each action sent, per page the action ran on (its address with ids, without the query: one control on three product pages is
 * three senders), (`request`, by method and address pattern: explore/request-target.ts), and what sent them (`senderOf`): an
 * element by its anchor (its form and landmark ancestry, labelled containers included, and its own tag, type and a field's name) with its
 * role and accessible name as first seen, kept on the element itself while it stays on the page (web/author.ts), so a page that renames
 * the control it was asked to click (a counter in its text) does not make a new sender, and every number and amount in a name is folded
 * anyway (`senderName`, CP3d U-3), with the element's place among its siblings of its kind keeping "Tab 1" and "Tab 2" apart; else the action's key; a navigation by its address pattern. The anchor alone is no sender (CP3c T-1): a page's form-less buttons often share one (BenchShop's
 * nine submit buttons in <main>), and one control's history must not refuse another. `before` gives a refusal for an action that is not
 * a read and would send a request target again past REQUEST_REPEAT_LIMIT: the same sender, once it has sent that target the limit's number
 * of times itself, or a click or key press on a form whose target was sent that often in all from this page (the form is the page's own record of
 * where it sends, whatever its buttons are called). A target many senders send (an analytics call on every click) is so counted per
 * sender and refuses no other control. A page that replaces a form-less control with a new element of another name
 * (other words, not only other numbers or prices) after every click (a re-render, a reload), or puts it in another place among its
 * siblings, makes a new sender each time: that is bounded by the action and step budgets, not by this bound (CP3c T-3).
 * An action that already sent a state-changing request is on a new state the next time (the application's data changed since): so the
 * same form submitted a second time with other values is allowed, and a third time is a repeat (and past the request bound). An action
 * that sent nothing keeps the state as before.
 * The one exemption is the run's own sign-in: the form whose field the engine filled with the run's password placeholder on the
 * engine's own sign-in page (`signInPath`, where the engine's sign-in found the form). What that form's own submit sends to its request
 * target is not counted, and that submit is not refused, so every pass of a pursuit may sign in again. The exemption is the form (its
 * `formId`, as recorded when the placeholder was filled), not its address (CP3c T-4): another form that posts to the same target (a
 * single-endpoint app's Delete) is counted like any other. A page cannot claim it: the placeholder is the engine's, and the page is the
 * one the engine signed in on.
 */
export const REQUEST_REPEAT_LIMIT = 2;
/**
 * The request bound's sender for an element (CP3c T-1): the sender web/author.ts found for it (`anchor.sender`: the element as first
 * seen, kept on it while it stays on the page), else its anchor digest with the role and accessible name of its identity
 * (`role "name" @digest`, web/author.ts targetIdentity) as `senderName` folds them (numbers too: without the element's place, two
 * controls that differ only by a number are one sender here).
 */
export function senderOf(anchor: { anchor: string; sender?: string }, target: string | undefined): string {
    if (anchor.sender) return `element ${anchor.sender}`;
    const named = senderName((target ?? "").split(" -> ")[0]!.replace(/ @[0-9a-z]+$/i, ""));
    return `element ${anchor.anchor}${named ? ` ${named}` : ""}`;
}
export function actionTracker(startUrl: string, secrets: readonly string[] = [], opts: { signInPath?: string } = {}): {
    before(a: { tool: string; args: unknown; target?: string; url?: string; read?: boolean; outline?: string; anchor?: { anchor: string; form?: string; formId?: string; sender?: string } }): { state: string; action: string; read: boolean; refusal?: string };
    after(a: { tool: string; args: unknown; ok: boolean; url?: string; read?: boolean }): void;
    freshPass(startUrl: string): void;
    request(target: string): void;
    limitReached(): boolean;
    signedIn(a: { form: string; formId?: string; url: string }): void;
} {
    let url = startUrl;
    let previous = "";
    let pending = "";
    /**
     * Per pursuit and per page (its address with ids, without the query; owner 2026-12-18, workflows-5): each request target, how
     * often it was sent from that page, and how often by each sender. The same Add to cart on three product pages is three pages' sends.
     */
    const sent = new Map<string, Map<string, { count: number; by: Map<string, number> }>>();
    const sentOn = (page: string) => sent.get(page) ?? new Map<string, { count: number; by: Map<string, number> }>();
    /** The senders of the action running now and the page it runs on (set by `before` for an action that is not a read). */
    let senders: string[] = [];
    let sendingPage = withoutQuery(startUrl);
    /** The run's own sign-in: each request target, and the form(s) (`formId`) whose own submit sends it uncounted. */
    const signIn = new Map<string, Set<string>>();
    /** The form whose submit is running now (a click or key press on it, not a read), for the sign-in exemption. */
    let submitting: string | undefined;
    const isSignIn = (target: string, formId: string | undefined): boolean => formId !== undefined && signIn.get(target)?.has(formId) === true;
    const sendersOf = (a: { tool: string; args: unknown; target?: string; anchor?: { anchor: string; sender?: string } }, key: string): string[] => {
        if (a.anchor) return [senderOf(a.anchor, a.target)];
        const to = (a.args as { url?: unknown } | null)?.url;
        if (a.tool === "navigate" && typeof to === "string") {
            try {
                return [`navigate ${pathPattern(withoutQuery(new URL(to, url).href))}`];
            } catch {
                /* keyed as given */
            }
        }
        return [`action ${key}`];
    };
    const SUBMITS = new Set(["click", "press"]);
    /** How often the requests this action would send were sent already (by it, or by its form for a submit), at most once less than the limit. */
    const sentBefore = (a: { tool: string; anchor?: { form?: string } }, mine: readonly string[]): number => {
        let n = 0;
        for (const [target, t] of sentOn(withoutQuery(url))) if ((SUBMITS.has(a.tool) && a.anchor?.form === target) || mine.some((m) => t.by.has(m))) n = Math.max(n, t.count);
        return Math.min(n, REQUEST_REPEAT_LIMIT - 1);
    };
    const overLimit = (a: { tool: string; anchor?: { form?: string; formId?: string } }, mine: readonly string[]): string | undefined => {
        for (const [target, t] of sentOn(withoutQuery(url))) {
            if (t.count < REQUEST_REPEAT_LIMIT) continue;
            // The run's own sign-in form submitted again (another form sent its target to the limit): not refused.
            if (SUBMITS.has(a.tool) && isSignIn(target, a.anchor?.formId)) continue;
            const byForm = SUBMITS.has(a.tool) && a.anchor?.form === target;
            // Counted per sender (CP3c T-1): only this control's own sends of the target refuse it.
            const bySender = mine.some((m) => (t.by.get(m) ?? 0) >= REQUEST_REPEAT_LIMIT);
            if (byForm || bySender)
                return maskAction(`The request ${target} was already sent ${t.count} times in this pursuit, and this action (${byForm ? "on the form that sends it" : "what sent it before"}) would send it again from the same page; it is not performed.`, secrets);
        }
        return undefined;
    };
    const moveTo = (to: string | undefined): void => {
        if (to) url = to;
    };
    /** What an action carries that is not its identity (N-3): the value typed or chosen (fill, select, a prompt's answer) and the model's own wording. */
    const notIdentity = (tool: string): string[] => ["why", "description", "promptText", ...(tool === "fill" || tool === "select" ? ["value"] : [])];
    const without = (args: Record<string, unknown>, drop: readonly string[]) => Object.fromEntries(Object.entries(args).filter(([k]) => !drop.includes(k)));
    const keyOf = (a: { tool: string; args: unknown; target?: string }): string => {
        const args = (a.args ?? null) as Record<string, unknown> | null;
        const TYPED = notIdentity(a.tool);
        if (a.tool === "navigate" && typeof args?.url === "string") {
            try {
                return `navigate ${new URL(args.url, url).href}`;
            } catch {
                /* not an address: keyed as given */
            }
        }
        if (a.target) {
            // What the action does beyond its target (the key pressed, the box checked; never the value typed); click and hover are given the locator itself.
            const rest = a.tool === "click" || a.tool === "hover" || !args ? {} : without(args, [...TYPED, "target", "to", "locator"]);
            // Masked before the key is built (CP3 N-2): the key is the action log's row text. The element's name and the locator say
            // whether what is left (a key pressed into it) went into a secret field.
            const field = `${a.target} ${JSON.stringify(args?.target ?? args?.locator ?? null)}`;
            return `${a.tool} ${a.target}${Object.keys(rest).length ? ` ${JSON.stringify(maskActionArgs(rest, secrets, field))}` : ""}`;
        }
        if (args && typeof args === "object" && !Array.isArray(args)) return `${a.tool} ${JSON.stringify(maskActionArgs(without(args, TYPED), secrets))}`;
        return `${a.tool} ${JSON.stringify(maskActionArgs(a.args ?? null, secrets)) ?? ""}`;
    };
    return {
        before: (a) => {
            moveTo(a.url);
            const action = keyOf(a);
            pending = action;
            const read = a.read === true;
            const mine = sendersOf(a, action);
            const before = read ? 0 : sentBefore(a, mine);
            // The address with its query values, and the page's outline when the writer read it, are in the digest: a "Next" on page 2 of a
            // list or on step 2 of a wizard at one address is a new state, not a repeat. The state stays `path|digest`, the shape coverage reads.
            const digest = createHash("sha256")
                .update(`${before ? `${previous}\n#sent ${before}` : previous}|${addressState(url)}|${a.outline ?? ""}`)
                .digest("hex")
                .slice(0, 12);
            const refusal = read ? undefined : overLimit(a, mine);
            if (!read) senders = refusal ? [] : mine;
            if (!read) sendingPage = withoutQuery(url);
            if (!read) submitting = !refusal && SUBMITS.has(a.tool) ? a.anchor?.formId : undefined;
            return { state: `${pathPattern(url)}|${digest}`, action, read, ...(refusal ? { refusal } : {}) };
        },
        signedIn: ({ form, formId, url: at }) => {
            if (!opts.signInPath || !formId) return;
            try {
                if (pathPattern(withoutQuery(at)) === pathPattern(withoutQuery(new URL(opts.signInPath, at).href))) signIn.set(form, (signIn.get(form) ?? new Set<string>()).add(formId));
            } catch {
                /* not an address: no exemption */
            }
        },
        request: (target) => {
            if (isSignIn(target, submitting)) return;
            // Counted on the page the action ran on, even when the request arrives after the page moved on (a submit that redirects).
            const onPage = sentOn(sendingPage);
            const t = onPage.get(target) ?? { count: 0, by: new Map<string, number>() };
            t.count += 1;
            for (const s of senders) t.by.set(s, (t.by.get(s) ?? 0) + 1);
            onPage.set(target, t);
            sent.set(sendingPage, onPage);
        },
        limitReached: () => [...sent.values()].some((onPage) => [...onPage.values()].some((t) => t.count >= REQUEST_REPEAT_LIMIT)),
        after: (a) => {
            if (!a.read) previous = pending;
            if (a.ok) moveTo(a.url);
        },
        freshPass: (start) => {
            url = start;
            previous = "";
            pending = "";
        },
    };
}
