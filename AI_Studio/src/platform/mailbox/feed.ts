/**
 * The project's test mailbox as one mail source for its runs: IMAP (read by the platform) or the inbound address (mail forwarded to the
 * platform and kept, encrypted, for a day). Only the project the run belongs to is ever read.
 */
import type { MailSource } from "../../engine/auth/mail.js";
import type { SessionStore } from "../environments/session-store.js";
import { imapSource, type ImapOptions } from "./imap.js";

/** Forwarded mail is stamped with this platform's clock, the same clock the test uses: only a small allowance is needed. */
export const INBOUND_CLOCK_ALLOWANCE_MS = 5_000;

export function mailSourceFor(store: SessionStore, projectId: string, o: ImapOptions = {}): MailSource | undefined {
    const box = store.mailbox(projectId);
    if (!box) return undefined;
    if (box.kind === "imap") return imapSource(box.imap, o);
    return async ({ to, since }) => store.newestInbound(projectId, to, since - INBOUND_CLOCK_ALLOWANCE_MS);
}

/**
 * The address the AI test writer signs up with: the IMAP user name, when it is an email address, with a `+{{unique}}` tag (most mail
 * services deliver plus-addresses to the same mailbox). Undefined for a forwarding address: the platform does not know which addresses
 * your mail service forwards.
 */
export function mailboxAddressFor(store: SessionStore, projectId: string): string | undefined {
    const box = store.mailbox(projectId);
    if (box?.kind !== "imap") return undefined;
    const m = /^([^@\s+]+)(?:\+[^@\s]*)?@([^@\s]+\.[^@\s]+)$/.exec(box.imap.user.trim());
    return m ? `${m[1]}+{{unique}}@${m[2]}` : undefined;
}
