import { ArrowLeft, Languages, Sparkles } from "lucide-react";
import { useState } from "react";
import { artifactUrl, type Job } from "../../../api";
import { BadgeKey } from "../../../components/Tooltip";
import { Badge, Button, Callout, EmptyState, ErrorState, ListSkeleton } from "../../../components/ui";
import type { Tone } from "../../../lib/labels";
import { isActive } from "../../../lib/labels";
import { useFetch, useOnFinish } from "../../../lib/hooks";
import { routes } from "../../../lib/router";
import type { LocalizationSettings } from "../../../../../src/engine/localization/settings";
import type { AgentInputs } from "../../requirements/AgentInputs";
import type { AgentView } from "../registry";
import type { AgentSettingsAnswer } from "../AgentSettings";
import { RunProgress } from "../RunStatus";
import { RunAgentLink } from "../Preflight";

const ID = "localization";

/** GET /api/projects/:id/workspace/localization/outcome (src/platform/agent-outcomes/localization.ts). */
type Sev = "critical" | "major" | "minor" | "info";
interface Finding {
    id: string;
    jobId: string;
    title: string;
    detector: string;
    category: string;
    severity: Sev;
    confidence: number;
    confidenceLabel: "high" | "medium" | "low";
    page: string | null;
    /** Every page the same problem was seen on, its own page first. */
    where: Array<{ page: string | null; route: string | null }>;
    locale: string;
    /** Every language it was seen in, its own first. */
    locales: string[];
    /** The source language shows it too: not caused by the translation. */
    sourceToo: boolean;
    element: string | null;
    expected: string;
    actual: string;
    evidence: Array<{ kind: string; summary: string }>;
    steps: string[];
    shots: string[];
    missingShots: number;
}
interface Cell {
    status: "checked" | "to-review";
    findings: number;
}
interface Outcome {
    runs: number;
    locales: string[];
    baselineLocale: string | null;
    pages: Array<{ page: string; cells: Record<string, Cell> }>;
    findings: Finding[];
    notes: Array<{ jobId: string; text: string }>;
}

const CELL: Record<Cell["status"], { label: string; tone: Tone; help: string }> = {
    checked: { label: "Checked", tone: "success", help: "The checks ran on this page in this language and found nothing to review." },
    "to-review": { label: "To review", tone: "warning", help: "The checks found something on this page in this language: it is listed under Findings to review." },
};
/** Findings are things to look at, never a pass or fail: even a critical one is a warning here. */
const SEV: Record<Sev, { label: string; tone: Tone }> = {
    critical: { label: "Critical", tone: "danger" },
    major: { label: "Major", tone: "warning" },
    minor: { label: "Minor", tone: "neutral" },
    info: { label: "Info", tone: "neutral" },
};
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
const thumb = { display: "block", width: 160, maxWidth: "100%", height: 100, objectFit: "cover", objectPosition: "top", border: "1px solid var(--border-subtle)", borderRadius: "var(--radius-sm)" } as const;

function Shot({ id, alt }: { id: string; alt: string }) {
    return (
        <a href={artifactUrl(id)} target="_blank" rel="noreferrer" aria-label={`Open ${alt}`}>
            <img src={artifactUrl(id)} alt={alt} loading="lazy" width={160} height={100} style={thumb} />
        </a>
    );
}

/** The first 10 pages of a problem seen on several, then how many more (as the report's `listed`). */
const PAGES_SHOWN = 10;
const pagesLine = (f: Finding) => {
    const pages = f.where.map((w) => w.page ?? "No page named");
    return pages.slice(0, PAGES_SHOWN).join(", ") + (pages.length > PAGES_SHOWN ? ` and ${pages.length - PAGES_SHOWN} more` : "");
};

/** Why a row the source language shows too is listed after the others (agent-outcomes/localization.ts grouped). */
const sourceTooLine = (f: Pick<Finding, "locales">, source: string | null): string =>
    f.locales.length === 1 && f.locales[0] === source ? `Seen in the source language (${source}) itself, so the translation did not cause it.` : `Also in the source language${source ? ` (${source})` : ""}, so the translation did not cause it: more likely the page's own layout.`;

/** One finding to review: page, language, element, what was expected and what was seen, the evidence and its pictures. */
function FindingItem({ f, source }: { f: Finding; source: string | null }) {
    return (
        <li className="stack-sm" style={{ borderTop: "1px solid var(--border-subtle)", paddingTop: 12 }} data-testid="l10n-finding">
            <div className="row" style={{ flexWrap: "wrap", gap: 8 }}>
                <strong style={{ overflowWrap: "anywhere" }}>{f.title}</strong>
                <Badge tone={SEV[f.severity].tone}>{SEV[f.severity].label}</Badge>
                <span className="t-meta">{cap(f.confidenceLabel)} confidence</span>
            </div>
            <dl className="ws-inputs">
                <dt>{f.where.length > 1 ? `Pages (${f.where.length})` : "Page"}</dt>
                <dd className="mono" style={{ overflowWrap: "anywhere" }}>
                    {f.where.length > 1 ? pagesLine(f) : (f.page ?? "No page named")}
                </dd>
                <dt>{f.locales.length > 1 ? `Languages (${f.locales.length})` : "Language"}</dt>
                <dd>{f.locales.join(", ")}</dd>
                {f.element && (
                    <>
                        <dt>Element</dt>
                        <dd className="mono" style={{ overflowWrap: "anywhere" }}>
                            {f.element}
                        </dd>
                    </>
                )}
                <dt>Expected</dt>
                <dd>{f.expected}</dd>
                <dt>Actual</dt>
                <dd>{f.actual}</dd>
            </dl>
            {f.sourceToo && (
                <p className="t-secondary" style={{ margin: 0 }} data-testid="l10n-source-too">
                    {sourceTooLine(f, source)}
                </p>
            )}
            {f.evidence.length > 0 && (
                <ul className="t-secondary" style={{ margin: 0, paddingLeft: 20 }} aria-label="Evidence">
                    {f.evidence.map((e, n) => (
                        <li key={n} style={{ overflowWrap: "anywhere" }}>
                            {e.summary}
                        </li>
                    ))}
                </ul>
            )}
            {f.steps.length > 0 && (
                <ol className="t-secondary" style={{ margin: 0, paddingLeft: 20 }} aria-label="Steps to see it again">
                    {f.steps.map((s, n) => (
                        <li key={n} style={{ overflowWrap: "anywhere" }}>
                            {s}
                        </li>
                    ))}
                </ol>
            )}
            {f.shots.length > 0 && (
                <div className="row" style={{ flexWrap: "wrap", gap: 8 }}>
                    {f.shots.map((s) => (
                        <Shot key={s} id={s} alt={`${f.where.length > 1 ? "One of its pages" : (f.page ?? "The page")} in ${f.locale}`} />
                    ))}
                </div>
            )}
            {f.missingShots > 0 && <span className="t-meta">{f.missingShots === 1 ? "1 picture was" : `${f.missingShots} pictures were`} not kept.</span>}
        </li>
    );
}

/** The page × language grid and the findings to review, over all its runs or for one (`run`). */
function OutcomeBody({ projectId, run }: { projectId: string; run?: string }) {
    const runs = useFetch<Job[]>(`/projects/${projectId}/workspace/${ID}/runs`, (d) => (isActive(d?.[0]?.status) ? 2000 : null));
    const job = run ? runs.data?.find((j) => j.jobId === run) : runs.data?.[0];
    const active = isActive(job?.status);
    const outcome = useFetch<Outcome>(`/projects/${projectId}/workspace/${ID}/outcome${run ? `?run=${encodeURIComponent(run)}` : ""}`, () => (active ? 3000 : null));
    useOnFinish(active, () => void outcome.reload());
    if (!outcome.data && !outcome.error) return <ListSkeleton rows={4} />;
    if (!outcome.data) return <ErrorState error={{ title: "What the Localization agent found could not be loaded", body: outcome.error?.message ?? "" }} onRetry={() => void outcome.reload()} />;
    const o = outcome.data;
    const progress = job ? <RunProgress job={job} onChanged={() => void runs.reload()} /> : null;
    const notes = (
        <>
            {o.notes.map((n) => (
                <Callout key={`${n.jobId}-${n.text}`} tone="warning" title="Not everything was checked">
                    <p style={{ margin: 0 }}>{n.text}</p>
                </Callout>
            ))}
        </>
    );
    if (!o.pages.length && !o.findings.length)
        return (
            <div className="stack" data-testid="l10n-outcome">
                {progress}
                {notes}
                <div className="card">
                    <EmptyState
                        icon={Languages}
                        title={o.runs ? "No pages checked yet" : "Not run yet"}
                        actions={
                            !run && !active ? (
                                <RunAgentLink projectId={projectId} href={routes.newProject({ project: projectId, agent: ID })} icon={Sparkles} testId="outcome-run-blocked">
                                    Check the languages
                                </RunAgentLink>
                            ) : undefined
                        }
                    >
                        It opens each page in each chosen language, compares it with the source language and lists what looks wrong, for a person to review.
                    </EmptyState>
                </div>
            </div>
        );
    const present = [...new Set(o.pages.flatMap((p) => Object.values(p.cells).map((c) => c.status)))];
    // The languages some page was really checked in, as the card and the report count them (agent-outcomes/localization.ts checkedLocales).
    const checkedIn = o.locales.filter((l) => o.pages.some((p) => p.cells[l]));
    return (
        <div className="stack" data-testid="l10n-outcome">
            {progress}
            {notes}
            <p className="t-secondary" style={{ margin: 0 }} data-testid="l10n-tested">
                Checked: {o.pages.length === 1 ? "1 page" : `${o.pages.length} pages`} in {checkedIn.length === 1 ? "1 language" : `${checkedIn.length} languages`} ({checkedIn.join(", ")}).
                {o.baselineLocale ? ` ${o.baselineLocale} is the source language the others are compared with.` : ""} Everything listed is for a person to review; none of it is a failed test.
            </p>
            <section className="card card-pad stack-sm" aria-labelledby="l10n-findings" data-testid="l10n-findings">
                <h3 className="t-card" id="l10n-findings">
                    Findings to review ({o.findings.length})
                </h3>
                {o.findings.length === 0 ? (
                    <p className="t-meta" style={{ margin: 0 }}>
                        None. The checks found nothing to look at on the pages they covered.
                    </p>
                ) : (
                    <ul className="stack-sm" style={{ listStyle: "none", margin: 0, padding: 0 }}>
                        {o.findings.map((f) => (
                            <FindingItem key={f.id} f={f} source={o.baselineLocale} />
                        ))}
                    </ul>
                )}
            </section>
            {/* Unnamed: the scroll area below carries the heading's name, and two regions may not share one. */}
            <section className="card card-pad stack-sm" data-testid="l10n-grid">
                <div className="row" style={{ flexWrap: "wrap", gap: 8 }}>
                    <h3 className="t-card" id="l10n-grid" style={{ margin: 0 }}>
                        Pages in each language
                    </h3>
                    <BadgeKey label="the grid’s words" entries={present.map((s) => ({ word: CELL[s].label, text: CELL[s].help }))} />
                </div>
                {/* Wider than a phone with several languages: focusable, so the keyboard can scroll it. */}
                <div style={{ overflowX: "auto" }} role="region" aria-labelledby="l10n-grid" tabIndex={0} data-testid="l10n-grid-scroll">
                    <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "var(--type-body-sm-size)" }}>
                        <thead>
                            <tr>
                                <th scope="col" style={{ textAlign: "left", padding: 8 }}>
                                    Page
                                </th>
                                {o.locales.map((l) => (
                                    <th key={l} scope="col" style={{ textAlign: "left", padding: 8, whiteSpace: "nowrap" }}>
                                        {l}
                                        {l === o.baselineLocale && <span className="t-meta"> · source</span>}
                                    </th>
                                ))}
                            </tr>
                        </thead>
                        <tbody>
                            {o.pages.map((p) => (
                                <tr key={p.page} style={{ borderTop: "1px solid var(--border-subtle)" }}>
                                    <th scope="row" style={{ textAlign: "left", padding: 8, verticalAlign: "top", minWidth: 112, overflowWrap: "anywhere", fontWeight: "var(--fw-medium)" }}>
                                        {p.page}
                                    </th>
                                    {o.locales.map((l) => {
                                        const c = p.cells[l];
                                        return (
                                            <td key={l} style={{ padding: 8, verticalAlign: "top" }} data-testid={`cell-${l}`}>
                                                {!c ? (
                                                    <span className="t-meta">Not checked</span>
                                                ) : (
                                                    <Badge tone={CELL[c.status].tone}>{c.status === "to-review" ? `To review (${c.findings})` : CELL[c.status].label}</Badge>
                                                )}
                                            </td>
                                        );
                                    })}
                                </tr>
                            ))}
                        </tbody>
                    </table>
                </div>
            </section>
        </div>
    );
}

function Outcome({ projectId }: { projectId: string }) {
    return <OutcomeBody projectId={projectId} />;
}

/** One run: its pages and languages, this agent's items only. */
function Run({ projectId, jobId }: { projectId: string; jobId: string }) {
    return (
        <div className="stack">
            <a href={routes.projectAgent(projectId, ID, "runs")} className="t-meta">
                <ArrowLeft size={14} aria-hidden style={{ verticalAlign: "-2px", marginRight: 4 }} />
                All runs
            </a>
            <OutcomeBody projectId={projectId} run={jobId} />
        </div>
    );
}

/** What it uses: the address, the sign-in, and the languages saved for this agent. */
function Setup({ projectId }: { projectId: string }) {
    const inputs = useFetch<AgentInputs>(`/projects/${projectId}/agent-inputs`);
    const settings = useFetch<AgentSettingsAnswer>(`/projects/${projectId}/workspace/${ID}/settings`);
    const saved = settings.data?.settings.localizationSettings;
    // Not "None saved yet" while the saved languages load, or when they could not be read.
    if (inputs.loading || settings.loading) return <ListSkeleton rows={3} />;
    const d = inputs.data;
    if (!d) return <ErrorState error={{ title: "What this agent uses could not be loaded", body: inputs.error?.message ?? "" }} onRetry={() => void inputs.reload()} />;
    return (
        <section className="card card-pad stack-sm" data-testid="agent-setup">
            <p className="t-secondary">It opens the pages it finds on your application once for each language and compares each with the source language. It uses no AI.</p>
            <dl className="ws-inputs">
                <dt>Application address</dt>
                <dd>
                    {d.application?.url || "None yet"} · <a href={routes.projectSettings(projectId, "general")}>Settings → General</a>
                </dd>
                <dt>Sign in</dt>
                <dd>
                    {d.signIn.username ? `As ${d.signIn.username}: pages behind the sign-in are checked too` : "None: only pages a visitor can open are checked"} · <a href={routes.projectSettings(projectId, "signin")}>Settings → Sign-in</a>
                </dd>
                <dt>Languages</dt>
                <dd data-testid="setup-locales">
                    {settings.error
                        ? "The saved languages could not be loaded."
                        : saved
                          ? `${saved.locales.join(", ")} (source: ${saved.baselineLocale}; the site picks its language by ${STRATEGY[saved.localeStrategy].noun})`
                          : "None saved yet. Save them in the settings above: a schedule or a runbook step of this agent needs them, and the Run form starts from them."}
                </dd>
            </dl>
        </section>
    );
}

/** How the site picks its language, in one line each. */
const STRATEGY: Record<LocalizationSettings["localeStrategy"], { label: string; noun: string; hint: string }> = {
    path: { label: "In the address path", noun: "its address path", hint: "The language is the first part of the address, as in /de/about." },
    query: { label: "In the address query", noun: "its address query", hint: "The language is a value in the address, as in /about?lang=de." },
    cookie: { label: "In a cookie", noun: "a cookie", hint: "The site remembers the language in a cookie, and the address stays the same." },
};
/** Common languages offered as ticks; any other tag can be added by hand. */
const COMMON = ["en", "de", "fr", "es", "it", "pt-BR", "nl", "sv", "pl", "tr", "ru", "ja", "ko", "zh-CN", "ar", "he", "hi"];
export const LOCALIZATION_DEFAULT: LocalizationSettings = { locales: ["en", "de"], baselineLocale: "en", localeStrategy: "path" };
const MAX_LOCALES = 10;
const TOO_MANY = `Choose at most ${MAX_LOCALES} languages.`;

/** A tag the server and the engine take (src/engine/localization/settings.ts): its shape, and Intl can read it (not en-12 or en-US-US). */
export function isTag(tag: string): boolean {
    if (!/^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8}){0,3}$/.test(tag)) return false;
    try {
        Intl.getCanonicalLocales(tag);
        return true;
    } catch {
        return false;
    }
}

/** The plain sentence saying why these settings cannot start a run, or null when they can: the server's refusals, in its words. */
export function localizationProblem(s: LocalizationSettings): string | null {
    if (s.locales.length < 2) return "Choose at least two languages: the source language and one to compare it with.";
    if (s.locales.length > MAX_LOCALES) return TOO_MANY;
    if (!s.locales.every(isTag)) return "A language is written as a tag such as en, de-DE or pt-BR.";
    if (new Set(s.locales.map((l) => l.toLowerCase())).size !== s.locales.length) return "Each language can be chosen once.";
    // Whatever its case, as the server reads it (it then takes the chosen language's spelling).
    if (!s.locales.some((l) => l.toLowerCase() === s.baselineLocale.toLowerCase())) return "The source language must be one of the chosen languages.";
    return null;
}

function nameOf(tag: string): string {
    try {
        return new Intl.DisplayNames(["en"], { type: "language" }).of(tag) ?? tag;
    } catch {
        return tag;
    }
}

/**
 * New chosen languages: the source stays when it is still chosen; else the first chosen one becomes the source, and `moved` says so in
 * words (unticking English must not make German the source without a word).
 */
export function withLocales(value: LocalizationSettings, locales: string[]): { value: LocalizationSettings; moved: string | null } {
    if (locales.includes(value.baselineLocale)) return { value: { ...value, locales }, moved: null };
    const next = locales[0] ?? "";
    const was = value.baselineLocale ? `${nameOf(value.baselineLocale)} (${value.baselineLocale}) is no longer chosen, so the source language` : "The source language";
    return { value: { ...value, locales, baselineLocale: next }, moved: next ? `${was} is now ${nameOf(next)} (${next}). Choose another below if that is not the one the others are compared with.` : null };
}

/** A refusal and what the "Another language" box held when it was said. */
export interface PickerRefusal {
    text: string;
    box: string;
}
/** A refusal is said only while the box still holds what it held then: clearing or changing the box takes the message away. */
export function refusalShown(r: PickerRefusal | null, extra: string): string {
    return r && r.box === extra.trim() ? r.text : "";
}

/** The languages a Localization run compares (at least two), the source language among them, and how the site picks its language. */
export function LocalePicker({ value, onChange }: { value: LocalizationSettings; onChange: (v: LocalizationSettings) => void }) {
    const [extra, setExtra] = useState("");
    const [refusal, setRefusal] = useState<PickerRefusal | null>(null);
    const setError = (text: string) => setRefusal(text ? { text, box: extra.trim() } : null);
    const error = refusalShown(refusal, extra);
    const [moved, setMoved] = useState<string | null>(null);
    const shown = [...COMMON, ...value.locales.filter((l) => !COMMON.includes(l))];
    const set = (locales: string[]) => {
        const next = withLocales(value, locales);
        setMoved(next.moved);
        onChange(next.value);
    };
    const toggle = (l: string, on: boolean) => {
        // An eleventh tick says why it did not take, rather than staying empty without a word.
        if (on && value.locales.length >= MAX_LOCALES) return setError(TOO_MANY);
        // "fr" when "FR" was added by hand: the server takes each language once, whatever its case.
        if (on && value.locales.some((x) => x.toLowerCase() === l.toLowerCase())) return setError("That language is already chosen.");
        setError("");
        set(on ? [...value.locales, l] : value.locales.filter((x) => x !== l));
    };
    function add() {
        const tag = extra.trim();
        if (!isTag(tag)) return setError("Write a language as a tag such as en, de-DE or pt-BR.");
        if (value.locales.some((l) => l.toLowerCase() === tag.toLowerCase())) return setError("That language is already chosen.");
        if (value.locales.length >= MAX_LOCALES) return setError(TOO_MANY);
        setError("");
        setExtra("");
        set([...value.locales, tag]);
    }
    const problem = localizationProblem(value);
    return (
        <div className="stack" data-testid="locale-picker">
            <fieldset className="stack-sm" style={{ border: 0, margin: 0, padding: 0 }}>
                <legend className="t-card" style={{ marginBottom: 8 }}>
                    Languages <span className="t-meta">({value.locales.length} chosen)</span>
                </legend>
                <p className="hint" style={{ margin: 0 }}>
                    Choose at least two. Each page is opened once in each language and compared with the source language.
                </p>
                {shown.map((l) => (
                    <label key={l} className="check">
                        <input type="checkbox" checked={value.locales.includes(l)} onChange={(e) => toggle(l, e.target.checked)} />
                        <span>
                            <span className="title">{nameOf(l)}</span>
                            <span className="hint">{l}</span>
                        </span>
                    </label>
                ))}
                <div className="field">
                    <label htmlFor="l10n-extra">Another language</label>
                    <div className="row" style={{ gap: 8 }}>
                        <input
                            id="l10n-extra"
                            className="input"
                            style={{ maxWidth: 200 }}
                            value={extra}
                            maxLength={35}
                            placeholder="For example sv-FI"
                            onChange={(e) => setExtra(e.target.value)}
                            onKeyDown={(e) => {
                                if (e.key === "Enter") {
                                    e.preventDefault();
                                    add();
                                }
                            }}
                        />
                        <Button type="button" onClick={add}>
                            Add
                        </Button>
                    </div>
                    {error && (
                        <p className="hint" role="alert" style={{ margin: 0 }}>
                            {error}
                        </p>
                    )}
                </div>
            </fieldset>
            <div className="field">
                <label htmlFor="l10n-baseline" className="t-card">
                    Source language
                </label>
                <select id="l10n-baseline" className="input" style={{ maxWidth: 280 }} value={value.baselineLocale} onChange={(e) => (setMoved(null), onChange({ ...value, baselineLocale: e.target.value }))}>
                    {value.locales.map((l) => (
                        <option key={l} value={l}>
                            {nameOf(l)} ({l})
                        </option>
                    ))}
                </select>
                <p className="hint">The other languages are compared with this one.</p>
                {/* Always there, so a screen reader hears the line when it appears. */}
                <div role="status" data-testid="source-moved">
                    {moved && <p className="hint">{moved}</p>}
                </div>
            </div>
            <fieldset className="stack-sm" style={{ border: 0, margin: 0, padding: 0 }}>
                <legend className="t-card" style={{ marginBottom: 8 }}>
                    How the site picks its language
                </legend>
                {(Object.keys(STRATEGY) as Array<LocalizationSettings["localeStrategy"]>).map((k) => (
                    <label key={k} className="check">
                        <input type="radio" name="l10n-strategy" checked={value.localeStrategy === k} onChange={() => onChange({ ...value, localeStrategy: k })} />
                        <span>
                            <span className="title">{STRATEGY[k].label}</span>
                            <span className="hint">{STRATEGY[k].hint}</span>
                        </span>
                    </label>
                ))}
            </fieldset>
            {problem && (
                <Callout tone="warning">
                    <span data-testid="locale-problem">{problem}</span>
                </Callout>
            )}
        </div>
    );
}

export const view: AgentView = { Outcome, Run, Setup };
