/** Types of the schedules API and the plain-language wording used by the Schedule tab. */
import type { Severity } from "../../api";

export type Cadence =
    | { type: "interval"; every: number; unit: "minutes" | "hours" }
    | { type: "daily"; time: string }
    | { type: "weekly"; weekday: number; time: string };

export type ScheduleKind = "validate" | "generate";

export interface Schedule {
    id: string;
    name: string;
    kind: ScheduleKind;
    kindLabel: string;
    cadence: Cadence;
    cadenceText: string;
    enabled: boolean;
    retryFailures: number;
    nextRunAt: string | null;
    lastRunAt: string | null;
    lastJobId: string | null;
    lastOutcome: "started" | "skipped" | "error" | null;
    lastOutcomeAt: string | null;
    lastNote: string | null;
    /** The runbook this schedule starts instead of a plain run (see features/runbooks). */
    runbookId?: string | null;
    runbookName?: string | null;
    /** The test suite this schedule runs instead of every test (see features/suites). */
    suiteId?: string | null;
    suiteName?: string | null;
    /** The testing agent an Explore again schedule of an Agent Workspace project runs (null for any other schedule). */
    agentId?: string | null;
    agentName?: string | null;
    /** Who made it: its runs go to that person's runner (a name, never an email; missing from an older server). */
    ownerName?: string;
}

export interface ScheduleList {
    serverTime: string;
    timezone: { name: string; utcOffsetMinutes: number };
    schedulerEnabled: boolean;
    schedules: Schedule[];
}

export interface TrendRun {
    jobId: string;
    finishedAt: string;
    mode: string;
    trigger: "manual" | "schedule" | "deploy";
    jobStatus: string;
    total: number;
    validated: number;
    needsReview: number;
    failed: number;
    flaky: number;
    passRate: number | null;
    durationMs: number | null;
}

export interface Trends {
    days: number;
    runs: TrendRun[];
    summary: { runs: number; firstPassRate: number | null; latestPassRate: number | null; averagePassRate: number | null; passRateDelta: number | null };
}

export interface FlakyTest {
    id: string;
    testKey: string;
    title: string;
    executions: number;
    passes: number;
    fails: number;
    flips: number;
    flipRate: number;
    flakyPasses: number;
    lastStatus: string;
    lastRunAt: string;
}

export type AlertEvent = "run_failed" | "regression" | "recovered" | "flaky" | "api_breaking_change" | "finding_confirmed" | "finding_reopened" | "pr_selection_ready";
export type ChannelKind = "webhook" | "slack" | "teams" | "email";

export interface AlertChannel {
    id: string;
    kind: ChannelKind;
    name: string;
    /** The address's host; for email, the recipients. */
    host: string;
    /** Email channels: who gets the mail, and the mail server in use (never the login). */
    recipients?: string[];
    smtp?: { source: "server" | "channel"; host: string; port: number; secure: boolean; from: string; hasLogin: boolean } | null;
    events: AlertEvent[];
    minSeverity: Severity | null;
    enabled: boolean;
}

/** What the "add a channel" form needs: whether the server has mail settings of its own. */
export interface AlertOptions {
    email: { serverMail: { host: string; port: number; secure: boolean; from: string; hasLogin: boolean } | null; maxRecipients: number };
}

export interface AlertLogEntry {
    id: number;
    channelName: string;
    channelKind: ChannelKind;
    event: string;
    status: "sent" | "failed";
    httpStatus: number | null;
    attempts: number;
    error: string | null;
    summary: string | null;
    createdAt: string;
}

export const EVENT_LABEL: Record<AlertEvent, { label: string; help: string }> = {
    run_failed: { label: "A run has failures", help: "Some tests failed or found a problem." },
    regression: { label: "A test starts failing", help: "A test that passed before now fails." },
    recovered: { label: "A failing test is fixed", help: "A test that failed before now passes." },
    flaky: { label: "A test is unreliable", help: "A test failed, then passed when run again." },
    api_breaking_change: { label: "The API changed in a breaking way", help: "A field, type or endpoint that clients rely on changed since the previous run." },
    finding_confirmed: { label: "A finding is confirmed", help: "A person confirmed a finding as a real defect." },
    finding_reopened: { label: "A finding is reopened", help: "A finding that was closed or judged is open again." },
    pr_selection_ready: { label: "Tests are chosen for a pull request", help: "The tests a pull request's change reaches, with why, and whether a full run is recommended." },
};
export const EVENT_ORDER: AlertEvent[] = ["regression", "run_failed", "flaky", "recovered", "api_breaking_change", "finding_confirmed", "finding_reopened", "pr_selection_ready"];

export const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

/**
 * "Sunday 02:00" style description of when something happens, in `timeZone` (the server's: the page says "Times are server time", and
 * a schedule set for 02:00 there must not read 07:30 in a browser five and a half hours ahead).
 */
export function whenText(iso: string | null, now = Date.now(), timeZone?: string): string {
    if (!iso) return "—";
    const d = new Date(iso);
    const zone = timeZone ? { timeZone } : {};
    const time = d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", ...zone });
    // The calendar day in that zone, as a UTC midnight, so the difference counts whole days.
    const dayOf = (t: Date) => {
        const [y, m, dd] = new Intl.DateTimeFormat("en-CA", { year: "numeric", month: "2-digit", day: "2-digit", ...zone }).format(t).split("-").map(Number);
        return Date.UTC(y!, m! - 1, dd!);
    };
    const days = Math.round((dayOf(d) - dayOf(new Date(now))) / 86_400_000);
    if (days === 0) return `Today at ${time}`;
    if (days === 1) return `Tomorrow at ${time}`;
    if (days > 1 && days < 7) return `${d.toLocaleDateString([], { weekday: "long", ...zone })} at ${time}`;
    return `${d.toLocaleDateString([], { month: "short", day: "numeric", ...zone })} at ${time}`;
}

/** "UTC+05:30" for a minutes offset. */
export function utcOffsetText(minutes: number): string {
    const sign = minutes < 0 ? "-" : "+";
    const a = Math.abs(minutes);
    return `UTC${sign}${String(Math.floor(a / 60)).padStart(2, "0")}:${String(a % 60).padStart(2, "0")}`;
}
