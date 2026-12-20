import { DatabaseSync } from 'node:sqlite';
import type { Finding } from './finding.ts';
import { mergeRun, scopeKey, type MergeResult } from './lifecycle.ts';

export interface Run {
  id: string;
  application: string;
  startedAt: string;
  finishedAt?: string;
  status: 'running' | 'completed' | 'failed' | 'cancelled';
  summary?: unknown;
}

/** The only persistence surface the rest of the engine sees. */
export interface Store {
  saveRun(run: Run): void;
  getRun(id: string): Run | undefined;
  /** Newest first; every application when none is given. */
  listRuns(application?: string): Run[];
  /** Replaces the application's finding set (output of mergeRun) atomically. */
  saveFindings(application: string, findings: Finding[]): void;
  listFindings(application: string): Finding[];
  close(): void;
}

export function openSqliteStore(path: string): Store {
  const db = new DatabaseSync(path);
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS runs (id TEXT PRIMARY KEY, application TEXT NOT NULL, started_at TEXT NOT NULL, json TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS runs_app ON runs(application, started_at);
    CREATE TABLE IF NOT EXISTS findings (application TEXT NOT NULL, fingerprint TEXT NOT NULL, json TEXT NOT NULL, PRIMARY KEY (application, fingerprint));
  `);
  const upsertRun = db.prepare('INSERT INTO runs (id, application, started_at, json) VALUES (?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET json = excluded.json');
  const getRun = db.prepare('SELECT json FROM runs WHERE id = ?');
  const listRuns = db.prepare('SELECT json FROM runs WHERE application = ? ORDER BY started_at DESC');
  const listAllRuns = db.prepare('SELECT json FROM runs ORDER BY application, started_at DESC');
  const delFindings = db.prepare('DELETE FROM findings WHERE application = ?');
  const insFinding = db.prepare('INSERT INTO findings (application, fingerprint, json) VALUES (?, ?, ?)');
  const listFindings = db.prepare('SELECT json FROM findings WHERE application = ? ORDER BY fingerprint');
  const parse = <T>(row: unknown): T => JSON.parse((row as { json: string }).json) as T;

  return {
    saveRun: (r) => void upsertRun.run(r.id, r.application, r.startedAt, JSON.stringify(r)),
    getRun: (id) => { const row = getRun.get(id); return row ? parse<Run>(row) : undefined; },
    listRuns: (app) => (app === undefined ? listAllRuns.all() : listRuns.all(app)).map((r) => parse<Run>(r)),
    saveFindings(app, findings) {
      db.exec('BEGIN');
      try {
        delFindings.run(app);
        for (const f of findings) insFinding.run(app, f.fingerprint, JSON.stringify(f));
        db.exec('COMMIT');
      } catch (e) {
        db.exec('ROLLBACK');
        throw e;
      }
    },
    listFindings: (app) => listFindings.all(app).map((r) => parse<Finding>(r)),
    close: () => db.close(),
  };
}

/**
 * T28: merges one finished run into the application's history and records the run with the merge summary.
 * `covered(scopeKey)` says whether this run re-checked a scope; only then can a missing finding become `fixed`.
 * A predicate, not a set, so the caller can compare canonical scopes (canonicalOrigin) while history keeps raw pages.
 */
export function recordRun(store: Store, run: Run, current: Finding[], covered: (scope: string) => boolean): MergeResult {
  const previous = store.listFindings(run.application);
  const coverage = new Set(previous.map(scopeKey).filter(covered)); // mergeRun only asks about previous findings' scopes
  const merged = mergeRun(previous, current, coverage, run.finishedAt ?? run.startedAt);
  store.saveFindings(run.application, merged.findings);
  store.saveRun({ ...run, summary: merged.summary });
  return merged;
}

/** T28: one line per recorded run, oldest first: new, ongoing, fixed (and recurring, not re-checked) counts. */
export function trendLines(store: Store, application?: string): string[] {
  return store.listRuns(application).reverse().map((r) => {
    const s = r.summary as Partial<MergeResult['summary']> | undefined;
    return [r.application, r.startedAt, r.status, `new ${s?.new ?? '-'}`, `ongoing ${s?.ongoing ?? '-'}`, `fixed ${s?.fixed ?? '-'}`,
      `recurring ${s?.recurring ?? '-'}`, `not-rechecked ${s?.notRechecked ?? '-'}`].join('\t');
  });
}
