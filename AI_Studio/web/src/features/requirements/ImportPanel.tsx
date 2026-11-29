import { useAiBlock } from "../aiconfig/aiconfig";
import { AiModelNote } from "../../components/AiModelNote";
import { useState } from "react";
import { Sparkles, X } from "lucide-react";
import { api } from "../../api";
import { Badge, Button, Callout, FilePicker } from "../../components/ui";
import { plural, toBase64 } from "../../lib/format";
import { useConfig } from "../../lib/hooks";
import { useHere } from "../auth/project-access";
import { IMPORT_ACCEPT, IMPORT_MAX_BYTES, PRIORITY_WORDS, type ImportCandidate, type ImportPreview } from "./requirements";
import { describeApiError } from "../../lib/labels";


/**
 * Import requirements from pasted text or a document (.txt, .md, .docx, .pdf). The platform reads them first and shows what it
 * found; nothing is saved until the person chooses which to keep. Reading uses rules, no AI. With a usable AI key, the person
 * may ask the AI to split and tidy them instead.
 */
export function ImportPanel({ projectId, onCancel, onImported }: { projectId: string; onCancel: () => void; onImported: (summary: string) => void | Promise<void> }) {
    const config = useConfig();
    const can = useHere(projectId).may;
    const noAi = useAiBlock();
    const aiReady = !noAi;
    const [mode, setMode] = useState<"paste" | "file">("paste");
    const [text, setText] = useState("");
    const [file, setFile] = useState<File | null>(null);
    const [preview, setPreview] = useState<ImportPreview | null>(null);
    const [picked, setPicked] = useState<Set<string>>(new Set());
    const [busy, setBusy] = useState<"read" | "ai" | "save" | null>(null);
    const [error, setError] = useState("");

    const ready = mode === "paste" ? text.trim().length > 0 : file !== null;

    async function read(ai: boolean) {
        setError("");
        if (mode === "file" && file!.size > IMPORT_MAX_BYTES) return setError(`“${file!.name}” is ${(file!.size / 1024 / 1024).toFixed(1)} MB; a requirements document can be at most 5 MB. Upload only the relevant sections, or paste the text.`);
        setBusy(ai ? "ai" : "read");
        try {
            const body = mode === "paste" ? { text } : { file: { filename: file!.name, contentBase64: await toBase64(file!) } };
            const r = await api<ImportPreview>(`/projects/${projectId}/requirements/import/${ai ? "refine" : "preview"}`, { method: "POST", body });
            setPreview(r);
            setPicked(new Set(r.candidates.flatMap((c, i) => (c.exists ? [] : [String(i)]))));
        } catch (e) {
            setError(describeApiError(e));
        } finally {
            setBusy(null);
        }
    }

    async function save() {
        if (!preview) return;
        setError("");
        setBusy("save");
        try {
            // A requirement the document did not number is sent without a reference: the platform numbers the chosen ones REQ-n in order.
            const requirements = preview.candidates
                .filter((_, i) => picked.has(String(i)))
                .map((c) => ({ ...(c.numbered ? {} : { ref: c.ref }), title: c.title, description: c.description, acceptanceCriteria: c.acceptanceCriteria, ...(c.priority ? { priority: c.priority } : {}) }));
            const r = await api<{ created: number; duplicates: string[] }>(`/projects/${projectId}/requirements/import`, { method: "POST", body: { requirements, source: preview.usedAi ? "ai" : "imported" } });
            await onImported(`Imported ${plural(r.created, "requirement")}.${r.duplicates.length ? ` ${plural(r.duplicates.length, "reference")} already existed and ${r.duplicates.length === 1 ? "was" : "were"} left out: ${r.duplicates.slice(0, 5).join(", ")}${r.duplicates.length > 5 ? "…" : ""}.` : ""}`);
        } catch (e) {
            setError(`Nothing was imported. ${describeApiError(e)}`);
            setBusy(null);
        }
    }

    const toggle = (key: string, on: boolean) => setPicked((s) => {
        const n = new Set(s);
        if (on) n.add(key);
        else n.delete(key);
        return n;
    });

    // The references the chosen ones get: the document's own, and REQ-n in order for the others (no gaps for the ones left out).
    const refs = new Map<number, string>();
    if (preview) {
        const free = preview.candidates.filter((c) => c.numbered).map((c) => c.ref);
        let k = 0;
        preview.candidates.forEach((c, i) => {
            if (!c.numbered) refs.set(i, c.ref);
            else if (picked.has(String(i))) refs.set(i, free[k++]!);
        });
    }

    return (
        <section className="card card-pad stack-sm" aria-label="Import requirements">
            <div className="row">
                <h2 className="t-section">Import requirements</h2>
                <span className="spacer" />
                <Button type="button" size="sm" variant="ghost" icon={X} onClick={onCancel} aria-label="Close the import">
                    Close
                </Button>
            </div>
            {!preview ? (
                <>
                    <p className="t-secondary">Paste a requirements document or choose its file. You see what was found before anything is saved. Requirement ids in the document (REQ-1, FR-2.3) become the references; the others are numbered REQ-1, REQ-2 and on, like requirements added by hand. Acceptance criteria stay with their requirement.</p>
                    <div className="chips" role="group" aria-label="Where the requirements come from">
                        <button type="button" className="chip" aria-pressed={mode === "paste"} onClick={() => setMode("paste")}>
                            Paste text
                        </button>
                        <button type="button" className="chip" aria-pressed={mode === "file"} onClick={() => setMode("file")}>
                            Choose a file
                        </button>
                    </div>
                    {mode === "paste" ? (
                        <div className="field">
                            <label htmlFor="req-import-text">Requirements text</label>
                            <textarea id="req-import-text" className="input mono" rows={10} value={text} onChange={(e) => setText(e.target.value)} placeholder={"REQ-1: A shopper can pay by card.\nREQ-2: The basket keeps its items after signing in."} />
                        </div>
                    ) : (
                        <div className="field">
                            <label htmlFor="req-import-file">Document (.txt, .md, .docx or .pdf, up to 5 MB)</label>
                            <FilePicker id="req-import-file" accept={IMPORT_ACCEPT} file={file} onChange={setFile} />
                        </div>
                    )}
                    {error && <Callout tone="danger">{error}</Callout>}
                    <div className="row" style={{ flexWrap: "wrap" }}>
                        <Button variant="primary" disabled={!ready || busy !== null} loading={busy === "read"} onClick={() => void read(false)}>
                            Read requirements
                        </Button>
                        {aiReady && can("ai_studio.tests.generate") && (
                            <Button icon={Sparkles} disabled={!ready || busy !== null} loading={busy === "ai"} onClick={() => void read(true)} tip="The AI splits the requirements into single, testable ones and tidies their wording. It uses AI tokens.">
                                Read with AI
                            </Button>
                        )}
                        <Button onClick={onCancel}>Cancel</Button>
                    </div>
                    {noAi && config && <p className="hint">Reading with AI needs your AI key: {noAi} Reading without AI finds requirements by their ids, lists and “must” sentences.</p>}
                </>
            ) : (
                <>
                    {preview.note && <Callout tone="warning">{preview.note}</Callout>}
                    <AiModelNote note={preview.aiNote} />
                    <p className="t-secondary" data-testid="import-preview-summary">
                        Found {plural(preview.total, "requirement")}
                        {preview.usedAi ? " with the AI" : ""}.{preview.existing > 0 && ` ${plural(preview.existing, "reference")} already ${preview.existing === 1 ? "exists" : "exist"} in this project and ${preview.existing === 1 ? "is" : "are"} left out.`}
                        {preview.total > preview.candidates.length && ` Only the first ${preview.candidates.length} are shown.`} Choose the ones to keep.
                    </p>
                    {preview.candidates.length === 0 ? (
                        <Callout tone="warning">No requirements were found. A requirements document lists them as numbered or bulleted items, with ids like REQ-1, or as sentences with “must” or “shall”.</Callout>
                    ) : (
                        <>
                            <div className="row">
                                <Button size="sm" variant="ghost" onClick={() => setPicked(new Set(preview.candidates.flatMap((c, i) => (c.exists ? [] : [String(i)]))))}>
                                    Choose all
                                </Button>
                                <Button size="sm" variant="ghost" onClick={() => setPicked(new Set())}>
                                    Choose none
                                </Button>
                            </div>
                            <fieldset className="req-preview">
                                <legend className="sr-only">Requirements found</legend>
                                {preview.candidates.map((c, i) => (
                                    <FoundRequirement key={i} c={c} ref_={refs.get(i) ?? null} checked={picked.has(String(i))} onChange={(on) => toggle(String(i), on)} />
                                ))}
                            </fieldset>
                        </>
                    )}
                    {error && <Callout tone="danger">{error}</Callout>}
                    <div className="row" style={{ flexWrap: "wrap" }}>
                        <Button variant="primary" disabled={picked.size === 0} loading={busy === "save"} onClick={() => void save()}>
                            Save {plural(picked.size, "requirement")}
                        </Button>
                        <Button onClick={() => setPreview(null)} disabled={busy !== null}>
                            Back
                        </Button>
                    </div>
                </>
            )}
        </section>
    );
}

/** One requirement found in the document: its reference, title, description and acceptance criteria, as they will be saved. */
function FoundRequirement({ c, ref_, checked, onChange }: { c: ImportCandidate; ref_: string | null; checked: boolean; onChange: (on: boolean) => void }) {
    const criteria = c.acceptanceCriteria.split("\n").map((l) => l.trim()).filter(Boolean);
    return (
        <div className="req-found" data-testid="import-candidate">
            <label className="check">
                <input type="checkbox" disabled={c.exists} checked={checked} onChange={(e) => onChange(e.target.checked)} />
                <span>
                    <span className="title">
                        {ref_ && <span className="req-ref mono">{ref_}</span>} {c.title}
                    </span>
                    <span className="hint">
                        {c.section ? `Under “${c.section}”` : "No heading"}
                        {c.priority && ` · ${PRIORITY_WORDS[c.priority]} priority`}
                        {c.exists && (
                            <>
                                {" "}
                                <Badge tone="neutral">Already here</Badge>
                            </>
                        )}
                    </span>
                </span>
            </label>
            {(c.description || criteria.length > 0) && (
                <div className="req-found-body">
                    {c.description && <p className="req-text t-secondary">{c.description}</p>}
                    {criteria.length > 0 && (
                        <>
                            <p className="t-meta">Acceptance criteria</p>
                            <ul className="bullets" aria-label={`Acceptance criteria of ${c.title}`}>
                                {criteria.map((l, k) => (
                                    <li key={k}>{l}</li>
                                ))}
                            </ul>
                        </>
                    )}
                </div>
            )}
        </div>
    );
}
