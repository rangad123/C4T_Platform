import { Bug, PencilLine, Upload, type LucideIcon } from "lucide-react";
import { BUG_SOURCES, OPTION_WORDS, SOURCE_WORDS, TRIAGE_OPTIONS, type BugSource, type TriageSettings } from "./types";
import "./triage.css";

const SOURCE_ICON: Record<BugSource, LucideIcon> = { import: Upload, manual: PencilLine };

/** The problem with a setup, or null: at least one bug data source is needed. */
export const setupProblem = (s: TriageSettings): string | null => (s.sources.length ? null : "Choose at least one bug data source.");

/** Bug data sources and the nine triage options: on Create a project and in a triage project's Settings. */
export function TriageSetupPanel({ value, onChange, disabled, head = true }: { value: TriageSettings; onChange: (v: TriageSettings) => void; disabled?: boolean; /** The "Bug Triage setup" strip (Create a project only). */ head?: boolean }) {
    const toggleSource = (s: BugSource, on: boolean) => onChange({ ...value, sources: BUG_SOURCES.filter((x) => (x === s ? on : value.sources.includes(x))) });
    return (
        <section className="tri-setup stack" data-testid="triage-setup">
            {head && (
                <div className="tri-setup-head">
                    <span className="tri-setup-icon">
                        <Bug size={20} aria-hidden />
                    </span>
                    <div>
                        <h2 className="t-card">Bug Triage setup</h2>
                        <p className="t-meta">Configure how you want to bring in bug data and run the triage process.</p>
                    </div>
                </div>
            )}
            <fieldset className="choice-group stack-sm">
                <legend className="t-card">Bug data source</legend>
                <p className="t-meta">Choose one or more ways to bring in your bug data.</p>
                <div className="tri-source-grid">
                    {BUG_SOURCES.map((s) => {
                        const Icon = SOURCE_ICON[s];
                        return (
                            <label key={s} className="check tri-choice">
                                <input type="checkbox" checked={value.sources.includes(s)} disabled={disabled} onChange={(e) => toggleSource(s, e.target.checked)} />
                                <Icon size={18} aria-hidden className="tri-choice-icon" />
                                <span className="choice-text">
                                    <span className="title">{SOURCE_WORDS[s].title}</span>
                                    <span className="t-meta">{SOURCE_WORDS[s].hint}</span>
                                </span>
                            </label>
                        );
                    })}
                </div>
                {!value.sources.length && <p className="t-meta tri-problem">{setupProblem(value)}</p>}
            </fieldset>
            <fieldset className="choice-group stack-sm">
                <legend className="t-card">Triage options</legend>
                <p className="t-meta">Select the AI triage operations to apply for this project. An option switched off is skipped by the AI and hidden on each bug.</p>
                <div className="tri-option-grid">
                    {TRIAGE_OPTIONS.map((o) => (
                        <label key={o} className="check tri-option">
                            <input type="checkbox" checked={value.options[o]} disabled={disabled} onChange={(e) => onChange({ ...value, options: { ...value.options, [o]: e.target.checked } })} />
                            <span className="title">{OPTION_WORDS[o]}</span>
                        </label>
                    ))}
                </div>
            </fieldset>
        </section>
    );
}
