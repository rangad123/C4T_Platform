/**
 * What one page shows, read from its DOM in a single round trip: title, visible text, same-document links, forms with their
 * fields, and the controls a person can use. The crawler turns this into a PageModel; the security assessment reads its
 * forms and links. The accessibility tree is read separately (ariaSnapshot in ./browser.ts).
 *
 * The function given to page.evaluate runs in the browser, so it declares no named functions of its own (the TypeScript
 * loader would wrap them in a helper the page does not have). Each read also looks inside open shadow roots (web components such as
 * Lit, Stencil or Shoelace), which document.querySelectorAll does not: the document and every open shadow root are listed first.
 */
import type { Page } from "playwright";

export interface PageSnapshot {
    url: string;
    title: string;
    text: string;
    /** `row`: the text of the list or table row the link sits in, when it says more than the link (an order's status). */
    links: Array<{ text: string; href: string; row?: string }>;
    forms: FormSnapshot[];
    interactiveElements: InteractiveElement[];
}

export interface FormSnapshot {
    id?: string;
    action?: string;
    method?: string;
    fields: FormField[];
}

export interface FormField {
    type: string;
    name?: string;
    id?: string;
    label?: string;
    placeholder?: string;
    required: boolean;
    /** Declared constraints (attributes as written); options are a select's choice labels, not their values. */
    min?: string;
    max?: string;
    minLength?: number;
    maxLength?: number;
    pattern?: string;
    options?: string[];
}

export interface InteractiveElement {
    /** The element's role attribute, or else its tag name in lower case (a, button, input...); an input button, checkbox or radio by its kind. */
    role: string;
    name: string;
    tagName: string;
}

/** Bounds on what one page contributes, so a huge page cannot flood the model or the store. */
export const SNAPSHOT_LIMITS = { textChars: 3_000, links: 120, linkTextChars: 80, controls: 80, controlNameChars: 60, options: 20, constraintChars: 200 } as const;

/** Rich-text editors and custom text boxes (a comment or message body in Quill, ProseMirror, Lexical, Draft.js): a field without an input element. */
const EDITORS = '[contenteditable=""], [contenteditable="true"], [contenteditable="plaintext-only"], [role="textbox"]';
const CONTROLS = `button, a[href], input:not([type="hidden"]), select, textarea, [role="button"], [role="link"], [role="menuitem"], [role="tab"], ${EDITORS}`;

type DomRead = Omit<PageSnapshot, "url" | "title">;

/** The id of a form that is a group of fields outside any `<form>` element (a single-page app's settings panel); listed after the real ones. */
export const FORMLESS_ID = "(no form element)";
/** The attribute `tagFormless` puts on each field outside a form: the number of its group. */
export const FORMLESS_ATTR = "data-aitp-formless";
/** The containers that make one group of fields outside any form: the closest of these around a field, else the page body. */
const FORMLESS_CONTAINER = "fieldset, [role=form], section, main";
/** Field types a person types into: a group of loose fields is a form only when it has one (a lone language select or theme switch is not). */
const TYPED_INPUT = /^(text|email|number|password|search|tel|url|date|datetime-local|month|week|time|textarea)$/;

/**
 * Marks every field outside a `<form>` (inputs that are not hidden, selects, text areas) with `FORMLESS_ATTR`: the number
 * of its group, one group per container (`FORMLESS_CONTAINER`), numbered in document order, only groups with a typed field. The page's
 * n-th form, as the crawl counts them, is `document.forms[n]`, then group `n - document.forms.length`. Returns how many groups there are.
 */
export async function tagFormless(page: Page): Promise<number> {
    return page
        .evaluate(
            ({ attr, container, typed, editors }) => {
                const docs: Array<Document | ShadowRoot> = [document];
                for (let i = 0; i < docs.length; i++) for (const el of Array.from(docs[i]!.querySelectorAll("*"))) if (el.shadowRoot) docs.push(el.shadowRoot);
                const roots: Element[] = [];
                const groups: Element[][] = [];
                for (const el of docs.flatMap((d) => Array.from(d.querySelectorAll(`input, select, textarea, ${editors}`)))) {
                    el.removeAttribute(attr);
                    // An editor (no input element) belongs to the form around it; one inside another editor is part of it.
                    const editor = !(el instanceof HTMLInputElement || el instanceof HTMLSelectElement || el instanceof HTMLTextAreaElement);
                    if (editor ? !!el.closest("form") || !!el.parentElement?.closest(editors) : (el as HTMLInputElement).form || (el as HTMLInputElement).type === "hidden") continue;
                    const root = el.closest(container) ?? document.body;
                    let k = roots.indexOf(root);
                    if (k < 0) k = roots.push(root) - 1;
                    (groups[k] ??= []).push(el);
                }
                let n = 0;
                for (const g of groups) {
                    if (!g.some((el) => !(el instanceof HTMLInputElement || el instanceof HTMLSelectElement) || new RegExp(typed).test((el as HTMLInputElement).type))) continue;
                    for (const el of g) el.setAttribute(attr, String(n));
                    n++;
                }
                return n;
            },
            { attr: FORMLESS_ATTR, container: FORMLESS_CONTAINER, typed: TYPED_INPUT.source, editors: EDITORS },
        )
        .catch(() => 0);
}

export async function captureSnapshot(page: Page): Promise<PageSnapshot> {
    const url = page.url();
    const title = await page.title().catch(() => "");
    const loose = await tagFormless(page);
    const read = await page
        .evaluate(
            ({ limits, controls, loose, attr, formless, editors }): DomRead => {
                const docs: Array<Document | ShadowRoot> = [document];
                for (let i = 0; i < docs.length; i++) for (const el of Array.from(docs[i]!.querySelectorAll("*"))) if (el.shadowRoot) docs.push(el.shadowRoot);
                const found: Array<DomRead["links"][number] & { own: boolean }> = [];
                for (const a of docs.flatMap((d) => Array.from(d.querySelectorAll<HTMLAnchorElement>("a[href]")))) {
                    if (found.length >= limits.links * 5) break;
                    // An icon link is named by its label, title or image's alt text, as a person using a screen reader hears it.
                    const text = (a.innerText || a.getAttribute("aria-label") || a.getAttribute("title") || a.querySelector("img[alt]")?.getAttribute("alt") || "").replace(/\s+/g, " ").trim().slice(0, limits.linkTextChars);
                    const row = ((a.closest("li, tr, [role=row], [role=listitem]") as HTMLElement | null)?.innerText ?? "").replace(/\s+/g, " ").trim().slice(0, limits.linkTextChars);
                    const own = !!a.closest("main, [role=main]") || !a.closest("header, nav, footer, aside, [role=banner], [role=navigation], [role=contentinfo], [role=complementary]");
                    if (text && !/^javascript:/i.test(a.href)) found.push({ text, href: a.href, ...(row && row !== text ? { row } : {}), own });
                }
                // The page's own links before the layout's, in page order: a header menu of 150 categories must not fill the cap before the
                // products and records the page lists (they are found nowhere else).
                const ownKept = Math.min(limits.links, found.filter((l) => l.own).length);
                let ownLeft = ownKept;
                let layoutLeft = limits.links - ownKept;
                const links: DomRead["links"] = found.filter((l) => (l.own ? ownLeft-- > 0 : layoutLeft-- > 0)).map(({ own: _own, ...l }) => l);

                // No named helpers here (see the top of the file): input elements are told by `nativeSel`, an editor's name is written out where used.
                const nativeSel = "input, select, textarea";
                // The text of the elements aria-labelledby names, looked up in the element's own document or shadow root.
                const labelled = new Map(
                    docs.flatMap((d) => Array.from(d.querySelectorAll("[aria-labelledby]"))).map((el) => {
                        const root = el.getRootNode() as Document | ShadowRoot;
                        const ids = (el.getAttribute("aria-labelledby") ?? "").split(/\s+/).filter(Boolean);
                        return [el, ids.map((id) => (root.getElementById?.(id) ?? document.getElementById(id))?.textContent ?? "").join(" ").replace(/\s+/g, " ").trim()] as const;
                    }),
                );
                // The page's forms, then each group of fields outside any form (tagFormless) as one form more. A form's editors come after its
                // fields, so a field keeps the place the probes count it at (they count input elements only).
                const groups: Array<{ form: HTMLFormElement | null; els: Element[] }> = [
                    ...Array.from(document.forms).map((form) => ({ form, els: [...Array.from(form.elements), ...Array.from(form.querySelectorAll(editors)).filter((e) => !e.matches(nativeSel) && !e.parentElement?.closest(editors))] })),
                    ...Array.from({ length: loose }, (_, k) => {
                        const els = docs.flatMap((d) => Array.from(d.querySelectorAll(`[${attr}="${k}"]`)));
                        return { form: null, els: [...els.filter((e) => e.matches(nativeSel)), ...els.filter((e) => !e.matches(nativeSel))] };
                    }),
                ];
                const forms: DomRead["forms"] = groups.map(({ form, els }) => {
                    const fields: FormField[] = [];
                    for (const el of els) {
                        if (!(el instanceof HTMLInputElement || el instanceof HTMLSelectElement || el instanceof HTMLTextAreaElement)) {
                            if (!el.matches(editors)) continue;
                            // Its text is what a person wrote, never its name.
                            const name = (labelled.get(el) || el.getAttribute("aria-label") || el.getAttribute("aria-placeholder") || el.getAttribute("data-placeholder") || el.getAttribute("placeholder") || "").replace(/\s+/g, " ").trim();
                            fields.push({ type: "textarea", name: el.getAttribute("name") || undefined, id: el.getAttribute("id") || undefined, label: name || undefined, placeholder: (el.getAttribute("aria-placeholder") || el.getAttribute("data-placeholder") || el.getAttribute("placeholder")) || undefined, required: el.getAttribute("aria-required") === "true" });
                            continue;
                        }
                        if (el instanceof HTMLInputElement && el.type === "hidden") continue;
                        const label = labelled.get(el) || Array.from(el.labels ?? []).map((l) => l.textContent ?? "").join(" ").replace(/\s+/g, " ").trim() || (el.getAttribute("aria-label") ?? "").replace(/\s+/g, " ").trim() || (el.getAttribute("placeholder") ?? "").replace(/\s+/g, " ").trim();
                        // Constraints as attributes, not properties: an absent maxlength reads as -1, an absent min as "".
                        const input = el instanceof HTMLInputElement ? el : null;
                        const minLength = el instanceof HTMLSelectElement ? null : (el.getAttribute("minlength") ?? "").trim();
                        const maxLength = el instanceof HTMLSelectElement ? null : (el.getAttribute("maxlength") ?? "").trim();
                        fields.push({
                            type: el instanceof HTMLInputElement ? el.type : el.tagName.toLowerCase(),
                            name: el.getAttribute("name") || undefined,
                            id: el.getAttribute("id") || undefined,
                            label: label || undefined,
                            placeholder: el instanceof HTMLSelectElement ? undefined : el.placeholder || undefined,
                            required: el.required,
                            min: input?.getAttribute("min")?.slice(0, limits.constraintChars) || undefined,
                            max: input?.getAttribute("max")?.slice(0, limits.constraintChars) || undefined,
                            minLength: minLength && /^\d+$/.test(minLength) ? Number(minLength) : undefined,
                            maxLength: maxLength && /^\d+$/.test(maxLength) ? Number(maxLength) : undefined,
                            pattern: input?.getAttribute("pattern")?.slice(0, limits.constraintChars) || undefined,
                            options:
                                el instanceof HTMLSelectElement
                                    ? Array.from(el.options)
                                          .filter((o) => o.value !== "")
                                          .slice(0, limits.options)
                                          .map((o) => (o.textContent ?? "").replace(/\s+/g, " ").trim().slice(0, limits.controlNameChars))
                                    : undefined,
                        });
                    }
                    // No form element: what the fields send is up to the page's script, so it counts as a form that changes data.
                    if (!form) return { id: formless, action: document.URL, method: "post", fields };
                    // Attributes, not properties: a field named "action", "method" or "id" shadows the form's own property.
                    let action = form.getAttribute("action") || document.URL;
                    try {
                        action = new URL(action, document.baseURI).href;
                    } catch {
                        /* no base to resolve against (about:blank): keep it as written */
                    }
                    return {
                        id: form.getAttribute("id") || undefined,
                        action,
                        method: (form.getAttribute("method") || "get").toLowerCase(),
                        fields,
                    };
                });

                const interactiveElements: DomRead["interactiveElements"] = [];
                const named = new Set<string>();
                // The page's own controls before the layout's: a 90-link sidebar must not fill the cap before the page's "Archive" button.
                const all = docs.flatMap((d) => Array.from(d.querySelectorAll<HTMLElement>(controls)));
                const inMain = new Set(all.filter((el) => el.closest("main, [role=main]")));
                for (const el of [...inMain, ...all.filter((el) => !inMain.has(el))]) {
                    if (interactiveElements.length >= limits.controls) break;
                    const editor = !el.matches(nativeSel) && el.matches(editors);
                    if (editor && el.parentElement?.closest(editors)) continue;
                    // An input button (<input type=submit value="Place order">) is named by its value or image text; an icon button by its title.
                    const kind = el instanceof HTMLInputElement ? el.type : "";
                    const pressed = /^(submit|button|reset|image)$/.test(kind);
                    const name = (editor ? (labelled.get(el) || el.getAttribute("aria-label") || el.getAttribute("aria-placeholder") || el.getAttribute("data-placeholder") || el.getAttribute("placeholder") || "").replace(/\s+/g, " ").trim() : (el.getAttribute("aria-label") ?? "").replace(/\s+/g, " ").trim() || (labelled.get(el) ?? "") || (pressed ? ((el as HTMLInputElement).value || el.getAttribute("alt") || "").replace(/\s+/g, " ").trim() : "") || (el.getAttribute("placeholder") ?? "").replace(/\s+/g, " ").trim() || (el.textContent ?? "").replace(/\s+/g, " ").trim() || (el.getAttribute("title") ?? "").replace(/\s+/g, " ").trim()).slice(0, limits.controlNameChars);
                    if (!name || named.has(name)) continue;
                    named.add(name);
                    const tagName = el.tagName.toLowerCase();
                    // An input's role is its kind (a Save input is a button, a "Remember me" box a checkbox), not a text box.
                    const inputRole = pressed ? "button" : kind === "checkbox" || kind === "radio" ? kind : undefined;
                    interactiveElements.push({ role: el.getAttribute("role") || inputRole || (editor ? "textbox" : tagName), name, tagName });
                }

                // What a person wrote in an editor (a draft, a message) is theirs, not the page's: left out of the page's text, as a field's value is.
                let text = document.body?.innerText ?? "";
                for (const el of docs.flatMap((d) => Array.from(d.querySelectorAll<HTMLElement>(editors)))) {
                    if (el.matches(nativeSel) || el.parentElement?.closest(editors)) continue;
                    const typed = (el.innerText ?? "").trim();
                    if (typed) text = text.replace(typed, "");
                }
                return { text: text.slice(0, limits.textChars), links, forms, interactiveElements };
            },
            { limits: SNAPSHOT_LIMITS, controls: CONTROLS, loose, attr: FORMLESS_ATTR, formless: FORMLESS_ID, editors: EDITORS },
        )
        .catch((): DomRead => ({ text: "", links: [], forms: [], interactiveElements: [] }));
    return { url, title, ...read };
}

/** Dialogs, menus and tables on a page: names, menu item names and column headers. Never a table cell. */
export interface PageStructures {
    dialogs: string[];
    menus: Array<{ name: string; items: string[] }>;
    tables: Array<{ name: string; headers: string[] }>;
}

export const STRUCTURE_LIMITS = { dialogs: 20, menus: 10, items: 20, tables: 10, headers: 20, chars: 80 } as const;

/**
 * The page's dialogs (open or closed: dialog elements and dialog roles), menus (menu and menubar roles, with their items) and tables
 * (table elements and grid/table roles, with their column headers: the header row of a table, columnheader roles of a grid). A
 * dialog is named by its label or first heading; a table by its caption or label. Every cell of a table head is a header (td or th);
 * without a head, the first row is the header row only when all its cells are th (an empty corner aside). A table with no header row is
 * left out: its first row is data (a row that starts with a row header, <th scope=row>Alice, is a record).
 */
export async function readStructures(page: Page): Promise<PageStructures> {
    return page
        .evaluate((limits): PageStructures => {
            const out: PageStructures = { dialogs: [], menus: [], tables: [] };
            for (const el of Array.from(document.querySelectorAll<HTMLElement>("dialog, [role=dialog], [role=alertdialog]"))) {
                if (out.dialogs.length >= limits.dialogs) break;
                const labelled = (el.getAttribute("aria-labelledby") ?? "").split(/\s+/).filter(Boolean).map((id) => document.getElementById(id)?.textContent ?? "").join(" ");
                const name = (el.getAttribute("aria-label") || labelled || el.querySelector("h1,h2,h3,h4,h5,h6")?.textContent || "").replace(/\s+/g, " ").trim().slice(0, limits.chars);
                if (name && !out.dialogs.includes(name)) out.dialogs.push(name);
            }
            for (const el of Array.from(document.querySelectorAll<HTMLElement>("[role=menu], [role=menubar]"))) {
                if (out.menus.length >= limits.menus) break;
                const labelled = (el.getAttribute("aria-labelledby") ?? "").split(/\s+/).filter(Boolean).map((id) => document.getElementById(id)?.textContent ?? "").join(" ");
                const name = (el.getAttribute("aria-label") || labelled).replace(/\s+/g, " ").trim().slice(0, limits.chars);
                const items = Array.from(el.querySelectorAll("[role=menuitem], [role=menuitemcheckbox], [role=menuitemradio]"))
                    .map((i) => (i.getAttribute("aria-label") || i.textContent || "").replace(/\s+/g, " ").trim().slice(0, limits.chars))
                    .filter(Boolean)
                    .slice(0, limits.items);
                if (items.length) out.menus.push({ name, items });
            }
            for (const el of Array.from(document.querySelectorAll<HTMLElement>("table, [role=grid], [role=table], [role=treegrid]"))) {
                if (out.tables.length >= limits.tables) break;
                const labelled = (el.getAttribute("aria-labelledby") ?? "").split(/\s+/).filter(Boolean).map((id) => document.getElementById(id)?.textContent ?? "").join(" ");
                const caption = el instanceof HTMLTableElement ? (el.caption?.textContent ?? "") : "";
                const name = (caption || el.getAttribute("aria-label") || labelled).replace(/\s+/g, " ").trim().slice(0, limits.chars);
                const head = el instanceof HTMLTableElement ? el.tHead : null;
                const headerRow = el instanceof HTMLTableElement ? (head ? head.rows[head.rows.length - 1] : el.rows[0]) : undefined;
                let cells: Element[] = headerRow ? Array.from(headerRow.cells) : Array.from(el.querySelectorAll("[role=columnheader]"));
                if (headerRow && !head && !cells.every((c) => c.tagName === "TH" || !(c.textContent ?? "").trim())) cells = [];
                const headers = cells
                    .map((c) => (c.textContent ?? "").replace(/\s+/g, " ").trim().slice(0, limits.chars))
                    .filter(Boolean)
                    .slice(0, limits.headers);
                if (headers.length) out.tables.push({ name, headers });
            }
            return out;
        }, STRUCTURE_LIMITS)
        .catch((): PageStructures => ({ dialogs: [], menus: [], tables: [] }));
}

/** Add what a later read found (a dialog a click opened) to what the page already lists, without repeats, within the limits. */
export function mergeStructures(into: PageStructures, more: PageStructures): void {
    for (const d of more.dialogs) if (!into.dialogs.includes(d) && into.dialogs.length < STRUCTURE_LIMITS.dialogs) into.dialogs.push(d);
    const key = (x: unknown) => JSON.stringify(x);
    for (const m of more.menus) if (!into.menus.some((x) => key(x) === key(m)) && into.menus.length < STRUCTURE_LIMITS.menus) into.menus.push(m);
    for (const t of more.tables) if (!into.tables.some((x) => key(x) === key(t)) && into.tables.length < STRUCTURE_LIMITS.tables) into.tables.push(t);
}
