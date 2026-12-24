import type { Job } from "../../api";
import { JobProgress } from "../../components/JobProgress";
import { Badge } from "../../components/ui";
import { QUEUED_HELP, RUN_STATUS_HELP, runStatusOf, statusWords } from "./workspace";

/** One run's status in the Workspace's words (the CONTRACT status list), never a test suite's (W3 review M3, L5). */
export function RunStatus({ job }: { job: Job }) {
    const s = runStatusOf(job);
    const w = statusWords({ status: s, lastRun: job });
    return (
        <Badge tone={w.tone} tip={job.status === "QUEUED" ? QUEUED_HELP : RUN_STATUS_HELP[s]} tipFocusable>
            {w.label}
        </Badge>
    );
}

/** What a run was started with (GET /projects/:id/workspace/:agentId/runs `asked`). */
export interface RunAsked {
    url: string | null;
    level: string;
    sizes?: string[];
    screenReview?: boolean;
    /** A Localization run: the languages it compares and the source among them. */
    languages?: { locales: string[]; source: string };
}

/** "https://shop.test · Thorough · 2 screen sizes: … · AI screen review off": what the person chose when they started the run. */
export function askedLine(a: RunAsked): string {
    const sizes = a.sizes ? `${a.sizes.length === 1 ? "1 screen size" : `${a.sizes.length} screen sizes`}: ${a.sizes.join(", ")}` : null;
    const languages = a.languages ? `${a.languages.locales.length} languages: ${a.languages.locales.map((l) => (l === a.languages!.source ? `${l} (source)` : l)).join(", ")}` : null;
    return [a.url, a.level.charAt(0).toUpperCase() + a.level.slice(1), sizes, languages, a.screenReview === undefined ? null : `AI screen review ${a.screenReview ? "on" : "off"}`].filter(Boolean).join(" · ");
}

/**
 * The newest run's progress on an agent's Outcome page, kept once the run ends (sheet 35.6): its stages in their final states and what it
 * was started with, so the page does not turn into the bare outcome when the run finishes. A run that did not start has its own notice.
 */
export function RunProgress({ job, onChanged }: { job: Job & { asked?: RunAsked }; onChanged: () => void }) {
    if (runStatusOf(job) === "not-started") return null;
    return (
        <div className="stack-sm" data-testid="run-progress">
            {job.asked && (
                <p className="t-meta" style={{ margin: 0, overflowWrap: "anywhere" }} data-testid="run-asked">
                    Started with: {askedLine(job.asked)}
                </p>
            )}
            <JobProgress job={job} onChanged={onChanged} />
        </div>
    );
}
