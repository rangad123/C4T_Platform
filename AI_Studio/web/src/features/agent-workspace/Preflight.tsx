import { ChevronRight, Play, RefreshCw, type LucideIcon } from "lucide-react";
import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from "react";
import { api, type PreflightItem, type PreflightResult } from "../../api";
import { Badge, Button, Callout, Disclosure, LinkButton } from "../../components/ui";
import { friendlyError, type Tone } from "../../lib/labels";
import { okResult } from "../../../../src/engine/preflight/types.js";
import { useHere } from "../auth/project-access";
import { NOT_STARTED_HELP } from "./workspace";

/**
 * The checks before a run (preflight; CONTRACT.md §6): one line when a run can start, the items that block it when it cannot, and every
 * other check folded, one row per requirement with its result, what is wrong and what to do. The agent page shows a dry run of them
 * above Run (GET …/workspace/:agentId/preflight); a run's page shows the
 * ones its start made (job.progress.preflight).
 */
const RESULT: Record<PreflightItem["result"], { label: string; tone: (i: PreflightItem) => Tone }> = {
    ready: { label: "Ready", tone: () => "success" },
    // Theirs to fix (settings, inputs): a warning; the computer's or the environment's: danger.
    missing: { label: "Missing", tone: (i) => (i.owner === "user" ? "warning" : "danger") },
    incompatible: { label: "Incompatible", tone: (i) => (i.owner === "user" ? "warning" : "danger") },
    skipped: { label: "Not checked", tone: () => "neutral" },
    "not-needed": { label: "Not needed", tone: () => "neutral" },
    degraded: { label: "Reduced", tone: () => "warning" },
    // The page's check installs nothing; the run sets it up when it starts (its preflight provisions).
    "at-start": { label: "Set up at start", tone: () => "info" },
};

const levelWords = (i: PreflightItem) => (i.level === "optional" ? "Optional" : i.level === "conditional" && i.condition && i.result !== "not-needed" ? `Required because ${i.condition}` : null);

/** The items that stop a run: the required ones that are not ready, or, when none failed, the ones left unchecked (types.ts firstBlocker). */
function blocking(items: readonly PreflightItem[]): PreflightItem[] {
    const must = items.filter((i) => i.level !== "optional" && !okResult(i.result));
    const failed = must.filter((i) => i.result !== "skipped");
    return failed.length ? failed : must;
}

function PreflightTable({ items }: { items: readonly PreflightItem[] }) {
    return (
        <table className="pf-table" data-testid="preflight-table">
            <thead>
                <tr>
                    <th scope="col">Requirement</th>
                    <th scope="col">Result</th>
                </tr>
            </thead>
            <tbody>
                {items.map((i) => {
                    const r = RESULT[i.result];
                    const bad = i.result !== "ready" && i.result !== "not-needed";
                    const level = levelWords(i);
                    return (
                        <tr key={i.id} data-testid={`preflight-${i.id}`}>
                            <td>
                                <span className="pf-label">{i.label}</span>
                                {level && <span className="t-meta"> · {level}</span>}
                                {i.detected && !bad && <p className="t-meta pf-detail">{i.detected}</p>}
                                {bad && (i.reason || i.remediation) && (
                                    <p className="pf-detail">
                                        {i.reason} {i.remediation && <strong>{i.remediation}</strong>}
                                    </p>
                                )}
                                {i.recovery.attempted && <p className="t-meta pf-detail">{i.recovery.ok ? "Recovered automatically." : `Tried to fix it: ${i.recovery.reason ?? "it did not work."}`}</p>}
                                {i.diagnostics && (
                                    <details className="disclosure pf-diagnostics">
                                        <summary>
                                            <ChevronRight size={14} className="chev" aria-hidden />
                                            Technical details
                                        </summary>
                                        <pre className="inner">{i.diagnostics}</pre>
                                    </details>
                                )}
                            </td>
                            <td>
                                <Badge tone={r.tone(i)}>{r.label}</Badge>
                            </td>
                        </tr>
                    );
                })}
            </tbody>
        </table>
    );
}

/** Whether the run can start, and what is missing and what to do when something is. */
function PreflightVerdict({ result, before }: { result: PreflightResult; before: boolean }) {
    if (result.readiness === "degraded") {
        const fixes = [...new Set(result.items.flatMap((i) => (i.result === "degraded" && i.remediation ? [i.remediation] : [])))];
        return (
            <Callout tone="warning" title={before ? "It can run, with less coverage" : "It ran, with less coverage"}>
                <span data-testid="preflight-verdict">
                    Not covered: {result.reducedCoverage.join("; ")}. {before && fixes.length > 0 && <>To cover {result.reducedCoverage.length > 1 ? "them" : "it"}: {fixes.join(" ")}</>}
                </span>
            </Callout>
        );
    }
    return (
        // Before a run (the check made when the page opens) this is a status, not an error that just happened: a warning, never role="alert",
        // which would interrupt a screen reader on every visit. A run that did not start keeps the danger tone when the computer is at fault.
        <Callout tone={before || result.blockedBy === "user" ? "warning" : "danger"} title={before ? "This agent cannot run yet" : "This run did not start"}>
            <span data-testid="preflight-verdict">{before ? (result.blockedBy === "user" ? "Fix what is listed below, then check again." : "The computer that runs this agent is missing something; what to do is below.") : NOT_STARTED_HELP}</span>
        </Callout>
    );
}

/** Above Run on the agent page: the checks, made once when the page opens and again with Check again (Retry preflight). Nothing is stored
 * or installed. `onResult` hears each answer, and null on an error or when this leaves the page, so Run says why it cannot start only while this shows it. */
export function PreflightCheck({ projectId, agentId, onResult }: { projectId: string; agentId: string; onResult?: (r: PreflightResult | null) => void }) {
    const [result, setResult] = useState<PreflightResult | null>(null);
    const [error, setError] = useState<string | null>(null);
    const [busy, setBusy] = useState(false);
    const check = useCallback(async () => {
        setBusy(true);
        setError(null);
        try {
            const r = await api<PreflightResult>(`/projects/${projectId}/workspace/${agentId}/preflight`);
            setResult(r);
            onResult?.(r);
        } catch (e) {
            onResult?.(null);
            setError(e instanceof Error ? e.message : String(e));
        } finally {
            setBusy(false);
        }
    }, [projectId, agentId, onResult]);
    useEffect(() => void check(), [check]);
    useEffect(() => () => onResult?.(null), [onResult]);
    const ready = !error && result?.readiness === "ready";
    // On a runner platform the runner checks its browser and the addresses for real when the run starts.
    const onRunner = result && !result.items.some((i) => i.site === "executor") && <p className="t-meta">Your runner checks its browser and the application’s address again when the run starts.</p>;
    return (
        // Ready: one line, with what was checked folded under it. The button keeps its place in the tree, and so the focus, in every state.
        <section className={ready ? undefined : "card card-pad stack-sm"} aria-label="Checks before the run" data-testid="preflight-check">
            <div className="row" style={{ flexWrap: "nowrap", alignItems: "flex-start" }}>
                <div style={{ flex: 1, minWidth: 0 }}>
                    {ready ? (
                        <div data-testid="preflight-verdict">
                            <Disclosure label="Everything this agent needs is ready.">
                                <PreflightTable items={result.items} />
                                {onRunner}
                            </Disclosure>
                        </div>
                    ) : (
                        <h3 className="t-card">Checks before the run</h3>
                    )}
                    {!error && !result && (
                        <p className="t-secondary" role="status">
                            Checking…
                        </p>
                    )}
                </div>
                <Button size="sm" icon={RefreshCw} loading={busy} onClick={() => void check()} data-testid="preflight-retry">
                    Check again
                </Button>
            </div>
            {error ? (
                <Callout tone="danger" title={friendlyError(error).title}>
                    {friendlyError(error).body}
                </Callout>
            ) : (
                result &&
                !ready && (
                    <PreflightBody result={result} before>
                        {onRunner}
                    </PreflightBody>
                )
            )}
        </section>
    );
}

/** A result that is not ready: what is missing, then the rest folded. */
function PreflightBody({ result, before, children }: { result: PreflightResult; before: boolean; children?: ReactNode }) {
    const stops = result.readiness === "blocked" ? blocking(result.items) : [];
    const rest = result.items.filter((i) => !stops.includes(i));
    return (
        <>
            <PreflightVerdict result={result} before={before} />
            {stops.length > 0 && <PreflightTable items={stops} />}
            {rest.length > 0 && (
                <Disclosure label={`${stops.length ? "The other checks" : "What was checked"} (${rest.length})`}>
                    <PreflightTable items={rest} />
                    {children}
                </Disclosure>
            )}
        </>
    );
}

/** On a run's page: the checks its start made; what was not ready, or one folded line when everything was. */
export function RunPreflight({ result }: { result: PreflightResult | undefined }) {
    if (!result) return null;
    if (result.readiness === "ready")
        return (
            <details className="disclosure card" data-testid="run-preflight">
                <summary className="card-pad">
                    <ChevronRight size={16} className="chev" aria-hidden />
                    Checks before the run: all ready
                </summary>
                <div className="card-pad">
                    <PreflightTable items={result.items} />
                </div>
            </details>
        );
    return (
        <section className="card card-pad stack-sm" aria-label="Checks before the run" data-testid="run-preflight">
            <h3 className="t-card">Checks before the run</h3>
            <PreflightBody result={result} before={false} />
        </section>
    );
}

/** The required item the agent page's checks say is not ready (AgentPage sets it from PreflightCheck); undefined while nothing blocks a run. */
export const RunBlocker = createContext<PreflightItem | undefined>(undefined);

/**
 * A link that starts a run of the agent, or, while RunBlocker names an item, the same button disabled with why beside it (PF-DRYRUN), so no
 * Run on the page starts a run its checks already refuse. `testId` names the button; its reason is `<testId>-why`, also its element id.
 */
export function RunAgentLink({ projectId, href, icon = Play, size, testId = "run-blocked", children }: { projectId: string; href: string; icon?: LucideIcon; size?: "sm" | "md" | "lg"; testId?: string; children: ReactNode }) {
    const blocker = useContext(RunBlocker);
    // Starting a run needs tests.generate (the server's start and its checks): without it, the reason, not a form that is then refused.
    const noRun = useHere(projectId).why("ai_studio.tests.generate");
    if (noRun)
        return (
            <Button variant="primary" size={size} icon={icon} disabled tip={noRun} data-testid={testId}>
                {children}
            </Button>
        );
    if (!blocker)
        return (
            <LinkButton href={href} variant="primary" size={size} icon={icon}>
                {children}
            </LinkButton>
        );
    return (
        <div className="row">
            <span className="t-meta" id={`${testId}-why`} data-testid={`${testId}-why`}>
                Cannot run yet: {blocker.label} is not ready (see Checks before the run).
            </span>
            <Button variant="primary" size={size} icon={icon} disabled aria-describedby={`${testId}-why`} data-testid={testId}>
                {children}
            </Button>
        </div>
    );
}
