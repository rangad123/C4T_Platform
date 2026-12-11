import { loadConfig, type Config } from "../config.js";
import { createLlmClientOrUnavailable, type LlmClient } from "../engine/llm/provider.js";
import { Db } from "./db/db.js";
import type { Sql } from "./db/sql.js";
import { Repo } from "./repo.js";
import { SecretBox, secretKeySource } from "./secrets/secrets.js";
import { createObjectStore, type ObjectStore } from "./storage/object-store.js";
import { getAgentServices } from "./runners/agent-services.js";
import { installRunnerOnly } from "./runners/runner-only.js";
import { installFrameworkGate } from "./projects/framework-settings-store.js";
import { installCustomGate } from "./custom-scripts/policy.js";
import { installPluginGate } from "./custom-scripts/plugin-gate.js";
import { installLlmHealth } from "./ai/llm-health.js";
import { installCompactSnapshots } from "./ai/snapshot-settings.js";
import { installLlmRouting } from "./ai/llm-routing.js";
import { installPromptCache } from "./ai/prompt-cache-settings.js";
import { installWithoutAi } from "./ai/without-ai-settings.js";
import { recordRetentionStart } from "./retention/runner.js";

export interface Platform {
    config: Config;
    db: Db;
    /** The asynchronous interface on the same connection (sql.ts); converted stores take this instead of `db`. */
    sql: Sql;
    repo: Repo;
    store: ObjectStore;
    llm: LlmClient;
}

export function bootstrap(config: Config = loadConfig()): Platform {
    // A hosted install refuses to start without SECRET_KEY (secrets.ts), before anything is opened.
    secretKeySource(config);
    const db = new Db(config.dbPath);
    const repo = new Repo(db, new SecretBox(config.dataDir, config.SECRET_KEY));
    repo.ensureDefaultUser();
    recordRetentionStart(db); // first-deploy retention grace: written once (INSERT ... ON CONFLICT DO NOTHING), never moved by restarts
    // Fallback models saved in Settings, and AI model health shared between processes (docs/features/ai/ai-model-reliability.md).
    installLlmHealth(db);
    // Smaller page snapshots switch saved in Settings (snapshot-settings.ts): read when an authoring session or phone exploration starts.
    installCompactSnapshots(db);
    // The fast model saved in Settings (docs/features/ai/model-routing.md).
    installLlmRouting(db);
    // Prompt caching switch saved in Settings (prompt-cache-settings.ts): read by the engine at every model call.
    installPromptCache(db);
    // Repair without AI first and exploration reuse, switches saved in Settings (without-ai-settings.ts): read when the work starts.
    installWithoutAi(db);
    const llm = createLlmClientOrUnavailable(config);
    const platform: Platform = { config, db, sql: db.sql, repo, store: createObjectStore(config), llm };
    // Where a project's scripts run (here, or on a runner agent) and the check that a job can run there: needed by every process that creates or runs jobs.
    const agents = getAgentServices(platform);
    // EXECUTION_MODE=runners: every run goes to a runner and nothing runs here; in every mode a re-queued job's old runner tasks are cancelled (runner-only.ts).
    installRunnerOnly(platform, agents);
    // Frameworks a project switched off (Runners, Frameworks): checked when any job is created.
    installFrameworkGate(repo);
    // Hand-written tests only run where their owner allowed it (ALLOW_CUSTOM_SCRIPTS, or an agent started with --allow-custom-scripts).
    installCustomGate(platform);
    // Tests of an adapter plug-in framework that is not loaded (or cannot run on an agent) are refused before a job exists; nothing is deleted.
    installPluginGate(platform);
    return platform;
}
