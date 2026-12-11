import { registerAgentRoutes } from "../runners/agents-routes.js";
import { registerAgentRunRoutes } from "../testing-agents/run-routes.js";
import { registerRunnerRoutes } from "../runners/routes.js";
import { registerAuthoringRoutes } from "../authoring/routes.js";
import { registerBlockRoutes } from "../authoring/blocks-routes.js";
import { registerCleanupRoutes } from "../environments/cleanup-routes.js";
import { registerContractRoutes } from "../quality/contracts-routes.js";
import { registerSelectionRoutes } from "../selection/routes.js";
import { registerDashboardRoutes } from "../quality/dashboard-routes.js";
import { registerDslRoutes } from "../authoring/dsl-routes.js";
import { registerGenerateScriptRoutes } from "../cases/generate-scripts-routes.js";
import { registerDeviceFarmRoutes } from "../mobile/device-farms-routes.js";
import { registerCustomScriptRoutes } from "../custom-scripts/routes.js";
import { registerEnvironmentRoutes } from "../environments/routes.js";
import { registerEvidenceRoutes } from "../runs/evidence-routes.js";
import { registerExplorerRoutes } from "../explore/explorer-routes.js";
import { registerKnowledgeRoutes } from "../knowledge/routes.js";
import { registerProjectKnowledgeRoutes } from "../knowledge/project-routes.js";
import { registerExploreFindingRoutes } from "../findings/explore-routes.js";
import { registerFindingRoutes } from "../findings/routes.js";
import { registerLayoutDismissRoutes } from "../findings/layout-dismiss-routes.js";
import { registerCaseOutcomeRoutes } from "../cases/outcome-routes.js";
import { registerAgentWorkspaceRoutes } from "../testing-agents/workspace-routes.js";
import { registerPreflightRoutes } from "../preflight/routes.js";
import { registerAuthRoutes } from "../auth/routes.js";
import { registerUserRoutes } from "../auth/users-routes.js";
import { registerProjectAccessRoutes } from "../auth/project-access-routes.js";
import { registerMemberRoutes } from "../auth/members-routes.js";
import { registerProjectSettingsRoutes } from "../projects/routes.js";
import { registerProjectAiModelRoutes } from "../ai/project-model-routes.js";
import { registerDbProbeRoutes } from "../environments/db-probe-routes.js";
import { registerProjectFolderRoutes } from "../projects/folders-routes.js";
import { registerLibraryRoutes } from "../authoring/libraries-routes.js";
import { registerLlmHealthRoutes } from "../ai/llm-health-routes.js";
import { registerCompactSnapshotRoutes } from "../ai/snapshot-settings.js";
import { registerPromptCacheRoutes } from "../ai/prompt-cache-settings.js";
import { registerLlmRoutingRoutes } from "../ai/llm-routing.js";
import { registerAiConfigRoutes } from "../ai/config-routes.js";
import { registerWithoutAiRoutes } from "../ai/without-ai-settings.js";
import { registerEmulatorSetupRoutes } from "../mobile/emulator-setup.js";
import { registerEvalRoutes } from "../quality/eval-routes.js";
import { registerFrameworkRoutes } from "../projects/frameworks-routes.js";
import { registerGitImportRoutes } from "../git-import/routes.js";
import { registerSpecEditRoutes } from "../authoring/spec-edit-routes.js";
import { registerHealingRoutes } from "../reviews/healing-routes.js";
import { registerHardSignInRoutes } from "../environments/hard-signin-routes.js";
import { registerIdentityRoutes } from "../environments/identity-routes.js";
import { registerImportRoutes } from "../authoring/imports-routes.js";
import { registerIntegrationRoutes } from "../issues/routes.js";
import { registerMemoryRoutes } from "../knowledge/memory-routes.js";
import { registerNotesRoutes } from "../knowledge/notes-routes.js";
import { latestAppModel, registerAppIntelRoutes } from "../knowledge/app-intel-routes.js";
import { registerOpsRoutes } from "../ops/routes.js";
import { registerLocatorRoutes } from "../authoring/locators-routes.js";
import { registerManualCaseRoutes } from "../cases/manual-cases-routes.js";
import { registerRequirementRoutes } from "../cases/requirements-routes.js";
import { registerPerformanceRoutes } from "../quality/performance-routes.js";
import { registerPlanRoutes } from "../explore/plans-routes.js";
import { registerQuarantineRoutes } from "../quality/quarantine-routes.js";
import { registerLiveSessionRoutes } from "../recorder/live-session-routes.js";
import { registerRecorderRoutes } from "../recorder/routes.js";
import { registerReportRoutes } from "../reports/routes.js";
import { registerSentryRoutes } from "../sentry/routes.js";
import { registerCodeHostRoutes } from "../code-host/routes.js";
import { registerSharedIntegrationRoutes } from "../issues/shared-integrations-routes.js";
import { registerUsageRoutes } from "../ai/usage-routes.js";
import { registerStreamRoutes } from "../stream/routes.js";
import { registerTriggerRoutes } from "../automation/triggers-routes.js";
import { registerRetentionRoutes } from "../retention/routes.js";
import { registerRunbookRoutes } from "../automation/runbooks-routes.js";
import { registerRunnerKitRoutes } from "../runner-kit/routes.js";
import { registerRunnerUpdateRoutes } from "../runners/updates-routes.js";
import { registerRunRoutes } from "../runs/routes.js";
import { registerScheduleRoutes } from "../automation/schedules-routes.js";
import { registerSuiteRoutes } from "../runs/suites-routes.js";
import { registerTestManageRoutes } from "../authoring/test-manage-routes.js";
import type { RouteCtx } from "./types.js";
import { registerVariantRoutes } from "../runs/variants-routes.js";
import { registerWebPageRoutes } from "../environments/web-pages-routes.js";
import { registerPhoneStateRoutes } from "../mobile/phone-state-routes.js";
import { registerPhoneDeviceRoutes } from "../mobile/phone-device-routes.js";
import { registerPortableRoutes } from "../custom-scripts/portable-routes.js";
import { registerReviewRoutes } from "../reviews/routes.js";
import { registerTestingAgentRoutes } from "../testing-agents/routes.js";
import { registerAgentInputRoutes } from "../testing-agents/inputs-routes.js";
import { registerProjectSignInRoutes } from "../environments/project-sign-in-routes.js";
import { registerC4tTriageAiRoutes } from "../triage/c4t-ai-routes.js";
import { registerTriageRoutes } from "../triage/routes.js";
import { registerNotificationRoutes } from "../alerts/notifications-routes.js";
import { registerTriageJiraRoutes } from "../triage/jira-routes.js";
import { registerTriageRunRoutes } from "../triage/run-routes.js";
import { registerAzureDevOpsRoutes } from "../azure-devops/routes.js";
import { registerSecurityRoutes } from "../../security/routes/index.js";

export type { RouteCtx } from "./types.js";

/** Feature route modules, registered by the core server after its own routes. Each module owns its own file. */
export function registerFeatureRoutes(ctx: RouteCtx): void {
    // Health, readiness, metrics and request ids (outside /api/; its hooks see every request): ops/routes.ts.
    registerOpsRoutes(ctx);
    registerVariantRoutes(ctx);
    registerScheduleRoutes(ctx);
    registerIntegrationRoutes(ctx);
    registerPerformanceRoutes(ctx);
    registerContractRoutes(ctx);
    // Which tests a change would call for: a read-only recommendation (selection/routes.ts).
    registerSelectionRoutes(ctx);
    registerIdentityRoutes(ctx);
    registerHardSignInRoutes(ctx);
    registerReportRoutes(ctx);
    registerMemoryRoutes(ctx);
    // Notes for the AI, written by people (knowledge/notes-routes.ts, round 53).
    registerNotesRoutes(ctx);
    registerAppIntelRoutes(ctx);
    registerEnvironmentRoutes(ctx);
    registerHealingRoutes(ctx);
    registerTriggerRoutes(ctx);
    registerCleanupRoutes(ctx);
    registerDashboardRoutes(ctx);
    registerAuthoringRoutes(ctx);
    registerImportRoutes(ctx);
    registerEvidenceRoutes(ctx);
    registerRunbookRoutes(ctx);
    registerManualCaseRoutes(ctx);
    // Requirements as records and the tests that cover them (cases/requirements-routes.ts).
    registerRequirementRoutes(ctx);
    // Candidate findings from exploration, read only (findings/explore-routes.ts, testing-engine Phase 3).
    registerExploreFindingRoutes(ctx);
    // One findings list with the lifecycle, security findings read only (findings/routes.ts, testing-engine Phase 5).
    registerFindingRoutes(ctx);
    registerLayoutDismissRoutes(ctx);
    registerSentryRoutes(ctx);
    // A project's code repository on GitHub, for change-aware testing (code-host/routes.ts, Phase 6).
    registerCodeHostRoutes(ctx);
    // Integrations set up once for an organisation, and the projects that use them (issues/shared-integrations-routes.ts).
    registerSharedIntegrationRoutes(ctx);
    registerRetentionRoutes(ctx);
    registerUsageRoutes(ctx);
    registerQuarantineRoutes(ctx);
    registerAgentRoutes(ctx);
    registerRunnerRoutes(ctx);
    registerRunnerKitRoutes(ctx);
    registerRunnerUpdateRoutes(ctx);
    registerLocatorRoutes(ctx);
    registerFrameworkRoutes(ctx);
    registerStreamRoutes(ctx);
    registerRecorderRoutes(ctx);
    registerLiveSessionRoutes(ctx);
    registerCustomScriptRoutes(ctx);
    registerGitImportRoutes(ctx);
    registerSpecEditRoutes(ctx);
    registerBlockRoutes(ctx);
    registerDslRoutes(ctx);
    // "Generate test scripts using AI": written cases into AI draft scripts (cases/generate-scripts-routes.ts, round 38).
    registerGenerateScriptRoutes(ctx);
    registerDeviceFarmRoutes(ctx);
    // Phone start state: the app's permissions for the "Grant these permissions" checklist (mobile/phone-state-routes.ts).
    registerPhoneStateRoutes(ctx);
    // Phone settings, "Is this phone ready?", reversible phone changes, the sign-in pause (round 24, DEVICE).
    registerPhoneDeviceRoutes(ctx);
    registerRunRoutes(ctx);
    // Test suites a person builds: ordered tests, how they run, runs and schedules (runs/suites-routes.ts).
    registerSuiteRoutes(ctx);
    // Renaming, deleting and ordering the project's test scripts (authoring/test-manage-routes.ts).
    registerTestManageRoutes(ctx);
    registerAgentRunRoutes(ctx);
    // Review and approval of test versions, the scripts list and the review queue (reviews/routes.ts).
    registerReviewRoutes(ctx);
    registerPlanRoutes(ctx);
    registerExplorerRoutes(ctx);
    registerKnowledgeRoutes(ctx);
    registerProjectKnowledgeRoutes(ctx);
    // The Test Case Generation outcome: its tree, pages and test cases, and the workbook (cases/outcome-routes.ts, founder 2026-11-19).
    registerCaseOutcomeRoutes(ctx, (id) => latestAppModel(ctx.p, id));
    // The Agent Workspace: each chosen agent's status, its outcome and its runs (testing-agents/workspace-routes.ts).
    registerAgentWorkspaceRoutes(ctx, (id) => latestAppModel(ctx.p, id));
    registerPreflightRoutes(ctx);
    // People and access: signing in, a person's own account, people, activity, single sign-on (auth/routes.ts, auth/users-routes.ts).
    registerAuthRoutes(ctx);
    registerUserRoutes(ctx);
    // Per-project access: which projects a person may see (auth/project-access-routes.ts; the check is auth/project-scope.ts).
    registerProjectAccessRoutes(ctx);
    // A project's people and Project Admins (auth/members-routes.ts, round 25: ACCESS_MODEL.md).
    registerMemberRoutes(ctx);
    registerProjectSettingsRoutes(ctx);
    registerProjectAiModelRoutes(ctx);
    // A project's database checks: the customer's probe address and token (environments/db-probe-routes.ts, Phase 4 D-c).
    registerDbProbeRoutes(ctx);
    registerProjectFolderRoutes(ctx);
    // Testing agents and the agents chosen for a project (testing-agents/routes.ts, round 37).
    registerTestingAgentRoutes(ctx);
    // What a project's testing agents need, kept on its Requirements tab (testing-agents/inputs-routes.ts, round 38).
    registerAgentInputRoutes(ctx);
    // The project's sign-in, for any project: what runs type for {{credentials.*}} (environments/project-sign-in-routes.ts).
    registerProjectSignInRoutes(ctx);
    // Reusable libraries of an organisation, and a project using and publishing their items (authoring/libraries-routes.ts, round 37).
    registerLibraryRoutes(ctx);
    registerLlmHealthRoutes(ctx);
    // Smaller page snapshots switch, Settings, AI model (platform/ai/snapshot-settings.ts, docs/features/ai/smaller-snapshots.md).
    registerCompactSnapshotRoutes(ctx);
    // Prompt caching switch, Settings, AI model (platform/ai/prompt-cache-settings.ts, docs/features/ai/prompt-caching.md).
    registerPromptCacheRoutes(ctx);
    // Fast model for routine steps, Settings, AI model (platform/ai/llm-routing.ts, docs/features/ai/model-routing.md).
    registerLlmRoutingRoutes(ctx);
    // Who pays for a project's AI, which configuration it uses, and the keys (ai/config-routes.ts).
    registerAiConfigRoutes(ctx);
    // AI bug triage for Crowd4Test on a person's own AI key, server to server (triage/c4t-ai-routes.ts).
    registerC4tTriageAiRoutes(ctx);
    // Bug Triage projects: bugs, decisions, import (triage/routes.ts).
    registerTriageRoutes(ctx);
    // A person's in-app notifications, the bell in the top bar (alerts/notifications-routes.ts).
    registerNotificationRoutes(ctx);
    // Bug Triage: Jira for a bug and the report workbook (triage/jira-routes.ts).
    registerTriageJiraRoutes(ctx);
    // Bug Triage: the AI run (triage/run-routes.ts).
    registerTriageRunRoutes(ctx);
    // Azure DevOps bug triage: connections and the service hook (azure-devops/routes.ts).
    registerAzureDevOpsRoutes(ctx);
    // Repair without AI first and exploration reuse, Settings, AI model (platform/ai/without-ai-settings.ts, docs/features/ai/repair-and-reuse-without-ai.md).
    registerWithoutAiRoutes(ctx);
    // Downloadable "set up the Android emulator" script, Settings, Mobile testing (platform/mobile/emulator-setup.ts, docs/features/phone/emulator-setup.md).
    registerEmulatorSetupRoutes(ctx);
    registerEvalRoutes(ctx);
    // Test files for upload steps and the test data reset before a run (environments/web-pages-routes.ts).
    registerWebPageRoutes(ctx);
    // One test as a folder that runs on its own computer (custom-scripts/portable-routes.ts, docs/features/authoring/portable-code-tests.md).
    registerPortableRoutes(ctx);
    // Security Assessment module, /api/v1/security (src/security/routes/index.ts, docs/features/security/security-assessment.md).
    registerSecurityRoutes(ctx);
}
