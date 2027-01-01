/**
 * A small leave application with two kinds of people: an employee submits a request and sees its status, a manager approves it. Sessions
 * are kept on the server; only a manager may open or use /approvals. `approvalWorks = false` is the seeded fault: the approval is answered
 * as if it worked, and the request stays Pending.
 */
import http from "node:http";

export const EMPLOYEE = { username: "emp@leave.test", password: "Employee-Password-12" };
export const MANAGER = { username: "boss@leave.test", password: "Manager-Password-34" };

export interface LeaveApp {
    url: string;
    approvalWorks: boolean;
    /** Every request made so far: who submitted it and who approved it. */
    requests: Array<{ reason: string; by: string; approvedBy?: string }>;
    /** Who signed in through the form, in order. */
    signIns: string[];
    /** A new session of a person, as a saved sign-in holds it. */
    session(username: string): string;
    close(): Promise<void>;
}

export async function startLeaveApp(port: number): Promise<LeaveApp> {
    const sessions = new Map<string, string>();
    const people = new Map([EMPLOYEE, MANAGER].map((p) => [p.username, p.password]));
    const esc = (t: string) => t.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);
    const app: LeaveApp = {
        url: `http://127.0.0.1:${port}`,
        approvalWorks: true,
        requests: [],
        signIns: [],
        session: (username) => {
            const sid = `s${sessions.size + 1}-${Date.now()}`;
            sessions.set(sid, username);
            return sid;
        },
        close: () => new Promise((r) => server.close(() => r())),
    };
    const server = http.createServer(async (req, res) => {
        const url = new URL(req.url ?? "/", app.url);
        const who = sessions.get(/sid=([^;]+)/.exec(req.headers.cookie ?? "")?.[1] ?? "");
        const boss = who === MANAGER.username;
        const send = (title: string, body: string, status = 200) => {
            const nav = who ? `<a href="/">Home</a> <a href="/leave/new">New request</a> <a href="/requests">My requests</a>${boss ? ' <a href="/approvals">Approvals</a>' : ""} <span id="who">${who}</span>` : '<a href="/login">Sign in</a>';
            res.writeHead(status, { "content-type": "text/html; charset=utf-8" });
            res.end(`<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${title}</title></head><body><nav>${nav}</nav><main><h1>${title}</h1>${body}</main></body></html>`);
        };
        const go = (to: string, headers: Record<string, string> = {}) => void res.writeHead(303, { location: to, ...headers }).end();
        let text = "";
        for await (const d of req) text += String(d);
        const form = new URLSearchParams(text);
        const loginForm = (error = "") => send("Sign in", `${error}<form method="post" action="/login"><label>Email <input type="email" name="email"></label><label>Password <input type="password" name="password"></label><button type="submit">Sign in</button></form>`);

        if (url.pathname === "/login") {
            if (req.method !== "POST") return loginForm();
            const email = form.get("email") ?? "";
            if (people.get(email) !== form.get("password")) return loginForm('<p role="alert">Wrong email or password</p>');
            app.signIns.push(email);
            return go("/", { "set-cookie": `sid=${app.session(email)}; Path=/; HttpOnly` });
        }
        if (!who) return go("/login");
        if (url.pathname === "/") return send("Leave", "<p>Ask for a day off, or look at your requests.</p>");
        if (url.pathname === "/leave/new") {
            if (req.method !== "POST") return send("New request", '<form method="post" action="/leave/new"><label>Reason <input name="reason" required></label><button type="submit">Submit request</button></form>');
            app.requests.push({ reason: form.get("reason") ?? "", by: who });
            return go("/requests");
        }
        const rows = (list: LeaveApp["requests"], cell: (r: LeaveApp["requests"][number]) => string) => `<table><tr><th>Reason</th><th>Status</th></tr>${list.map((r) => `<tr><td>${esc(r.reason)}</td><td>${cell(r)}</td></tr>`).join("")}</table>`;
        if (url.pathname === "/requests") return send("My requests", rows(app.requests.filter((r) => r.by === who), (r) => (r.approvedBy ? "Approved" : "Pending")));
        if (url.pathname === "/approvals") {
            if (!boss) return send("Not allowed", "<p>Only a manager can open this page.</p>", 403);
            if (req.method !== "POST") return send("Approvals", rows(app.requests.filter((r) => !r.approvedBy), (r) => `<form method="post" action="/approvals"><input type="hidden" name="id" value="${app.requests.indexOf(r)}"><button type="submit">Approve</button></form>`));
            const asked = app.requests[Number(form.get("id"))];
            if (asked && app.approvalWorks) asked.approvedBy = who;
            return send("Approvals", '<p role="status">Request approved</p>');
        }
        return send("Page not found", "<p>There is no such page.</p>", 404);
    });
    await new Promise<void>((r) => server.listen(port, "127.0.0.1", r));
    return app;
}
