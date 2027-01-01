/**
 * Input handling checks: how a page's forms cope with awkward input, judged deterministically (no LLM).
 *
 * Same shape as the health and speed checks: `INPUT_HELPER_SOURCE` is plain JavaScript pasted into every script that
 * contains an `inputHandling` assert, and compiled for the live interpreter and tests from the very same text.
 *
 * What it does, on the page it is given (already navigated):
 *  1. finds the forms that are safe to probe, in the live page:
 *       - mode "safe" (default): only GET forms (search-type forms);
 *       - mode "all": also POST forms, but only when the user enabled tests that change data;
 *       - never a form with a password / card / security-code / one-time-code field, never one whose address or id
 *         looks like login, sign-up, checkout, payment, cart, order, delete or logout. Those are skipped in every mode.
 *  2. submits a small FIXED set of harmless probe strings (at most 7 per form, at most 2 forms): HTML-like text,
 *     nothing, spaces only, 5,000 characters, emoji and right-to-left text, quotes and a backslash, a null character;
 *  2b. before any submission, checks the forms' client-side limits in the live page without submitting anything:
 *      maxlength is honoured while typing (medium), required fields block an empty submit and email / web address / number
 *      fields reject a wrong value (both low, advice). Switched off with "nolimits" in the step's expected text.
 *  3. after each submission checks: the HTML-like text did not become real page markup (possible cross-site
 *     scripting, high); no HTTP 5xx from the site, its api. subdomain included (high); no uncaught script error (medium); the page did not go blank (high).
 *  4. mode "all" only, forms with a file field: one upload of a small harmless c4t-probe.html (a marker element, no script). Fails
 *     (high) when the site then links that file from its own origin, answers it as text/html without "attachment", and the marker
 *     renders when it is opened: an upload could run in visitors' browsers. Notes (low) a field whose accept list excludes .html
 *     taking it: no error answer, and the site links the file back.
 *     A field whose accept list names images also gets one c4t-image-probe.svg (a marker element, no script, no links), judged the
 *     same way when served as image/svg+xml: an SVG opened from the site's own origin runs any script it holds.
 *     A served file with a sandboxing Content-Security-Policy is not active content and passes.
 * Each form is reloaded fresh before every probe. Nothing else on the site is touched.
 */
import type { Page } from "@playwright/test";
import { siteSource } from "../health/checks.js";

/** First words of every input-handling failure; the finding classifier keys on it. */
export const INPUT_FAILURE_PREFIX = "Input handling check failed:";

/** The handler is what makes it a finding: an allow-list sanitizer (DOMPurify) keeps <i data-*> but strips it. It does nothing. */
export const INPUT_MARKER = '<i data-aitp-probe="1" onmouseover="void 0">aitp</i>';
/** Forms probed per page and probes per form: bounded so the check stays quick and polite. */
export const INPUT_MAX_FORMS = 2;
/** The failure message's length limit: the runner keeps 800 characters of a step's error. */
export const INPUT_MAX_CHARS = 760;
/** Largest declared maxlength the limit check will really type out (N+10 characters are typed). */
export const INPUT_MAX_LENGTH = 500;
/** The upload probe's marker attribute; an element with it on the served file's page means the upload rendered as a web page. */
export const UPLOAD_MARKER = "data-c4t-upload-probe";

export const INPUT_HELPER_SOURCE = String.raw`const INPUT_PREFIX = ${JSON.stringify(INPUT_FAILURE_PREFIX)};
const INPUT_MAX_FORMS = ${INPUT_MAX_FORMS};
const INPUT_MAX_LENGTH = ${INPUT_MAX_LENGTH};
const INPUT_MAX_CHARS = ${INPUT_MAX_CHARS};
const INPUT_TEXT_FIELDS = "input:not([type]),input[type=text],input[type=search],input[type=email],input[type=url],input[type=tel],textarea";
const INPUT_PROBES = [
    { id: "markup", value: ${JSON.stringify(INPUT_MARKER)}, words: "HTML-like text is entered" },
    { id: "empty", value: "", words: "nothing is entered" },
    { id: "spaces", value: "   ", words: "only spaces are entered" },
    { id: "long", value: "a".repeat(5000), words: "a very long text (5,000 characters) is entered" },
    { id: "unicode", value: "\u{1F600} مرحبا ​‮ test", words: "emoji and right-to-left text are entered" },
    { id: "quote", value: "'\"\\", words: "quotes and a backslash are entered" },
    { id: "nul", value: "a\u0000b", words: "a null character is entered" },
];
const UPLOAD_NAME = "c4t-probe.html";
const UPLOAD_MARKER = ${JSON.stringify(UPLOAD_MARKER)};
// The site, as the page health checks count it: a 500 from the app's api. subdomain is the app's answer too.
${siteSource("inputSite")}
/** Inert apart from the marker: no script, no event handler, no link. Its name does not contain the .html probe's name. */
const UPLOAD_SVG = { name: "c4t-image-probe.svg", mimeType: "image/svg+xml", body: '<svg xmlns="http://www.w3.org/2000/svg" width="200" height="20"><text x="0" y="15" ' + UPLOAD_MARKER + '="1">c4t upload probe</text></svg>' };

/** The forms on the page that are safe to probe (see the module comment for the rules). */
async function inputForms(page, mode) {
    return page.evaluate((mode) => {
        const SENSITIVE = /pass(word)?|card|cc-|cvv|cvc|security.?code|otp|one-time|ssn|iban|account.?number|\bpin\b/i;
        const RISKY = /log-?in|sign-?in|sign-?up|register|checkout|payment|\bpay\b|cart|order|delete|log-?out|subscribe/i;
        const out = [];
        document.querySelectorAll("form").forEach((form, index) => {
            const method = (form.getAttribute("method") || "get").toLowerCase();
            const fields = Array.from(form.elements).filter((el) => el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement);
            const textual = fields.filter((el) => el instanceof HTMLTextAreaElement || ["text", "search", "email", "url", "tel"].indexOf(el.type || "text") >= 0);
            const sensitive = fields.some((el) => el.type === "password" || SENSITIVE.test([el.name, el.id, el.autocomplete, el.getAttribute("aria-label"), el.placeholder].join(" ")));
            const file = mode === "all" ? form.querySelector("input[type=file]") : null;
            if ((!textual.length && !file) || sensitive || RISKY.test((form.getAttribute("action") || "") + " " + (form.id || ""))) return;
            if (mode !== "all" && method !== "get") return;
            const first = textual[0] || file;
            out.push({ index: index, method: method, label: first.name || first.getAttribute("aria-label") || first.placeholder || "text", text: textual.length > 0, upload: !!file });
        });
        return out;
    }, mode);
}

/**
 * Client-side limits of the given (already eligible) forms, in the live page. Nothing is ever submitted: fields are only
 * typed into / emptied and the browser's own validity state is read (never a click on the submit button, so the form's
 * own script, if any, never runs). Returns [{ kind, severity, form, id, text }] with kind maxlength | required | type; a required one
 * found only because the form switches the browser's checks off has ifAccepted: true.
 */
async function inputLimits(page, forms) {
    const out = [];
    for (const form of forms) {
        try {
            const f = page.locator("form").nth(form.index);
            // A form that turns the browser's checks off, or whose every submit control does, lets anything through on submit. A
            // "Save draft" button with formnovalidate beside a "Publish" button that validates does not.
            const off = await f.evaluate((el) => {
                const subs = Array.from(el.querySelectorAll("button[type=submit],input[type=submit],button:not([type])"));
                return !!(el.noValidate || (subs.length > 0 && subs.every((s) => s.formNoValidate)));
            });
            const fields = f.locator(INPUT_TEXT_FIELDS);
            const meta = await fields.evaluateAll((els) => els.map((e) => ({
                type: e.tagName === "TEXTAREA" ? "textarea" : (e.getAttribute("type") || "text").toLowerCase(),
                max: e.getAttribute("maxlength"),
                required: e.required,
                label: e.name || e.getAttribute("aria-label") || e.placeholder || "text",
            })));
            const usable = async (loc) => (await loc.isVisible()) && (await loc.isEnabled()) && (await loc.isEditable());
            const add = (kind, severity, id, text) => out.push({ kind: kind, severity: severity, form: form, id: id, text: text });
            const limit = Math.min(meta.length, 6);

            // 1. required: empty every required field, then ask the browser whether it would let the form go.
            const req = [];
            for (let i = 0; i < limit; i++) {
                if (!meta[i].required) continue;
                try {
                    const el = fields.nth(i);
                    if (!(await usable(el))) continue;
                    await el.fill("", { timeout: 3000 });
                    req.push(i);
                } catch (e) { /* not fillable: says nothing about the app */ }
            }
            if (req.length) {
                const state = await fields.evaluateAll((els, idx) => idx.map((i) => ({ missing: els[i].validity.valueMissing, will: els[i].willValidate })), req);
                const open = state.filter((s) => s.will && !s.missing).length > 0;
                if (off || open) {
                    const names = req.map((i) => "“" + meta[i].label + "”");
                    const who = names.length === 1 ? names[0] + " field is" : names[0] + " field and " + (names.length - 1) + " more are";
                    add("required", "low", "required", "the " + who + " marked required, but the form can be submitted with " + (names.length === 1 ? "it" : "them") + " empty" + (off ? " (the form switches off the browser’s own checks)" : ""));
                    // Switched-off checks alone: the app's script may check the field itself (Angular adds novalidate to every form), so
                    // inputAssert keeps it only when the form sent empty is accepted.
                    if (!open) out[out.length - 1].ifAccepted = true;
                }
            }

            // 2. maxlength: really type N+10 characters (fill() would bypass the limit) and see how many stay.
            for (let i = 0; i < limit; i++) {
                const m = meta[i];
                const n = parseInt(m.max, 10);
                if (!(n >= 1 && n <= INPUT_MAX_LENGTH) || ["text", "search", "textarea"].indexOf(m.type) < 0) continue;
                try {
                    const el = fields.nth(i);
                    if (!(await usable(el))) continue;
                    await el.fill("", { timeout: 3000 });
                    await el.pressSequentially("a".repeat(n + 10), { delay: 0, timeout: 10000 });
                    const kept = (await el.inputValue()).length;
                    if (kept > n) add("maxlength", "medium", "max:" + i, "“" + m.label + "” says it takes at most " + n + " characters but accepts more (typed " + (n + 10) + ", it kept " + kept + ")");
                } catch (e) { /* not typeable */ }
            }

            // 3. type hints: a clearly wrong value for an email / web address / number field.
            for (let i = 0; i < limit; i++) {
                const m = meta[i];
                if (m.type !== "email" && m.type !== "url") continue;
                try {
                    const el = fields.nth(i);
                    if (!(await usable(el))) continue;
                    const wrong = m.type === "email" ? "not-an-email" : "not a web address";
                    await el.fill(wrong, { timeout: 3000 });
                    const mismatch = await el.evaluate((e) => e.validity.typeMismatch);
                    // Not when only the form's switched-off checks let it through: the app's script checks it there (Angular, React).
                    if (!mismatch) add("type", "low", "type:" + i, "“" + m.label + "” is " + (m.type === "email" ? "an email" : "a web address") + " field but “" + wrong + "” is accepted as it is");
                } catch (e) { /* not fillable */ }
            }
            const numbers = f.locator("input[type=number]");
            const nn = Math.min(await numbers.count(), 3);
            for (let i = 0; i < nn; i++) {
                try {
                    const el = numbers.nth(i);
                    if (!(await usable(el))) continue;
                    const label = await el.evaluate((e) => e.name || e.getAttribute("aria-label") || e.placeholder || "number");
                    await el.fill("", { timeout: 3000 });
                    await el.pressSequentially("abc", { delay: 0, timeout: 3000 });
                    const v = await el.inputValue();
                    if (/[a-df-z]/i.test(v)) add("type", "low", "number:" + i, "“" + label + "” is a number field but letters are accepted (it kept “" + v + "”)");
                } catch (e) { /* not typeable */ }
            }
        } catch (e) {
            // A form that cannot be inspected (it vanished, a script replaced it) says nothing about the app.
        }
    }
    return out;
}

/**
 * The first link or source on the site's own origin that names the uploaded file in its address, or a link whose text names it (an app
 * that stores uploads as <uuid>.html), absolute, or "": a mailto: link echoing the probe's e-mail is not it.
 */
async function uploadLink(page, origin, file) {
    return page.evaluate((a) => {
        for (const el of document.querySelectorAll("a[href],[src]")) {
            const v = el.href || el.src;
            if (typeof v !== "string" || v.indexOf(a.origin + "/") !== 0) continue;
            if (v.indexOf(a.name) >= 0 || (el.tagName === "A" && (el.textContent || "").indexOf(a.file) >= 0)) return v;
        }
        return "";
    }, { name: (file || UPLOAD_NAME).replace(/\.\w+$/, ""), file: file || UPLOAD_NAME, origin: origin });
}

/** Upload the probe file (the SVG when svg is true) through the form (rule 4 of the module comment); returns [{ kind, severity, text }]. */
async function inputUpload(page, url, form, svg) {
    const origin = new URL(url).origin;
    const out = [];
    let sent = 0;
    let refused = false;
    const onResponse = (r) => {
        try {
            if (r.request().method() === "GET" || inputSite(r.url()) !== inputSite(url)) return;
            sent++;
            if (r.status() >= 400) refused = true;
        } catch (e) { /* ignore */ }
    };
    await page.goto(url, { waitUntil: "load", timeout: 30000 });
    const f = page.locator("form").nth(form.index);
    const file = f.locator("input[type=file]").first();
    const accept = ((await file.getAttribute("accept")) || "").trim();
    if (svg && !/image\/|\.(svg|png|jpe?g|gif|webp|avif|bmp|ico)\b/i.test(accept)) return out;
    const probe = svg ? UPLOAD_SVG : { name: UPLOAD_NAME, mimeType: "text/html", body: "<p " + UPLOAD_MARKER + ">c4t upload probe</p>" };
    // Other fields get a plain valid value, so a required one does not stop the upload.
    const fields = f.locator(INPUT_TEXT_FIELDS);
    const n = Math.min(await fields.count(), 6);
    for (let i = 0; i < n; i++) {
        const type = await fields.nth(i).getAttribute("type");
        await fields.nth(i).fill(type === "email" ? "c4t-probe@example.test" : type === "url" ? "https://example.test/" : type === "tel" ? "5550100" : "C4T upload probe", { timeout: 5000 }).catch(() => undefined);
    }
    await file.setInputFiles({ name: probe.name, mimeType: probe.mimeType, buffer: Buffer.from(probe.body) }, { timeout: 5000 });
    page.on("response", onResponse);
    try {
        const btn = f.locator("button[type=submit],input[type=submit],button:not([type])").first();
        if (await btn.count()) await btn.click({ timeout: 5000 });
        else if (n) await fields.first().press("Enter", { timeout: 5000 });
        else return out;
        await page.waitForLoadState("load", { timeout: 10000 }).catch(() => undefined);
        await page.waitForTimeout(400);
    } finally {
        page.off("response", onResponse);
    }
    if (!sent || refused) return out;
    // The page the form led to, else the form's page again (a list of uploads).
    let href = await uploadLink(page, origin, probe.name);
    if (!href) {
        await page.goto(url, { waitUntil: "load", timeout: 30000 });
        href = await uploadLink(page, origin, probe.name);
    }
    if (!href) return out;
    // Only a file the site links back was taken: many apps answer a refused upload with 200 and an error on the form's page.
    const takes = !accept || accept.split(",").some((t) => (svg ? /^(\.svg|image\/svg\+xml|image\/\*|\*\/\*)$/i : /^(\.html?|text\/html|text\/\*|\*\/\*)$/i).test(t.trim()));
    if (!takes) out.push({ kind: "accept", severity: "low", text: "it accepted a file type the field says it does not take (an ." + (svg ? "svg" : "html") + " file; the field says “" + accept + "”)" });
    const res = await page.request.get(href, { timeout: 15000 });
    const type = (res.headers()["content-type"] || "").toLowerCase();
    const disposition = (res.headers()["content-disposition"] || "").toLowerCase();
    const sandboxed = /\bsandbox\b/i.test(res.headers()["content-security-policy"] || "");
    if (!res.ok() || new URL(res.url()).origin !== origin || type.indexOf(svg ? "image/svg+xml" : "text/html") < 0 || disposition.indexOf("attachment") >= 0 || sandboxed) return out;
    await page.goto(href, { waitUntil: "load", timeout: 30000 });
    if (await page.locator("[" + UPLOAD_MARKER + "]").count()) out.push({ kind: svg ? "svg" : "upload", severity: "high", text: new URL(href).pathname });
    return out;
}

/**
 * Probe the page's safe forms and fail with one line per problem.
 * mode: space-separated words. "safe" (default) or "all" picks the forms; "nolimits" switches the client-side limit checks
 * (maxlength, required, email/number types) off. Older specs say just "safe" or "all", which keeps the limit checks on.
 */
async function inputAssert(page, mode) {
    const words = String(mode || "safe").split(/\s+/);
    const site = inputSite(page.url());
    const url = page.url();
    const forms = (await inputForms(page, words.indexOf("all") >= 0 ? "all" : "safe")).slice(0, INPUT_MAX_FORMS);
    if (forms.length === 0) return;
    const blankBefore = await page.evaluate(() => ((document.body && document.body.innerText) || "").trim().length === 0);

    let current = null;
    const found = [];
    const note = (kind, severity, form, probe, text) => {
        const key = kind + "|" + form.index + "|" + probe.id;
        if (!found.some((f) => f.key === key)) found.push({ key: key, kind: kind, severity: severity, form: form, probe: probe, text: text });
    };
    // Required fields of a form with the browser's checks off: reported only when the "nothing is entered" probe is accepted.
    const held = [];
    const accepted = new Set();
    if (words.indexOf("nolimits") < 0) {
        for (const l of await inputLimits(page, forms)) {
            if (l.ifAccepted) held.push(l);
            else note(l.kind, l.severity, l.form, { id: l.id, words: "" }, l.text);
        }
    }
    // What the page does on its own when it is opened again before a probe (a widget's 500, a script error on load) is no answer to the
    // input: kept aside, and only what is new after the probe is the form's.
    const onLoad = new Set();
    let settled = false, last = null, opening = 0;
    const onError = (e) => {
        const text = String((e && e.message) || e).slice(0, 80);
        if (!current) onLoad.add("script|" + text);
        else if (!onLoad.has("script|" + text)) note("script", "medium", current.form, current.probe, text);
    };
    const onResponse = (r) => {
        try {
            if (inputSite(r.url()) !== site) return;
            // Judged by when the request was sent, however late it is answered: during a probe it is that probe's, while the page
            // is being opened it is the page's own.
            const sent = r.request().timing().startTime;
            // The form sent empty was accepted: a page it opened, or a write it sent, answered without an error.
            if (r.status() < 400) {
                if (current && current.probe.id === "empty" && !(sent > 0 && sent < current.start) && (r.request().resourceType() === "document" || r.request().method() !== "GET")) accepted.add(current.form.index);
                return;
            }
            if (r.status() < 500) return;
            const u = new URL(r.url());
            const key = "server|" + r.status() + "|" + u.origin + u.pathname;
            const owner = !(sent > 0) ? current : current && sent >= current.start ? current : last && sent >= last.start && sent < opening ? last : null;
            if (!owner) onLoad.add(key);
            else if (!onLoad.has(key)) note("server", "high", owner.form, owner.probe, "HTTP " + r.status());
        } catch (e) { /* ignore */ }
    };
    page.on("pageerror", onError);
    page.on("response", onResponse);
    try {
        for (const form of forms) {
            if (!form.text) continue;
            for (const probe of INPUT_PROBES) {
                if (current) last = current;
                current = null;
                opening = Date.now();
                try {
                    await page.goto(url, { waitUntil: "load", timeout: 30000 });
                    // Once: a single-page app's script errors after "load" are the page's own; the kept set serves every later probe.
                    if (!settled) await page.waitForLoadState("networkidle", { timeout: 2000 }).catch(() => undefined);
                    settled = true;
                    current = { form: form, probe: probe, start: Date.now() };
                    const f = page.locator("form").nth(form.index);
                    const fields = f.locator(INPUT_TEXT_FIELDS);
                    // A form the app's script draws after "load" (once its data came) is not there yet: counted now, every probe after the
                    // first (which waited for a quiet network) would be skipped unsent.
                    await fields.first().waitFor({ state: "attached", timeout: 5000 }).catch(() => undefined);
                    // Only fields a visitor can type into: a hidden one (a honeypot, a widget's own input) cannot be filled, and waiting on it
                    // would end every probe of the form unsent.
                    const typed = [];
                    for (let i = 0, n = await fields.count(); i < n && typed.length < 3; i++) {
                        const el = fields.nth(i);
                        if ((await el.isVisible()) && (await el.isEditable())) typed.push(el);
                    }
                    if (!typed.length) continue;
                    for (const el of typed) await el.fill(probe.value, { timeout: 5000 });
                    const btn = f.locator("button[type=submit],input[type=submit],button:not([type])").first();
                    if (await btn.count()) await btn.click({ timeout: 5000 });
                    else await typed[0].press("Enter", { timeout: 5000 });
                    await page.waitForLoadState("load", { timeout: 10000 }).catch(() => undefined);
                    await page.waitForTimeout(400);
                    const state = await page.evaluate(() => ({
                        // The marker as an element, or its handler on the element whose quoted attribute it was echoed into (value="…"
                        // unescaped): the typed quote ended the attribute, so the handler became the element's own.
                        markup: !!document.querySelector("[data-aitp-probe][onmouseover]") || Array.from(document.querySelectorAll("[onmouseover]")).some((el) => el.getAttribute("onmouseover") === "void 0" && Array.from(el.attributes).some((a) => a.value.indexOf("data-aitp-probe") >= 0)),
                        blank: ((document.body && document.body.innerText) || "").trim().length === 0,
                    }));
                    if (probe.id === "markup" && state.markup) note("markup", "high", form, probe, "");
                    if (state.blank && !blankBefore) note("blank", "high", form, probe, "");
                } catch (e) {
                    // A probe that could not be carried out (field not fillable, navigation timed out) says nothing about the app.
                }
            }
        }
    } finally {
        current = null;
        page.off("pageerror", onError);
        page.off("response", onResponse);
    }
    for (const l of held) if (accepted.has(l.form.index)) note(l.kind, l.severity, l.form, { id: l.id, words: "" }, l.text + "; the site accepted the form sent empty");
    for (const form of forms) {
        if (!form.upload) continue;
        for (const svg of [false, true]) {
            try {
                for (const u of await inputUpload(page, url, form, svg)) note(u.kind, u.severity, form, { id: u.kind + (svg ? "-svg" : ""), words: "" }, u.text);
            } catch (e) {
                // An upload that could not be carried out (no submit, navigation timed out) says nothing about the app.
            }
        }
    }
    if (found.length === 0) return;
    const rank = { high: 0, medium: 1, low: 2 };
    found.sort((a, b) => rank[a.severity] - rank[b.severity]);
    const where = (f) => "the form with the “" + f.form.label + "” field";
    const all = found.map((f) => {
        if (f.kind === "maxlength" || f.kind === "required" || f.kind === "type" || f.kind === "accept") return "- [" + f.severity + "] In " + where(f) + ", " + f.text;
        if (f.kind === "svg") return "- [high] In " + where(f) + ", an uploaded SVG image is served back from your site as a document (" + f.text + "), where any script it holds would run in visitors’ browsers. Serve uploads as downloads or from a separate domain, or refuse SVG.";
        if (f.kind === "upload") return "- [high] In " + where(f) + ", an uploaded .html file is served back as a web page from your site (" + f.text + "), so an upload could run in visitors’ browsers. Serve uploads as downloads or from a separate domain.";
        if (f.kind === "markup") return "- [high] " + where(f) + " shows what you type as page markup instead of plain text (possible cross-site scripting)";
        if (f.kind === "server") return "- [high] " + where(f) + " makes the server fail (" + f.text + ") when " + f.probe.words;
        if (f.kind === "script") return "- [medium] " + where(f) + " triggers a script error when " + f.probe.words + ": " + f.text;
        return "- [high] The page goes blank after " + where(f) + " is submitted when " + f.probe.words;
    });
    let text = INPUT_PREFIX + " " + found.length + (found.length === 1 ? " problem was" : " problems were") + " found in how this page handles input (" + forms.length + (forms.length === 1 ? " form" : " forms") + " tried)";
    // Whole lines only, at most 6, within what the runner keeps of a step's error (800 characters), with room for the "...and N more" line.
    let n = 0;
    while (n < all.length && n < 6 && (n === 0 || text.length + 1 + all[n].length + (n + 1 < all.length ? 30 : 0) <= INPUT_MAX_CHARS)) text += "\n" + all[n++];
    if (all.length > n) text += "\n- [low] ...and " + (all.length - n) + " more";
    throw new Error(text);
}
`;

export interface InputRuntime {
    inputAssert(page: Page, mode?: string): Promise<void>;
    inputForms(page: Page, mode: string): Promise<Array<{ index: number; method: string; label: string; text: boolean; upload: boolean }>>;
    /** Client-side limit checks only (nothing is submitted); used by tests to prove that. */
    inputLimits(page: Page, forms: Array<{ index: number; method: string; label: string }>): Promise<Array<{ kind: string; severity: string; id: string; text: string; ifAccepted?: boolean }>>;
}

let runtime: InputRuntime | undefined;

/** The exact helper the generated scripts carry, compiled for use inside the engine and in tests. */
export function loadInputRuntime(): InputRuntime {
    runtime ??= new Function(`${INPUT_HELPER_SOURCE}\nreturn { inputAssert, inputForms, inputLimits };`)() as InputRuntime;
    return runtime;
}

/** Live (interpreter) execution of an input-handling assert. */
export async function runInputCheck(page: Page, mode: string | undefined): Promise<void> {
    await loadInputRuntime().inputAssert(page, mode);
}

/** How to fix, in plain words (appended to a finding's reason). */
export const INPUT_ADVICE =
    "Show what visitors type as text, never as HTML (escape it before putting it on the page). Validate and limit input on the server and handle empty, very long and unusual characters without crashing. Check the server log for the failing request. If a field has a size limit, enforce it on the server too and keep the page's maxlength correct; only mark a field required where the form really checks it (no novalidate). Serve uploaded files as downloads (Content-Disposition: attachment) or from a separate domain, and check their type on the server.";

export const INPUT_BASIS = "form handles unusual input badly";
