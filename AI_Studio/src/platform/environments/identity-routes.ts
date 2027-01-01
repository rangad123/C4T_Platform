import { z } from "zod";
import { HttpError } from "../http/http-error.js";
import { IdentityStore, MAX_ROLES, ROLE_NAME, toPublic, type Role } from "./identity-store.js";
import { SecretBox } from "../secrets/secrets.js";
import { SessionStore } from "./session-store.js";
import type { RouteCtx } from "../routes/types.js";

const RoleInput = z.object({
    name: z.string().regex(ROLE_NAME, "use lower-case letters, digits, - or _ (start with a letter, at most 24 characters)"),
    username: z.string().min(1, "Enter the username.").max(300, "The username can be at most 300 characters."),
    /** Omitted for an existing account = keep the saved password. */
    password: z.string().min(1, "Enter the password.").max(300, "The password can be at most 300 characters.").optional(),
    /** Omitted = keep; empty string = remove. */
    apiToken: z.string().max(4000).optional(),
    totpSecret: z
        .union([z.literal(""), z.string().max(200).regex(/^[A-Za-z2-7\s=-]+$/, "must be the base32 setup key (letters A-Z and digits 2-7)")])
        .optional(),
});

/** Named test accounts per project. Passwords and secrets are write-only. */
export function registerIdentityRoutes({ app, p, project }: RouteCtx): void {
    const box = new SecretBox(p.config.dataDir, p.config.SECRET_KEY);
    const store = new IdentityStore(p.db, box);
    const sessions = new SessionStore(p.db, box);

    app.get("/api/projects/:id/roles", async (req) => {
        const id = (req.params as { id: string }).id;
        project(id);
        return { roles: store.get(id).map(toPublic) };
    });

    /** Replace the project's accounts. A password or secret left out keeps what is saved for an account of that name. */
    app.put("/api/projects/:id/roles", async (req) => {
        const id = (req.params as { id: string }).id;
        project(id);
        const body = z.object({ roles: z.array(RoleInput).max(MAX_ROLES, `at most ${MAX_ROLES} test accounts`) }).parse(req.body);
        const names = body.roles.map((r) => r.name);
        if (new Set(names).size !== names.length) throw new HttpError(400, "Each test account needs its own name.");
        // "main" is the project's own account (its sign-in and its saved signed-in session): a test account can't take the name.
        if (names.includes("main")) throw new HttpError(400, "“main” is the project’s own account (Settings → Sign-in, Main account): choose another name for this test account.");
        const saved = new Map(store.get(id).map((r) => [r.name, r]));
        const next: Role[] = body.roles.map((r) => {
            const old = saved.get(r.name);
            const password = r.password ?? old?.password;
            if (!password) throw new HttpError(400, `The account “${r.name}” needs a password.`);
            const totp = r.totpSecret === undefined ? old?.totpSecret : r.totpSecret.trim() || undefined;
            const apiToken = r.apiToken === undefined ? old?.apiToken : r.apiToken.trim() || undefined;
            return { name: r.name, username: r.username, password, ...(totp ? { totpSecret: totp } : {}), ...(apiToken ? { apiToken } : {}) };
        });
        store.set(id, next);
        // A saved "Signed in by hand" session is kept under the account's name: once the account is removed, or the name now holds
        // another user name, runs would start signed in as the old person (and a new account of that name would inherit it).
        for (const [name, old] of saved) {
            const now = next.find((r) => r.name === name);
            if (!now || now.username.trim() !== old.username.trim()) sessions.forgetSession(id, name);
        }
        return { roles: next.map(toPublic) };
    });
}
