/** A runner's updates in Settings (docs/features/runners/runner-updates.md): its version, what it is doing about an update, and Update now. */
import { RefreshCw } from "lucide-react";
import { useState } from "react";
import { ApiError, api } from "../../api";
import { Button, Callout } from "../../components/ui";
import { describeApiError } from "../../lib/labels";
import { updateSentence, versionWords, type RunnerUpdateView } from "./runners";

/** The person's runner's updates in Settings: one sentence, and Update now while a newer version waits (POST /api/me/runner/update). */
export function RunnerUpdates({ name, update: u, version, online, onChanged }: { name: string; update: RunnerUpdateView; version: string | undefined; online: boolean; onChanged: () => Promise<void> | void }) {
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState("");
    const sentence = updateSentence(u, version, online);
    async function now() {
        setBusy(true);
        setError("");
        try {
            await api("/me/runner/update", { method: "POST" });
            await onChanged();
        } catch (e) {
            // A 409 (for example: this platform's runner download is not signed, so no update is offered) is the server's own sentence.
            setError(e instanceof ApiError && e.status === 409 ? e.message : describeApiError(e));
        } finally {
            setBusy(false);
        }
    }
    const working = u.state === "preparing" || u.state === "ready";
    return (
        <div className="ag-update stack-sm" data-testid="agent-update">
            {sentence && (
                <p className={`t-secondary ag-update-line is-${sentence.tone}`} data-testid="agent-update-status">
                    {sentence.text}
                </p>
            )}
            {u.published === false && u.unpublished && (
                <p className="t-secondary" data-testid="agent-update-unpublished">
                    This platform offers no automatic update: {u.unpublished}
                </p>
            )}
            {u.can && u.published !== false && u.outOfDate && !working && u.state !== "needs-manual" && (
                <div>
                    <Button size="sm" icon={RefreshCw} loading={busy} disabled={u.requested} onClick={() => void now()} tip="It downloads that version, checks it, and restarts between tests." aria-label={u.requested ? `Update asked for ${name}` : `Update ${name} to version ${versionWords(u.latest)}`}>
                        {u.requested ? "Update asked for" : "Update now"}
                    </Button>
                </div>
            )}
            {error && <Callout tone="danger">{error}</Callout>}
        </div>
    );
}
