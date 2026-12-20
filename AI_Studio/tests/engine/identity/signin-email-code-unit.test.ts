/**
 * Owner decision 38 (r4-signin-7): exploration's and the access survey's sign-in read an emailed one-time code from the project's IMAP
 * test mailbox when there is no authenticator secret. The code source alone, with a fake mailbox (no browser; typing it is
 * totp-login.test.ts).
 */
import { describe, expect, it } from "vitest";
import { mailFromFields, isAddressedTo, type MailMessage, type MailSource } from "../../../src/engine/auth/mail.js";
import { NO_CODE, oneTimeCode } from "../../../src/engine/discovery/auth.js";

const ORIGIN = "https://app.example";
const USER = "qa+ada@mail.test";
const codeMail = (code: string, at: number, to = USER) => mailFromFields({ to, subject: "Your sign-in code", text: `Your verification code is ${code}.` }, at);

/** A mailbox that, like the IMAP reader, returns the newest email to the address since the moment asked for; `arrive` lands on the second look. */
function fakeMailbox(inbox: MailMessage[], arrive?: MailMessage): { source: MailSource; asked: number[] } {
    const asked: number[] = [];
    const source: MailSource = async ({ to, since }) => {
        asked.push(since);
        if (asked.length === 2 && arrive) inbox.push(arrive);
        return inbox.filter((m) => isAddressedTo(m, to) && m.receivedAt >= since).at(-1);
    };
    return { source, asked };
}

describe("the one-time code of a sign-in without an authenticator secret", () => {
    it("is the code in the newest email to the account's address, read from the test mailbox", async () => {
        const since = Date.now();
        const box = fakeMailbox([codeMail("482913", since + 500), codeMail("999999", since + 600, "someone-else@mail.test")]);
        expect(await oneTimeCode({ username: USER, password: "pw", mailbox: box.source }, since, ORIGIN)).toEqual({ code: "482913", how: "email-code" });
        expect(box.asked[0]).toBe(since);
    });

    it("never takes a code from an email that arrived before the sign-in started", async () => {
        const since = Date.now();
        // The old code is in the mailbox from the start; the app's email arrives while the sign-in waits.
        const box = fakeMailbox([codeMail("111111", since - 5 * 60_000)], codeMail("222222", Date.now() + 100));
        expect(await oneTimeCode({ username: USER, password: "pw", mailbox: box.source }, since, ORIGIN)).toEqual({ code: "222222", how: "email-code" });
        expect(box.asked.every((t) => t === since)).toBe(true);
    }, 15_000);

    it("does not type again a code an earlier sign-in of the account used, which the mail server's clock allowance can still return", async () => {
        const t0 = Date.now();
        const inbox = [codeMail("333333", t0)];
        // Like the IMAP reader: a minute's allowance for the server's clock.
        const lenient: MailSource = async ({ to, since }) => inbox.filter((m) => isAddressedTo(m, to) && m.receivedAt >= since - 60_000).at(-1);
        expect(await oneTimeCode({ username: USER, password: "pw", mailbox: lenient }, t0, ORIGIN)).toEqual({ code: "333333", how: "email-code" });
        let looks = 0;
        const later: MailSource = async (q) => {
            if (++looks === 2) inbox.push(codeMail("444444", Date.now()));
            return lenient(q);
        };
        expect(await oneTimeCode({ username: USER, password: "pw", mailbox: later }, Date.now(), ORIGIN)).toEqual({ code: "444444", how: "email-code" });
    }, 15_000);

    it("without a test mailbox (or with a user name that is no address), names both ways in: the authenticator secret and a saved sign-in", async () => {
        expect(await oneTimeCode({ username: USER, password: "pw" }, Date.now(), ORIGIN)).toEqual({ error: NO_CODE });
        const box = fakeMailbox([codeMail("482913", Date.now())]);
        expect(await oneTimeCode({ username: "ada", password: "pw", mailbox: box.source }, Date.now(), ORIGIN)).toEqual({ error: NO_CODE });
        expect(box.asked).toEqual([]);
        expect(NO_CODE).toMatch(/Add the authenticator secret, or sign in once yourself in Settings → Sign-in \(“Signed in by hand”\)\.$/);
    });

    it("uses the authenticator secret first when there is one", async () => {
        const box = fakeMailbox([codeMail("482913", Date.now())]);
        const r = await oneTimeCode({ username: USER, password: "pw", totpSecret: "JBSWY3DPEHPK3PXP", mailbox: box.source }, Date.now(), ORIGIN);
        expect(r).toMatchObject({ how: "totp", code: expect.stringMatching(/^\d{6}$/) });
        expect(box.asked).toEqual([]);
    });
});
