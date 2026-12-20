// Phase 4 T15: replay the shortest known path first; fingerprints it does not reproduce fall back to the full trace.
import type { Action } from './actions.ts';

export interface ReplayOutcome { reproduced: boolean; steps: number; via: 'short' | 'full'; shortFailed?: true; error?: string }

/** `run(trace)` replays one trace in a fresh context and returns the fingerprints observed at its end. */
export async function replayShortFirst(fps: string[], traces: { short?: Action[]; full: Action[] },
  run: (trace: Action[], which: 'short' | 'full') => Promise<Set<string>>): Promise<Map<string, ReplayOutcome>> {
  const out = new Map<string, ReplayOutcome>();
  const short = traces.short && traces.short.length < traces.full.length ? traces.short : undefined;
  if (short) {
    try {
      const seen = await run(short, 'short');
      for (const fp of fps) if (seen.has(fp)) out.set(fp, { reproduced: true, steps: short.length, via: 'short' });
    } catch { /* the full trace decides */ }
  }
  const todo = fps.filter((fp) => !out.has(fp));
  if (!todo.length) return out;
  try {
    const seen = await run(traces.full, 'full');
    for (const fp of todo) out.set(fp, { reproduced: seen.has(fp), steps: traces.full.length, via: 'full', ...(short && { shortFailed: true as const }) });
  } catch (e) {
    for (const fp of todo) out.set(fp, { reproduced: false, steps: traces.full.length, via: 'full', ...(short && { shortFailed: true as const }), error: (e as Error).message.split('\n')[0] });
  }
  return out;
}
