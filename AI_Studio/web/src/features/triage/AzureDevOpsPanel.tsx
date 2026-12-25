import { Check, Copy, ExternalLink, RotateCcw, Trash2, Wrench } from "lucide-react";
import { useState, type FormEvent } from "react";
import { Badge, Button, Callout } from "../../components/ui";
import { useFetch } from "../../lib/hooks";
import { describeApiError, type Tone } from "../../lib/labels";
import { adoApi, adoPath, type AdoConnection, type AdoItem, type AdoItemStatus, type AdoSetupResult } from "./api";

/** The docs page for Azure DevOps admins: the Service Hook, the field and queries, and the manual steps. */
const DOCS_URL = "https://github.com/rangad123/C4T_Platform/blob/main/AI_Studio/docs/features/integrations/azure-devops-triage.md";
const STATUS_TONE: Record<AdoItemStatus, Tone> = { Pending: "neutral", Processing: "info", Triaged: "success", "Needs Information": "warning", Failed: "danger" };
const SECRET_STYLE = { overflowWrap: "anywhere", padding: "var(--space-2) var(--space-3)", border: "1px solid var(--border-default)", borderRadius: "var(--radius-sm)", background: "var(--code-bg)", color: "var(--code-text)" } as const;

/**
 * Azure DevOps in a Bug Triage project's Settings (docs/features/integrations/azure-devops-triage.md): connect an organisation and project, get the
 * Service Hook address and secret once, set up the AI Triage Status field and queries, and see the latest triaged work items.
 */
/** `canEdit`: manage keys and connections (connect, set up, remove). `canTriage`: start AI triage, which Retry and Re-triage do with the connection owner's AI key. */
export function AzureDevOpsPanel({ id, canEdit, canTriage }: { id: string; canEdit: boolean; canTriage: boolean }) {
    const list = useFetch<{ connections: AdoConnection[] }>(adoPath(id));
    const [orgUrl, setOrgUrl] = useState("");
    const [adoProject, setAdoProject] = useState("");
    const [pat, setPat] = useState("");
    const [adding, setAdding] = useState(false);
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState("");
    const [hook, setHook] = useState<{ url: string; secret: string } | null>(null);
    const connections = list.data?.connections ?? [];

    async function connect(e: FormEvent) {
        e.preventDefault();
        if (!orgUrl.trim() || !adoProject.trim() || !pat.trim()) return setError("Enter the organisation URL, the project name and the access token.");
        setBusy(true);
        setError("");
        try {
            const r = await adoApi.connect(id, { orgUrl: orgUrl.trim(), project: adoProject.trim(), pat: pat.trim() });
            setHook({ url: r.webhookUrl.startsWith("/") ? `${location.origin}${r.webhookUrl}` : r.webhookUrl, secret: r.hookSecret });
            setOrgUrl("");
            setAdoProject("");
            setPat("");
            setAdding(false);
            await list.reload();
        } catch (err) {
            setError(describeApiError(err));
        } finally {
            setBusy(false);
        }
    }

    const showForm = canEdit && (adding || (list.data && connections.length === 0));
    return (
        <div className="tri-setup stack-sm" data-testid="ado-panel" aria-labelledby="ado-title">
            <h3 className="t-card" id="ado-title">
                Azure DevOps
            </h3>
            <p className="t-secondary">
                Each new Bug saved in Azure DevOps is triaged here and the results are written back to the same work item: a clearer title and
                description, missing information, possible duplicates and suggestions. State is never changed, and Severity and Priority only where a
                connection allows it.{" "}
                <a href={DOCS_URL} target="_blank" rel="noreferrer">
                    How it works
                </a>
            </p>
            {list.error && <Callout tone="warning">{describeApiError(list.error)}</Callout>}
            {hook && <NewHook hook={hook} onDone={() => setHook(null)} />}
            {connections.map((c) => (
                <ConnectionRow key={c.id} pid={id} c={c} canEdit={canEdit} canTriage={canTriage} onRemoved={() => void list.reload()} />
            ))}
            {showForm ? (
                <form className="stack-sm" onSubmit={(e) => void connect(e)} aria-label="Connect Azure DevOps">
                    <div className="field">
                        <label htmlFor="ado-org">Organisation URL</label>
                        <input id="ado-org" className="input" autoComplete="off" spellCheck={false} placeholder="https://dev.azure.com/your-organisation" value={orgUrl} onChange={(e) => setOrgUrl(e.target.value)} />
                    </div>
                    <div className="field">
                        <label htmlFor="ado-project">Project name</label>
                        <input id="ado-project" className="input" autoComplete="off" spellCheck={false} value={adoProject} onChange={(e) => setAdoProject(e.target.value)} />
                    </div>
                    <div className="field">
                        <label htmlFor="ado-pat">Personal access token</label>
                        <input id="ado-pat" className="input" type="password" autoComplete="new-password" value={pat} onChange={(e) => setPat(e.target.value)} aria-describedby="ado-pat-hint" />
                        <span className="hint" id="ado-pat-hint">
                            Needs Work Items (Read and write). To set up the field and queries as well: Work Items (Read, write and manage) and Project and team (Read). Stored encrypted and never shown again.
                        </span>
                    </div>
                    <div className="row">
                        <Button type="submit" variant="primary" loading={busy}>
                            Connect Azure DevOps
                        </Button>
                        {adding && (
                            <Button type="button" variant="ghost" onClick={() => setAdding(false)}>
                                Cancel
                            </Button>
                        )}
                    </div>
                </form>
            ) : (
                canEdit &&
                connections.length > 0 && (
                    <div>
                        <Button size="sm" onClick={() => setAdding(true)}>
                            Connect another project
                        </Button>
                    </div>
                )
            )}
            {!canEdit && list.data && connections.length === 0 && <p className="t-meta">No Azure DevOps project is connected. Connecting one needs the permission to manage keys and connections.</p>}
            {error && <Callout tone="danger">{error}</Callout>}
        </div>
    );
}

/** The Service Hook address and secret, shown only right after connecting. */
function NewHook({ hook, onDone }: { hook: { url: string; secret: string }; onDone: () => void }) {
    return (
        <Callout tone="warning" title="Add a Service Hook in Azure DevOps now">
            <span className="stack-sm" style={{ display: "grid" }} data-testid="ado-hook">
                <span>
                    In Azure DevOps, Project settings, Service hooks, add a Web Hooks subscription for “Work item created” with Work item type Bug.
                    Use this URL, and basic authentication with any user name and this secret as the password. The secret is shown only now.{" "}
                    <a href={DOCS_URL} target="_blank" rel="noreferrer">
                        Step by step
                    </a>
                </span>
                <CopyLine label="URL" value={hook.url} />
                <CopyLine label="Secret" value={hook.secret} />
                <span>
                    <Button size="sm" variant="ghost" onClick={onDone}>
                        I have added it
                    </Button>
                </span>
            </span>
        </Callout>
    );
}

function CopyLine({ label, value }: { label: string; value: string }) {
    const [copied, setCopied] = useState(false);
    async function copy() {
        try {
            await navigator.clipboard.writeText(value);
            setCopied(true);
        } catch {
            setCopied(false); // clipboard blocked: the value is selectable on screen
        }
    }
    return (
        <span className="row" style={{ gap: "var(--space-2)" }}>
            <span className="t-meta">{label}</span>
            <code className="mono" style={{ ...SECRET_STYLE, flex: "1 1 240px", minWidth: 0 }}>
                {value}
            </code>
            <Button size="sm" icon={copied ? Check : Copy} onClick={() => void copy()}>
                {copied ? "Copied" : `Copy ${label.toLowerCase()}`}
            </Button>
        </span>
    );
}

/** One connection: what it reaches, its setup, Remove, and the latest triaged work items. */
function ConnectionRow({ pid, c, canEdit, canTriage, onRemoved }: { pid: string; c: AdoConnection; canEdit: boolean; canTriage: boolean; onRemoved: () => void }) {
    const items = useFetch<{ items: AdoItem[] }>(`${adoPath(pid, c.id)}/items`);
    const [busy, setBusy] = useState<string | null>(null);
    const [error, setError] = useState("");
    const [setup, setSetup] = useState<AdoSetupResult | null>(null);
    const fieldReady = Boolean(setup?.statusField ?? c.statusField);
    const noBugType = setup?.bugTypeMissing ?? c.bugTypeMissing;
    // Shown at once; put back when the change is refused.
    const [setsFields, setSetsFields] = useState(c.aiSetsFields);
    const setsHint = `ado-sets-hint-${c.id}`;

    async function act(what: string, go: () => Promise<unknown>) {
        setBusy(what);
        setError("");
        try {
            await go();
        } catch (e) {
            setError(describeApiError(e));
        } finally {
            setBusy(null);
        }
    }

    return (
        <div className="stack-sm" style={{ borderTop: "1px solid var(--border-default)", paddingTop: "var(--space-3)" }} data-testid="ado-connection">
            <div className="row">
                <b className="truncate">
                    {c.orgUrl.replace(/^https?:\/\//, "")} / {c.adoProject}
                </b>
                <span className="spacer" />
                <Badge tone={fieldReady ? "success" : "neutral"}>{fieldReady ? "AI Triage Status field set up" : "Status kept as a tag"}</Badge>
            </div>
            {canEdit && (
                <div className="row" style={{ gap: "var(--space-2)" }}>
                    <Button size="sm" icon={Wrench} loading={busy === "setup"} onClick={() => void act("setup", async () => setSetup(await adoApi.setup(pid, c.id)))}>
                        Set up field and queries
                    </Button>
                    <Button
                        size="sm"
                        variant="ghost"
                        icon={Trash2}
                        loading={busy === "remove"}
                        onClick={() => {
                            if (window.confirm(`Remove ${c.adoProject}? New bugs there are no longer triaged. Work items already updated keep their changes; remove the Service Hook in Azure DevOps too.`))
                                void act("remove", async () => {
                                    await adoApi.remove(pid, c.id);
                                    onRemoved();
                                });
                        }}
                    >
                        Remove
                    </Button>
                </div>
            )}
            {noBugType && (
                <Callout tone="warning" title="Nothing in this project can be triaged">
                    Its process has no Bug type (the Basic process uses Issue), and only Bugs are triaged. Move the project to a process with Bugs,
                    such as one inherited from Agile, then choose Set up field and queries again. The steps are in{" "}
                    <a href={DOCS_URL} target="_blank" rel="noreferrer">
                        How it works
                    </a>
                    .
                </Callout>
            )}
            <div className="field">
                <label className="check">
                    <input
                        type="checkbox"
                        checked={setsFields}
                        disabled={!canEdit || busy === "fields"}
                        aria-describedby={setsHint}
                        onChange={(e) => {
                            const on = e.target.checked;
                            setSetsFields(on);
                            void act("fields", async () => {
                                try {
                                    await adoApi.change(pid, c.id, { aiSetsFields: on });
                                } catch (err) {
                                    setSetsFields(!on);
                                    throw err;
                                }
                            });
                        }}
                    />
                    <span className="title">Let the AI set Severity and Priority</span>
                </label>
                <span className="hint" id={setsHint}>
                    Only when the AI is at least 80% sure and a person has not changed the field meanwhile. The old value is kept in the comment.
                    State is never changed.{!canEdit && " Changing this needs the permission to manage keys and connections."}
                </span>
            </div>
            {setup && <SetupResult r={setup} />}
            {error && <Callout tone="danger">{error}</Callout>}
            <ItemList items={items.data?.items} loadError={items.error ? describeApiError(items.error) : ""} busy={busy} canTriage={canTriage}
                onRetry={(it) => void act(`retry:${it.id}`, async () => { await adoApi.retry(pid, c.id, it.id); await items.reload(); })}
                onRetriage={(it) => void act(`retriage:${it.id}`, async () => { await adoApi.retriage(pid, c.id, it.workItemId); await items.reload(); })} />
        </div>
    );
}

function SetupResult({ r }: { r: AdoSetupResult }) {
    const word = { created: "Created", existed: "Already there", updated: "Updated", manual: "Do by hand" } as const;
    return (
        <div className="stack-sm" role="status" data-testid="ado-setup-result">
            <p className="t-meta">
                AI Triage Status field: {r.statusField ? `set up (${r.statusField})` : "not set up, so the status is kept as a tag on each work item"}.
            </p>
            {r.queries.length > 0 && (
                <ul className="t-meta" style={{ margin: 0, paddingLeft: "var(--space-5)" }}>
                    {r.queries.map((q) => (
                        <li key={q.name}>
                            {q.name}: {word[q.result]}
                        </li>
                    ))}
                </ul>
            )}
            {r.manualSteps.length > 0 && (
                <Callout tone="info" title="Steps to do in Azure DevOps">
                    <ol style={{ margin: 0, paddingLeft: "var(--space-5)" }}>
                        {r.manualSteps.map((s, i) => (
                            <li key={i}>{s}</li>
                        ))}
                    </ol>
                </Callout>
            )}
        </div>
    );
}

function ItemList({ items, loadError, busy, canTriage, onRetry, onRetriage }: { items: AdoItem[] | undefined; loadError: string; busy: string | null; canTriage: boolean; onRetry: (it: AdoItem) => void; onRetriage: (it: AdoItem) => void }) {
    if (loadError) return <p className="t-meta error-text">{loadError}</p>;
    if (!items) return <p className="t-meta">Loading work items…</p>;
    if (items.length === 0) return <p className="t-meta">No bugs triaged yet. They appear here once the Service Hook sends the first one.</p>;
    return (
        <div className="tri-scroll">
            <table className="tri-table">
                <caption className="t-meta">Latest work items</caption>
                <thead>
                    <tr>
                        <th scope="col">Work item</th>
                        <th scope="col">AI Triage Status</th>
                        <th scope="col">Updated</th>
                        {canTriage && <th scope="col">Action</th>}
                    </tr>
                </thead>
                <tbody>
                    {items.slice(0, 20).map((it) => (
                        <tr key={it.id}>
                            <td>
                                <a href={it.webUrl} target="_blank" rel="noreferrer" className="row" style={{ gap: "var(--space-1)", display: "inline-flex" }}>
                                    <span className="mono">#{it.workItemId}</span>
                                    <ExternalLink size={14} aria-hidden />
                                </a>
                            </td>
                            <td>
                                <Badge tone={STATUS_TONE[it.status] ?? "neutral"}>{it.status}</Badge>
                                {it.status === "Failed" && it.lastError && <div className="t-meta error-text" style={{ whiteSpace: "normal", maxWidth: 320 }}>{it.lastError}</div>}
                                {/* A Pending row with an error is waiting to be tried again after a failed attempt (worker.ts retryLater). */}
                                {it.status === "Pending" && it.lastError && (
                                    <div className="t-meta" style={{ whiteSpace: "normal", maxWidth: 320 }}>{`Attempt ${it.attempts} failed: ${it.lastError} Next try at ${new Date(it.nextAttemptAt).toLocaleString()}.`}</div>
                                )}
                            </td>
                            <td className="t-meta tri-num">{new Date(it.updatedAt).toLocaleString()}</td>
                            {canTriage && (
                                <td>
                                    {it.status === "Failed" ? (
                                        <Button size="sm" icon={RotateCcw} loading={busy === `retry:${it.id}`} onClick={() => onRetry(it)}>
                                            Retry
                                        </Button>
                                    ) : (
                                        <Button size="sm" variant="ghost" icon={RotateCcw} loading={busy === `retriage:${it.id}`} disabled={it.status === "Pending" || it.status === "Processing"} onClick={() => onRetriage(it)}>
                                            Re-triage
                                        </Button>
                                    )}
                                </td>
                            )}
                        </tr>
                    ))}
                </tbody>
            </table>
        </div>
    );
}
