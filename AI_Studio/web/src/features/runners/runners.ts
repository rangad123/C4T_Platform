import type { RanOn, WebBrowserUsed } from "../../api.js";
import { relativeTime } from "../../lib/format.js";
import type { Tone } from "../../lib/labels.js";
import type { RunnerOs, RunnerState } from "./my-runner.js";

export type { RanOn };

/** How to bring an offline runner back, for the system it last ran on (the background start at sign-in is the installer's; docs/features/runners/runner-installer.md). */
export function offlineSteps(os: RunnerOs | null | undefined): string[] {
    if (os === "windows") {
        return [
            "Sign in to that computer. A runner set up with the installer starts by itself when you sign in, and shows an icon in the notification area next to the clock. A locked screen is fine.",
            "If the icon is there, open it and choose Start. If it is not, open AI Testing Runner from the Start menu, or run AITestingRunnerSetup.exe again and choose Install and start.",
            "If you started it with start-runner.cmd, double-click it again and leave the window open.",
        ];
    }
    if (os === "mac") {
        return [
            "Sign in to that Mac. A runner set up with the app starts by itself when you sign in. A locked screen is fine.",
            "If it still does not connect, open AI Testing Runner from Applications (the one in your home folder when you used the installer package).",
            "If you started it with start-runner.sh, run it again in Terminal and leave the window open.",
        ];
    }
    if (os === "linux") return ["Start it again on that computer with sh start-runner.sh in its folder, and leave the window open."];
    return ["Start the runner again on its computer, and check that the computer is on and online."];
}

/** The badge of the person's runner. */
export const STATUS_WORDS: Record<RunnerState | "not-connected" | "retired", { label: string; tone: Tone; tip: string }> = {
    online: { label: "Online", tone: "success", tip: "Connected and ready for work." },
    busy: { label: "Busy", tone: "info", tip: "Connected and running tests now." },
    offline: { label: "Offline", tone: "neutral", tip: "Not connected. Nothing heard from it for 45 seconds. Runs can’t start until it is back online. Schedules wait for it." },
    "not-connected": { label: "Not connected yet", tone: "warning", tip: "Set up, but it has not connected yet." },
    retired: { label: "Removed", tone: "neutral", tip: "It can no longer connect." },
};

// ── shapes shared with the run screens ──────────────────────────────────────

/** A runner's updates, as Settings shows them (docs/features/runners/runner-updates.md). Present for a runner started from a download. */
export interface RunnerUpdateView {
    /** The runner can replace its own files (a download from the version with updates on). */
    can: boolean;
    auto: boolean;
    /** The platform's runner version. */
    latest?: string;
    outOfDate: boolean;
    requested: boolean;
    /** "needs-manual": an update exists but its signature could not be checked on that computer, so it must be downloaded by hand. */
    state?: "idle" | "preparing" | "ready" | "updated" | "failed" | "rolled-back" | "needs-manual";
    /** false when this platform offers no signed update (the reason in `unpublished`). */
    published?: boolean;
    unpublished?: string;
    from?: string;
    to?: string;
    error?: string;
    at?: string;
    retryAt?: string;
}

/** The runner's "Check this computer" (docs/features/runners/runner-check.md): never a token, a password or a path. */
export interface RunnerCheck {
    at: string;
    items: Array<{ id: string; status: "ok" | "missing" | "optional"; title: string; fix?: string }>;
}

/** GET /api/projects/:id/runner: where the project runs in local mode. */
export interface RunnerChoice {
    runOn: "platform" | "agent";
    agentId: string | null;
    /** One plain sentence, for example "Runs on Maya's laptop (online)." */
    status: string;
    canRunWeb: boolean;
    canRunMobile: boolean;
    /** One sentence about phone tests that agrees with Settings (present from a server that has it). */
    phones?: { canRun: boolean; text: string };
    /** Present from a server that supports iOS tests. */
    canRunIos?: boolean;
    unavailableReason: string | null;
}

const WEB_BROWSER_LABEL: Record<WebBrowserUsed["name"], string> = { chromium: "Chromium", chrome: "Google Chrome", msedge: "Microsoft Edge" };

/** "Microsoft Edge 155, installed on Maya's laptop" (the runner's window says the same about "this computer"). */
export function browserSentence(b: WebBrowserUsed, where: string): string {
    const major = /^(\d{1,4})\./.exec(b.version ?? "")?.[1];
    const name = `${WEB_BROWSER_LABEL[b.name]}${major ? ` ${major}` : ""}`;
    if (b.source === "installed") return `${name}, installed on ${where}`;
    if (b.source === "downloaded") return `${name}, downloaded by the runner`;
    return `${name}, the browser that comes with the test tools`;
}

/** Sentence for the "where did it run" line. */
export function ranOnSentence(r: RanOn): string {
    return r.kind === "platform" ? "Ran on this server" : `Ran on ${r.name}`;
}

/** What a runner whose update could not be checked shows. */
const NEEDS_MANUAL_UPDATE = "An update is available but couldn't be checked on this computer. Download the runner again from Settings, Your runner.";

/** "1.4.0 (3f2a9c81d0)" from a kit version "1.4.0+3f2a9c81d0". */
export function versionWords(v: string | undefined): string {
    if (!v) return "an unknown version";
    const [base, hash] = v.split("+");
    return hash ? `${base} (${hash})` : v;
}

/** "in 5 min", "in about 2 hours", "in a moment" for a time to come. */
export function inWords(iso: string, now = Date.now()): string {
    const m = Math.round((new Date(iso).getTime() - now) / 60_000);
    if (!Number.isFinite(m) || m < 1) return "in a moment";
    if (m < 60) return `in ${m} min`;
    const h = Math.round(m / 60);
    return `in about ${h} hour${h === 1 ? "" : "s"}`;
}

/** One sentence about the runner's update state, or nothing when there is nothing to say. Kept out of updates.tsx so the server-side unit test can type-check it. */
export function updateSentence(u: RunnerUpdateView, current: string | undefined, online: boolean): { tone: "info" | "warning" | "success"; text: string } | undefined {
    const now = versionWords(current);
    if (u.state === "needs-manual" && u.outOfDate) return { tone: "warning", text: NEEDS_MANUAL_UPDATE };
    if (u.state === "failed" && u.outOfDate) return { tone: "warning", text: `Could not update: ${u.error ?? "no reason given."} Still on version ${now}.${u.retryAt ? ` It tries again ${inWords(u.retryAt)}.` : ""}` };
    if (u.state === "rolled-back" && u.outOfDate) return { tone: "warning", text: `Went back to version ${now}${u.to ? ` from ${versionWords(u.to)}` : ""}: ${u.error ?? "no reason given."} It does not install that version again by itself; choose Update now to try again.` };
    if (!u.outOfDate) {
        if (u.state === "updated" && u.at && u.from) return { tone: "success", text: `Updated itself from version ${versionWords(u.from)} ${relativeTime(u.at)}.` };
        return undefined;
    }
    const latest = versionWords(u.latest);
    // Nothing published to update from (an unsigned download, for one): only a new download brings the newer version.
    if (u.published === false) return { tone: "info", text: `Download the runner again from Settings to get version ${latest}.` };
    if (!u.can) return { tone: "warning", text: `This platform runs runner version ${latest}. This runner cannot update itself (it was started from the project folder or from an older download). Set up this computer again from Settings to get updates.` };
    if (u.state === "preparing") return { tone: "info", text: `Updating to version ${latest}: downloading and checking. It takes no new tests until it has restarted.` };
    if (u.state === "ready") return { tone: "info", text: `Updating to version ${latest}: waiting for its running tests to finish, then it restarts.` };
    // Updates are always on (the server sets every runner to update itself); Update now only brings it forward.
    return { tone: "info", text: `Version ${latest} is available. ${online ? "It updates between tests." : "It updates when it is next online."}` };
}
