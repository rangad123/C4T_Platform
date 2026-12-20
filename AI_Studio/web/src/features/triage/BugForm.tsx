import { Bug, Save } from "lucide-react";
import { useState } from "react";
import { ApiError } from "../../api";
import { Modal } from "../../components/Modal";
import { Button, Callout } from "../../components/ui";
import { triageApi } from "./api";
import { CATEGORIES, CATEGORY_WORDS, PRIORITIES, SEVERITIES, SEVERITY_WORDS, type BugDetail, type BugInput } from "./types";

const TEXT_FIELDS = [
    ["description", "Description", 4],
    ["steps", "Steps to reproduce", 4],
    ["expected", "Expected result", 2],
    ["actual", "Actual result", 2],
] as const;
const LINE_FIELDS = [
    ["environment", "Environment"],
    ["area", "Area or module"],
    ["reporter", "Reported by"],
] as const;
const PICKED = new Set(["severity", "priority", "category"]);
type Draft = Record<Exclude<keyof BugInput, "severity" | "priority" | "category">, string> & { severity: string; priority: string; category: string };

/** Add a bug by hand (no `bug`; severity, priority and category set here win over the AI), or change one's words (`bug`). */
export function BugForm({ projectId, bug, onClose, onSaved }: { projectId: string; bug?: BugDetail; onClose: () => void; onSaved: (saved: BugDetail) => void }) {
    const [d, setD] = useState<Draft>({
        title: bug?.title ?? "",
        description: bug?.description ?? "",
        steps: bug?.steps ?? "",
        expected: bug?.expected ?? "",
        actual: bug?.actual ?? "",
        environment: bug?.environment ?? "",
        area: bug?.area ?? "",
        reporter: bug?.reporter ?? "",
        severity: bug?.severity ?? "",
        priority: bug?.priority ?? "",
        category: bug?.category ?? "",
    });
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const set = (k: keyof Draft, v: string) => setD({ ...d, [k]: v });

    const save = async () => {
        if (!d.title.trim()) return setError("Give the bug a title.");
        setBusy(true);
        setError(null);
        // Empty optional fields are left out of a new bug; an edit sends every text field (a cleared one is cleared) and no
        // severity, priority or category: on a bug those are decisions, made on its page.
        const entries = Object.entries(d).map(([k, v]) => [k, v.trim()] as const);
        const body = Object.fromEntries(bug ? entries.filter(([k]) => !PICKED.has(k)) : entries.filter(([, v]) => v)) as unknown as BugInput;
        try {
            onSaved(bug ? await triageApi.editBug(projectId, bug.id, body) : await triageApi.addBug(projectId, body));
        } catch (e) {
            setError(e instanceof ApiError ? e.message : "The bug was not saved. Try again.");
            setBusy(false);
        }
    };

    const select = (k: "severity" | "priority" | "category", label: string, values: readonly string[], word: (v: string) => string) => (
        <div className="field">
            <label htmlFor={`bug-${k}`}>{label} (optional)</label>
            <select id={`bug-${k}`} className="input" value={d[k]} onChange={(e) => set(k, e.target.value)}>
                <option value="">Let the AI suggest</option>
                {values.map((v) => (
                    <option key={v} value={v}>
                        {word(v)}
                    </option>
                ))}
            </select>
        </div>
    );

    return (
        <Modal
            title={bug ? `Edit ${bug.ref}` : "Add a bug"}
            titleId="bug-form-title"
            icon={Bug}
            wide
            onClose={onClose}
            testId="bug-form"
            askBeforeDiscard
            onSubmit={(e) => {
                e.preventDefault();
                void save();
            }}
            foot={
                <>
                    <Button type="button" variant="ghost" onClick={onClose}>
                        Cancel
                    </Button>
                    <Button type="submit" variant="primary" icon={Save} loading={busy}>
                        {bug ? "Save changes" : "Add bug"}
                    </Button>
                </>
            }
        >
            <div className="stack">
                <div className="field">
                    <label htmlFor="bug-title">Title</label>
                    <input id="bug-title" className="input" required maxLength={300} value={d.title} onChange={(e) => set("title", e.target.value)} data-autofocus />
                </div>
                {TEXT_FIELDS.map(([k, label, rows]) => (
                    <div className="field" key={k}>
                        <label htmlFor={`bug-${k}`}>{label}</label>
                        <textarea id={`bug-${k}`} className="input" rows={rows} value={d[k]} onChange={(e) => set(k, e.target.value)} />
                    </div>
                ))}
                <div className="tri-form-grid">
                    {LINE_FIELDS.map(([k, label]) => (
                        <div className="field" key={k}>
                            <label htmlFor={`bug-${k}`}>{label}</label>
                            <input id={`bug-${k}`} className="input" value={d[k]} onChange={(e) => set(k, e.target.value)} />
                        </div>
                    ))}
                </div>
                {!bug && (
                <div className="tri-form-grid">
                    {select("severity", "Severity", SEVERITIES, (v) => SEVERITY_WORDS[v as keyof typeof SEVERITY_WORDS])}
                    {select("priority", "Priority", PRIORITIES, (v) => v)}
                    {select("category", "Category", CATEGORIES, (v) => CATEGORY_WORDS[v as keyof typeof CATEGORY_WORDS])}
                </div>
                )}
                {error && <Callout tone="danger">{error}</Callout>}
            </div>
        </Modal>
    );
}
