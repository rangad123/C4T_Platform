import type { Job } from "../../api";
import { JobProgress } from "../../components/JobProgress";
import { Badge } from "../../components/ui";
import { runHelp, runStatusOf, statusWords } from "./workspace";

/** One run's status in the Workspace's words (the CONTRACT status list), never a test suite's (W3 review M3, L5). */
export function RunStatus({ job }: { job: Job }) {
    const s = runStatusOf(job);
    const w = statusWords({ status: s, lastRun: job });
    return (
        <Badge tone={w.tone} tip={runHelp(job, s)} tipFocusable>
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
 * A run's progress on an agent's page, kept once the run ends (sheet 35.6) as one line with its steps and what it was started with folded
 * under it. A run that failed or did not start has its own notice, which holds them (RunFailed.tsx).
 */
export function RunProgress({ job, onChanged }: { job: Job & { asked?: RunAsked }; onChanged: () => void }) {
    if (["not-started", "failed"].includes(runStatusOf(job))) return null;
    return (
        <div data-testid="run-progress">
            <JobProgress job={job} onChanged={onChanged} asked={job.asked && askedLine(job.asked)} />
        </div>
    );
}
