import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import { AGENTS_MIGRATION, PERSONAL_RUNNERS_MIGRATION, RUNNER_LIFECYCLE_MIGRATION, RUNNER_RESET_MIGRATION, RUNNER_SHARING_MIGRATION, RUNNER_SHOW_BROWSER_MIGRATION } from "../runners/agent-store.js";
import { BLOCKS_MIGRATION } from "../authoring/block-store.js";
import { CANDIDATE_FINDINGS_MIGRATION, FINDING_LIFECYCLE_MIGRATION, FINDING_ROOT_CAUSE_MIGRATION, refingerprintChecks, refingerprintFindings } from "../findings/candidate-finding-store.js";
import { CLEANUP_MIGRATION } from "../environments/cleanup-store.js";
import { codeHostMigration } from "../code-host/store.js";
import { CUSTOM_MIGRATION } from "../custom-scripts/store.js";
import { DEVICE_FARM_MIGRATION } from "../mobile/device-farm-store.js";
import { SPEC_VERSIONS_MIGRATION } from "../authoring/spec-version-store.js";
import { DRIFT_MIGRATION } from "../quality/drift-store.js";
import { EVAL_MIGRATION } from "../quality/eval-store.js";
import { AGENT_RUNS_MIGRATION } from "../testing-agents/run-store.js";
import { ENVIRONMENTS_MIGRATION } from "../environments/store.js";
import { FRAMEWORK_SETTINGS_MIGRATION } from "../projects/framework-settings-store.js";
import { HEALING_MIGRATION } from "../reviews/healing-store.js";
import { IDENTITY_MIGRATION } from "../environments/identity-store.js";
import { LIVE_SESSION_MIGRATION } from "../recorder/live-session-store.js";
import { LOCATORS_MIGRATION } from "../authoring/locator-store.js";
import { CASE_WORKBOOK_FIELDS_MIGRATION, caseTypesMigration, MANUAL_MIGRATION } from "../cases/manual-case-store.js";
import { MEMORY_MIGRATION } from "../knowledge/memory-store.js";
import { NOTES_MIGRATION } from "../knowledge/notes-store.js";
import { PERFORMANCE_MIGRATION } from "../quality/perf-store.js";
import { QUARANTINE_MIGRATION } from "../quality/quarantine-store.js";
import { RETENTION_MIGRATION } from "../retention/store.js";
import { RUNBOOKS_MIGRATION } from "../automation/runbook-store.js";
import { SESSIONS_MIGRATION } from "../environments/session-store.js";
import { SCHEDULES_MIGRATION } from "../automation/schedule-schema.js";
import { addCacheColumns, USAGE_MIGRATION } from "../ai/usage-store.js";
import { AI_CONFIG_MIGRATION, AI_KEYS_MIGRATION, backfillChosenKeys } from "../ai/config-store.js";
import { WEB_PAGES_MIGRATION } from "../environments/test-data-reset-store.js";
import { addActorColumns, USERS_MIGRATION } from "../auth/user-store.js";
import { SECURITY_MIGRATION } from "../../security/store.js";
import { MEMBERSHIP_MIGRATION, PROJECT_ACCESS_MIGRATION } from "../auth/project-access-store.js";
import { SECURITY_SIGNIN_MIGRATION } from "../../security/extras.js";
import { PROJECT_SETUP_MIGRATION } from "../projects/setup.js";
import { SHARED_STATE_MIGRATION } from "./shared-state.js";
import { FOLDERS_MIGRATION } from "../projects/folders.js";
import { LIBRARY_MIGRATION } from "../authoring/library-store.js";
import { REVIEW_MIGRATION } from "../reviews/store.js";
import { APPROVAL_DEPS_MIGRATION } from "../reviews/approval-deps.js";
import { AGENT_SETTINGS_MIGRATION, TESTING_AGENTS_MIGRATION } from "../testing-agents/agents.js";
import { SHARED_INTEGRATIONS_MIGRATION } from "../issues/shared-integrations.js";
import { PROJECT_APP_MIGRATION } from "../projects/app.js";
import { APP_INTEL_MIGRATION, APP_INTEL_V2_MIGRATION, APP_WORKFLOW_DECISIONS_MIGRATION } from "../knowledge/app-intel-store.js";
import { agentInputsMigration } from "../testing-agents/inputs-store.js";
import { RESPONSE_CACHE_MIGRATION } from "../ai/llm-response-cache.js";
import { DB_PROBE_MIGRATION } from "../environments/db-probe-store.js";
import { KNOWLEDGE_MIGRATION } from "../knowledge/store.js";
import { backfillFiledValues, TRIAGE_FILED_MIGRATION, TRIAGE_MIGRATION } from "../triage/store.js";
import { ADO_FIELDS_MIGRATION, ADO_MIGRATION } from "../azure-devops/store.js";
import { sqliteDialect, type Dialect } from "./sql-dialect.js";
import { sqliteSql, type Sql } from "./sql.js";

// Loaded via require so bundlers/test runners that strip the `node:` prefix don't break `node:sqlite`.
const { DatabaseSync: DatabaseSyncImpl } = createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");

const MIGRATIONS: string[] = [
    /* 1 */ `
CREATE TABLE users (
    id TEXT PRIMARY KEY, email TEXT NOT NULL UNIQUE, name TEXT, created_at TEXT NOT NULL
);
CREATE TABLE projects (
    id TEXT PRIMARY KEY, owner_id TEXT NOT NULL REFERENCES users(id), name TEXT NOT NULL, description TEXT,
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE TABLE applications (
    id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    url TEXT NOT NULL, origin TEXT NOT NULL,
    config_json TEXT NOT NULL,            -- non-secret generation settings (scope, limits, targets...)
    credentials_enc TEXT,                 -- AES-256-GCM encrypted JSON {username,password,apiToken,apiAuthHeader}
    app_model_json TEXT,                  -- latest discovered ApplicationModel
    model_updated_at TEXT,
    created_at TEXT NOT NULL
);
CREATE TABLE environments (
    id TEXT PRIMARY KEY, application_id TEXT NOT NULL REFERENCES applications(id) ON DELETE CASCADE,
    name TEXT NOT NULL, base_url TEXT NOT NULL, api_base_url TEXT, variables_json TEXT, is_default INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE test_suites (
    id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    name TEXT NOT NULL, slug TEXT NOT NULL, created_at TEXT NOT NULL, UNIQUE (project_id, slug)
);
CREATE TABLE generation_jobs (
    id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    application_id TEXT NOT NULL REFERENCES applications(id) ON DELETE CASCADE,
    status TEXT NOT NULL,                 -- QUEUED DISCOVERING ANALYZING PLANNING GENERATING VALIDATING COMPLETED PARTIALLY_COMPLETED FAILED
    options_json TEXT NOT NULL, progress_json TEXT NOT NULL, counters_json TEXT NOT NULL,
    error TEXT, attempts INTEGER NOT NULL DEFAULT 0, lease_until INTEGER, cancel_requested INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL, started_at TEXT, finished_at TEXT, updated_at TEXT NOT NULL
);
CREATE INDEX idx_jobs_status ON generation_jobs(status, created_at);
CREATE TABLE test_cases (
    id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    suite_id TEXT NOT NULL REFERENCES test_suites(id) ON DELETE CASCADE, job_id TEXT REFERENCES generation_jobs(id) ON DELETE SET NULL,
    test_key TEXT NOT NULL, title TEXT NOT NULL, kind TEXT NOT NULL, type TEXT NOT NULL, priority TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'ACTIVE',
    validation_status TEXT NOT NULL,      -- PENDING VALIDATING VALIDATED FAILED_VALIDATION NEEDS_REVIEW
    validation_reason TEXT, framework TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
    spec_json TEXT NOT NULL,              -- canonical TestSpecification (source of truth)
    generation_meta_json TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
    UNIQUE (project_id, test_key)
);
CREATE INDEX idx_tests_project ON test_cases(project_id, validation_status);
CREATE TABLE generated_scripts (
    id TEXT PRIMARY KEY, test_case_id TEXT NOT NULL REFERENCES test_cases(id) ON DELETE CASCADE,
    framework TEXT NOT NULL, filename TEXT NOT NULL, content TEXT NOT NULL, content_hash TEXT NOT NULL,
    storage_path TEXT, version INTEGER NOT NULL, is_current INTEGER NOT NULL DEFAULT 1, executable INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL
);
CREATE INDEX idx_scripts_test ON generated_scripts(test_case_id, is_current);
CREATE TABLE test_executions (
    id TEXT PRIMARY KEY, test_case_id TEXT NOT NULL REFERENCES test_cases(id) ON DELETE CASCADE,
    script_id TEXT REFERENCES generated_scripts(id) ON DELETE SET NULL, job_id TEXT,
    attempt INTEGER NOT NULL, status TEXT NOT NULL, duration_ms INTEGER, error TEXT, started_at TEXT NOT NULL, finished_at TEXT
);
CREATE TABLE test_execution_steps (
    id TEXT PRIMARY KEY, execution_id TEXT NOT NULL REFERENCES test_executions(id) ON DELETE CASCADE,
    idx INTEGER NOT NULL, title TEXT NOT NULL, status TEXT NOT NULL, error TEXT
);
CREATE TABLE agent_runs (
    id TEXT PRIMARY KEY, job_id TEXT NOT NULL REFERENCES generation_jobs(id) ON DELETE CASCADE,
    role TEXT NOT NULL, subject TEXT, status TEXT NOT NULL, summary TEXT, started_at TEXT NOT NULL, finished_at TEXT
);
CREATE TABLE agent_actions (
    id INTEGER PRIMARY KEY AUTOINCREMENT, run_id TEXT NOT NULL REFERENCES agent_runs(id) ON DELETE CASCADE,
    tool TEXT NOT NULL, args_json TEXT, ok INTEGER NOT NULL, observation TEXT, created_at TEXT NOT NULL
);
CREATE TABLE agent_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT, job_id TEXT NOT NULL REFERENCES generation_jobs(id) ON DELETE CASCADE,
    stage TEXT NOT NULL, kind TEXT NOT NULL, level TEXT NOT NULL, message TEXT NOT NULL, data_json TEXT, created_at TEXT NOT NULL
);
CREATE INDEX idx_events_job ON agent_events(job_id, id);
CREATE TABLE artifacts (
    id TEXT PRIMARY KEY, project_id TEXT NOT NULL, job_id TEXT, test_case_id TEXT, execution_id TEXT,
    kind TEXT NOT NULL, path TEXT NOT NULL, size INTEGER, created_at TEXT NOT NULL
);
CREATE INDEX idx_artifacts_test ON artifacts(test_case_id);
`,
    /* 2 */ `
-- Worker identity holding the lease; guards against a stalled worker writing to a reclaimed job.
ALTER TABLE generation_jobs ADD COLUMN lease_owner TEXT;
`,
    // Slots 3-5 are owned by feature modules (one each) so parallel work never edits the same entry.
    /* 3: cross-browser / responsive variants */ `
-- Which browser / screen size a run used. NULL = the base validation run (desktop Chrome), so everything
-- written before this feature keeps its meaning. Variant rows carry status passed | failed | unavailable | skipped.
ALTER TABLE test_executions ADD COLUMN variant TEXT;
CREATE INDEX idx_exec_variant ON test_executions(test_case_id, variant);
`,
    /* 4: schedules, alert channels, alert log, run summaries (schema lives in schedule-schema.ts) */ SCHEDULES_MIGRATION,
    /* 5: issue-tracker integrations and issue links */ `
CREATE TABLE integrations (
    id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    kind TEXT NOT NULL,                   -- github | jira
    name TEXT NOT NULL,
    config_json TEXT NOT NULL,            -- non-secret settings (owner/repo, base URL, project key, account email...)
    secret_enc TEXT NOT NULL,             -- AES-256-GCM encrypted JSON {token}; never returned by the API
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE INDEX idx_integrations_project ON integrations(project_id);
CREATE TABLE issue_links (
    id TEXT PRIMARY KEY, test_case_id TEXT NOT NULL REFERENCES test_cases(id) ON DELETE CASCADE,
    -- Kept (set to NULL) when an integration is removed: the issue still exists in the tracker.
    integration_id TEXT REFERENCES integrations(id) ON DELETE SET NULL,
    provider TEXT NOT NULL, external_id TEXT NOT NULL, url TEXT NOT NULL, title TEXT, created_at TEXT NOT NULL
);
CREATE INDEX idx_issue_links_test ON issue_links(test_case_id);
CREATE UNIQUE INDEX idx_issue_links_once ON issue_links(test_case_id, integration_id) WHERE integration_id IS NOT NULL;
`,
    /* 6: page-speed metrics (schema lives in perf-store.ts) */ PERFORMANCE_MIGRATION,
    /* 7: API surface snapshots and contract findings */ `-- reserved`,
    /* 8: named test accounts, encrypted (schema lives in identity-store.ts) */ IDENTITY_MIGRATION,
    /* 9: API shape snapshots for drift detection (schema lives in drift-store.ts) */ DRIFT_MIGRATION,
    /* 10: site memory, structural notes per project and application (schema lives in memory-store.ts) */ MEMORY_MIGRATION,
    /* 11: named environments, test data sets, per-environment results (schema lives in environments-store.ts) */ ENVIRONMENTS_MIGRATION,
    /* 12: locator-healing proposals and deploy trigger tokens (schema lives in healing-store.ts / trigger-store.ts) */ HEALING_MIGRATION,
    /* 13: created-record ledger for test-data cleanup (schema lives in cleanup-store.ts) */ CLEANUP_MIGRATION,
    /* 14: runbooks and their runs (schema lives in runbook-store.ts) */ RUNBOOKS_MIGRATION,
    /* 15: manual test cases, case runs and release sign-offs (schema lives in manual-case-store.ts) */ MANUAL_MIGRATION,
    /* 16: retention policy and pruning log (schema lives in retention-store.ts) */ RETENTION_MIGRATION,
    /* 17: AI usage, prices and budgets (schema lives in usage-store.ts) */ USAGE_MIGRATION,
    /* 18: flaky-test quarantine and its history (schema lives in quarantine-store.ts) */ QUARANTINE_MIGRATION,
    /* 19: runner agents: tokens, registry, task queue, uploaded files (schema lives in agent-store.ts) */ AGENTS_MIGRATION,
    /* 20: object repository: named locators and their uses (schema lives in locator-store.ts) */ LOCATORS_MIGRATION,
    /* 21: per-project framework settings (schema lives in framework-settings-store.ts) */ FRAMEWORK_SETTINGS_MIGRATION,
    /* 22: custom scripts: take-over state, script versions, helper modules (schema lives in custom-script-store.ts) */ CUSTOM_MIGRATION,
    /* 23: earlier versions of a test's steps from the step editor (schema lives in spec-version-store.ts) */ SPEC_VERSIONS_MIGRATION,
    /* 24: audit trail of sessions driven step by step (schema lives in live-session-store.ts) */ LIVE_SESSION_MIGRATION,
    /* 25: reusable step groups ("blocks") per project (schema lives in block-store.ts) */ BLOCKS_MIGRATION,
    /* 26: people and access: accounts, sessions, personal tokens, invites, activity, SSO settings (schema lives in user-store.ts) */ USERS_MIGRATION,
    /* 27: device farms: provider connections, where phone tests run, farm sessions (schema lives in device-farm-store.ts) */ DEVICE_FARM_MIGRATION,
    /* 28: hard sign-ins: saved signed-in sessions, the test mailbox, forwarded mail (schema lives in session-store.ts) */ SESSIONS_MIGRATION,
    /* 29: evaluation runs of the AI tester (schema lives in eval-store.ts) */ EVAL_MIGRATION,
    /* 30: test files for upload steps and test data reset hooks (schema lives in test-data-reset-store.ts) */ WEB_PAGES_MIGRATION,
    /* 31: security assessment: applications, authorizations, assessments, findings, history, audit (schema lives in src/security/store.ts) */ SECURITY_MIGRATION,
    /* 32: per-project access: "all projects" or "only these projects" with a role in each (schema lives in project-access-store.ts) */ PROJECT_ACCESS_MIGRATION,
    /* 33: security assessment: saved sign-in used, sensitive workflows, uploaded API documents (schema lives in src/security/extras.ts) */ SECURITY_SIGNIN_MIGRATION,
    /* 34: project members with the Project Admin flag, Crowd4Test accounts and organizations (schema lives in project-access-store.ts) */ MEMBERSHIP_MIGRATION,
    /* 35: project platforms, testing modes, code engines and the linked Crowd4Test project (schema lives in project-setup.ts) */ PROJECT_SETUP_MIGRATION,
    /* 36: one version number per test and framework, so a concurrent writer fails and retries instead of duplicating it (Repo.addScript) */ `
-- Versions are counted per framework (Repo.addScript, backup restore), so (test_case_id, version) alone repeats for a test with two
-- frameworks. Both writers take MAX + 1 under SQLite's single writer, so existing data has no duplicates.
CREATE UNIQUE INDEX idx_scripts_version ON generated_scripts(test_case_id, framework, version);
`,
    /* 37: state every process must see, out of DATA_DIR: the worker heartbeat and the runner update settings (schema lives in shared-state.ts) */ SHARED_STATE_MIGRATION,
    /* 38: requirements as records, and which test cases cover each (the rules live in requirement-store.ts) */ `
-- One requirement of a project. ref is what people call it (REQ-12), unique in the project whatever its case (ref_key is its upper case).
CREATE TABLE requirements (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    ref TEXT NOT NULL,
    ref_key TEXT NOT NULL,
    title TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    acceptance_criteria TEXT NOT NULL DEFAULT '',
    priority TEXT NOT NULL,               -- critical high medium low
    status TEXT NOT NULL,                 -- draft active retired
    source TEXT NOT NULL,                 -- typed imported ai
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    created_by TEXT NOT NULL DEFAULT '',
    updated_by TEXT NOT NULL DEFAULT ''
);
CREATE UNIQUE INDEX idx_requirements_ref ON requirements(project_id, ref_key);
-- A requirement and a test case that checks it, many to many: an automated test (test_cases) or a manual case, exactly one of them.
CREATE TABLE requirement_links (
    id TEXT PRIMARY KEY,
    requirement_id TEXT NOT NULL REFERENCES requirements(id) ON DELETE CASCADE,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    test_case_id TEXT REFERENCES test_cases(id) ON DELETE CASCADE,
    manual_case_id TEXT REFERENCES manual_cases(id) ON DELETE CASCADE,
    origin TEXT NOT NULL,                 -- person generated
    created_at TEXT NOT NULL,
    created_by TEXT NOT NULL DEFAULT '',
    CHECK ((test_case_id IS NULL) <> (manual_case_id IS NULL))
);
CREATE UNIQUE INDEX idx_requirement_links_test ON requirement_links(requirement_id, test_case_id);
CREATE UNIQUE INDEX idx_requirement_links_manual ON requirement_links(requirement_id, manual_case_id);
CREATE INDEX idx_requirement_links_project ON requirement_links(project_id);
CREATE INDEX idx_requirement_links_by_test ON requirement_links(test_case_id);
CREATE INDEX idx_requirement_links_by_manual ON requirement_links(manual_case_id);
`,
    /* 39: user-built test suites: their ordered tests, how they run, their runs and the schedules that start them (the rules live in suite-store.ts) */ `
-- A suite a person builds in a project, and how it runs. environment NULL = the project's own address; browsers_json lists extra browser ids.
CREATE TABLE built_suites (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    environment TEXT,
    confirm_production INTEGER NOT NULL DEFAULT 0,
    browsers_json TEXT NOT NULL DEFAULT '[]',
    retries INTEGER NOT NULL DEFAULT 0,
    stop_on_failure INTEGER NOT NULL DEFAULT 0,
    created_by TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
CREATE INDEX idx_built_suites_project ON built_suites(project_id, created_at);
-- The suite's test cases in run order (position 0..n-1). A deleted test leaves every suite it was in.
CREATE TABLE built_suite_tests (
    suite_id TEXT NOT NULL REFERENCES built_suites(id) ON DELETE CASCADE,
    test_case_id TEXT NOT NULL REFERENCES test_cases(id) ON DELETE CASCADE,
    position INTEGER NOT NULL,
    PRIMARY KEY (suite_id, test_case_id)
);
CREATE INDEX idx_built_suite_tests_test ON built_suite_tests(test_case_id);
-- Which jobs ran a suite: trigger_kind manual | schedule.
CREATE TABLE built_suite_runs (
    job_id TEXT PRIMARY KEY REFERENCES generation_jobs(id) ON DELETE CASCADE,
    suite_id TEXT NOT NULL REFERENCES built_suites(id) ON DELETE CASCADE,
    trigger_kind TEXT NOT NULL,
    schedule_id TEXT,
    test_count INTEGER NOT NULL,
    created_at TEXT NOT NULL
);
CREATE INDEX idx_built_suite_runs_suite ON built_suite_runs(suite_id, created_at);
-- A schedule that runs a suite instead of every test (kept apart so the schedules table is unchanged).
CREATE TABLE built_suite_schedules (
    schedule_id TEXT PRIMARY KEY REFERENCES schedules(id) ON DELETE CASCADE,
    suite_id TEXT NOT NULL REFERENCES built_suites(id) ON DELETE CASCADE
);
CREATE INDEX idx_built_suite_schedules_suite ON built_suite_schedules(suite_id);
`,
    /* 40: reviews and approved versions: test versions with their review state, comments, the review policy, the version each run ran; existing tests start approved (schema lives in review-store.ts) */ REVIEW_MIGRATION,
    /* 41: project folders, archived projects, profile preferences (schema lives in project-folders.ts) */ FOLDERS_MIGRATION,
    /* 42: runners shared across projects, project access to runners, device reservations (schema lives in agent-store.ts; existing runners keep their tokens and get access to their project) */ RUNNER_SHARING_MIGRATION,
    /* 43: AI configuration per project and billing owner: configurations with their encrypted keys, which one a project uses, who pays on usage rows (schema lives in ai-config-store.ts) */ AI_CONFIG_MIGRATION,
    /* 44: agent runs toward an objective: the runs, every step, the approvals of high-impact actions (schema lives in agent-run-store.ts) */ AGENT_RUNS_MIGRATION,
    /* 45: reusable libraries: nested folders of reusable steps, helpers and shared elements per organisation, their versions, the projects that copied them (schema lives in library-store.ts) */ LIBRARY_MIGRATION,
    /* 46: testing agents chosen for a project, one row per agent; a project without rows shows the agents its latest exploration settings match (schema lives in testing-agents.ts) */ TESTING_AGENTS_MIGRATION,
    /* 47: the app a project tests, by platform: store links and an uploaded iPhone app (schema lives in project-app.ts; the web address and the Android app stay where they were) */ PROJECT_APP_MIGRATION,
    /* 48: integrations set up once for an organisation, and which projects use them (schema lives in shared-integrations.ts; each project keeps its own row in integrations or alert_channels) */ SHARED_INTEGRATIONS_MIGRATION,
    /* 49: written test cases say whether they can be automated, carry a number per project (TC-001; existing cases numbered in the order they were added) and the requirement record they come from (schema lives in manual-case-store.ts; existing cases become manual) */ caseTypesMigration(sqliteDialect),
    /* 50: what a project's testing agents need, saved once on its Requirements tab and changed only there (schema lives in agent-inputs-store.ts; each existing project starts with what its latest application holds) */ agentInputsMigration(sqliteDialect),
    // 51-54 are filled: 51-53 by the local runner round (reserved one per builder, filled in any order, so 51 and 53 are also in
    // LATE_FILLED_SLOTS below; 52 adds only a column), and 54 by approval dependencies.
    /* 51: personal and team runners, enrollment codes, owner switches, the project's "allow people's own computers" (schema lives in agent-store.ts; every existing runner becomes a team runner with today's rules, every project allows people's own computers) */ PERSONAL_RUNNERS_MIGRATION,
    /* 52: runs that start only on runners: who made each schedule, so a person's own runner can take that person's scheduled runs (schedule-store.ts; existing schedules have none: null) */ `ALTER TABLE schedules ADD COLUMN created_by TEXT;`,
    /* 53: a runner task's phases and attempts, and its live events (schema lives in agent-store.ts; existing tasks get their phase from their status, every existing runner speaks protocol 1 until its next hello) */ RUNNER_LIFECYCLE_MIGRATION,
    /* 54: what an approved test version depends on (shared steps, helpers, elements), so a change there holds it back (schema lives in approval-deps.ts; existing approved versions have no record and get one the first time a run checks them) */ APPROVAL_DEPS_MIGRATION,
    /* 55: one runner per person: who made each deploy trigger token, so its runs go to that person's runner (trigger-store.ts; existing tokens have none: null, and their runs are refused with a sentence) */ `ALTER TABLE trigger_tokens ADD COLUMN created_by TEXT;`,
    /* 56: whether a Crowd4Test account held ai_studio.tests.run at its latest arrival, so a schedule or trigger stops running in its name once it lost it (project-access-store.ts; existing people have none: null, which counts as yes until they arrive again) */ `ALTER TABLE users ADD COLUMN c4t_runs_tests INTEGER;`,
    /* 57: every runner made before is removed and the runner tables lose their team-era columns; runs on a removed runner end with a sentence; schedules and trigger tokens get their owner from Activity once (schema lives in agent-store.ts) */ RUNNER_RESET_MIGRATION,
    /* 58: an exploration on a runner carries on across a platform restart: per runner task, what its saves and AI calls need to remember (explore-sink.ts: the handles made, the last batch applied and its answers; explore-llm.ts: provider name aliases) */ `CREATE TABLE explore_task_state (
    task_id TEXT PRIMARY KEY,
    attempt INTEGER NOT NULL,
    sink_json TEXT,
    llm_json TEXT,
    updated_at TEXT NOT NULL
);`,
    /* 59: notes for the AI: plain hints people write for their project, optionally for a path or page pattern (schema lives in notes-store.ts; existing projects have none) */ NOTES_MIGRATION,
    /* 60: the owner's "Show the browser while exploring" switch on their runner (schema lives in agent-store.ts; every existing runner keeps it off) */ RUNNER_SHOW_BROWSER_MIGRATION,
    /* 61: two kinds of AI keys, organisational (assigned to admins and sub-admins) and personal, one chosen key per person, no AI choice on projects (schema lives in ai-config-store.ts; then backfillChosenKeys) */ AI_KEYS_MIGRATION,
    /* 62: application intelligence: versioned application models and business rules with their source, evidence and validation status (schema lives in app-intel-store.ts; nothing reads it in generation yet) */ APP_INTEL_MIGRATION,
    /* 63: the authoring agents' tool-call records are gone: nothing has written or read them since M1, and retention deleted what was left (agent_actions had no index of its own; agent_runs stays) */ `DROP TABLE IF EXISTS agent_actions;`,
    /* 64: application intelligence sources, the application version and source fingerprints of each model version, and a fingerprint per rule (schema lives in app-intel-store.ts; existing versions and rules keep every row, the new columns start empty) */ APP_INTEL_V2_MIGRATION,
    /* 65: people's decisions about workflows (confirmed or rejected), one per project and workflow fingerprint, with the name and steps they decided about (schema lives in app-intel-store.ts; existing projects have none) */ APP_WORKFLOW_DECISIONS_MIGRATION,
    /* 66: a project's AI model, a provider and a model name its AI work uses when the person doing it may use one (never a key; ai-config.ts; existing projects have none, so each person's default) */ `ALTER TABLE projects ADD COLUMN ai_provider TEXT;
ALTER TABLE projects ADD COLUMN ai_model TEXT;`,
    // 67 was held for candidate findings on main (recorded as `-- reserved` there), so a database main opened is repaired by
    // LATE_FILLED_SLOTS (told by its table).
    /* 67: candidate findings from exploration, one per project and fingerprint, shaped like security_findings, status candidate only (schema lives in candidate-finding-store.ts; existing projects have none) */ CANDIDATE_FINDINGS_MIGRATION,
    /* 68: the AI response cache: answers of allowed reading calls per project, by a hash of the whole question, and the cached-call counts on AI usage rows (schema lives in llm-response-cache.ts; existing projects start with none, existing usage rows with 0) */ RESPONSE_CACHE_MIGRATION,
    /* 69: what a test case imported from the test case workbook keeps: its preconditions, its expected result, its page and the workbook's ID it came from (schema lives in manual-case-store.ts; only columns with defaults, so existing cases keep every row and have none) */ CASE_WORKBOOK_FIELDS_MIGRATION,
    /* 70: a project's database checks: the address of the customer's database probe, its SecretBox-encrypted token and the on switch (schema lives in db-probe-store.ts; existing projects have none, so off) */ DB_PROBE_MIGRATION,
    /* 71: the finding lifecycle: each candidate finding's state, class, severity, confidence factors, duplicate group, reproduction attempts and app version, its history (finding_events) and duplicate groups (finding_groups) (schema lives in candidate-finding-store.ts; every existing finding keeps its row and starts as a candidate) */ FINDING_LIFECYCLE_MIGRATION,
    /* 72: change-aware testing: the project's code repository (code_repos), the webhook deliveries it received (pr_events, one per delivery id) and the tests chosen per pull request (pr_selections) (schema lives in code-host/store.ts; a repository kept in integrations as kind `code` moves to code_repos with its encrypted secrets) */ codeHostMigration(sqliteDialect),
    /* 73: one run = one agent (Agent Workspace D1): the testing agent an Explore again schedule runs (schedule-store.ts; existing schedules have none: null, and run as before or as the project's only agent) */ `ALTER TABLE schedules ADD COLUMN agent_id TEXT;`,
    /* 74: the likely cause verification found for a finding (root_cause_json; schema lives in candidate-finding-store.ts; existing findings have none until verified again) */ FINDING_ROOT_CAUSE_MIGRATION,
    /* 75: each testing agent's own saved defaults in a project, its Settings tab: level, model, sizes, screen review (schema lives in testing-agents.ts; existing projects have none, so each run uses the project's level and model as before) */ AGENT_SETTINGS_MIGRATION,
    /* 76: one run = one agent after a deploy too: the testing agent a deploy token of an Agent Workspace project runs (trigger-store.ts; existing tokens have none: null, and run as before or as the project's only agent) */ `ALTER TABLE trigger_tokens ADD COLUMN agent_id TEXT;`,
    /* 77: shared project knowledge: one row per page and sign-in that later explorations reuse, and the claim that keeps two runs from exploring the same site at once (schema lives in knowledge-store.ts; existing projects start with none and fall back to their latest model) */ KNOWLEDGE_MIGRATION,
    /* 78: the HTTP validators of a source fetched from an address (an OpenAPI document), so an unchanged one is not downloaded again (app-analysis.ts; existing rows have none and download as before) */ `ALTER TABLE app_sources ADD COLUMN etag TEXT;
ALTER TABLE app_sources ADD COLUMN last_modified TEXT;`,
    /* 79: indexes for lookups that scanned whole tables: a project's runs (listJobs, the Workspace, knowledge), an execution's steps and artifacts (reports, test detail), a run's artifacts (run outcomes) */ `CREATE INDEX idx_jobs_project ON generation_jobs(project_id, created_at);
CREATE INDEX idx_steps_execution ON test_execution_steps(execution_id, idx);
CREATE INDEX idx_artifacts_execution ON artifacts(execution_id);
CREATE INDEX idx_artifacts_job ON artifacts(job_id);`,
    /* 80: Bug Triage projects: the project type and its triage settings, the bugs, the AI's recommendations and duplicate matches, people's decisions, AI runs and in-app notifications (schema lives in triage/store.ts; existing projects become 'testing' and have no bugs) */ TRIAGE_MIGRATION,
    /* 81: each bug's category, severity and priority as filed (the import or the manual form), which triage never changes (triage/store.ts; existing bugs get their current values, then backfillFiledValues corrects the ones the AI filled or a person set) */ TRIAGE_FILED_MIGRATION,
    /* 82: Azure DevOps bug triage: a Bug Triage project's connections to Azure DevOps projects (PAT and hook secret SecretBox-encrypted) and the queue of work items to triage, one row per work item, no bug text (schema lives in azure-devops/store.ts; existing projects have none) */ ADO_MIGRATION,
    /* 83: candidate findings are the same finding by stable facts, never the model's wording (no schema change; refingerprintFindings in candidate-finding-store.ts recomputes each fingerprint the stored facts allow and merges findings that now share one, keeping the strongest verdict) */ `-- data only`,
    /* 84: an AI key's own planning and review model, like its fast model (ai-config-store.ts; existing keys have none: the main model plans and reviews, as before) */ `ALTER TABLE ai_configurations ADD COLUMN planning_model TEXT;`,
    /* 85: a finding's fingerprint names its check's expected value, and an observed-only finding with no failed request or console error is no longer one per page (no schema change; refingerprintChecks in candidate-finding-store.ts recomputes the fingerprints whose test still exists, never merging or deleting a finding) */ `-- data only`,
    /* 86: an issue link belongs to the finding it was filed for (issues/store.ts), so a test's second bug can be filed too. An existing link gets
    the test's finding only when the test has exactly one; the rest stay test-level (finding_id NULL), as a link whose finding is deleted later
    becomes. No test-level unique index: SET NULL may leave two such links on one test and tracker. The plain finding_id index keeps a
    finding's delete (the SET NULL lookup) from scanning every link. */ `ALTER TABLE issue_links ADD COLUMN finding_id TEXT REFERENCES candidate_findings(id) ON DELETE SET NULL;
UPDATE issue_links SET finding_id = (SELECT one.id FROM (SELECT test_id, MIN(id) AS id FROM candidate_findings WHERE test_id IS NOT NULL GROUP BY test_id HAVING COUNT(*) = 1) one
    WHERE one.test_id = issue_links.test_case_id);
DROP INDEX idx_issue_links_once;
CREATE UNIQUE INDEX idx_issue_links_finding ON issue_links(finding_id, integration_id) WHERE finding_id IS NOT NULL AND integration_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_issue_links_finding_id ON issue_links(finding_id);`,
    /* 87: a written test case's test data (valid, invalid and boundary values) as the AI wrote it for a code project's requirement (manual-case-store.ts; JSON checked by ManualCaseInputSchema and read back by caseDataOf; existing cases have none) */ `ALTER TABLE manual_cases ADD COLUMN test_data_json TEXT;`,
    /* 88: Azure DevOps: a connection's switch that lets the AI set Severity and Priority (off), and whether its process has no Bug type (azure-devops/store.ts; existing connections have the switch off and are not flagged until setup runs again) */ ADO_FIELDS_MIGRATION,
    /* 89: who wrote a written test case: 'ai' for those "Generate test cases" saved (manual-case-store.ts addGenerated), so they are never read back as a person's stated behaviour (app-analysis.ts) once their generated requirement link is gone; existing cases with a generated link become 'ai', the rest stay 'person' */ `ALTER TABLE manual_cases ADD COLUMN origin TEXT NOT NULL DEFAULT 'person';
UPDATE manual_cases SET origin = 'ai' WHERE id IN (SELECT manual_case_id FROM requirement_links WHERE origin = 'generated' AND manual_case_id IS NOT NULL);`,
    /* 90: the language and time zone a project's first exploration used, so every run shows dates and numbers the same way (repo-sink.ts saveModel; existing projects get theirs at their next exploration) */ `ALTER TABLE projects ADD COLUMN browser_locale TEXT;
ALTER TABLE projects ADD COLUMN browser_time_zone TEXT;`,
];

/** TypeScript that belongs to a slot, run right after its SQL in the same transaction (what portable SQL cannot do). */
const SLOT_STEPS: ReadonlyMap<number, (raw: DatabaseSync) => void> = new Map([
    [61, backfillChosenKeys],
    [81, backfillFiledValues],
    [83, refingerprintFindings],
    [85, refingerprintChecks],
]);

/**
 * Slots that were reserved before their SQL existed: the slot number and a table only that slot creates (and no later slot drops: slot 42's
 * runner_access was dropped by 57, so 42 is told by device_reservations, which 57 makes again), or with `column`, a column only it adds.
 */
const LATE_FILLED_SLOTS: ReadonlyArray<{ slot: number; table: string; column?: string }> = [
    { slot: 14, table: "runbooks" },
    { slot: 22, table: "custom_tests" },
    { slot: 23, table: "spec_versions" },
    { slot: 40, table: "test_versions" },
    { slot: 41, table: "project_folders" },
    { slot: 42, table: "device_reservations" },
    { slot: 44, table: "objective_runs" },
    { slot: 43, table: "ai_configurations" },
    { slot: 47, table: "project_app_details" },
    { slot: 45, table: "library_items" },
    { slot: 46, table: "project_testing_agents" },
    { slot: 48, table: "shared_integrations" },
    { slot: 51, table: "runner_enrollments" },
    // After 51: it may rebuild the agents table that 53 adds a column to.
    { slot: 53, table: "agent_task_events" },
    { slot: 54, table: "test_version_deps" },
    // Adds only columns, so it is told by one of them: a database opened while 66 was reserved (Phase 3 before the merge) lacks it.
    { slot: 66, table: "projects", column: "ai_provider" },
    // Main recorded 67 as `-- reserved` before candidate findings joined it, so a database main opened lacks the table.
    { slot: 67, table: "candidate_findings" },
    // Phase 3-6 branches recorded 69 as `-- reserved` before main's test case workbook fields joined them; it adds only columns.
    { slot: 69, table: "manual_cases", column: "source_ref" },
    // Phase 5 branches recorded 70 as `-- reserved` before the probe setting joined it.
    { slot: 70, table: "project_db_probes" },
];

export type Row = Record<string, any>;

export class Db {
    readonly raw: DatabaseSync;
    /** The SQL that differs between SQLite and PostgreSQL (sql-dialect.ts). */
    readonly dialect: Dialect = sqliteDialect;
    /** The asynchronous interface on this same connection (sql.ts): stores move to it one group at a time, beside these methods. */
    get sql(): Sql {
        return sqliteSql(this);
    }

    constructor(file: string) {
        if (file !== ":memory:") fs.mkdirSync(path.dirname(file), { recursive: true });
        this.raw = new DatabaseSyncImpl(file);
        this.raw.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;");
        this.migrate();
    }

    private migrate(): void {
        this.raw.exec("CREATE TABLE IF NOT EXISTS schema_version (version INTEGER NOT NULL)");
        const row = this.raw.prepare("SELECT MAX(version) AS v FROM schema_version").get() as { v: number | null };
        let current = row.v ?? 0;
        // Before the slots still to run, so those run on the schema they were written for.
        this.repairSkippedMigrations(current);
        while (current < MIGRATIONS.length) {
            this.raw.exec("BEGIN");
            try {
                this.raw.exec(MIGRATIONS[current]!);
                SLOT_STEPS.get(current + 1)?.(this.raw);
                this.raw.prepare("INSERT INTO schema_version (version) VALUES (?)").run(current + 1);
                this.raw.exec("COMMIT");
            } catch (e) {
                this.raw.exec("ROLLBACK");
                throw e;
            }
            current++;
        }
        // Older audit tables say who acted (people and access, user-store.ts); after the repair, so a repaired table gets it too.
        addActorColumns(this.raw);
        // Prompt-cache counts and prices on the AI usage tables (usage-store.ts); idempotent, no numbered migration.
        addCacheColumns(this.raw);
    }

    /**
     * A database that was opened while a slot was still a reserved placeholder has that slot's version recorded, so its real SQL
     * never ran when it was written later (slots 14, 22 and 23 were filled in after reservation). For those slots, when the
     * slot's main table is missing, none of its tables exist (each slot ran in one transaction), so the SQL runs now, before the later
     * slots this open still runs (`recorded`: the version the database had). A slot not recorded yet runs in order anyway.
     */
    private repairSkippedMigrations(recorded: number): void {
        for (const { slot, table, column } of LATE_FILLED_SLOTS) {
            if (slot > recorded || (column ? this.dialect.columnExists(this.raw, table, column) : this.dialect.tableExists(this.raw, table))) continue;
            this.raw.exec("BEGIN");
            try {
                this.raw.exec(MIGRATIONS[slot - 1]!);
                this.raw.exec("COMMIT");
            } catch (e) {
                this.raw.exec("ROLLBACK");
                throw e;
            }
        }
    }

    run(sql: string, ...params: SQLInputValue[]): { changes: number | bigint } {
        return this.raw.prepare(sql).run(...params);
    }
    get<T = Row>(sql: string, ...params: SQLInputValue[]): T | undefined {
        return this.raw.prepare(sql).get(...params) as T | undefined;
    }
    all<T = Row>(sql: string, ...params: SQLInputValue[]): T[] {
        return this.raw.prepare(sql).all(...params) as T[];
    }
    tx<T>(fn: () => T): T {
        this.raw.exec("BEGIN IMMEDIATE");
        try {
            const out = fn();
            this.raw.exec("COMMIT");
            return out;
        } catch (e) {
            this.raw.exec("ROLLBACK");
            throw e;
        }
    }
    close(): void {
        this.raw.close();
    }
}

/** How many migrations this code knows: GET /readyz compares the database's recorded version with it (platform/ops/health.ts). */
export const knownSchemaVersion = (): number => MIGRATIONS.length;

/**
 * For upgrade tests: a new database file holding exactly the schema of migration slots 1..version, as an older release left
 * it. The next `new Db(file)` then runs the later slots, as an upgrade does.
 */
export function createDatabaseAtVersion(file: string, version: number): void {
    if (version < 0 || version > MIGRATIONS.length) throw new Error(`No migration slot ${version}`);
    const raw = new DatabaseSyncImpl(file);
    try {
        raw.exec("PRAGMA foreign_keys = ON; CREATE TABLE IF NOT EXISTS schema_version (version INTEGER NOT NULL)");
        for (let i = 0; i < version; i++) {
            raw.exec(MIGRATIONS[i]!);
            SLOT_STEPS.get(i + 1)?.(raw);
            raw.prepare("INSERT INTO schema_version (version) VALUES (?)").run(i + 1);
        }
    } finally {
        raw.close();
    }
}
