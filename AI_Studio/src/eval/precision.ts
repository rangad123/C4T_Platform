/**
 * Precision of the AI tester from people's verdicts on its findings, per agent and per AI model: of the findings a person judged, the
 * share they kept (Confirmed or Accepted risk) rather than marked Not a bug. Computed on read from the finding history; nothing is stored.
 *
 * A finding counts once, by the latest move a person made on it: a person who reopened a finding took their verdict back. The engine's own
 * moves (verification) are not verdicts. The agent is the one of the run that first found it; the model is the one that run called most.
 */
import type { Sql } from "../platform/db/sql.js";
import { TESTING_AGENTS } from "../platform/testing-agents/agents.js";

const KEPT = ["confirmed", "accepted_risk"] as const;
const VERDICTS = [...KEPT, "not_a_bug"] as const;

export interface PrecisionRow {
    /** The agent id or model name; "" when the run named none. */
    key: string;
    label: string;
    kept: number;
    notABug: number;
    /** kept / (kept + notABug). */
    precision: number;
}

export interface VerdictPrecision {
    byAgent: PrecisionRow[];
    byModel: PrecisionRow[];
}

const AGENT_NAME = new Map(TESTING_AGENTS.map((a) => [a.id as string, a.name]));

export async function verdictPrecision(sql: Sql): Promise<VerdictPrecision> {
    const marks = VERDICTS.map(() => "?").join(",");
    const latestPersonMove = "e.by_kind = 'person' AND e.seq = (SELECT MAX(x.seq) FROM finding_events x WHERE x.finding_id = e.finding_id AND x.by_kind = 'person')";
    const rows = await sql.all<{ agent: string | null; job: string | null; verdict: string; n: number | string }>(
        `SELECT ${sql.dialect.jsonText("j.options_json", "agentId")} AS agent, f.first_job_id AS job, e.to_state AS verdict, COUNT(*) AS n
         FROM finding_events e JOIN candidate_findings f ON f.id = e.finding_id LEFT JOIN generation_jobs j ON j.id = f.first_job_id
         WHERE ${latestPersonMove} AND e.to_state IN (${marks})
         GROUP BY ${sql.dialect.jsonText("j.options_json", "agentId")}, f.first_job_id, e.to_state`,
        ...VERDICTS,
    );
    if (rows.length === 0) return { byAgent: [], byModel: [] };

    const usage = await sql.all<{ job: string; model: string; calls: number | string }>(
        `SELECT u.job_id AS job, u.model AS model, SUM(u.calls) AS calls FROM ai_usage u
         WHERE u.job_id IN (SELECT f.first_job_id FROM finding_events e JOIN candidate_findings f ON f.id = e.finding_id WHERE ${latestPersonMove})
         GROUP BY u.job_id, u.model`,
    );
    const modelOf = new Map<string, { model: string; calls: number }>();
    for (const u of usage) {
        const best = modelOf.get(u.job);
        const calls = Number(u.calls);
        if (!best || calls > best.calls || (calls === best.calls && u.model < best.model)) modelOf.set(u.job, { model: u.model, calls });
    }

    const tally = (keyOf: (r: (typeof rows)[number]) => string, labelOf: (key: string) => string): PrecisionRow[] => {
        const by = new Map<string, { kept: number; notABug: number }>();
        for (const r of rows) {
            const k = keyOf(r);
            const t = by.get(k) ?? { kept: 0, notABug: 0 };
            if (r.verdict === "not_a_bug") t.notABug += Number(r.n);
            else t.kept += Number(r.n);
            by.set(k, t);
        }
        return [...by]
            .map(([key, t]) => ({ key, label: labelOf(key), ...t, precision: t.kept / (t.kept + t.notABug) }))
            .sort((a, b) => b.kept + b.notABug - (a.kept + a.notABug) || a.label.localeCompare(b.label));
    };
    return {
        byAgent: tally((r) => r.agent ?? "", (k) => AGENT_NAME.get(k) ?? (k ? k : "Runs that named no agent")),
        byModel: tally((r) => (r.job && modelOf.get(r.job)?.model) || "", (k) => k || "No AI call recorded"),
    };
}
