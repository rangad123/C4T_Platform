import { ArrowLeft, ChevronRight, Languages, Sparkles } from "lucide-react";
import { useState } from "react";
import { artifactUrl, type Job } from "../../../api";
import { BadgeKey } from "../../../components/Tooltip";
import { Badge, Button, Callout, Disclosure, EmptyState, ErrorState, ListSkeleton } from "../../../components/ui";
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
    /** What it means to a reader of the page, when the title does not say it all. */
    what: string | null;
    /** What to do about it: the check's own advice. */
    fix: string | null;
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
    /** A reader most likely sees nothing wrong today: a few pixels over, or only with longer text. */
    quiet: boolean;
    /** The texts that do not fit, once per text and language. */
    examples: Array<{ text: string; locale: string; page: string | null; element: string | null }>;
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
    "to-review": { label: "To review", tone: "warning", help: "The checks found something on this page in this language: it is listed above." },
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

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
/** Pictures and texts shown when a problem opens; the rest are under its technical details, up to EXAMPLES_SHOWN texts. */
const SHOTS_SHOWN = 2;
const TEXTS_SHOWN = 6;
const EXAMPLES_SHOWN = 50;

/** One problem: closed, what it is and where; open, what it means, what to do and a picture; under that, what an engineer needs to find it. */
function FindingItem({ f }: { f: Finding }) {
    const alt = `${f.where.length > 1 ? "One of its pages" : (f.page ?? "The page")} in ${f.locale}`;
    const shots = (ids: string[]) => (
        <div className="row" style={{ flexWrap: "wrap", gap: 8 }}>
            {ids.map((s) => (
                <Shot key={s} id={s} alt={alt} />
            ))}
        </div>
    );
    return (
        <li style={{ borderTop: "1px solid var(--border-subtle)" }} data-testid="l10n-finding">
            <details className="disclosure">
                <summary>
                    <ChevronRight size={16} className="chev" aria-hidden style={{ flexShrink: 0 }} />
                    <span style={{ flex: 1, minWidth: 0 }}>
                        <span style={{ display: "block", color: "var(--text-primary)", overflowWrap: "anywhere" }}>{f.title}</span>
                        <span className="t-meta">
                            {f.locales.join(", ")} · {plural(f.where.length, "page")}
                            {f.confidenceLabel === "low" && " · Low confidence"}
                        </span>
                    </span>
                    {!f.quiet && <Badge tone={SEV[f.severity].tone}>{SEV[f.severity].label}</Badge>}
                </summary>
                <div className="inner stack-sm">
                    <p style={{ margin: 0, overflowWrap: "anywhere" }}>{f.what ?? `Expected: ${f.expected}. Found: ${f.actual}.`}</p>
                    {f.examples.length > 1 && (
                        <ul style={{ margin: 0, paddingLeft: 20 }} aria-label="The texts">
                            {f.examples.slice(0, TEXTS_SHOWN).map((e) => (
                                <li key={`${e.locale}-${e.text}`} style={{ overflowWrap: "anywhere" }}>
                                    “{e.text}” <span className="t-meta">{e.locale}</span>
                                </li>
                            ))}
                            {f.examples.length > TEXTS_SHOWN && <li className="t-meta">and {f.examples.length - TEXTS_SHOWN} more</li>}
                        </ul>
                    )}
                    {f.fix && (
                        <p style={{ margin: 0 }}>
                            <strong>What to do:</strong> {f.fix}
                        </p>
                    )}
                    {f.shots.length > 0 && shots(f.shots.slice(0, SHOTS_SHOWN))}
                    <Disclosure label="Technical details">
                        <div className="stack-sm">
                            <dl className="ws-inputs">
                                <dt>{f.where.length > 1 ? `Pages (${f.where.length})` : "Page"}</dt>
                                <dd className="mono" style={{ overflowWrap: "anywhere" }}>
                                    {f.where.length > 1 ? pagesLine(f) : (f.page ?? "No page named")}
                                </dd>
                                {f.element && (
                                    <>
                                        <dt>Element</dt>
                                        <dd className="mono" style={{ overflowWrap: "anywhere" }}>
                                            {f.element}
                                        </dd>
                                    </>
                                )}
                                <dt>Expected</dt>
                                <dd style={{ overflowWrap: "anywhere" }}>{f.expected}</dd>
                                <dt>Actual</dt>
                                <dd style={{ overflowWrap: "anywhere" }}>{f.actual}</dd>
                                <dt>Confidence</dt>
                                <dd>{cap(f.confidenceLabel)}</dd>
                            </dl>
                            {f.examples.length > 1 && (
                                <ul className="t-secondary" style={{ margin: 0, paddingLeft: 20 }} aria-label="Where each text is">
                                    {f.examples.slice(0, EXAMPLES_SHOWN).map((e) => (
                                        <li key={`${e.locale}-${e.text}`} style={{ overflowWrap: "anywhere" }}>
                                            “{e.text}” on {e.page ?? "no page named"}: <span className="mono">{e.element ?? "no element named"}</span>
                                        </li>
                                    ))}
                                    {f.examples.length > EXAMPLES_SHOWN && <li>and {f.examples.length - EXAMPLES_SHOWN} more</li>}
                                </ul>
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
                            {f.shots.length > SHOTS_SHOWN && shots(f.shots.slice(SHOTS_SHOWN))}
                            {f.missingShots > 0 && <span className="t-meta">{f.missingShots === 1 ? "1 picture was" : `${f.missingShots} pictures were`} not kept.</span>}
                        </div>
                    </Disclosure>
                </div>
            </details>
        </li>
    );
}

function FindingList({ findings }: { findings: Finding[] }) {
    return (
        <ul style={{ listStyle: "none", margin: 0, padding: 0 }}>
            {findings.map((f) => (
                <FindingItem key={f.id} f={f} />
            ))}
        </ul>
    );
}

/** What the last run could not check: how much, and what went wrong only when asked (the sentence is agent-outcomes/localization.ts scanNote). */
function Note({ text }: { text: string }) {
    const [said, why] = text.split(" What went wrong: ");
    return (
        <Callout tone="warning" title="Not everything was checked">
            <p style={{ margin: 0 }}>{said}</p>
            {why && (
                <Disclosure label="What went wrong">
                    <p style={{ margin: 0, overflowWrap: "anywhere" }}>{why}</p>
                </Disclosure>
            )}
        </Callout>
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
                <Note key={`${n.jobId}-${n.text}`} text={n.text} />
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
    const first = o.findings.filter((f) => !f.quiet && !f.sourceToo);
    const source = o.findings.filter((f) => !f.quiet && f.sourceToo);
    const quiet = o.findings.filter((f) => f.quiet);
    const now = first.length + source.length;
    return (
        <div className="stack" data-testid="l10n-outcome">
            {active && progress}
            {notes}
            <section className="card card-pad stack" aria-labelledby="l10n-findings" data-testid="l10n-findings">
                <div className="stack-sm">
                    <h3 className="t-section" id="l10n-findings" style={{ margin: 0 }}>
                        {now ? `${plural(now, "thing")} to look at` : "Nothing to look at"}
                    </h3>
                    <p className="t-secondary" style={{ margin: 0 }} data-testid="l10n-tested">
                        Checked: {plural(o.pages.length, "page")} in {plural(checkedIn.length, "language")} ({checkedIn.join(", ")}).
                        {now ? " Each one is for a person to judge; none of it is a failed test." : ""}
                    </p>
                </div>
                {first.length > 0 && (
                    <div className="stack-sm" data-testid="l10n-first">
                        <h4 className="t-card" style={{ margin: 0 }}>
                            Start here ({first.length})
                        </h4>
                        <p className="t-meta" style={{ margin: 0 }}>
                            Only in a translation{o.baselineLocale ? `: the source language (${o.baselineLocale}) does not show ${first.length === 1 ? "it" : "them"}` : ""}.
                        </p>
                        <FindingList findings={first} />
                    </div>
                )}
                {source.length > 0 && (
                    <div className="stack-sm" data-testid="l10n-source-too">
                        <h4 className="t-card" style={{ margin: 0 }}>
                            Also in the source language ({source.length})
                        </h4>
                        <p className="t-meta" style={{ margin: 0 }}>
                            The translation did not cause {source.length === 1 ? "this" : "these"}: look at the page’s own design.
                        </p>
                        <FindingList findings={source} />
                    </div>
                )}
                {quiet.length > 0 && (
                    <div data-testid="l10n-quiet">
                        <Disclosure label={`Probably fine today (${quiet.length})`}>
                            <p className="t-meta" style={{ margin: "0 0 12px" }}>
                                A reader most likely sees nothing wrong here: text a few pixels taller than its box, or a place with no room for the longer text a translation often needs.
                            </p>
                            <FindingList findings={quiet} />
                        </Disclosure>
                    </div>
                )}
            </section>
            <section className="card card-pad" data-testid="l10n-grid">
                <Disclosure label="Pages in each language">
                    <BadgeKey label="the grid’s words" entries={present.map((s) => ({ word: CELL[s].label, text: CELL[s].help }))} />
                    {/* Wider than a phone with several languages: focusable, so the keyboard can scroll it. */}
                    <div style={{ overflowX: "auto" }} role="region" aria-label="Pages in each language" tabIndex={0} data-testid="l10n-grid-scroll">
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
                </Disclosure>
            </section>
            {/* What a finished run did is of less interest than what it found. */}
            {!active && progress}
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

export const view: AgentView = { Outcome, Run, Setup, reportBelow: true };
