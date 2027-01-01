/**
 * The report's analysis (report-quality RQ-A, CONTRACT.md §4): what the findings of one agent's report have in common, what that likely
 * means, and what to do first. Pure and deterministic: it reads the AgentReport the composer built (this agent's runs only) and adds
 * claims; it never adds an EvidenceRef, never changes a finding's state, severity or confidence, and cites only refs already in
 * `r.evidence`.
 *
 * A pattern needs at least two findings that share something concrete the report already holds:
 *   - the same resource: an endpoint or page path with its ids taken out (`GET /api/orders/ord-1000` and `/orders/ord-1001` are both
 *     `orders/{id}`); a page and an API call of the same resource is a cross-layer pattern;
 *   - the same kind of defect, read from the finding's own words (access to another account's records, input the server accepts that the
 *     requirement refuses, a server error, simultaneous requests, stored data that breaks a stated rule, a response that differs from the
 *     API document, data exposure);
 *   - the same rule (an axe rule or check id an evidence ref names).
 * Each pattern says what was seen (observation, with the members' evidence), what it most likely means (hypothesis, with its basis: never
 * stated as fact) and what to do (recommendation, naming the endpoints, pages or rule). Findings in no pattern get an impact and, when
 * verified and serious, a recommendation from their own expected and actual result. Nothing here is generic: every sentence names this
 * report's findings, resources, rules or runs, and a theme with nothing concrete to name says nothing.
 */
import { claim, SEV_RANK, type AgentReport, type Claim, type EvidenceRef, type ReportFinding, type ReportSection } from "./agent-report.js";
import { counted } from "./writing.js";

export interface Analysis {
    sections: ReportSection[];
    recommendations: Claim[];
    /** Why each finding matters, by ReportFinding id: a hypothesis built from its kind of defect and what it affects. */
    findingImpact: Record<string, Claim>;
}

export type Theme = "role" | "access" | "session" | "injection" | "exposure" | "concurrency" | "stored-data" | "server-error" | "validation" | "contract" | "rule";

const MAX_REFS = 8;

// ── reading a finding ───────────────────────────────────────────────────────────────────────────────────────────────────────────

/**
 * The finding's own words: its title, claims and 13-field title/expected/actual. Never its evidence: a test's set-up requests (sign up,
 * add to cart) are in every finding's evidence and would join unrelated findings into one "pattern".
 */
function wordsOf(f: ReportFinding): string {
    const fields = f.fields ? ["title", "expected", "actual"].flatMap((k) => f.fields![k] ?? []) : [];
    return [f.title, ...f.claims.map((c) => c.text), ...fields].join("\n");
}
/** What the finding is about, for its resources: what it affects, else its title alone (the expected/actual text names set-up calls too). */
const aboutOf = (f: ReportFinding) => (f.affected.length ? f.affected : [f.title, f.fields?.title?.[0] ?? ""]);

// An /admin address is a role problem only with words about who got in: a layout or wording finding on an /admin page is not.
const THEME_RULES: Array<[Exclude<Theme, "rule">, RegExp]> = [
    ["role", /\b(?:gave its own account the role|the role [“"]|admin(?:istrator)? (?:page|function|only)|lesser role|privilege)|\b(?:manager|viewer|member)[”"]? user can (?:call|open)\b|^(?=[\s\S]*\/admin\b)(?=[\s\S]*\b(?:can (?:call|open|read|reach|use|change|delete)|40[13]|allowed|permissions?)\b)/i],
    ["session", /\b(?:signed out|signing out|session cookies?|old session|failed sign-ins?|lockout|locked out|too many failed)\b/i],
    ["injection", /\b(?:shown as text|script tag|onerror|<script|markup|literal characters|injection|escaped)\b/i],
    ["access", /\b(?:belongs? to the|a record (?:of|listed for)|record of [“"]|another (?:user|account|customer)'?s?|lesser account|cannot (?:read|open|change|delete) a record|access (?:check|control)|IDOR|without signing in can)\b/i],
    ["exposure", /\b(?:holds no|returns no|exposes?|leaks?)\b[^\n]{0,40}\b(?:password|token|secret|hash|credential)/i],
    ["concurrency", /\b(?:concurren\w*|at once|in parallel|race condition|simultaneous\w*)\b/i],
    ["stored-data", /\b(?:requirement [\d.]+ holds|stored data|database check|orphans?|unchanged by the refused write|a refused write changes nothing|documented states|holds after each write)\b/i],
    ["server-error", /\b(?:got|answered|returned|status|HTTP|→|->)\s*5\d\d\b|\b5\d\d (?:Internal|Server Error)/i],
    ["contract", /\bexpected (?:integer|string|number|boolean|object|array|null), got\b|\bcontract (?:differs|check)|\bdiffers from the (?:API )?document|\bschema\b/i],
    ["validation", /\b(?:rejects?|refuses?|refused with the documented|is refused)\b|\b(?:expected|documented HTTP) 4\d\d\b|\bgot 2\d\d, expected 4\d\d\b|\binvalid\b|\bnot an email\b|\blonger than\b|\babove its maximum\b|\bbelow its minimum\b/i],
];

/** The kinds of defect a finding's own words show (several at once: a validation check that got a 500 is both). */
export function themesOf(f: ReportFinding): Theme[] {
    const words = wordsOf(f);
    const said = (k: "expected" | "actual") => (f.fields?.[k] ?? []).join(" ");
    // A call that should have worked and was refused is open to nobody it should not be.
    const refused = /\b2\d\d\b/.test(said("expected")) && !/\b4\d\d\b/.test(said("expected")) && /\b40[13]\b/.test(said("actual"));
    const out = THEME_RULES.filter(([t, re]) => re.test(words) && !(refused && (t === "role" || t === "access"))).map(([t]) => t);
    // A call answered without credentials is open to anyone, not a wrong input that was accepted.
    if (/\bwithout credentials\b/i.test(f.title)) return out.filter((t) => t !== "validation");
    // "Refused" in an access, session, concurrency or stored-data check is that check's own expectation, not an input rule; a role check
    // is an access check of a function, not of one record.
    const own = out.includes("role") ? out.filter((t) => t !== "access") : out;
    return own.some((t) => ["role", "access", "session", "injection", "concurrency", "stored-data"].includes(t)) ? own.filter((t) => t !== "validation") : own;
}

/** A path segment that is an id: digits, a uuid, a template placeholder; never `v1` of a versioned API. */
const isIdSegment = (s: string) => /^(?:\{[^}]*\}|:\w+|\[[^\]]*\])$/.test(s) || (!/^v\d+$/i.test(s) && /\d/.test(s) && /^[\w.-]+$/.test(s));

export interface Resource {
    /** `orders/{id}`: the path without its ids, query, an `api` prefix or a version; what a page and its API share. */
    key: string;
    /** `GET /api/orders/{id}` or `/orders/{id}` as shown to the reader. */
    shown: string;
    layer: "api" | "page";
}

/** Each endpoint or page path a string names ("GET /api/orders/ord-1000 → 200", "/orders/ord-1001", "https://shop.test/cart?x=1"). */
export function resourcesIn(text: string): Resource[] {
    const out = new Map<string, Resource>();
    // A path starts a word (never the `/b` of `</b>`, nor the middle of `a/b`).
    const re = /(?:\b(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\s+)?(?:https?:\/\/[^/\s]+)?(?<![<\w/])(\/[\w\-./{}:[\]%]*)/g;
    for (const m of text.matchAll(re)) {
        const raw = m[2]!.split(/[?#]/)[0]!.replace(/[.,;:)\]]+$/, "");
        const segs = raw.split("/").filter(Boolean);
        if (!segs.length || segs.some((s) => s.length > 60)) continue;
        const tpl = segs.map((s) => (isIdSegment(s) ? "{id}" : s));
        const api = m[1] !== undefined || tpl[0] === "api";
        const core = tpl.filter((s, i) => !(i === 0 && s === "api") && !/^v\d+$/i.test(s));
        if (!core.length || core.every((s) => s === "{id}")) continue;
        const shown = `${m[1] ? `${m[1]} ` : ""}/${tpl.join("/")}`;
        out.set(`${shown}`, { key: core.join("/"), shown, layer: api ? "api" : "page" });
    }
    return [...out.values()];
}

function resourcesOf(f: ReportFinding): Resource[] {
    const seen = new Map<string, Resource>();
    for (const r of aboutOf(f).flatMap(resourcesIn)) seen.set(r.shown, r);
    return [...seen.values()];
}

/** The rule or check ids its axe-rule / check evidence names ("color-contrast"). */
function rulesOf(f: ReportFinding, refs: ReadonlyMap<string, EvidenceRef>): string[] {
    const ids = f.evidence.map((id) => refs.get(id)).filter((e): e is EvidenceRef => !!e && e.kind === "axe-rule");
    return [...new Set(ids.map((e) => /^[a-z][a-z0-9-]{2,60}/.exec(e.excerpt ?? e.label)?.[0] ?? "").filter(Boolean))];
}

// ── patterns ───────────────────────────────────────────────────────────────────────────────────────────────────────────────────

export interface Pattern {
    id: string;
    kind: "theme" | "resource" | "rule";
    theme?: Theme;
    /** The resource key or rule id the members share. */
    key?: string;
    members: ReportFinding[];
    resources: Resource[];
    /** A theme pattern whose members are exactly a page and its API failing alike: that resource's key (the cross-layer reading). */
    crossLayer?: string;
}

const worst = (fs: readonly ReportFinding[]) => Math.min(...fs.map((f) => (f.severity ? SEV_RANK[f.severity] : 4)));
const quote = (s: string, max = 90) => {
    const t = s.replace(/^Failed:\s*/, "");
    return `“${(t.length > max ? `${t.slice(0, max - 1)}…` : t).replace(/[.\s]+$/, "")}”`;
};
const listOf = (items: readonly string[], max = 4) => {
    const shown = items.slice(0, max);
    const more = items.length - shown.length;
    const head = shown.length > 1 ? `${shown.slice(0, -1).join(", ")} and ${shown.at(-1)}` : (shown[0] ?? "");
    return more > 0 ? `${shown.join(", ")} and ${more} more` : head;
};

/** The patterns of a report's findings, most important first; a member set already explained by a more specific pattern is not repeated. */
export function patternsOf(findings: readonly ReportFinding[], refs: ReadonlyMap<string, EvidenceRef>): Pattern[] {
    const res = new Map(findings.map((f) => [f.id, resourcesOf(f)]));
    const groups: Pattern[] = [];
    const byTheme = new Map<Theme, ReportFinding[]>();
    for (const f of findings) for (const t of themesOf(f)) byTheme.set(t, [...(byTheme.get(t) ?? []), f]);
    for (const [theme, members] of byTheme) if (members.length >= 2) groups.push({ id: `theme:${theme}`, kind: "theme", theme, members, resources: uniq(members.flatMap((m) => res.get(m.id)!)) });

    const byResource = new Map<string, ReportFinding[]>();
    for (const f of findings) for (const k of new Set(res.get(f.id)!.map((r) => r.key))) byResource.set(k, [...(byResource.get(k) ?? []), f]);
    for (const [key, members] of byResource)
        if (members.length >= 2) groups.push({ id: `resource:${key}`, kind: "resource", key, members, resources: uniq(members.flatMap((m) => res.get(m.id)!.filter((r) => r.key === key))) });

    const byRule = new Map<string, ReportFinding[]>();
    for (const f of findings) for (const rule of rulesOf(f, refs)) byRule.set(rule, [...(byRule.get(rule) ?? []), f]);
    for (const [key, members] of byRule) if (members.length >= 2) groups.push({ id: `rule:${key}`, kind: "rule", theme: "rule", key, members, resources: uniq(members.flatMap((m) => res.get(m.id)!)) });

    // A resource pattern whose members one theme pattern already holds says nothing new, unless it joins a page and its API.
    const sameSet = (a: Pattern, b: Pattern) => a.members.length === b.members.length && a.members.every((m) => b.members.includes(m));
    // A same-layer resource pattern inside one theme pattern says nothing new either.
    const within = (a: Pattern, b: Pattern) => a.members.every((m) => b.members.includes(m));
    const kept = groups.filter((g) => {
        if (g.kind !== "resource") return true;
        const crossLayer = new Set(g.resources.map((r) => r.layer)).size > 1;
        if (!crossLayer) return !groups.some((o) => o.kind !== "resource" && within(g, o));
        const same = groups.find((o) => o.kind !== "resource" && sameSet(o, g));
        if (same) same.crossLayer = g.key;
        return !same;
    });
    const rank = (p: Pattern) => [worst(p.members), -p.members.filter((m) => m.verified).length, -p.members.length] as const;
    return kept.sort((a, b) => {
        const x = rank(a);
        const y = rank(b);
        return x[0] - y[0] || x[1] - y[1] || x[2] - y[2] || a.id.localeCompare(b.id);
    });
}

function uniq(rs: Resource[]): Resource[] {
    const m = new Map<string, Resource>();
    for (const r of rs) m.set(r.shown, r);
    return [...m.values()].sort((a, b) => a.shown.localeCompare(b.shown));
}

// ── wording (each sentence names what this report holds) ─────────────────────────────────────────────────────────────────────

const THEME_SEEN: Record<Theme, string> = {
    role: "concern an account reaching a function its role should not have",
    access: "concern reaching records of another account",
    session: "concern sign-in and session handling",
    injection: "concern typed markup that the page runs instead of showing it as text",
    exposure: "concern data an answer should not contain",
    concurrency: "concern requests sent at the same time",
    "stored-data": "concern what the application stored after a write",
    "server-error": "got a server error (HTTP 5xx) instead of an answer",
    validation: "concern input the application accepted although the requirement refuses it",
    contract: "concern answers that differ from the API document",
    rule: "break the same rule",
};

/** What the pattern most likely means; undefined when the evidence does not support saying more than what was seen. */
function hypothesisOf(p: Pattern): { text: string; basis: string } | undefined {
    const api = p.resources.filter((r) => r.layer === "api").map((r) => r.shown);
    const pages = p.resources.filter((r) => r.layer === "page").map((r) => r.shown);
    const n = p.members.length;
    const verified = p.members.filter((m) => m.verified).length;
    const basis = `${counted(n, "finding")} share it${verified ? `, ${verified} verified` : ""}`;
    if (p.kind === "resource") {
        if (!api.length || !pages.length) return undefined;
        return {
            text: `The same problem shows on the page (${listOf(pages)}) and in the API (${listOf(api)}), so it most likely sits in the server code behind ${p.key}, not in the page: fixing the API should fix both.`,
            basis: `${basis}; the page and the API call of the same resource fail the same way`,
        };
    }
    const where = api.length ? listOf(api) : pages.length ? listOf(pages) : "";
    switch (p.theme) {
        case "access":
            return where
                ? { text: `The server most likely does not check that a record belongs to the signed-in account before returning it on ${where}; the check is missing for this resource, not for one account.`, basis }
                : undefined;
        case "validation":
            return api.length >= 2 || where
                ? {
                      text: `Server-side input checks are most likely missing or incomplete on ${where}: the application accepts what the requirement refuses${api.length >= 2 ? ` on ${counted(api.length, "endpoint")}, which points to a shared gap rather than one forgotten rule` : ""}.`,
                      basis,
                  }
                : undefined;
        case "server-error":
            return where ? { text: `Input or state that the code does not handle reaches ${where} and fails there instead of being refused with a 4xx answer.`, basis } : undefined;
        case "role":
            return where ? { text: `The server most likely checks only that someone is signed in, not their role, on ${where}: the role check is missing on the server, whatever the page hides.`, basis } : undefined;
        case "session":
            return where ? { text: `Sign-in protection on ${where} is most likely enforced in one place only (the page or one endpoint), so the session or attempt rule is not applied on the server.`, basis } : undefined;
        case "injection":
            return { text: `Typed text most likely reaches the page as markup without escaping${where ? ` (${where})` : ""}; the same rendering path is likely shared, so one escaping fix may cover each finding.`, basis };
        case "concurrency":
            return where ? { text: `${where} most likely ${api.length > 1 ? "have" : "has"} no idempotency key, lock or unique constraint, so simultaneous identical requests each succeed.`, basis } : undefined;
        case "stored-data":
            return where ? { text: `The values the server stores or computes after a write on ${where} break the stated rules; the calculation or the write itself is the likely place to look, not the page.`, basis } : undefined;
        case "contract":
            return where ? { text: `The API document and the implementation of ${where} have drifted apart; either the document or the code is out of date.`, basis } : undefined;
        case "exposure":
            return where ? { text: `The answers of ${where} most likely serialise the whole stored record instead of a chosen set of fields.`, basis } : undefined;
        case "rule":
            return {
                text: `The same rule (${p.key}) fails on ${counted(n, "page")}${pages.length ? ` (${listOf(pages)})` : ""}; a shared component, template or style most likely causes it, so one fix may clear all of them.`,
                basis,
            };
        default:
            return undefined;
    }
}

function recommendationOf(p: Pattern): string | undefined {
    const api = p.resources.filter((r) => r.layer === "api").map((r) => r.shown);
    const where = listOf(api.length ? api : p.resources.map((r) => r.shown), 5);
    if (!where && p.theme !== "rule") return undefined;
    const tests = `then run ${p.members.length === 2 ? "both" : `all ${p.members.length}`} affected tests again`;
    switch (p.kind === "resource" ? "resource" : p.theme) {
        case "resource":
            // Only a page and its API failing alike says where the fix belongs; findings that merely share a resource say nothing more.
            return new Set(p.resources.map((r) => r.layer)).size > 1 ? `Fix ${p.key} in the server first and re-check the page afterwards; ${tests}.` : undefined;
        case "role":
            return `Check the account's role on the server for ${where} (answer 403 to roles without it), not only in the page; ${tests}.`;
        case "session":
            return `Enforce the sign-in rule on the server for ${where} (end the session on sign-out, count failed sign-ins per account); ${tests}.`;
        case "injection":
            return `Escape typed text where it is rendered${where ? ` (${where})` : ""} and do not build markup from it; ${tests}.`;
        case "access":
            return `Add an ownership check to ${where} (answer 403 or 404 when the record is not the signed-in account's), and add it once for the resource rather than per page; ${tests}.`;
        case "validation":
            return `Add server-side checks for the refused inputs on ${where}, answering the documented 4xx status; ${tests}.`;
        case "server-error":
            return `Find the unhandled case behind the 5xx on ${where} in the server log for the run's time and answer it with a 4xx; ${tests}.`;
        case "concurrency":
            return `Make ${where} safe to repeat (an idempotency key, a lock or a unique constraint) and confirm that only one of the simultaneous requests succeeds; ${tests}.`;
        case "stored-data":
            return `Compare the stored values after each write on ${where} with the cited requirements and correct the calculation or write; ${tests}.`;
        case "contract":
            return `Decide whether the API document or the implementation of ${where} is right, and change the other; ${tests}.`;
        case "exposure":
            return `Return only the fields a client needs from ${where}, and remove secret fields from the answer; ${tests}.`;
        case "rule":
            return `Fix the ${p.key} rule in the shared component or style the affected pages use, then check every listed page again.`;
        default:
            return undefined;
    }
}

const IMPACT: Record<Theme, (affected: string, title: string) => string> = {
    role: (a) => `An account can use a function its role should not have${a ? ` (${a})` : ""}: what the role limits protect is open to more people.`,
    session: (a) => `Sign-in protection does not hold${a ? ` on ${a}` : ""}: an old session or repeated guesses can still get in.`,
    injection: (a) => `Text typed by one user is run as markup${a ? ` on ${a}` : ""}: a script in a note or field could run in another user's browser.`,
    access: (a) => `Records of one account can be reached by another${a ? ` through ${a}` : ""}: anyone with an account could read or change data that is not theirs.`,
    exposure: (a) => `${a ? `${a} returns` : "An answer returns"} data that should stay on the server; anyone who can make the request can collect it.`,
    concurrency: (a) => `A repeated or double-clicked request can act twice${a ? ` on ${a}` : ""}: duplicate orders, payments or records are possible.`,
    "stored-data": (a, title) => {
        // The rule the finding's own check names ("requirement 3.9", or the field it broke) makes the sentence this finding's.
        const req = /\brequirement (\d+(?:\.\d+)*)/i.exec(title)?.[1];
        const field = /"([^"]{1,40})"/.exec(title)?.[1];
        const rule = req ? `requirement ${req}` : field ? `a stated rule for “${field}”` : "a stated rule";
        return `The stored data${a ? ` behind ${a}` : ""} breaks ${rule}, so what customers and later steps see can be wrong even when the page looks right.`;
    },
    "server-error": (a) => `${a ? `${a} fails` : "The request fails"} with a server error: the user gets no useful message and the action does not complete.`,
    validation: (a, title) => {
        // The input the finding's own check sent ("POST /api/notes: rejects an invalid type for "title"") makes the sentence this finding's.
        const input = /:\s*rejects (.{3,120})$/.exec(title)?.[1]?.replace(/[.\s]+$/, "");
        return input && a
            ? `${a} accepts ${input}, which the requirement refuses, so invalid data can be stored and break later steps.`
            : `Input the requirement refuses is accepted${a ? ` by ${a}` : ""}, so invalid data can be stored and break later steps.`;
    },
    contract: (a) => `Clients built from the API document can misread ${a || "the answer"}, because it differs from what the document says.`,
    rule: (a) => `People using assistive technology can be blocked${a ? ` on ${a}` : ""}.`,
};

// ── the analysis ───────────────────────────────────────────────────────────────────────────────────────────────────────────────

export function analyse(r: AgentReport): Analysis {
    const refs = new Map(r.evidence.map((e) => [e.id, e]));
    const own = (ids: readonly string[]) => [...new Set(ids.filter((id) => refs.has(id)))];
    const refsOf = (fs: readonly ReportFinding[]) => own(fs.flatMap((f) => f.evidence)).slice(0, MAX_REFS);
    const findings = r.findings;
    const patterns = patternsOf(findings, refs);

    const claims: Claim[] = [];
    const recommendations: Claim[] = [];
    const rows: NonNullable<ReportSection["table"]>["rows"] = [];
    for (const p of patterns) {
        const ev = refsOf(p.members);
        const titles = p.members.map((m) => quote(m.title, 70));
        const seen = p.kind === "resource" ? `are about ${p.key}` : THEME_SEEN[p.theme!];
        const where = p.resources.length ? ` (${listOf(p.resources.map((x) => x.shown), 5)})` : "";
        if (!ev.length) continue; // an observation needs evidence; the members carry none in this report
        claims.push(claim("observation", `${counted(p.members.length, "finding")} ${seen}${where}: ${listOf(titles, 3)}.`, ev, "rules", p.kind === "rule" ? `rule ${p.key} in each member's evidence` : undefined));
        const h = hypothesisOf(p);
        if (h) claims.push(claim("hypothesis", h.text, ev, "rules", h.basis));
        const layered = p.crossLayer ? hypothesisOf({ ...p, kind: "resource", key: p.crossLayer, resources: p.resources.filter((x) => x.key === p.crossLayer) }) : undefined;
        if (layered) claims.push(claim("hypothesis", layered.text, ev, "rules", layered.basis));
        const rec = recommendationOf(p);
        if (rec) recommendations.push({ ...claim("recommendation", rec, ev, "rules", `${p.id}; worst severity ${worstWord(p.members)}`), findingIds: p.members.map((m) => m.id) });
        rows.push({
            cells: { pattern: p.kind === "resource" ? `Same resource: ${p.key}` : p.kind === "rule" ? `Same rule: ${p.key}` : label(p.theme!), findings: p.members.length, verified: p.members.filter((m) => m.verified).length, worst: worstWord(p.members), where: listOf(p.resources.map((x) => x.shown), 3) || "—" },
            evidence: ev,
            tone: worst(p.members) <= 1 ? "bad" : "warn",
        });
    }

    // Serious, verified findings no pattern covers: their own expected and actual result, named.
    const inPattern = new Set(patterns.flatMap((p) => p.members.map((m) => m.id)));
    for (const f of [...findings].sort(bySeverity)) {
        if (inPattern.has(f.id) || !f.verified || !f.severity || SEV_RANK[f.severity] > 1) continue;
        const ev = own(f.evidence);
        const expected = f.fields?.expected?.[0];
        const where = f.affected[0] ?? resourcesOf(f)[0]?.shown;
        if (!ev.length || !expected) continue;
        const want = expected.replace(/\s*\(source: [^)]*\)\s*$/, "").replace(/\s*\((?:\d+|undefined|null)\)/g, "").replace(/[.\s]+$/, "");
        const text = `Fix ${quote(f.title, 80)}${where ? ` on ${where}` : ""} so that it meets the expected result: ${want}.`;
        if (!recommendations.some((c) => c.text === text)) recommendations.push({ ...claim("recommendation", text, ev, "rules", `${f.severity}, ${f.stateLabel ?? "verified"}`), findingIds: [f.id] });
    }

    const findingImpact: Record<string, Claim> = {};
    for (const f of findings) {
        const themes = themesOf(f);
        const theme = themes[0] ?? (rulesOf(f, refs).length ? ("rule" as const) : undefined);
        const ev = own(f.evidence);
        if (!theme || !ev.length) continue;
        const affected = listOf(f.affected.length ? f.affected : resourcesOf(f).map((x) => x.shown), 3);
        const more = themes.includes("server-error") && theme !== "server-error" ? " It also failed with a server error, so the request does not complete." : "";
        findingImpact[f.id] = claim("hypothesis", `${IMPACT[theme](affected, f.title)}${more}`, ev, "rules", `${label(theme)} read from the finding's own result${f.severity ? `; severity ${f.severity}${f.severityBasis ? ` (${f.severityBasis})` : ""}` : ""}`);
    }

    const sections: ReportSection[] = [];
    if (claims.length)
        sections.push({
            id: "analysis-patterns",
            kind: "analysis",
            title: "What the findings have in common",
            claims,
            table: {
                columns: [
                    { key: "pattern", label: "Pattern" },
                    { key: "findings", label: "Findings", align: "right" },
                    { key: "verified", label: "Verified", align: "right" },
                    { key: "worst", label: "Worst severity" },
                    { key: "where", label: "Where" },
                ],
                rows,
                note: "A pattern is two or more findings of this report that share a resource, a kind of defect or a rule. The likely causes are hypotheses from that, not confirmed causes.",
            },
        });
    const across = acrossRuns(r, refs);
    if (across) sections.push(across);
    return { sections, recommendations, findingImpact };
}

const bySeverity = (a: ReportFinding, b: ReportFinding) => (a.severity ? SEV_RANK[a.severity] : 4) - (b.severity ? SEV_RANK[b.severity] : 4);
const worstWord = (fs: readonly ReportFinding[]) => (["critical", "high", "medium", "low"] as const)[worst(fs)] ?? "not rated";
const label = (t: Theme) =>
    ({ role: "Functions beyond an account's role", session: "Sign-in and sessions", injection: "Typed markup runs on the page", access: "Access to other accounts' records", exposure: "Data in answers that should not be there", concurrency: "Simultaneous requests", "stored-data": "Stored data breaks a stated rule", "server-error": "Server errors", validation: "Input accepted that should be refused", contract: "Answers differ from the API document", rule: "Same rule" })[t];

/**
 * With several runs in scope: which findings the newest run has evidence for and which only older runs have. "No evidence from the newest
 * run" is said as such, never "fixed": the newest run may not have checked it.
 */
function acrossRuns(r: AgentReport, refs: ReadonlyMap<string, EvidenceRef>): ReportSection | undefined {
    if (r.scope.runs.length < 2) return undefined;
    const newest = [...r.scope.runs].sort((a, b) => b.number - a.number)[0]!;
    const runsOf = (f: ReportFinding) => new Set(f.evidence.map((id) => refs.get(id)?.jobId).filter((j): j is string => !!j));
    const withRuns = r.findings.map((f) => ({ f, runs: runsOf(f) })).filter((x) => x.runs.size);
    const inNewest = withRuns.filter((x) => x.runs.has(newest.jobId));
    const olderOnly = withRuns.filter((x) => !x.runs.has(newest.jobId));
    const repeated = withRuns.filter((x) => x.runs.size >= 2);
    const claims: Claim[] = [];
    const ev = (xs: typeof withRuns) => [...new Set(xs.flatMap((x) => x.f.evidence.filter((id) => refs.has(id))))].slice(0, MAX_REFS);
    if (repeated.length) claims.push(claim("observation", `${counted(repeated.length, "finding")} came back in more than one run: ${listOf(repeated.map((x) => quote(x.f.title, 60)), 3)}.`, ev(repeated)));
    if (olderOnly.length && inNewest.length)
        claims.push(claim("observation", `Run ${newest.number} has evidence for ${counted(inNewest.length, "finding")}; ${counted(olderOnly.length, "finding")} ${olderOnly.length === 1 ? "has" : "have"} evidence only from earlier runs (${listOf(olderOnly.map((x) => quote(x.f.title, 60)), 3)}). Run ${newest.number} may not have checked ${olderOnly.length === 1 ? "it" : "them"}, so this does not show a fix.`, ev(olderOnly)));
    return claims.length ? { id: "analysis-runs", kind: "analysis", title: "Across runs", claims } : undefined;
}
