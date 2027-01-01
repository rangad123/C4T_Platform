import { Save } from "lucide-react";
import { useEffect, useState } from "react";
import { ApiError, api, type ProjectDetail } from "../../api";
import { Button, Callout, ErrorState, Skeleton } from "../../components/ui";
import { friendlyError } from "../../lib/labels";
import { announceProjectChanged, useFetch } from "../../lib/hooks";
import { AzureDevOpsPanel } from "./AzureDevOpsPanel";
import { TriageSetupPanel, setupProblem } from "./TriageSetupPanel";
import { DEFAULT_TRIAGE_SETTINGS, type TriageSettings as Settings } from "./types";

/** A Bug Triage project's bug data sources and triage options, in its Settings. */
export function TriageSettings({ id }: { id: string }) {
    const project = useFetch<ProjectDetail>(`/projects/${id}`);
    const p = project.data;
    const saved = p?.triageSettings ?? DEFAULT_TRIAGE_SETTINGS;
    const [value, setValue] = useState<Settings>(saved);
    const [busy, setBusy] = useState(false);
    const [note, setNote] = useState<{ tone: "success" | "danger"; text: string } | null>(null);
    // The form follows the saved settings, not each new read of the project (the same rule as Settings, General).
    const stored = JSON.stringify(saved);
    useEffect(() => setValue(saved), [stored]); // eslint-disable-line react-hooks/exhaustive-deps
    if (!p) return project.error ? <ErrorState error={friendlyError(project.error.message)} onRetry={project.reload} /> : <Skeleton h={220} />;
    const canEdit = (!p.access || p.access.permissions.includes("ai_studio.project.settings")) && !p.archived_at;
    // The connection holds a PAT, another system's credential: connecting, setting up and removing it need ai_keys.manage.
    const canConnect = (!p.access || p.access.permissions.includes("ai_studio.ai_keys.manage")) && !p.archived_at;
    const canTriage = (!p.access || p.access.permissions.includes("ai_studio.tests.generate")) && !p.archived_at;
    const changed = JSON.stringify(value) !== stored;

    const save = async () => {
        const problem = setupProblem(value);
        if (problem) return setNote({ tone: "danger", text: problem });
        setBusy(true);
        setNote(null);
        try {
            await api(`/projects/${id}`, { method: "PATCH", body: { triageSettings: value } });
            await project.reload();
            announceProjectChanged(id);
            setNote({ tone: "success", text: "Saved." });
        } catch (e) {
            setNote({ tone: "danger", text: e instanceof ApiError ? e.message : "The change was not saved. Try again." });
        } finally {
            setBusy(false);
        }
    };

    return (
        <section className="card card-pad stack" aria-labelledby="triage-settings-title" data-testid="triage-settings">
            <h2 className="t-section" id="triage-settings-title">
                Bug Triage
            </h2>
            {/* Held while a save is out: its answer resets the form to what was sent, so a change made meanwhile would be lost unsaved. */}
            <TriageSetupPanel value={value} onChange={setValue} disabled={!canEdit || busy} head={false} />
            {note && <Callout tone={note.tone}>{note.text}</Callout>}
            {canEdit ? (
                <div>
                    <Button variant="primary" icon={Save} loading={busy} disabled={busy || !changed} onClick={() => void save()}>
                        Save changes
                    </Button>
                </div>
            ) : (
                <p className="t-meta">Changing these needs “Change project settings”. Ask your Crowd4Test administrator.</p>
            )}
            <AzureDevOpsPanel id={id} canEdit={canConnect} canTriage={canTriage} />
        </section>
    );
}
