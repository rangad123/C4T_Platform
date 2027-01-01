/**
 * One lane per account (queue rows 181a, 189): tests that sign in as the same account share its state on the server (cart, discount,
 * profile), so their runs never overlap; signed-out tests and other accounts' tests run beside them. Used by validation, the strength
 * check (../mutation/strength.ts, ../mutation/faults.ts) and the browser / condition checks (./variants.ts).
 */
import type { ExecutionBatch, ExecutionEnv, ExecutionOptions, FrameworkAdapter } from "../frameworks/types.js";
import type { ScriptInput, ScriptRun } from "./runner.js";

/** Placeholders and script variables that sign in: {{credentials.username}} / TEST_USERNAME (the project's account), {{credentials.bob.password}} / TEST_BOB_PASSWORD (a named one). */
const MAIN_SIGN_IN = /\{\{\s*credentials\.(?:username|password|totp)\s*\}\}|process\.env\.TEST_(?:USERNAME|PASSWORD|TOTP_SECRET)\b/;
const ROLE_SIGN_IN = /\{\{\s*credentials\.([a-z][a-z0-9_-]*)\.(?:username|password|totp)\s*\}\}|process\.env\.TEST_(?!ENV_)([A-Z][A-Z0-9_]*?)_(?:USERNAME|PASSWORD|TOTP_SECRET)\b/;

/** The lane key of a named account: "role:<name>", lower case, "-" and "_" alike (as TEST_<NAME>_* spells it); "main" is the project's own. */
export const roleLane = (name: string): string => name === "main" ? "main" : `role:${name.toLowerCase().replace(/-/g, "_")}`;

/** The account some text signs in as, as a lane key: "main", "role:<name>", or undefined when it never signs in. */
export function textAccountLane(text: string): string | undefined {
    const role = ROLE_SIGN_IN.exec(text);
    if (role) return roleLane(role[1] ?? role[2]!);
    return MAIN_SIGN_IN.test(text) ? "main" : undefined;
}

/**
 * The account a test signs in as, as a lane key: "main", "role:<name>", or undefined for a test that never signs in. `mainAccount`
 * false: the run has nothing to sign in as the project's account with (no sign-in, token, header or saved sign-in), so an API call with
 * the default sign-in goes out signed out and shares no account.
 */
export function testAccountLane(t: { spec: { kind?: string; steps: unknown[]; testData?: Record<string, string> }; custom?: { filename?: string; content: string } }, mainAccount = true): string | undefined {
    const lane = textAccountLane(t.custom ? t.custom.content : JSON.stringify(t.spec.steps));
    if (lane || t.custom || t.spec.kind !== "api") return lane;
    // An API call with the default sign-in is made as the project's account, or the one testData.signInAs names (generators/api.ts).
    // Only a write changes that account's state; reads alone never wait in its lane.
    const signs = t.spec.steps.some((s) => {
        const r = s as { action?: string; auth?: string; method?: string };
        return r.action === "request" && r.auth !== "none" && !/^(GET|HEAD|OPTIONS)$/i.test(r.method ?? "");
    });
    if (!signs) return undefined;
    return t.spec.testData?.signInAs ? roleLane(t.spec.testData.signInAs) : mainAccount ? "main" : undefined;
}

/**
 * One lane per item that holds several accounts (a hand-over between people): accounts one item holds together share a lane, so nothing that
 * signs in as either of them runs beside it. An item with one account keeps its lane unless a hand-over joins it to another.
 */
export function mergeLanes(held: ReadonlyArray<ReadonlyArray<string | undefined>>): Array<string | undefined> {
    const joined = new Map<string, string>();
    const root = (l: string): string => (joined.has(l) ? root(joined.get(l)!) : l);
    for (const [first, ...rest] of held) for (const l of rest) if (first && l && root(l) !== root(first)) joined.set(root(l), root(first));
    return held.map(([l]) => l && root(l));
}

/** The lanes of a batch of tests (testAccountLane), each account a test continues as included. */
export function testAccountLanes(tests: ReadonlyArray<Parameters<typeof testAccountLane>[0]>, mainAccount = true): Array<string | undefined> {
    return mergeLanes(
        tests.map((t) => {
            const own = testAccountLane(t, mainAccount);
            const switched = t.custom ? [] : (t.spec.steps as Array<{ action?: string; account?: string }>).flatMap((s) => (s.action === "continueAs" && s.account ? [roleLane(s.account)] : []));
            return own ? [own, ...switched] : switched;
        }),
    );
}

/** A script's own limit as the generators write it: `test.setTimeout(180_000)` or `test.setTimeout(Math.max(test.info().timeout, 240000))`. */
const OWN_LIMIT = /\btest\.setTimeout\((?:Math\.max\(test\.info\(\)\.timeout,\s*)?(\d[\d_]*)\)/g;
/** The longest limit of its own a script is given in the run's total: the most a project may set per test. */
const MAX_OWN_LIMIT_MS = 3_600_000;

/**
 * The time a whole run may take (runner.ts, and the watchdog in agent/task-runner.ts): each script's limit one after another, `times` over
 * (browsers, attempts), and two minutes at least. A script that sets itself a longer limit than `perTestMs` counts with its own.
 */
export function runLimitMs(scripts: ReadonlyArray<{ content: string }>, times: number, perTestMs = 60_000): number {
    const own = (content: string) => Math.min(MAX_OWN_LIMIT_MS, Math.max(0, ...[...content.matchAll(OWN_LIMIT)].map((m) => Number(m[1]!.replaceAll("_", "")))));
    return Math.max(120_000, times * scripts.reduce((sum, s) => sum + Math.max(perTestMs, own(s.content)), 0));
}

/** How many items share their lane with another item (0: no lane needs keeping apart). */
export function sharedLaneCount(lanes: ReadonlyArray<string | undefined>): number {
    return lanes.filter((l) => l !== undefined && lanes.indexOf(l) !== lanes.lastIndexOf(l)).length;
}

/**
 * A laned batch in rounds: each round holds at most one item of each account (in order) and is filled with signed-out items up to
 * `width`; the signed-out items left over join the last round. Indexes into the batch.
 */
export function laneRounds(lanes: ReadonlyArray<string | undefined>, width: number): number[][] {
    const byLane = new Map<string, number[]>();
    const free: number[] = [];
    lanes.forEach((lane, i) => (lane === undefined ? free.push(i) : byLane.set(lane, [...(byLane.get(lane) ?? []), i])));
    const rounds: number[][] = [];
    for (let r = 0; [...byLane.values()].some((l) => r < l.length); r++) {
        const round = [...byLane.values()].flatMap((l) => (r < l.length ? [l[r]!] : []));
        while (round.length < width && free.length) round.push(free.shift()!);
        rounds.push(round);
    }
    if (free.length) rounds.length ? rounds[rounds.length - 1]!.push(...free) : rounds.push(free);
    return rounds;
}

/**
 * Runs a batch of scripts whose results come back one per item, in order: as one call when no two items share an account, else one call
 * per round (laneRounds). `keepsLanes` (ScriptExecutor.keepsLanes): the machine keeps lanes itself, so the batch goes as one call with
 * each item marked with its lane (on a runner, one task instead of one per round). `onLaned` is told how many items share an account, once.
 */
export async function runInLanes<T extends object>(items: T[], lanes: ReadonlyArray<string | undefined>, width: number, run: (batch: T[]) => Promise<ScriptRun[]>, onLaned?: (shared: number) => void, keepsLanes = false): Promise<ScriptRun[]> {
    const shared = sharedLaneCount(lanes);
    if (!shared) return await run(items);
    onLaned?.(shared);
    if (keepsLanes) return await run(items.map((x, i) => (lanes[i] === undefined ? x : ({ ...x, lane: lanes[i] } as T))));
    const out: ScriptRun[] = new Array(items.length);
    for (const round of laneRounds(lanes, Math.max(1, width))) {
        const runs = await run(round.map((i) => items[i]!));
        round.forEach((i, k) => (out[i] = runs[k]!));
    }
    return out;
}

/**
 * A runner's run of one task (agent/task-child.ts): its scripts that carry one `lane` run in rounds (laneRounds), never at the same time,
 * with progress counted across the rounds. A run of variants or attempts is never sent laned (its results are not one per script).
 */
export async function executeInLanes(adapter: Pick<FrameworkAdapter, "execute">, batch: ExecutionBatch, env: ExecutionEnv, opts: ExecutionOptions): Promise<ScriptRun[]> {
    if (opts.projects?.length || opts.attempts !== undefined) return await adapter.execute(batch, env, opts);
    let before = 0;
    return await runInLanes(batch.scripts, batch.scripts.map((s: ScriptInput) => s.lane), opts.workers, async (scripts) => {
        const progress = opts.onProgress;
        const runs = await adapter.execute({ ...batch, scripts }, env, { ...opts, ...(progress ? { onProgress: (p) => progress({ ...p, done: before + p.done, total: p.total + batch.scripts.length - scripts.length }) } : {}) });
        before += scripts.length;
        return runs;
    });
}

/**
 * The account a planned scenario will sign in as, before it is written: its named account (`role`, already resolved to one the job
 * has), else "main" when the job signed in and the scenario needs it (requiresAuth) or its plan names the account's sign-in
 * ({{credentials.username}} in its data, preconditions, description or expected results, as sign-in and registration tests do).
 */
export function scenarioAccountLane(
    scenario: { requiresAuth: boolean; description: string; preconditions: string[]; requiredData: string[]; expectedResults: string[] },
    role: string | undefined,
    signedIn: boolean,
): string | undefined {
    if (role) return roleLane(role);
    if (!signedIn) return undefined;
    if (scenario.requiresAuth) return "main";
    return textAccountLane([scenario.description, ...scenario.preconditions, ...scenario.requiredData, ...scenario.expectedResults].join("\n")) === "main" ? "main" : undefined;
}
