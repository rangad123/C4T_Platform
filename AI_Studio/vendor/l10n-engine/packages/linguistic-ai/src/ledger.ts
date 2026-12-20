// Persisted daily request counter: { "<UTC date>": { "<model>": count } } in one small JSON file.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

export interface DailyLedger { count(model: string): number; add(model: string): void; }

// Anchored to the repo root (not cwd) so every entry point shares one counter.
export const DEFAULT_LEDGER_PATH = fileURLToPath(new URL('../../../.data/llm-ledger.json', import.meta.url));

// shortcut: read-then-write is not locked across processes, so two concurrent runs can each spend
// the last request; upgrade to a lock file (or node:sqlite) if runs ever execute in parallel.
export function createDailyLedger(file = DEFAULT_LEDGER_PATH, now: () => Date = () => new Date()): DailyLedger {
  const day = () => now().toISOString().slice(0, 10);
  const read = (): Record<string, Record<string, number>> => {
    try { return JSON.parse(readFileSync(file, 'utf8')); } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return {};
      throw new Error(`LLM ledger ${file} is unreadable; refusing to guess the daily count`);
    }
  };
  return {
    count: (model) => read()[day()]?.[model] ?? 0,
    add(model) {
      const data = read(), d = day();
      data[d] = { ...data[d], [model]: (data[d]?.[model] ?? 0) + 1 };
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(`${file}.tmp`, JSON.stringify(data, null, 2));
      renameSync(`${file}.tmp`, file); // atomic replace: a crash never leaves a half-written ledger
    },
  };
}
