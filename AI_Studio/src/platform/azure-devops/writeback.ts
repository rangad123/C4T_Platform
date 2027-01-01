/**
 * What one triage writes back to the Azure DevOps work item: a JSON patch (the client tests /rev first) and one Markdown comment. People stay in
 * control: the original title, description and repro steps are kept verbatim under the improved ones (the title in the description), a field the reporter left empty is only
 * listed as missing, existing tags and links are kept, and State is never touched. Severity and Priority are suggestions in the comment, unless
 * the connection lets the AI set them (fieldSets: only when it is sure enough, and never over a person's change).
 */
import type { AnalyseResult, AnalysedMatch, AnalysedRecommendation } from "../triage/analyse.js";
import type { BugRewrite } from "../triage/rewrite.js";
import type { MatchKind } from "../triage/types.js";
import { ADO_PRIORITY, ADO_SEVERITY, linkedId, ORIGINAL_REPORT, ORIGINAL_STEPS, ORIGINAL_TITLE, originalPart, originalTitle } from "./mapping.js";
import { ADO_TAGS, type AdoApi, type AdoPatchOp, type AdoTriageStatus, type AdoUpdatePlan, type AdoWorkItem } from "./types.js";

export interface PlanInput {
    item: AdoWorkItem;
    analysis: AnalyseResult;
    rewrite: BugRewrite | null;
    /** The project's bugs the analysis compared, by String(work item id). */
    candidates: Map<string, { id: number; title: string }>;
    api: Pick<AdoApi, "webUrl">;
    /** The connection's status field (Custom.AITriageStatus), or null to keep the status as a tag. */
    statusField: string | null;
    model: string;
    /** The connection lets the AI set Severity and Priority (store.AdoConnection.aiSetsFields). */
    setFields?: boolean;
    /**
     * The work item as the AI read it, when `item` is a newer revision (a person saved it meanwhile): a Severity or Priority they changed
     * in between is left alone, since the AI decided from the older value.
     */
    analysedItem?: AdoWorkItem;
    /**
     * What this triage set before on an earlier try (store.AdoItemResult.aiSet): a write that landed though its answer was lost, so the
     * field already holds the AI's value; it is still reported as set by the AI, from the value it replaced.
     */
    aiSet?: FieldSet[];
}

const TITLE = "System.Title";
const DESCRIPTION = "System.Description";
const REPRO = "Microsoft.VSTS.TCM.ReproSteps";
const TAGS = "System.Tags";
const RELATED = "System.LinkTypes.Related";
const SEVERITY = "Microsoft.VSTS.Common.Severity";
const PRIORITY = "Microsoft.VSTS.Common.Priority";
/** The AI sets Severity or Priority (when the connection allows it) only when that suggestion's confidence is at least this: 0.8. */
export const AI_SET_MIN_CONFIDENCE = 80;
/** Azure DevOps refuses a longer title. */
const TITLE_MAX = 255;

const LINKED_KINDS: readonly MatchKind[] = ["exact", "likely", "related"];
const KIND_WORDS: Record<MatchKind, string> = { exact: "exact duplicate", likely: "likely duplicate", related: "related", independent: "independent" };
const MISSING_WORDS: Record<string, string> = {
    steps: "Steps to reproduce",
    expected: "Expected result",
    actual: "Actual result",
    environment: "Environment (browser or device, operating system, version)",
};

const escapeTags = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
/** For the HTML fields (description, repro steps): quotes too, since text may end up in an attribute. */
export const escapeHtml = (s: string) => escapeTags(s).replace(/"/g, "&quot;").replace(/'/g, "&#39;");
/**
 * Text for the Markdown comment: no HTML and no Markdown link or emphasis can come from bug or AI text. Quotes stay as they are: Azure
 * DevOps shows &quot; and &#39; in a comment as typed.
 */
const md = (s: string) => escapeTags(s.replace(/\s+/g, " ").trim()).replace(/([\\`*_[\]()#|~])/g, "\\$1");

/** Plain text → HTML: "- " and "1. " lines become lists, blank lines paragraphs, other line breaks <br>. */
export function textToHtml(text: string): string {
    const out: string[] = [];
    let para: string[] = [];
    // Declared through `as`: the flush closures reset it, which TypeScript's narrowing does not see.
    let list = null as { tag: "ul" | "ol"; items: string[] } | null;
    const flushPara = () => {
        if (para.length) out.push(`<p>${para.join("<br>")}</p>`);
        para = [];
    };
    const flushList = () => {
        if (list) out.push(`<${list.tag}>${list.items.map((i) => `<li>${i}</li>`).join("")}</${list.tag}>`);
        list = null;
    };
    for (const raw of text.split("\n")) {
        const line = raw.trim();
        const item = /^(?:([-*•])|(\d+)[.)])\s+(.*)$/.exec(line);
        if (item) {
            flushPara();
            const tag = item[1] ? "ul" : "ol";
            if (list?.tag !== tag) flushList();
            list ??= { tag, items: [] };
            list.items.push(escapeHtml(item[3]!));
        } else if (!line) {
            flushPara();
            flushList();
        } else {
            flushList();
            para.push(escapeHtml(line));
        }
    }
    flushPara();
    flushList();
    return out.join("");
}

const str = (v: unknown) => (typeof v === "string" ? v : "");
/** An HTML field with no visible text (Azure DevOps stores an emptied field as "" or "<div></div>"). */
const isEmptyHtml = (html: string) => !html.replace(/<[^>]*>/g, "").replace(/&nbsp;|&#160;|\s/gi, "");
const heading = (s: string) => `<p><strong>${escapeHtml(s)}</strong></p>`;

const tagsOf = (item: AdoWorkItem) =>
    str(item.fields[TAGS])
        .split(";")
        .map((t) => t.trim())
        .filter(Boolean);
/** Existing tags kept (only our own earlier status tag is replaced), new ones added once, in Azure DevOps' "a; b" form. */
function mergedTags(item: AdoWorkItem, add: string[], dropStatusTags: boolean): string {
    const kept = tagsOf(item).filter((t) => !(dropStatusTags && t.startsWith(ADO_TAGS.statusPrefix)));
    const seen = new Set(kept.map((t) => t.toLowerCase()));
    for (const t of add) if (!seen.has(t.toLowerCase())) (kept.push(t), seen.add(t.toLowerCase()));
    return kept.join("; ");
}

const rec = (a: AnalyseResult, kind: AnalysedRecommendation["kind"]) => a.recommendations.find((r) => r.kind === kind);
const list = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && !!x.trim()) : []);

/** What a developer still needs: the report's empty parts, then the AI's items. Any → Needs Information. */
export function missingInformation(analysis: AnalyseResult): string[] {
    const out = analysis.profile.missingInfo.map((c) => MISSING_WORDS[c] ?? c);
    // "Environment" from the AI is the "Environment (browser or device, ...)" already listed.
    const same = (o: string, i: string) => [o, o.split(" (")[0]!].some((x) => x.toLowerCase() === i.trim().toLowerCase());
    for (const i of list(rec(analysis, "missing_info")?.value.items)) if (!out.some((o) => same(o, i))) out.push(i);
    return out;
}

/** The patch ops for the AI Triage Status alone (Processing as work starts, Failed after the last attempt). */
export function statusOps(status: AdoTriageStatus, item: AdoWorkItem, statusField: string | null): AdoPatchOp[] {
    return [statusOp(status, item, statusField, [])];
}

function statusOp(status: AdoTriageStatus, item: AdoWorkItem, statusField: string | null, tags: string[]): AdoPatchOp {
    if (statusField) return { op: "add", path: `/fields/${statusField}`, value: status };
    return { op: "add", path: `/fields/${TAGS}`, value: mergedTags(item, [...tags, `${ADO_TAGS.statusPrefix}${status}`], true) };
}

/**
 * Whether the rewrite offers a new title. Not on a Bug triaged before (tag AI Triaged): its title may be our own wording, and the first
 * triage kept the reporter's (titlePlan).
 */
function titleChange({ item, rewrite }: PlanInput): boolean {
    const triagedBefore = tagsOf(item).some((t) => t.toLowerCase() === ADO_TAGS.triaged.toLowerCase());
    return !triagedBefore && Boolean(rewrite?.title) && rewrite!.title!.trim() !== str(item.fields[TITLE]).trim();
}

/** The fields that can keep the reporter's title, above the original they hold: the repro steps (the Bug form's main text) first. */
const TITLE_HOMES = [
    { field: REPRO, heading: ORIGINAL_STEPS },
    { field: DESCRIPTION, heading: ORIGINAL_REPORT },
] as const;

/**
 * The title's plan. `change`: the rewrite's title replaces the current one, which happens only when the reporter's title can be kept on
 * the work item, in `home` (a field with original text; a field left empty is never filled). `kept`: the reporter's title to write
 * above the original in `home`, which is also where an earlier triage left it.
 */
function titlePlan(input: PlanInput): { change: boolean; kept: string | null; home: string | null } {
    const { item } = input;
    for (const h of TITLE_HOMES) {
        const kept = originalTitle(str(item.fields[h.field]), h.heading);
        if (kept) return { change: false, kept, home: h.field };
    }
    if (!titleChange(input)) return { change: false, kept: null, home: null };
    const home = TITLE_HOMES.find((h) => !isEmptyHtml(originalPart(str(item.fields[h.field]), h.heading)));
    return home ? { change: true, kept: str(item.fields[TITLE]).trim(), home: home.field } : { change: false, kept: null, home: null };
}

/** The matches worth a Related link: exact, likely or related, to a known candidate that is not this item. */
const linkable = (input: PlanInput) =>
    input.analysis.matches.filter((m) => LINKED_KINDS.includes(m.kind) && input.candidates.has(m.candidateId) && input.candidates.get(m.candidateId)!.id !== input.item.id);

export interface FieldSet {
    name: "Severity" | "Priority";
    field: string;
    from: string;
    to: string | number;
    confidence: number;
}

/**
 * The Severity and Priority the AI sets, when the connection allows it: only a value the AI's own view gave at AI_SET_MIN_CONFIDENCE or more, only one
 * that differs, only a field the work item has, and never a field a person changed since the AI read the work item. State is never set.
 */
export function fieldSets(input: PlanInput): FieldSet[] {
    if (!input.setFields) return [];
    const { analysis, item, analysedItem } = input;
    const wanted = [
        { name: "Severity" as const, field: SEVERITY, to: analysis.severity ? ADO_SEVERITY[analysis.severity] : null, by: rec(analysis, "severity") },
        { name: "Priority" as const, field: PRIORITY, to: analysis.priority ? ADO_PRIORITY[analysis.priority] : null, by: rec(analysis, "priority") },
    ];
    const out: FieldSet[] = [];
    for (const w of wanted) {
        const current = item.fields[w.field];
        if (w.to === null || current === undefined || current === null) continue;
        const before = input.aiSet?.find((s) => s.name === w.name);
        if (before && String(current).trim() === String(before.to)) {
            out.push(before);
            continue;
        }
        // A value the triage rules decided (no model) is a suggestion only, however sure.
        if (!w.by?.model || (w.by.confidence ?? 0) < AI_SET_MIN_CONFIDENCE) continue;
        if (String(current).trim() === String(w.to)) continue;
        if (analysedItem && String(analysedItem.fields[w.field] ?? "") !== String(current)) continue;
        out.push({ name: w.name, field: w.field, from: String(current).trim(), to: w.to, confidence: w.by.confidence! });
    }
    return out;
}

export function planUpdate(input: PlanInput): AdoUpdatePlan {
    const { item, analysis, rewrite, statusField } = input;
    const ops: AdoPatchOp[] = [];
    const missing = missingInformation(analysis);
    const status: AdoTriageStatus = missing.length ? "Needs Information" : "Triaged";

    const title = titlePlan(input);
    if (title.change) ops.push({ op: "add", path: `/fields/${TITLE}`, value: rewrite!.title!.trim().slice(0, TITLE_MAX) });

    // A Bug triaged before holds our wording above the original: only the original is kept, ours is replaced. The reporter's title sits
    // just above the original in its home field, so a re-triage reads it (mapping.toBugInput) and it is written again with that field.
    const write = (field: string, originalHeading: string, original: string, improved: string) => {
        const home = title.home === field;
        if (!improved && !(home && title.change)) return;
        const kept = home && title.kept ? `${heading(ORIGINAL_TITLE)}<p>${escapeHtml(title.kept)}</p>` : "";
        ops.push({ op: "add", path: `/fields/${field}`, value: `${improved ? `${improved}<hr>` : ""}${kept}${heading(originalHeading)}${original}` });
    };

    const description = originalPart(str(item.fields[DESCRIPTION]), ORIGINAL_REPORT);
    write(DESCRIPTION, ORIGINAL_REPORT, description, rewrite?.description && !isEmptyHtml(description) ? textToHtml(rewrite.description) : "");

    const repro = originalPart(str(item.fields[REPRO]), ORIGINAL_STEPS);
    const sections: Array<[string, string | null | undefined]> = [
        ["Steps to reproduce", rewrite?.steps],
        ["Expected result", rewrite?.expected],
        ["Actual result", rewrite?.actual],
    ];
    write(REPRO, ORIGINAL_STEPS, repro, !isEmptyHtml(repro) ? sections.map(([h, t]) => (t ? heading(h) + textToHtml(t) : "")).join("") : "");

    const links = linkable(input);
    const already = new Set((item.relations ?? []).map((r) => linkedId(r.url)).filter((id): id is number => id !== null));
    const linked: number[] = [];
    for (const m of links) {
        const id = input.candidates.get(m.candidateId)!.id;
        if (already.has(id) || linked.includes(id)) continue;
        linked.push(id);
        ops.push({
            op: "add",
            path: "/relations/-",
            value: { rel: RELATED, url: relatedUrl(item.url, id), attributes: { comment: `AI triage: ${KIND_WORDS[m.kind]} (${m.confidence}%)` } },
        });
    }

    const sets = fieldSets(input);
    for (const f of sets) ops.push({ op: "add", path: `/fields/${f.field}`, value: f.to });

    const tags: string[] = [ADO_TAGS.triaged];
    if (links.some((m) => m.kind === "exact" || m.kind === "likely")) tags.push(ADO_TAGS.possibleDuplicate);
    if (missing.length) tags.push(ADO_TAGS.needsInfo);
    if (statusField) {
        ops.push({ op: "add", path: `/fields/${TAGS}`, value: mergedTags(item, tags, false) });
        ops.push(statusOp(status, item, statusField, []));
    } else ops.push(statusOp(status, item, null, tags));

    return { ops, comment: commentMarkdown(input, status, missing, links, sets), status, linked };
}

/** The REST address of another work item of the same organisation (relations name targets by it). */
function relatedUrl(itemUrl: string, id: number): string {
    return itemUrl.replace(/\/workItems\/\d+.*$/i, `/workItems/${id}`);
}

const pct = (n: number | null | undefined) => (n == null ? "" : ` (confidence ${n}%)`);
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1).replace(/_/g, " ");

/** The comment's last line, naming the triage attempt (store.AdoItem.attemptKey): a retry finds it posted and posts no second one. */
export const commentReference = (workItemId: number, attemptKey: string) => `AI Studio triage reference: ai-studio-triage-${workItemId}-${attemptKey}`;

/** The one comment of a triage: what the AI found and suggests, for a person to decide on. */
export function commentMarkdown(
    input: PlanInput,
    status: AdoTriageStatus,
    missing = missingInformation(input.analysis),
    links: AnalysedMatch[] = linkable(input),
    sets: FieldSet[] = fieldSets(input),
): string {
    const { analysis, rewrite, item } = input;
    const out: string[] = [`**AI triage** (${md(input.model)}): ${md(status)}`, ""];
    const section = (name: string, lines: string[]) => {
        if (lines.length) out.push(`**${name}**`, ...lines, "");
    };

    const summary = rec(analysis, "summary")?.value.text;
    if (typeof summary === "string" && summary.trim()) section("Summary", [md(summary)]);

    const improved: string[] = [];
    if (titlePlan(input).change) improved.push(`- Title made clearer. Original title: "${md(str(item.fields[TITLE]))}"`);
    if (rewrite?.description && !isEmptyHtml(originalPart(str(item.fields[DESCRIPTION]), ORIGINAL_REPORT))) improved.push("- Description restructured; the original report is kept below it.");
    if ((rewrite?.steps || rewrite?.expected || rewrite?.actual) && !isEmptyHtml(originalPart(str(item.fields[REPRO]), ORIGINAL_STEPS)))
        improved.push("- Repro steps restructured; the original steps are kept below them.");
    section("What was improved", improved.length ? improved : ["- Nothing was reworded."]);

    section(
        "Potential duplicates",
        links.length
            ? links.map((m) => {
                  const c = input.candidates.get(m.candidateId)!;
                  const why = m.explanation.trim() || m.signals.join("; ");
                  return `- [#${c.id} ${md(c.title)}](${input.api.webUrl(c.id)}): ${KIND_WORDS[m.kind]}, confidence ${m.confidence}%${why ? `. Why: ${md(why)}` : ""}`;
              })
            : ["- None found."],
    );

    section("Missing information", missing.map((m) => `- ${md(m)}`));

    const suggestions: string[] = [];
    // A field the AI set says so, with the value it replaced; otherwise the suggestion as before.
    const line = (name: FieldSet["name"], suggested: string, r: AnalysedRecommendation | undefined) => {
        const set = sets.find((f) => f.name === name);
        const head = set ? `- ${name}: ${set.from} → ${set.to} (set by the AI, ${set.confidence}%)` : `- ${name}: ${suggested}${pct(r?.confidence)}`;
        return `${head}${r?.rationale ? `. ${md(r.rationale)}` : ""}`;
    };
    if (analysis.severity) suggestions.push(line("Severity", cap(analysis.severity), rec(analysis, "severity")));
    if (analysis.priority) suggestions.push(line("Priority", analysis.priority, rec(analysis, "priority")));
    const category = rec(analysis, "classification");
    if (analysis.category) suggestions.push(`- Category: ${cap(analysis.category)}${pct(category?.confidence)}${category?.rationale ? `. ${md(category.rationale)}` : ""}`);
    const impact = rec(analysis, "impact");
    if (typeof impact?.value.text === "string") suggestions.push(`- Impact: ${md(impact.value.text)}${pct(impact.confidence)}`);
    // An estimate for the comment only: no effort field is ever written.
    const hours = rec(analysis, "investigation")?.value.hours;
    if (typeof hours === "number" && hours > 0) {
        const n = Math.max(1, Math.round(hours));
        suggestions.push(`- Suggested effort: about ${n} ${n === 1 ? "hour" : "hours"} (AI estimate)`);
    }
    section("Suggestions", suggestions);

    const next = list(rec(analysis, "investigation")?.value.steps).map((s) => `- ${md(s)}`);
    if (!next.length && missing.length) next.push("- Ask the reporter for the missing information.");
    section("Recommended next action", next);

    section("Notes", (rewrite?.notes ?? []).map((n) => `- ${md(n)}`));

    out.push(
        sets.length
            ? "_A field marked “set by the AI” was changed on the work item; change it back at any time. The rest are AI suggestions: a person decides on duplicates and what happens next._"
            : "_These are AI suggestions. A person decides on severity, priority, duplicates and what happens next._",
    );
    return out.join("\n");
}
