/**
 * An AI key's own planning and review model (P1-#3): stored with the key like its fast model (migration slot 84),
 * and used for analysis, planning and review on that same key. A planning model that fails hands the call to the key's main model, never
 * to another key. A key without one behaves as before.
 */
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { loadConfig, type Config } from "../../../src/config.js";
import { LlmCallError } from "../../../src/engine/llm/errors.js";
import type { LlmClient } from "../../../src/engine/llm/provider.js";
import { clientOfConfiguration } from "../../../src/platform/ai/config.js";
import { AiConfigStore, type AiConfiguration } from "../../../src/platform/ai/config-store.js";
import { createDatabaseAtVersion, Db, knownSchemaVersion } from "../../../src/platform/db/db.js";
import { SecretBox } from "../../../src/platform/secrets/secrets.js";
import type { Sql } from "../../../src/platform/db/sql.js";

const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aitp-key-planning-"));
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));
const at = "2026-12-01T10:00:00.000Z";
const columns = (db: Db, table: string) => db.all(`SELECT name, type, "notnull" AS nn, dflt_value AS d, pk FROM pragma_table_info('${table}') ORDER BY name`);

describe("the key's planning model column", () => {
    it("is added with existing keys kept and none set; the columns match a fresh database; opening again re-runs nothing", () => {
        const slot = knownSchemaVersion();
        const file = path.join(dir, "before.db");
        createDatabaseAtVersion(file, slot - 1);
        const raw = new DatabaseSync(file);
        raw.prepare("INSERT INTO ai_configurations (id, owner_kind, label, provider, model, fast_model, key_enc, key_hint, status, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)").run("k1", "organisational", "Org", "anthropic", "main-m", "fast-m", "enc", "abcd", "working", at, at);
        raw.close();

        const db = new Db(file);
        expect(db.all("SELECT id, model, fast_model, planning_model FROM ai_configurations")).toEqual([{ id: "k1", model: "main-m", fast_model: "fast-m", planning_model: null }]);
        const fresh = new Db(":memory:");
        expect(columns(db, "ai_configurations")).toEqual(columns(fresh, "ai_configurations"));
        fresh.close();
        db.close();
        const again = new Db(file);
        expect(again.all("SELECT version FROM schema_version WHERE version = ?", slot)).toHaveLength(1);
        again.close();
    });

    it("is saved and changed with the key, and a change asks for a new test", async () => {
        const db = new Db(":memory:");
        const store = new AiConfigStore(db.sql, new SecretBox("", "planning-model-test-secret-0123456789"));
        const c = await store.create({ kind: "organisational", label: "Org", provider: "anthropic", model: "main-m", planningModel: "strong-m", apiKey: "sk-test-not-real-0123456789" });
        expect(c.planningModel).toBe("strong-m");
        await store.setStatus(c.id, "working", null, true);
        const next = await store.update(c.id, { planningModel: null });
        expect(next).toMatchObject({ planningModel: null, status: "untested" });
        db.close();
    });
});

describe("a key with a planning model", () => {
    const configuration = (o: Partial<AiConfiguration>): AiConfiguration => ({
        id: "k1", kind: "personal", ownerPersonId: "p1", label: "Mine", provider: "anthropic", model: "main-m", fastModel: null, planningModel: null,
        baseUrl: null, keyHint: "4321", status: "working", statusNote: null, lastValidatedAt: null, createdAt: "", updatedAt: "", ...o,
    });
    /** Scripted clients per model name: each records the calls it answered; `failing` models fail as a provider error. */
    function client(c: AiConfiguration, failing: string[] = []) {
        const asked: string[] = [];
        const keys = new Set<string | undefined>();
        const makeLlm = (cfg: Config): LlmClient => {
            const name = cfg.LLM_MODEL!;
            keys.add(cfg.LLM_API_KEY);
            const answer = async () => {
                asked.push(name);
                if (failing.includes(name)) throw new LlmCallError({ cls: "overloaded" }, { modelName: name });
                return { ok: true };
            };
            return { modelName: name, model: undefined as never, usage: { inputTokens: 0, outputTokens: 0 }, object: answer as never, text: async () => (await answer(), "t") };
        };
        const config = loadConfig({ DATA_DIR: dir, SECRET_KEY: "planning-model-test-secret-0123456789", LLM_PROVIDER: "openai", LLM_API_KEY: "server-key-not-used" } as never);
        const llm = clientOfConfiguration({ sql: {} as Sql, config }, { billing: { owner: "personal", personId: "p1" }, source: "configuration", configuration: c, key: "own-key-1234" }, { makeLlm });
        return { llm, asked, keys };
    }
    const ask = (llm: LlmClient, purpose: "planning" | "analysis" | "review" | "repair" | "authoring") => llm.object({ system: "s", prompt: "p", schema: {} as never, purpose });

    it("plans, analyses and reviews with it, on the same key; other work stays on the main or fast model", async () => {
        const { llm, asked, keys } = client(configuration({ planningModel: "strong-m", fastModel: "fast-m" }));
        for (const p of ["planning", "analysis", "review", "repair", "authoring"] as const) await ask(llm, p);
        expect(asked).toEqual(["strong-m", "strong-m", "strong-m", "main-m", "fast-m"]);
        expect([...keys]).toEqual(["own-key-1234"]);
    });

    it("a planning model that fails hands the call to the key's main model", async () => {
        const { llm, asked } = client(configuration({ planningModel: "strong-m" }), ["strong-m"]);
        await ask(llm, "planning");
        expect(asked).toEqual(["strong-m", "main-m"]);
    });

    it("without one (or naming the main model) every call goes to the main model as before", async () => {
        for (const planningModel of [null, "main-m"]) {
            const { llm, asked } = client(configuration({ planningModel }));
            await ask(llm, "planning");
            await ask(llm, "repair");
            expect(asked).toEqual(["main-m", "main-m"]);
        }
    });
});
