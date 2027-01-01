/**
 * The API Testing Agent's failed tests as problems a person can act on: one per cause, not one per test. Two steps, both on what the run
 * stored (so older runs read the same): judgeSignIn tells a sign-in that did not hold from a call that refuses a signed-in account, and
 * problemsOf puts the failures of one call for one reason together, in plain words.
 */
import { API_NOT_SIGNED_IN, MISSING_API_TOKEN_REASON, SESSION_REFUSED_REASON, SIGNED_IN_401_REASON } from "../../engine/evidence/failure-facts.js";
import { SEVERITIES } from "../../engine/validation/severity.js";
import { plainFailure } from "../issues/content.js";
import type { ApiFinding, ApiTestRow } from "./api.js";

export interface ApiProblem {
    id: string;
    /** problem: the application's. review: not shown to be a defect yet. sign-in: the run's own, these calls have no result. unclear: the test gave no clear answer. dismissed: a person said it is not a bug; listed, never counted. */
    kind: "problem" | "review" | "sign-in" | "unclear" | "dismissed";
    title: string;
    /** The calls it was seen on ("GET /api/orders"). */
    calls: string[];
    /** What it means. */
    what: string;
    /** What to do about it. */
    fix: string;
    /** The verified finding's severity, when one has it. */
    severity: string | null;
    testIds: string[];
    findingIds: string[];
}

const startsAs = (reason: string, sentence: string) => reason.startsWith(sentence.slice(0, sentence.indexOf(". ") + 1));
const reasonOf = (t: ApiTestRow) => t.evidence?.response.reason ?? "";
const TOKEN_STOPPED = "The project's API token stopped being accepted during this run";
const is2xx = (s: number | undefined) => s !== undefined && s >= 200 && s < 300;
const call = (t: ApiTestRow) => `${t.method} ${t.path}`;

/** The call the failing check judged, by the endpoint's own template where it is one: a list read first, or a workflow's later call, is its own. */
export function judgedCall(t: ApiTestRow): string {
    const r = t.evidence?.request;
    if (!r?.path) return call(t);
    const got = r.path.split("?")[0]!.replace(/\{\{[^}]*\}\}/g, "{id}");
    const want = t.path.split("/");
    const parts = got.split("/");
    const same = r.method === t.method && parts.length === want.length && want.every((w, i) => w === parts[i] || w.startsWith("{"));
    return same ? call(t) : `${r.method} ${got}`;
}
const keyOf = (c: string) => c.replace(/\{[^}]*\}/g, "{}");

/** A call sent with the account's sign-in that answered "not signed in" where the test expected something else. */
const refused = (t: ApiTestRow) =>
    t.result === "fail" &&
    t.auth !== "none" &&
    ((t.got === 401 && !["401", "4xx"].includes(t.expectedStatus ?? "")) || [SIGNED_IN_401_REASON, MISSING_API_TOKEN_REASON].some((s) => startsAs(reasonOf(t), s)) || reasonOf(t).startsWith(TOKEN_STOPPED));

const NONE_SAVED = "No user name and password, and no API token, was saved for the API checks.";
const API_TOKEN_FIX = "Save an API token in Settings → Sign-in, then run the agent again. The API checks use it instead of signing in.";
/** Why a sign-in did not hold, by what the run kept of it, the surest first; in plain words, never the kept text itself. */
const SIGN_IN_WHY: Array<{ seen: RegExp; what: string; fix: string }> = [
    { seen: /^oauth2_token_failed/m, what: "The API token could not be fetched: the token address did not answer, or refused the client details.", fix: "Check the token address, client id and client secret in Settings → Sign-in, then run the agent again." },
    { seen: /^session refused/m, what: "The sign-in page accepted the test account, but the API did not accept that sign-in. It may need a token of its own.", fix: API_TOKEN_FIX },
    { seen: /^none saved/m, what: NONE_SAVED, fix: "Save a user name and password or an API token in Settings → Sign-in, then run the agent again. The API checks cannot use a sign-in made by hand." },
    { seen: /^api_token_refused/m, what: "The API did not accept the saved API token. It is wrong, or it has run out.", fix: "Save a new API token in Settings → Sign-in, then run the agent again." },
    { seen: /captcha/i, what: "The sign-in page has a captcha, which a test cannot solve.", fix: `${API_TOKEN_FIX} Or turn the captcha off for the test account.` },
    { seen: /is on another site|not on the application's own address/, what: "The sign-in is on another site (single sign-on). A test types the password only on the application’s own address.", fix: API_TOKEN_FIX },
    { seen: /one-time code/i, what: "The sign-in asks for a one-time code, which the API checks cannot enter.", fix: API_TOKEN_FIX },
    { seen: /No login form found|Could not find the sign-in form|no username\/email field|did not ask for a password/, what: "No sign-in form was found. The address of the sign-in page may have changed.", fix: "Check the application’s address in Settings → General and that its sign-in page opens, or save an API token in Settings → Sign-in. Then run the agent again." },
    { seen: /no browser could be started/, what: "The computer that ran the checks had no browser to sign in with.", fix: "Install the browser on the computer that runs the tests, or save an API token in Settings → Sign-in. Then run the agent again." },
    { seen: /net::ERR|page\.goto/, what: "The sign-in page could not be opened.", fix: "Check that the application can be reached from the computer that runs the tests, then run the agent again." },
    { seen: /not accepted|did not succeed/, what: "The sign-in page did not accept the saved user name and password. The password may be wrong, or the account may be locked.", fix: "Sign in once yourself with the same details, correct them in Settings → Sign-in, then run the agent again." },
];
/** The sentence of SIGN_IN_WHY for one test: its own reason says how its sign-in went, and `said` is what its run kept (api.ts signInSaid). */
function signInWhy(t: ApiTestRow, how: "ended" | "never", said: string): string | undefined {
    const r = reasonOf(t);
    const own = r.startsWith(TOKEN_STOPPED) ? "api_token_refused" : r === SESSION_REFUSED_REASON ? (how === "never" ? "session refused" : "") : startsAs(r, MISSING_API_TOKEN_REASON) ? "none saved" : r.startsWith(API_NOT_SIGNED_IN) ? r : "";
    // Other calls were accepted: a sign-in that failed elsewhere in the run is not why this one ended.
    const text = how === "ended" ? own : `${own}\n${said}`;
    return SIGN_IN_WHY.find((w) => w.seen.test(text))?.what;
}

/**
 * Whether the 401s of each run and account are the sign-in's or the call's. The call's ("refused"): other calls that refuse a visitor
 * accepted the same account, this one never did, and the calls that refuse are not the most of them. Otherwise the sign-in did not hold
 * ("ended" when it had worked, else "never"): those tests say nothing about the application, and neither does a "refuses a bad request"
 * check that passed only because every call to its address was answered 401. A test with a verified finding (`verified`) keeps its own word.
 */
export function judgeSignIn(tests: ApiTestRow[], verified: ReadonlySet<string> = new Set(), said: (t: ApiTestRow) => string = () => ""): void {
    const groups = new Map<string, ApiTestRow[]>();
    for (const t of tests) groups.set(`${t.jobId} ${t.account ?? ""}`, [...(groups.get(`${t.jobId} ${t.account ?? ""}`) ?? []), t]);
    for (const group of groups.values()) {
        const no = group.filter((t) => refused(t) && !verified.has(t.testId));
        if (!no.length) continue;
        // Seen in this run, not read from the API document: a document often marks its public calls as needing a sign-in too.
        const refusesVisitors = (t: ApiTestRow) => tests.some((a) => a.jobId === t.jobId && call(a) === call(t) && a.checks?.includes("auth") && a.result === "pass");
        const accepted = new Set(group.filter((t) => t.result === "pass" && t.auth !== "none" && /^2/.test(t.expectedStatus ?? "") && !t.checks?.includes("workflow") && refusesVisitors(t)).map((t) => keyOf(call(t))));
        const calls = new Set(no.map((t) => keyOf(judgedCall(t))));
        const own = accepted.size >= calls.size && ![...calls].some((c) => accepted.has(c));
        const how = own ? "refused" : accepted.size || no.some((t) => reasonOf(t).startsWith(TOKEN_STOPPED)) ? "ended" : "never";
        for (const t of no) {
            t.signIn = how;
            if (how === "refused") delete t.couldNotValidate;
            else {
                t.couldNotValidate = true;
                const why = signInWhy(t, how, said(t));
                if (why) t.signInWhy = why;
            }
        }
        if (own) continue;
        for (const t of group)
            if (t.result === "pass" && t.auth !== "none" && !/^2|^401$/.test(t.expectedStatus ?? "") && t.answered.length === 1 && t.answered[0] === 401) {
                Object.assign(t, { result: "fail", couldNotValidate: true, signIn: how, got: 401 });
                if (t.evidence) t.evidence.response = { statuses: [401], reason: "The call was answered 401 (not signed in) before the application looked at the request, so the check says nothing." };
            }
    }
}

const isPlural = (w: string) => /s$/.test(w) && !/(ss|us|is)$/.test(w);
const singular = (w: string) => (!isPlural(w) ? w : w.replace(/ies$/, "y").replace(/(ss|x|ch|sh)es$/, "$1").replace(/s$/, ""));
/** What a call does, in words: "Listing orders", "Opening one order", "Creating an order"; the call itself when its address does not say. */
export function callWords(c: string): string {
    const [method = "", path = ""] = c.split(" ");
    const segs = path.split("/").filter((s) => s && !/^(api|rest|v\d+)$/i.test(s));
    const isParam = (s: string | undefined) => !!s && /^[{:]|^\d+$/.test(s);
    const one = isParam(segs.at(-1));
    const at = segs.length - (one ? 2 : 1);
    const last = segs[at];
    if (!last || isParam(last) || !/^[a-z][\w-]*$/i.test(last)) return `The call ${c}`;
    const words = (s: string) => s.replace(/([a-z])([A-Z])/g, "$1 $2").replace(/[-_]/g, " ").toLowerCase();
    const before = segs[at - 1];
    const owner = before && !isParam(before) && /^[a-z][\w-]*$/i.test(before) ? `${singular(words(before))} ` : "";
    const many = `${owner}${words(last)}`;
    const single = `${owner}${singular(words(last))}`;
    if (method === "GET") return one ? `Opening one ${single}` : isPlural(words(last)) ? `Listing ${many}` : `Reading ${many}`;
    if (method === "POST" && !one && isPlural(words(last))) return `Creating ${/^[aeiou]/.test(single) ? "an" : "a"} ${single}`;
    if (one && (method === "PUT" || method === "PATCH")) return `Changing one ${single}`;
    if (one && method === "DELETE") return `Deleting one ${single}`;
    return `The call ${c}`;
}

const STATUS_WORDS: Record<number, string> = { 400: "a bad request", 401: "not signed in", 403: "not allowed", 404: "not found", 409: "a conflict", 422: "input it cannot use", 429: "too many calls" };
const statusWords = (s: number) => `HTTP ${s}${STATUS_WORDS[s] ? ` (${STATUS_WORDS[s]})` : s >= 500 ? " (a server error)" : ""}`;
const fits = (expected: string | null, got: number) => !expected || (/^\dxx$/.test(expected) ? expected[0] === String(got)[0] : expected === String(got));

/** Why one test failed: what its failures are put together by, worst first (`rank`), and how that reads. */
function cause(t: ApiTestRow): { key: string; rank: number; says: string; what: string; fix: string; differs?: string } {
    const got = t.got;
    const answers = `${t.expectedStatus ? `Expected HTTP ${t.expectedStatus}` : "Expected an answer without a server error"}${got === undefined ? "" : `, got ${statusWords(got)}`}.`;
    if (t.checks?.includes("auth") && is2xx(got)) return { key: "open", rank: 0, says: "works without signing in", what: "Anyone who knows the address gets an answer, although the call should need a sign-in.", fix: "Refuse this call for a visitor who is not signed in. If it is meant to be public, say so in the API document." };
    if (got !== undefined && got >= 500) return { key: "server", rank: 1, says: "fails with a server error", what: `The application broke while answering instead of giving a result. ${answers}`, fix: "Look in the server’s log for this call at the time of the run: it says which code failed." };
    if (t.contract === "differs") return { key: "document", rank: 4, says: "answers differently from the API document", what: "A program that relies on the document can break on this answer. What differs:", differs: (t.contractNote || "see the details").replace(/\.$/, ""), fix: "Correct the answer, or the API document if the answer is right." };
    if (t.expectedStatus === "429" && is2xx(got)) return { key: "limit", rank: 1, says: "is not stopped after too many tries", what: `Someone can keep trying without being held back, for example to guess a password. ${answers}`, fix: "Refuse more calls for a while after too many tries." };
    if (/^4/.test(t.expectedStatus ?? "") && is2xx(got))
        return t.checks?.includes("not-found")
            ? { key: "unknown", rank: 3, says: "answers for something that does not exist", what: `An unknown id gets a normal answer, so a caller cannot tell it is wrong. ${answers}`, fix: "Answer “not found” for an id that does not exist." }
            : { key: "accepts", rank: 3, says: "accepts a request it should refuse", what: `A wrong request is taken as a good one, so bad data can get in. ${answers}`, fix: "Check the request before using it, and refuse it with a clear message." };
    if (got !== undefined && !fits(t.expectedStatus, got)) {
        const says = /^4/.test(t.expectedStatus ?? "") ? "refuses a request in another way than expected" : got === 401 || got === 403 ? "is refused" : got === 404 ? "is not found" : got === 429 ? "is refused after too many calls" : got >= 400 ? "turns down a valid request" : "gives an unexpected answer";
        return { key: `status ${got}`, rank: 2, says, what: answers, fix: "Compare the call in the details with the API document: correct the application, or the document if the answer is right." };
    }
    return { key: `other ${reasonOf(t).slice(0, 200)}`, rank: 3, says: "gives a wrong answer", what: `The call was answered, but a check of the answer failed. ${plainFailure(reasonOf(t)).plain.split("\n")[0]!.slice(0, 300)}`.trim(), fix: "Compare the answer in the details with the API document and the requirement." };
}

/** The failures as problems, worst first; a verified finding of a test that is not in the list any more (an older run's) is one of its own. */
export function problemsOf(tests: readonly ApiTestRow[], findings: readonly ApiFinding[]): ApiProblem[] {
    const out = new Map<string, ApiProblem & { rank: number; differs?: string[] }>();
    const byTest = new Map<string, ApiFinding[]>();
    for (const f of findings) byTest.set(f.testId, [...(byTest.get(f.testId) ?? []), f]);
    const worse = (a: string | null, b: string | null) => (rankOf(a) <= rankOf(b) ? a : b);
    const add = (key: string, p: Omit<ApiProblem, "id" | "calls" | "testIds" | "findingIds" | "severity"> & { rank: number }, c: string, t?: ApiTestRow, fs: ApiFinding[] = [], differs?: string) => {
        const g = out.get(key) ?? { ...p, id: key, calls: [], testIds: [], findingIds: [], severity: null };
        if (!g.calls.includes(c)) g.calls.push(c);
        if (differs && !g.differs?.includes(differs)) g.differs = [...(g.differs ?? []), differs];
        if (t) g.testIds.push(t.testId);
        for (const f of fs) {
            g.findingIds.push(f.id);
            g.severity = worse(g.severity, f.severity);
        }
        out.set(key, g);
    };
    for (const t of tests) {
        if (t.result !== "fail") continue;
        const c = judgedCall(t);
        const fs = byTest.get(t.testId) ?? [];
        if (t.signIn === "ended" || t.signIn === "never") {
            add("sign-in", { kind: "sign-in", rank: 0, title: "", what: "", fix: "" }, c, t);
            continue;
        }
        const kind = fs.length ? "problem" : t.dismissed ? "dismissed" : t.toReview ? "review" : t.couldNotValidate ? "unclear" : "problem";
        if (t.signIn === "refused") {
            add(`${kind} refused`, { kind, rank: 2, title: "", what: kind === "dismissed" ? t.dismissed! : `Other calls that need a sign-in accepted the same account in this run, so the account was signed in.${kind === "review" ? ` ${t.toReview}` : ""}`, fix: "If this account should be allowed, correct the sign-in check of this call. If not, answer “not allowed” (HTTP 403) instead of “not signed in”, and test it with an account that is allowed." }, c, t, fs);
            continue;
        }
        const why = cause(t);
        add(`${kind} ${keyOf(c)} ${why.key}`, { kind, rank: why.rank, title: `${callWords(c)} ${why.says}`, what: kind === "dismissed" ? t.dismissed! : kind === "review" ? `${why.what} ${t.toReview}` : why.what, fix: why.fix }, c, t, fs, kind === "dismissed" ? undefined : why.differs);
    }
    for (const g of out.values()) {
        if (g.differs) g.what = g.what.replace("What differs:", `What differs: ${g.differs.join("; ")}.`);
        if (g.id === "sign-in") Object.assign(g, signInWords(tests.filter((t) => g.testIds.includes(t.testId))));
        else if (g.id.endsWith(" refused")) g.title = g.calls.length === 1 ? `${callWords(g.calls[0]!)} refuses the signed-in test account` : `${g.calls.length} API calls refuse the signed-in test account`;
    }
    const shown = new Set(tests.map((t) => t.testId));
    for (const f of findings) if (!shown.has(f.testId)) add(`finding ${f.id}`, { kind: "problem", rank: 2, title: f.title, what: `Found in an earlier run. ${f.observed}`, fix: `Expected: ${f.expected}` }, f.endpoint ?? f.title, undefined, [f]);
    return [...out.values()].sort((a, b) => rankOf(a.severity) - rankOf(b.severity) || a.rank - b.rank || a.title.localeCompare(b.title)).map(({ rank: _rank, differs: _differs, ...p }) => p);
}
const rankOf = (s: string | null) => ((i) => (i < 0 ? SEVERITIES.length : i))((SEVERITIES as readonly string[]).indexOf(s ?? ""));

function signInWords(ts: ApiTestRow[]): Pick<ApiProblem, "title" | "what" | "fix"> {
    const n = `${ts.length} ${ts.length === 1 ? "call" : "calls"} answered ${ts.some((t) => t.got === 403) ? "401 or 403" : "401"}`;
    const why = SIGN_IN_WHY.filter((w) => ts.some((t) => t.signInWhy === w.what));
    const none = why.length === 1 && why[0]!.what === NONE_SAVED;
    return {
        title: none ? `No sign-in is saved for the API (${n})` : ts.some((t) => t.signIn === "ended") ? `The test account was signed out during the run (${n})` : `The test account was not signed in (${n})`,
        what: `${why.length ? why.map((w) => w.what).join(" ") : "We could not tell why."} These calls were not really tested, so this says nothing about the application itself.`,
        fix: why.length ? [...new Set(why.map((w) => w.fix))].join(" ") : "Check that the test account can still sign in, or save a new API token, both in Settings → Sign-in. Then run the agent again.",
    };
}

/** The result in one sentence: how many problems, in how many API calls. */
export function apiTitle(tests: readonly ApiTestRow[], problems: readonly ApiProblem[]): string {
    const of = (k: ApiProblem["kind"]) => problems.filter((p) => p.kind === k);
    const bad = of("problem");
    const s = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;
    if (bad.length) {
        const calls = new Set(bad.flatMap((p) => p.calls.map(keyOf))).size;
        const more = of("review").length ? `, ${of("review").length} more to check` : "";
        return `${calls === bad.length ? `${s(calls, "API call")} ${calls === 1 ? "has" : "have"} a problem` : `${s(bad.length, "problem")} in ${s(calls, "API call")}`}${more}`;
    }
    if (!tests.length) return "No API call was tested";
    if (of("review").length) return `${s(of("review").length, "thing")} to check`;
    if (of("sign-in").length) return "Not fully tested: the sign-in did not work";
    if (of("unclear").length) return `No problem found, ${s(of("unclear").length, "check")} without a clear answer`;
    return tests.some((t) => t.result === "pass") || of("dismissed").length ? "Nothing to fix" : "No result yet";
}
