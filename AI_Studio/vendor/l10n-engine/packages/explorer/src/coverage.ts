// Exploration coverage counters. Pure.
import { normalizeUrl } from './state.ts';

export type StopReason = 'budget-actions' | 'deadline' | 'no-candidates' | 'cancelled' | 'error'
  // Added by the run loop (explore.ts): SecureBrowser page budget, maxStates cap, NavigationBlockedError.
  | 'budget-pages' | 'max-states' | 'scope'
  // Phase 4 T02: the browser process disconnected (crashed or killed), or the page's renderer crashed.
  | 'browser-crashed' | 'page-crashed'
  // Phase 7 T36 (signed-in runs only): the session was lost and the last signed-in page cannot be reopened.
  | 'session-lost';

export interface Coverage {
  pagesDiscovered: number; pagesVisited: number;
  elementsDiscovered: number; elementsExercised: number;
  workflowsAttempted: number; workflowsCompleted: number;
  localesExplored: number; uniqueStates: number;
  actionsAttempted: number;
  /** Phase 4 T05 (measurement only). Attempted actions per kind; a probe's start navigation counts as 'navigate'. */
  actionsByKind: Record<string, number>;
  /** Distinct (route, locale) pairs among visited states; the route is state.ts routeKey (locale segment and ids abstracted). */
  routeLocalePairs: number;
  /** Workflow names attempted and completed, sorted. */
  workflows: { attempted: string[]; completed: string[] };
  /** Keyed by policy DenyReason (or any caller reason, e.g. "no-variants"). */
  actionsSkipped: Record<string, number>;
  budget: { actions: { used: number; limit: number }; ms: { used: number; limit: number } };
  stopReason?: StopReason;
  /** Phase 7 T36, signed-in runs only: steps that landed on a login page (401/403, login path, new password field); never observed. */
  sessionLost?: { count: number; firstUrl: string };
}

/** Element keys should be scoped by the caller (e.g. `${stateKey}#${elementId}`); ids alone are per page. */
export type CoverageEvent =
  | { type: 'page-discovered'; url: string }
  | { type: 'page-visited'; url: string }
  | { type: 'element-discovered'; key: string }
  | { type: 'element-exercised'; key: string }
  | { type: 'workflow-attempted'; name: string }
  | { type: 'workflow-completed'; name: string }
  | { type: 'locale'; locale: string }
  | { type: 'state'; key: string }
  | { type: 'action-attempted'; kind?: string }
  | { type: 'route'; key: string }
  | { type: 'action-skipped'; reason: string }
  | { type: 'elapsed'; ms: number }
  | { type: 'session-lost'; url: string }
  | { type: 'stop'; reason: StopReason };

export function createCoverage(limits: { actions: number; ms: number }) {
  const sets = {
    discovered: new Set<string>(), visited: new Set<string>(), elements: new Set<string>(), exercised: new Set<string>(),
    attempted: new Set<string>(), completed: new Set<string>(), locales: new Set<string>(), states: new Set<string>(),
    routes: new Set<string>(),
  };
  const byKind: Record<string, number> = {};
  const skipped: Record<string, number> = {};
  let actions = 0, ms = 0, stopReason: StopReason | undefined;
  let lost: { count: number; firstUrl: string } | undefined;
  return {
    record(e: CoverageEvent): void {
      switch (e.type) {
        case 'page-visited': sets.visited.add(normalizeUrl(e.url)); // a visited page is also discovered
        // falls through
        case 'page-discovered': sets.discovered.add(normalizeUrl(e.url)); break;
        case 'element-exercised': sets.exercised.add(e.key); sets.elements.add(e.key); break;
        case 'element-discovered': sets.elements.add(e.key); break;
        case 'workflow-completed': sets.completed.add(e.name); sets.attempted.add(e.name); break;
        case 'workflow-attempted': sets.attempted.add(e.name); break;
        case 'locale': sets.locales.add(e.locale); break;
        case 'state': sets.states.add(e.key); break;
        case 'action-attempted': actions++; if (e.kind) byKind[e.kind] = (byKind[e.kind] ?? 0) + 1; break;
        case 'route': sets.routes.add(e.key); break;
        case 'action-skipped': skipped[e.reason] = (skipped[e.reason] ?? 0) + 1; break;
        case 'elapsed': ms += e.ms; break;
        case 'session-lost': lost = { count: (lost?.count ?? 0) + 1, firstUrl: lost?.firstUrl ?? e.url }; break;
        case 'stop': stopReason ??= e.reason; break; // the first stop reason wins
      }
    },
    snapshot(): Coverage {
      return {
        pagesDiscovered: sets.discovered.size, pagesVisited: sets.visited.size,
        elementsDiscovered: sets.elements.size, elementsExercised: sets.exercised.size,
        workflowsAttempted: sets.attempted.size, workflowsCompleted: sets.completed.size,
        localesExplored: sets.locales.size, uniqueStates: sets.states.size,
        actionsAttempted: actions, actionsByKind: { ...byKind }, routeLocalePairs: sets.routes.size,
        workflows: { attempted: [...sets.attempted].sort(), completed: [...sets.completed].sort() },
        actionsSkipped: { ...skipped },
        budget: { actions: { used: actions, limit: limits.actions }, ms: { used: ms, limit: limits.ms } },
        ...(stopReason ? { stopReason } : {}),
        ...(lost && { sessionLost: { ...lost } }),
      };
    },
  };
}
