/**
 * `node scripts/eval.mjs offline [--baseline <file>] [--write-baseline]`: the evaluation that needs no browser, no AI model and no network,
 * so CI runs it on every change. Every score is "higher is better", from 0 to 1, and is compared with the stored baseline
 * (eval/offline-baseline.json): a score below its baseline fails (exit code 1). After a deliberate change, --write-baseline stores the new
 * scores; the diff of that file is the record of what moved.
 */
import fs from "node:fs";
import path from "node:path";
import { REPO_ROOT } from "../../config.js";
import { scoreWrittenCases } from "./cases.js";
import { scoreRules } from "./rules.js";
import { scoreTriage } from "./triage.js";

export const OFFLINE_BASELINE_FILE = path.join(REPO_ROOT, "eval/offline-baseline.json");

/** Every offline score by name, e.g. "rules.security.precision". */
export async function offlineScores(): Promise<Record<string, number>> {
    const out: Record<string, number> = {};
    for (const [agent, s] of Object.entries(await scoreRules())) {
        out[`rules.${agent}.detectionRate`] = s.detectionRate;
        out[`rules.${agent}.precision`] = s.precision;
    }
    const t = await scoreTriage();
    out["triage.exact.precision"] = t.exact.precision;
    out["triage.exact.recall"] = t.exact.recall;
    out["triage.exactOrLikely.precision"] = t.exactOrLikely.precision;
    out["triage.exactOrLikely.recall"] = t.exactOrLikely.recall;
    out["triage.candidates.closest"] = t.candidates.closest;
    const c = await scoreWrittenCases();
    out["cases.coverage"] = c.coverage;
    out["cases.wellFormed"] = c.wellFormed;
    out["cases.onlyGivenRequirements"] = c.cases ? 1 - c.invented / c.cases : 1;
    return out;
}

/** Scores below their baseline, and baseline scores no longer measured. A small tolerance keeps float noise out. */
export function drops(current: Record<string, number>, baseline: Record<string, number>): string[] {
    const out: string[] = [];
    for (const [k, was] of Object.entries(baseline)) {
        const now = current[k];
        if (now === undefined) out.push(`${k} is no longer measured (baseline ${round(was)})`);
        else if (now < was - 1e-9) out.push(`${k} dropped from ${round(was)} to ${round(now)}`);
    }
    return out;
}

const round = (v: number) => Math.round(v * 1000) / 1000;

export async function offlineMain(argv: string[], log: (line: string) => void = console.log): Promise<number> {
    let baselineFile = OFFLINE_BASELINE_FILE;
    let write = false;
    for (let i = 0; i < argv.length; i++) {
        if (argv[i] === "--baseline" && argv[i + 1]) baselineFile = path.resolve(argv[++i]!);
        else if (argv[i] === "--write-baseline") write = true;
        else {
            log("Usage: node scripts/eval.mjs offline [--baseline <file>] [--write-baseline]");
            return argv[i] === "--help" || argv[i] === "-h" ? 0 : 2;
        }
    }
    const current = await offlineScores();
    for (const [k, v] of Object.entries(current)) log(`${k.padEnd(40)} ${round(v)}`);
    if (write) {
        fs.writeFileSync(baselineFile, `${JSON.stringify(Object.fromEntries(Object.entries(current).map(([k, v]) => [k, round(v)])), null, 4)}\n`);
        log(`Baseline written to ${path.relative(process.cwd(), baselineFile)}.`);
        return 0;
    }
    const baseline = JSON.parse(fs.readFileSync(baselineFile, "utf8")) as Record<string, number>;
    // The stored baseline is rounded to 3 places: compare with the same rounding.
    const failed = drops(Object.fromEntries(Object.entries(current).map(([k, v]) => [k, round(v)])), baseline);
    for (const k of Object.keys(current)) if (!(k in baseline)) log(`${k} is new: store it with --write-baseline.`);
    if (failed.length) {
        log("The offline evaluation is below its baseline:");
        for (const f of failed) log(`- ${f}`);
        log("If the change is intended, store the new scores with: node scripts/eval.mjs offline --write-baseline");
        return 1;
    }
    log("No score is below the baseline.");
    return 0;
}
