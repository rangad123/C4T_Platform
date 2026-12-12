import { Upload } from "lucide-react";
import { useRef, useState } from "react";
import { ApiError } from "../../api";
import { Modal } from "../../components/Modal";
import { Button, Callout, FilePicker } from "../../components/ui";
import { plural, toBase64 } from "../../lib/format";
import { triageApi } from "./api";
import { IMPORT_FIELDS, type ImportField, type ImportPreview, type ImportResult } from "./types";

const FIELD_WORDS: Record<ImportField, string> = {
    externalRef: "Your bug ID",
    title: "Title",
    description: "Description",
    steps: "Steps to reproduce",
    expected: "Expected result",
    actual: "Actual result",
    environment: "Environment",
    area: "Area or module",
    reporter: "Reported by",
    severity: "Severity",
    priority: "Priority",
    category: "Category",
};
const message = (e: unknown, fallback: string) => (e instanceof ApiError ? e.message : fallback);

/** Import bugs from a CSV or XLSX file: pick it, check which of its columns fill which field, then import. */
export function ImportModal({ projectId, onClose, onImported }: { projectId: string; onClose: () => void; onImported: () => void }) {
    const [file, setFile] = useState<File | null>(null);
    const [content, setContent] = useState("");
    const [preview, setPreview] = useState<ImportPreview | null>(null);
    const [mapping, setMapping] = useState<Record<ImportField, number | null> | null>(null);
    const [result, setResult] = useState<ImportResult | null>(null);
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<string | null>(null);

    const latest = useRef<File | null>(null);

    const pick = async (f: File | null) => {
        latest.current = f;
        setFile(f);
        setPreview(null);
        setMapping(null);
        setResult(null);
        setError(null);
        // A removed file's late answer is dropped below, so its "Reading the file…" ends here.
        if (!f) return setBusy(false);
        setBusy(true);
        try {
            const b64 = await toBase64(f);
            const p = await triageApi.importPreview(projectId, f.name, b64);
            // A file picked while this one was still being read wins; this late answer is dropped.
            if (latest.current !== f) return;
            setContent(b64);
            setPreview(p);
            setMapping(p.mapping);
        } catch (e) {
            if (latest.current === f) setError(message(e, "The file could not be read. Try again."));
        } finally {
            if (latest.current === f) setBusy(false);
        }
    };

    const doImport = async () => {
        if (!file || !mapping) return;
        if (mapping.title === null) return setError("Choose the column that holds each bug’s title.");
        setBusy(true);
        setError(null);
        try {
            setResult(await triageApi.importBugs(projectId, file.name, content, mapping));
            onImported();
        } catch (e) {
            setError(message(e, "The bugs were not imported. Try again."));
        } finally {
            setBusy(false);
        }
    };

    // The sample was read with the suggested columns, so it shows those fields.
    const shown = preview ? IMPORT_FIELDS.filter((f) => preview.mapping[f] !== null) : [];
    return (
        <Modal
            title="Import bugs"
            titleId="import-bugs-title"
            icon={Upload}
            wide
            onClose={onClose}
            testId="import-bugs"
            foot={
                result ? (
                    <Button variant="primary" onClick={onClose}>
                        Done
                    </Button>
                ) : (
                    <>
                        <Button variant="ghost" onClick={onClose}>
                            Cancel
                        </Button>
                        <Button variant="primary" icon={Upload} loading={busy && !!preview} disabled={!preview || busy} onClick={() => void doImport()}>
                            Import
                        </Button>
                    </>
                )
            }
        >
            <div className="stack">
                <p className="t-meta">A CSV or Excel (.xlsx) file with one bug per row and a header row. A bug already imported (same bug ID) is updated; a row without a bug ID that matches a bug here word for word is skipped.</p>
                <FilePicker id="import-bugs-file" accept=".csv,.xlsx,.xls" file={file} onChange={(f) => void pick(f)} />
                {busy && !preview && <p className="t-meta">Reading the file…</p>}
                {preview && mapping && !result && (
                    <>
                        <p className="t-meta">{plural(preview.total, "bug")} found. Check which column fills each field; only Title is needed.</p>
                        <div className="tri-scroll">
                            <table className="tri-table" data-testid="import-mapping">
                                <thead>
                                    <tr>
                                        <th scope="col">Field</th>
                                        <th scope="col">Column in your file</th>
                                    </tr>
                                </thead>
                                <tbody>
                                    {IMPORT_FIELDS.map((f) => (
                                        <tr key={f}>
                                            <th scope="row">
                                                <label htmlFor={`map-${f}`}>
                                                    {FIELD_WORDS[f]}
                                                    {f === "title" ? " (needed)" : ""}
                                                </label>
                                            </th>
                                            <td>
                                                <select id={`map-${f}`} className="input" value={mapping[f] ?? ""} onChange={(e) => setMapping({ ...mapping, [f]: e.target.value === "" ? null : Number(e.target.value) })}>
                                                    <option value="">Not imported</option>
                                                    {preview.headers.map((h, i) => (
                                                        <option key={i} value={i}>
                                                            {h || `Column ${i + 1}`}
                                                        </option>
                                                    ))}
                                                </select>
                                            </td>
                                        </tr>
                                    ))}
                                </tbody>
                            </table>
                        </div>
                        {preview.sample.length > 0 && shown.length > 0 && (
                            <div className="tri-scroll">
                                <table className="tri-table" data-testid="import-sample">
                                    <caption className="t-meta">The first {plural(preview.sample.length, "row")}, with the suggested columns</caption>
                                    <thead>
                                        <tr>
                                            {shown.map((f) => (
                                                <th key={f} scope="col">
                                                    {FIELD_WORDS[f]}
                                                </th>
                                            ))}
                                        </tr>
                                    </thead>
                                    <tbody>
                                        {preview.sample.map((row, i) => (
                                            <tr key={i}>
                                                {shown.map((f) => (
                                                    <td key={f} className="truncate">
                                                        {row[f]}
                                                    </td>
                                                ))}
                                            </tr>
                                        ))}
                                    </tbody>
                                </table>
                            </div>
                        )}
                        {preview.problems.length > 0 && (
                            <Callout tone="warning" title="Some rows need a look">
                                <ul>
                                    {preview.problems.map((p) => (
                                        <li key={p}>{p}</li>
                                    ))}
                                </ul>
                            </Callout>
                        )}
                    </>
                )}
                {result && (
                    <Callout tone="success" title="Import finished">
                        <span data-testid="import-result">
                            {result.added} added, {result.updated} updated, {result.skipped} skipped.
                        </span>
                        {result.problems.length > 0 && (
                            <ul>
                                {result.problems.map((p) => (
                                    <li key={p}>{p}</li>
                                ))}
                            </ul>
                        )}
                    </Callout>
                )}
                {error && <Callout tone="danger">{error}</Callout>}
            </div>
        </Modal>
    );
}
