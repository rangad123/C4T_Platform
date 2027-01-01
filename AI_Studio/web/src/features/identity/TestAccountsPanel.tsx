import { KeyRound, Plus, Trash2, UsersRound } from "lucide-react";
import { useEffect, useState, type ReactNode } from "react";
import { ApiError, api } from "../../api";
import { SeeHow } from "../guide/SeeHow";
import { FieldHelp } from "../../components/Tooltip";
import { Button, Callout, ListSkeleton } from "../../components/ui";
import { useFetch } from "../../lib/hooks";
import { useHere } from "../auth/project-access";
import { describeApiError } from "../../lib/labels";

interface SavedRole {
    name: string;
    username: string;
    hasPassword: boolean;
    hasTotp: boolean;
    hasApiToken: boolean;
}
interface Row extends SavedRole {
    /** Typed this session; empty = keep what is saved. */
    password: string;
    totpSecret: string;
    /** Remove the saved authenticator secret on save. */
    clearTotp: boolean;
    apiToken: string;
    clearApiToken: boolean;
    key: number;
    /** The account as read from the server, null for one added here. */
    loaded: SavedRole | null;
}

/**
 * A new name for a row. The server keeps a password or secret left out under the account's *name*, so a renamed account has nothing
 * saved: renaming admin to admin2 would lose its secrets, and swapping two names would give each the other's. Back to the name it was
 * read with, it has its saved ones again.
 */
export function renameRow(r: Row, name: string): Row {
    const same = r.loaded !== null && name.trim() === r.loaded.name;
    return { ...r, name, hasPassword: same && r.loaded!.hasPassword, hasTotp: same && r.loaded!.hasTotp, hasApiToken: same && r.loaded!.hasApiToken, ...(same ? {} : { clearTotp: false, clearApiToken: false }) };
}

/** The PUT body: what the screen shows as not saved is sent as empty, so the server keeps nothing else under that name. */
export function accountsBody(rows: Row[]) {
    return {
        roles: rows.map((r) => ({
            name: r.name.trim(),
            username: r.username.trim(),
            ...(r.password ? { password: r.password } : {}),
            ...(r.totpSecret.trim() && !r.clearTotp ? { totpSecret: r.totpSecret.trim() } : r.clearTotp || !r.hasTotp ? { totpSecret: "" } : {}),
            ...(r.apiToken.trim() && !r.clearApiToken ? { apiToken: r.apiToken.trim() } : r.clearApiToken || !r.hasApiToken ? { apiToken: "" } : {}),
        })),
    };
}

const fromServer = (roles: SavedRole[]): Row[] => roles.map((r, i) => ({ ...r, password: "", totpSecret: "", clearTotp: false, apiToken: "", clearApiToken: false, key: i, loaded: r }));

const MAX_ACCOUNTS = 6;
const NAME_OK = /^[a-z][a-z0-9_-]{0,23}$/;

function saveError(e: unknown): string {
    if (e instanceof ApiError && e.status === 400 && Array.isArray(e.details)) {
        const msgs = (e.details as Array<{ message?: string }>).map((d) => d.message).filter(Boolean);
        if (msgs.length) return msgs.join(" ");
    }
    return describeApiError(e);
}

/** "main" is the project's own account (the Main account card, and its saved sign-in): a test account can't take the name. */
export const RESERVED_ACCOUNT = "main";

/**
 * Settings → Sign-in: named test accounts (user, admin...) for access-control checks, each with its "Signed in by hand" part
 * (`byHand`, shown once the account is saved). Passwords and authenticator secrets are write-only: the server never sends them back,
 * only whether one is saved.
 */
export function TestAccountsPanel({ projectId, onClose, byHand }: { projectId: string; onClose?: () => void; byHand?: (account: string) => ReactNode }) {
    const saved = useFetch<{ roles: SavedRole[] }>(`/projects/${projectId}/roles`);
    const [rows, setRows] = useState<Row[]>([]);
    const [loaded, setLoaded] = useState(false);
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState("");
    const [done, setDone] = useState(false);
    const [next, setNext] = useState(1);
    // The accounts are a project setting (PUT /roles): without ai_studio.project.settings here they are shown to read.
    const noSettings = useHere(projectId).why("ai_studio.project.settings");
    // Each control is switched off on its own (not a disabled fieldset), so the "?" help beside a field still opens.
    // While a save is out too: its answer replaces every row, so a password typed meanwhile would be dropped unsaved.
    const ro = Boolean(noSettings) || busy;

    useEffect(() => {
        if (!saved.data || loaded) return;
        setRows(fromServer(saved.data.roles));
        setNext(saved.data.roles.length);
        setLoaded(true);
    }, [saved.data, loaded]);

    const patch = (key: number, p: Partial<Row>) => {
        setDone(false);
        setRows((rs) => rs.map((r) => (r.key === key ? { ...r, ...p } : r)));
    };

    async function save() {
        setBusy(true);
        setError("");
        setDone(false);
        try {
            const res = await api<{ roles: SavedRole[] }>(`/projects/${projectId}/roles`, {
                method: "PUT",
                body: accountsBody(rows),
            });
            setRows(fromServer(res.roles));
            setNext(res.roles.length);
            setDone(true);
        } catch (e) {
            setError(saveError(e));
        } finally {
            setBusy(false);
        }
    }

    const problems = rows.flatMap((r) => [!NAME_OK.test(r.name.trim()) && "A name uses lower-case letters, digits, - or _, and starts with a letter.", r.name.trim() === RESERVED_ACCOUNT && "“main” is the project’s own account (Main account above): choose another name.", !r.username.trim() && "Every account needs a username.", !r.hasPassword && !r.password && `“${r.name || "new account"}” needs a password.`].filter(Boolean) as string[]);
    const unique = [...new Set(problems)];

    return (
        <section className="card card-pad stack-sm" aria-label="Test accounts">
            <div className="row">
                <UsersRound size={18} aria-hidden />
                <h2 className="t-section">Test accounts</h2>
                <span className="spacer" />
                {onClose && <Button size="sm" variant="ghost" onClick={onClose}>Close</Button>}
            </div>
            <p className="t-secondary">
                More accounts besides the main one, with different permissions, such as “user” and “admin”. We sign in as each of them (and as a visitor), note which pages each one can open, and then check
                that pages only a more privileged account reached can’t be opened by the others. When a flow passes from one person to another, such as a request and its approval, a test can sign in as each of them in turn. A test can also type one: {"{{credentials.admin.password}}"}. Use dedicated test accounts, never real ones.
            </p>
            {saved.loading ? (
                <ListSkeleton rows={2} />
            ) : saved.error ? (
                <Callout tone="danger" actions={<Button size="sm" onClick={() => void saved.reload()}>Try again</Button>}>We couldn’t load the saved accounts. {describeApiError(saved.error)}</Callout>
            ) : (
                <>
                    {rows.length === 0 && (
                        <>
                            <p className="t-meta">No test accounts yet.</p>
                            <SeeHow topic="test-accounts" />
                        </>
                    )}
                    <div className="stack-sm">
                        {rows.map((r) => (
                            <fieldset key={r.key} className="card card-pad stack-sm" style={{ margin: 0 }}>
                                <legend className="sr-only">Account {r.name || "new"}</legend>
                                <div className="grid-2">
                                    <div className="field">
                                        <label htmlFor={`acct-name-${r.key}`}>Name</label>
                                        <input disabled={ro} id={`acct-name-${r.key}`} className="input" value={r.name} placeholder="admin" autoComplete="off" onChange={(e) => { setDone(false); const name = e.target.value.toLowerCase(); setRows((rs) => rs.map((x) => (x.key === r.key ? renameRow(x, name) : x))); }} />
                                    </div>
                                    <div className="field">
                                        <label htmlFor={`acct-user-${r.key}`}>Username or email</label>
                                        <input disabled={ro} id={`acct-user-${r.key}`} className="input" value={r.username} autoComplete="off" onChange={(e) => patch(r.key, { username: e.target.value })} />
                                    </div>
                                    <div className="field">
                                        <label htmlFor={`acct-pass-${r.key}`}>Password</label>
                                        <input disabled={ro} id={`acct-pass-${r.key}`} className="input" type="password" autoComplete="new-password" value={r.password} placeholder={r.hasPassword ? "Saved — leave empty to keep" : ""} onChange={(e) => patch(r.key, { password: e.target.value })} />
                                    </div>
                                    <div className="field">
                                        <FieldHelp htmlFor={`acct-totp-${r.key}`} label="Authenticator secret (optional)" helpLabel="Authenticator secret" help="The secret key behind this account’s authenticator app (the text version of its QR code). With it we make the current code and type it when the sign-in asks for one." />
                                        <input
                                            id={`acct-totp-${r.key}`}
                                            className="input"
                                            type="password"
                                            autoComplete="off"
                                            spellCheck={false}
                                            value={r.totpSecret}
                                            disabled={ro || r.clearTotp}
                                            placeholder={r.hasTotp && !r.clearTotp ? "Saved — leave empty to keep" : ""}
                                            onChange={(e) => patch(r.key, { totpSecret: e.target.value })}
                                        />
                                    </div>
                                    <div className="field">
                                        <label htmlFor={`acct-api-${r.key}`}>API token (optional)</label>
                                        <input
                                            id={`acct-api-${r.key}`}
                                            className="input"
                                            type="password"
                                            autoComplete="off"
                                            spellCheck={false}
                                            value={r.apiToken}
                                            disabled={ro || r.clearApiToken}
                                            placeholder={r.hasApiToken && !r.clearApiToken ? "Saved — leave empty to keep" : ""}
                                            onChange={(e) => patch(r.key, { apiToken: e.target.value })}
                                        />
                                        <p className="hint">A bearer token for this account, so we can also check that the API refuses it where it should.</p>
                                    </div>
                                </div>
                                <div className="row">
                                    {r.hasApiToken && (
                                        <Button disabled={ro} size="sm" variant="ghost" icon={KeyRound} onClick={() => patch(r.key, { clearApiToken: !r.clearApiToken, apiToken: "" })}>
                                            {r.clearApiToken ? "Keep the API token" : "Remove the API token"}
                                        </Button>
                                    )}
                                    {r.hasTotp && (
                                        <Button disabled={ro} size="sm" variant="ghost" icon={KeyRound} onClick={() => patch(r.key, { clearTotp: !r.clearTotp, totpSecret: "" })}>
                                            {r.clearTotp ? "Keep the authenticator secret" : "Remove the authenticator secret"}
                                        </Button>
                                    )}
                                    <span className="spacer" />
                                    <Button disabled={ro} size="sm" variant="ghost" icon={Trash2} onClick={() => { setDone(false); setRows((rs) => rs.filter((x) => x.key !== r.key)); }} aria-label={`Remove account ${r.name || "new"}`}>
                                        Remove
                                    </Button>
                                </div>
                                {/* Only under the name it was read with: a row renamed to another saved account's name is not that account (its saved sign-in is not this row's). */}
                                {byHand && r.loaded?.name === r.name && r.name !== RESERVED_ACCOUNT && <div className="stack-sm" style={{ borderTop: "1px solid var(--border-default)", paddingTop: 12 }}>{byHand(r.name)}</div>}
                            </fieldset>
                        ))}
                    </div>
                    <div className="row">
                        <Button icon={Plus} disabled={rows.length >= MAX_ACCOUNTS || ro} tip={noSettings} onClick={() => { setDone(false); setRows((rs) => [...rs, { name: "", username: "", hasPassword: false, hasTotp: false, hasApiToken: false, password: "", totpSecret: "", clearTotp: false, apiToken: "", clearApiToken: false, key: next, loaded: null }]); setNext((n) => n + 1); }}>
                            Add an account
                        </Button>
                        {rows.length >= MAX_ACCOUNTS && <span className="t-meta">That’s the most we can keep ({MAX_ACCOUNTS}).</span>}
                    </div>
                    {unique.length > 0 && rows.length > 0 && <Callout tone="warning">{unique.join(" ")}</Callout>}
                    {error && <Callout tone="danger">{error}</Callout>}
                    {done && <Callout tone="success">Saved. The next exploration uses these accounts for access-control checks.</Callout>}
                    <div className="row">
                        <Button variant="primary" loading={busy} disabled={busy || unique.length > 0 || Boolean(noSettings)} tip={noSettings} onClick={save}>
                            Save accounts
                        </Button>
                    </div>
                </>
            )}
        </section>
    );
}
