/**
 * The plain words for each rule an accessibility audit can report: what is wrong, what it means for the people it affects and what to do.
 * The one source for the Accessibility agent's page (web) and its report. Pure data: the web app bundles it.
 * tests/engine/checks/a11y-words-unit.test.ts fails when the installed axe-core runs a WCAG A/AA rule that has no words here.
 */
import type { A11yImpact } from "./audit.js";

/** What an impact level says about the people affected (axe's own definitions of the levels). */
export const IMPACT_WORDS: Record<A11yImpact, string> = {
    critical: "can stop people who use a screen reader, keyboard or other assistive technology from using this part of the page at all",
    serious: "makes this part of the page hard, sometimes impossible, to use with assistive technology",
    moderate: "makes the page harder to use for some people with disabilities",
    minor: "is a small barrier or annoyance for some people with disabilities",
};

const CRITERIA: Record<string, string> = {
    "1.1.1": "Non-text Content (level A)",
    "1.2.1": "Audio-only and Video-only (level A)",
    "1.2.2": "Captions (level A)",
    "1.3.1": "Info and Relationships (level A)",
    "1.3.5": "Identify Input Purpose (level AA)",
    "1.4.1": "Use of Color (level A)",
    "1.4.2": "Audio Control (level A)",
    "1.4.3": "Contrast (level AA)",
    "1.4.4": "Resize Text (level AA)",
    "1.4.12": "Text Spacing (level AA)",
    "2.1.1": "Keyboard (level A)",
    "2.1.2": "No Keyboard Trap (level A)",
    "2.2.1": "Timing Adjustable (level A)",
    "2.2.2": "Pause, Stop, Hide (level A)",
    "2.4.1": "Bypass Blocks (level A)",
    "2.4.2": "Page Titled (level A)",
    "2.4.4": "Link Purpose (level A)",
    "2.4.7": "Focus Visible (level AA)",
    "3.1.1": "Language of Page (level A)",
    "3.1.2": "Language of Parts (level AA)",
    "3.3.2": "Labels or Instructions (level A)",
    "4.1.2": "Name, Role, Value (level A)",
};

const UNNAMED = (kind: string) => `People using a screen reader are told there is ${kind}, but not what it is for.`;
const MISREAD = "A screen reader may announce this part of the page wrongly or skip it, so people who cannot see it do not know what it is or what state it is in.";
const ASK_DEVELOPER = "Ask a developer to correct the accessibility (ARIA) attributes on it";

/** Rule: title, what it means for people, what to do, WCAG criterion, and why the check sometimes leaves it to a person. */
const RULES: Record<string, readonly [title: string, what: string, fix: string, wcag: string, unsure?: string]> = {
    "area-alt": ["A clickable area of an image has no name", "People using a screen reader hear a link but not where it goes.", "Give each area of the image map an alt text that says where it leads.", "2.4.4"],
    "aria-allowed-attr": ["A control gives screen readers details that do not fit it", MISREAD, `${ASK_DEVELOPER}: remove the ones its role does not allow.`, "4.1.2"],
    "aria-braille-equivalent": ["A braille label has no spoken equivalent", "People using a screen reader with speech miss what braille readers are told.", "Add an ordinary label next to the braille one.", "4.1.2"],
    "aria-command-name": ["A button, link or menu item has no name", UNNAMED("something to press"), "Give it text or an aria-label that says what it does.", "4.1.2"],
    "aria-conditional-attr": ["A control gives screen readers conflicting details", MISREAD, `${ASK_DEVELOPER}, so they agree with what the control is.`, "4.1.2"],
    "aria-deprecated-role": ["An element uses an outdated screen reader role", MISREAD, `${ASK_DEVELOPER}: replace the outdated role with a current one.`, "4.1.2"],
    "aria-hidden-body": ["The whole page is hidden from screen readers", "People using a screen reader find an empty page.", "Remove aria-hidden=\"true\" from the page's <body>.", "4.1.2"],
    "aria-hidden-focus": ["A hidden control can still be reached with the keyboard", "People using a screen reader land on something that is not announced, and do not know where they are.", "Take the hidden control out of the Tab order, or stop hiding it from screen readers.", "4.1.2", "The control may be taken out of the Tab order by the page's own code. Press Tab through the page and see whether focus lands on it."],
    "aria-input-field-name": ["A field has no name", UNNAMED("a field"), "Give the field a visible label, or an aria-label that says what to enter.", "4.1.2"],
    "aria-meter-name": ["A gauge has no name", "People using a screen reader hear a value but not what it measures.", "Give it a label that says what it measures.", "1.1.1"],
    "aria-progressbar-name": ["A progress bar has no name", "People using a screen reader hear progress but not of what.", "Give the progress bar a label that says what is in progress.", "1.1.1"],
    "aria-prohibited-attr": ["A label is on an element that cannot have one", "Many screen readers ignore this label, so people who rely on it miss what it says.", "Put the text on the page itself, or give the element a role that can have a label.", "4.1.2", "Some screen readers read this label and others do not. Check that what it says is also readable without it."],
    "aria-required-attr": ["A control does not tell screen readers its state", "People using a screen reader cannot tell, for example, whether it is on or off.", `${ASK_DEVELOPER}: add the ones its role needs.`, "4.1.2"],
    "aria-required-children": ["A list, menu or table is missing its parts for screen readers", "People using a screen reader are not told how many items there are, or cannot move through them.", "Give the items inside it the roles that belong to it, or use ordinary HTML lists and tables.", "1.3.1"],
    "aria-required-parent": ["An item is not inside the list, menu or table it belongs to", "People using a screen reader hear the item without knowing what it is part of.", "Put the item inside the matching list, menu or table element.", "1.3.1"],
    "aria-roles": ["An element has a screen reader role that does not exist", MISREAD, `${ASK_DEVELOPER}: correct or remove the role.`, "4.1.2"],
    "aria-tab-name": ["A tab has no name", UNNAMED("a tab"), "Give the tab text that says what it opens.", "4.1.2"],
    "aria-toggle-field-name": ["A switch or checkbox has no name", UNNAMED("something to switch on or off"), "Give it a visible label, or an aria-label that says what it switches.", "4.1.2"],
    "aria-tooltip-name": ["A tooltip has no text for screen readers", "People using a screen reader miss what the tooltip says.", "Put the text inside the tooltip element.", "4.1.2"],
    "aria-valid-attr-value": ["A control gives screen readers a value that is not valid", MISREAD, `${ASK_DEVELOPER}: correct the value.`, "4.1.2", "It points to another part of the page that was not there during the check; it may appear later. Open it and check that the part it names exists."],
    "aria-valid-attr": ["A control has a misspelled accessibility attribute", "Screen readers ignore it, so what it should say is lost.", `${ASK_DEVELOPER}: correct the misspelled name.`, "4.1.2"],
    "autocomplete-valid": ["A field's autofill setting is wrong", "Browsers cannot fill the field in, which people with memory or movement difficulties rely on.", "Set the field's autocomplete attribute to a standard value, such as \"email\".", "1.3.5"],
    "avoid-inline-spacing": ["Text spacing cannot be changed", "People with dyslexia or low vision who widen the spacing to read cannot do so here.", "Set the spacing in the style sheet, without !important in the element's own style.", "1.4.12"],
    blink: ["Text blinks", "Blinking text is hard to read and distracts people with attention difficulties.", "Remove the <blink> element.", "2.2.2"],
    "button-name": ["A button has no name", "People using a screen reader hear only “button” and cannot tell what it does.", "Give the button text, or an aria-label that says what it does.", "4.1.2"],
    bypass: ["There is no way to skip to the main content", "People using a keyboard go through the whole menu again on every page.", "Add a “Skip to main content” link, or mark the main part of the page with <main>.", "2.4.1", "Check that there is a way past the repeated menu, such as a skip link or headings."],
    "color-contrast": ["Some text is too faint to read easily", "People with low vision, or anyone in bright light, may not be able to read it against its background.", "Make the text darker or its background lighter: a contrast of at least 4.5 to 1, or 3 to 1 for large text.", "1.4.3", "The colours could not be measured, for example because the text is on a picture or a gradient. Look at the text and judge whether it is easy to read."],
    "definition-list": ["A list of terms is built wrongly", "People using a screen reader are not told which description belongs to which term.", "Keep only <dt> and <dd> pairs directly inside the <dl>.", "1.3.1"],
    dlitem: ["A term or description is outside its list", "People using a screen reader are not told that it is part of a list.", "Put the <dt> and <dd> elements inside a <dl>.", "1.3.1"],
    "document-title": ["The page has no title", "People using a screen reader, and anyone with many tabs open, cannot tell which page this is.", "Give the page a <title> that says what it is.", "2.4.2"],
    "duplicate-id-aria": ["Two elements share the same id", "A label can be read out for the wrong field or control.", "Give each element its own id, and point the label at the right one.", "4.1.2", "Check that the label is read out for the right element."],
    "focus-visible": ["Keyboard users cannot see where they are", "People who use a keyboard instead of a mouse cannot tell which link or button they are on.", "Show a clear outline around the element when it has focus.", "2.4.7"],
    "form-field-multiple-labels": ["A field has more than one label", "Screen readers may read only one of the labels, or the wrong one.", "Keep one label for the field.", "3.3.2", "Listen to the field with a screen reader and check that what it says makes sense."],
    "frame-focusable-content": ["Part of the page cannot be reached with the keyboard", "People who use a keyboard instead of a mouse cannot use what is in the embedded page.", "Remove tabindex=\"-1\" from the frame.", "2.1.1"],
    "frame-title-unique": ["Two embedded pages have the same name", "People using a screen reader cannot tell them apart.", "Give each frame its own title.", "4.1.2"],
    "frame-title": ["An embedded page has no name", "People using a screen reader do not know what is inside it, such as a video or a payment form.", "Give the frame a title that says what it holds.", "4.1.2"],
    "html-has-lang": ["The page does not say which language it is in", "A screen reader may read it with the wrong pronunciation.", "Add the language to the page, for example <html lang=\"en\">.", "3.1.1"],
    "html-lang-valid": ["The page names a language that does not exist", "A screen reader may read it with the wrong pronunciation.", "Use a valid language code, for example <html lang=\"en\">.", "3.1.1"],
    "html-xml-lang-mismatch": ["The page names two different languages", "A screen reader may read it with the wrong pronunciation.", "Use the same language in the page's lang and xml:lang attributes.", "3.1.1"],
    "image-alt": ["An image has no description", "People using a screen reader do not know what the image shows.", "Add an alt text that says what the image shows, or an empty one (alt=\"\") if it is only decoration.", "1.1.1"],
    "input-button-name": ["A form button has no name", "People using a screen reader hear only “button” and cannot tell what it does.", "Give the button a value or an aria-label that says what it does.", "4.1.2"],
    "input-image-alt": ["An image button has no name", "People using a screen reader hear only “button” and cannot tell what it does.", "Add an alt text that says what the button does.", "1.1.1"],
    "keyboard-trap": ["Keyboard users get stuck", "People who use a keyboard instead of a mouse cannot leave this part of the page or go on.", "Let Tab and Shift+Tab move out of this part of the page.", "2.1.2"],
    label: ["A field has no label", UNNAMED("a field"), "Give the field a visible label tied to it, or an aria-label.", "4.1.2"],
    "link-in-text-block": ["A link looks like the text around it", "People who cannot tell the colours apart do not see that it is a link.", "Underline the link, or make it stand out by more than its colour.", "1.4.1", "The colours could not be measured. Check that the link stands out without relying on colour."],
    "link-name": ["A link has no name", "People using a screen reader hear only “link” and cannot tell where it goes.", "Give the link text, or an aria-label that says where it goes.", "2.4.4"],
    list: ["A list is built wrongly", "People using a screen reader are not told that it is a list, or how many items it has.", "Keep only <li> elements directly inside the <ul> or <ol>.", "1.3.1"],
    listitem: ["A list item is outside its list", "People using a screen reader are not told that it is part of a list.", "Put the <li> elements inside a <ul> or <ol>.", "1.3.1"],
    marquee: ["Text scrolls by itself", "Moving text is hard to read and distracts people with attention difficulties.", "Remove the <marquee> element.", "2.2.2"],
    "meta-refresh": ["The page reloads or moves on by itself", "People who read slowly, or use a screen reader, lose their place before they are done.", "Remove the timed refresh, or let people turn it off.", "2.2.1", "Check whether the page moves on before a person has had time to read it."],
    "meta-viewport": ["The page cannot be zoomed on a phone", "People with low vision cannot make the text large enough to read.", "Remove user-scalable=no and any maximum-scale below 2 from the page's viewport setting.", "1.4.4"],
    "nested-interactive": ["A control is inside another control", "People using a screen reader or a keyboard may not be able to reach or use the inner one.", "Separate them, for example do not put a button inside a link.", "4.1.2"],
    "no-autoplay-audio": ["Sound plays by itself", "It talks over a screen reader, so people who rely on one cannot hear the page.", "Do not start the sound by itself, or add a control to stop it.", "1.4.2", "The length of the sound could not be read. Open the page and check whether sound starts by itself for more than three seconds, with no way to stop it."],
    "object-alt": ["Embedded content has no description", "People using a screen reader do not know what it is.", "Add a text that says what it shows.", "1.1.1"],
    "role-img-alt": ["A picture has no description", "People using a screen reader do not know what the picture shows.", "Add an aria-label that says what it shows, or hide it from screen readers if it is only decoration.", "1.1.1"],
    "scrollable-region-focusable": ["An area cannot be scrolled with the keyboard", "People who use a keyboard instead of a mouse cannot see the rest of what is in it.", "Make the area focusable with tabindex=\"0\".", "2.1.1"],
    "select-name": ["A drop-down list has no name", UNNAMED("a list to choose from"), "Give the drop-down a visible label tied to it, or an aria-label.", "4.1.2"],
    "server-side-image-map": ["An image's links work only with a mouse", "People who use a keyboard cannot follow them.", "Replace the image map with ordinary links, or a client-side map.", "2.1.1", "Check that every place the image leads to can also be reached with the keyboard."],
    "summary-name": ["A section that opens and closes has no name", "People using a screen reader do not know what opening it shows.", "Put text in the <summary> element that says what the section holds.", "4.1.2"],
    "svg-img-alt": ["A drawing or icon has no description", "People using a screen reader do not know what it shows.", "Add a <title> or aria-label that says what it shows, or hide it from screen readers if it is only decoration.", "1.1.1"],
    "td-headers-attr": ["A table cell points to the wrong heading", "People using a screen reader hear the wrong heading, or none, for the cell.", "Make the cell's headers attribute name heading cells of the same table.", "1.3.1", "Read the table with a screen reader and check that each cell is announced with the right heading."],
    "th-has-data-cells": ["A table heading has no cells", "People using a screen reader cannot tell which cells the heading is about.", "Tie each heading to its cells, or make it an ordinary cell.", "1.3.1", "Check that each heading in the table belongs to some cells."],
    "valid-lang": ["Part of the page names a language that does not exist", "A screen reader may read that part with the wrong pronunciation.", "Use a valid language code in its lang attribute.", "3.1.2"],
    "video-caption": ["A video has no captions", "People who are deaf or hard of hearing miss what is said.", "Add captions to the video.", "1.2.2", "The check cannot tell whether the video has speech or has captions in the picture. Play it and look."],
};

export interface RuleWords {
    title: string;
    /** What it means for the people it affects. */
    what: string;
    /** What to do; null for a rule with no words here. */
    fix: string | null;
    /** "4.1.2 Name, Role, Value (level A)". */
    wcag: string | null;
    /** What a person has to look at when the check could not decide. */
    unsure: string;
}

/** A rule's plain words; one that has none here keeps the checker's own sentence (`help`) as its title. */
export function ruleWords(rule: string, help: string, impact: A11yImpact): RuleWords {
    const r = Object.hasOwn(RULES, rule) ? RULES[rule] : undefined;
    const unsure = r?.[4] ?? "The automatic check could not tell whether this is a problem. Look at the element with the keyboard or a screen reader and decide.";
    return r ? { title: r[0], what: r[1], fix: r[2], wcag: `${r[3]} ${CRITERIA[r[3]]}`, unsure } : { title: help, what: `This ${IMPACT_WORDS[impact]}.`, fix: null, wcag: null, unsure };
}

/**
 * "5 things to fix on 1 page", the agent's result in one line (its page and its Workspace card). An issue below the impact that fails an
 * audit is one to consider, not to fix; an old run's audit names five rules at most, so there may be more.
 */
export function toFixLine(o: { rules: ReadonlyArray<{ rule: string; belowLevel?: true }>; pages: ReadonlyArray<{ state: string; issues: ReadonlyArray<{ rule: string }>; moreRules: number }> }): string {
    const fix = new Set(o.rules.filter((r) => !r.belowLevel).map((r) => r.rule));
    if (!fix.size) return "Nothing to fix";
    const broken = o.pages.filter((p) => p.state === "issues");
    const on = broken.filter((p) => p.issues.some((i) => fix.has(i.rule))).length;
    return `${broken.some((p) => p.moreRules) ? "At least " : ""}${fix.size} thing${fix.size === 1 ? "" : "s"} to fix on ${on} page${on === 1 ? "" : "s"}`;
}
