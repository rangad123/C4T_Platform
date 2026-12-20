/**
 * Text tests, step 2: the grammar. One table says how every step of the canonical spec is written as one line of text. The parser,
 * the printer, the "Phrases you can use" list in the editor and the documentation are all made from this table, so they cannot drift.
 * A test (tests/engine/steps/dsl-unit.test.ts) fails when a step action or a check of the schema has no phrase.
 *
 * A phrase is a template of words and slots:
 *   Click {locator:loc}                                  words are matched without regard to case, slots read a value
 *   Expect no accessibility problems[ of impact {expected:str} or worse][ in {locator:loc}]
 *                                                        [ ... ] is a part that is written only when its slots have values
 * A slot is named after the step field it fills, so a phrase needs no code of its own: `fixed` are fields the phrase sets itself,
 * `absent` are fields that must not be there for the phrase to describe a step.
 */

export type SlotType = "str" | "url" | "int" | "scalar" | "loc" | "json" | "method" | "args" | "reqopts" | "keep";

export interface PhraseDef {
    id: string;
    /** The heading it has in the "Phrases you can use" list. */
    group: string;
    /**
     * Which kind of test the phrase belongs to. "desktop" phrases exist so every step has a phrase, but desktop tests are not written as text. "mobile"
     * phrases print and read back (so a phone step has its line), but a web or API test refuses them and the editor's list leaves them out.
     */
    for: "web" | "api" | "both" | "desktop" | "mobile";
    /** One plain sentence for the reference. */
    about: string;
    template: string;
    /** Other ways to write the same step. They are read, never printed. */
    aliases?: string[];
    /** A complete line that uses the phrase. A test checks that it reads back as this phrase. */
    example: string;
    /** Fields of the step the phrase sets (always includes `action`). */
    fixed: Record<string, unknown>;
    /** Fields that must be missing from a step for this phrase to describe it. */
    absent?: string[];
}

const NAV = "Go to a page";
const ACT = "Do something on the page";
const SEE = "Check what the page shows";
const HEALTH = "Check the page as a whole";
const CALL = "Call an API";
const ANSWER = "Check the answer";
const ANSWER_SAFE = "Check the answer's safety and speed";
const REUSE = "Reuse steps";

const a = (check: string, extra: Record<string, unknown> = {}) => ({ action: "assert", check, ...extra });
const r = (check: string, extra: Record<string, unknown> = {}) => ({ action: "assertResponse", check, ...extra });

/** Order matters: when two phrases could read the same line, the first one wins. More specific phrases come first. */
export const PHRASES: readonly PhraseDef[] = [
    // ── going and doing ────────────────────────────────────────────────
    { id: "navigate", group: NAV, for: "web", about: "Open an address or a path of the site.", template: "Go to {url:url}", aliases: ["Open {url:url}", "Visit {url:url}"], example: "Go to /login", fixed: { action: "navigate" } },
    { id: "back", group: NAV, for: "web", about: "Go back to the previous page, as the browser's Back button does.", template: "Go back", example: "Go back", fixed: { action: "back" } },
    { id: "click", group: ACT, for: "web", about: "Click an element.", template: "Click {locator:loc}", example: 'Click the "Sign in" button', fixed: { action: "click" } },
    { id: "click-popup", group: ACT, for: "web", about: "Click an element that opens a popup window or a new tab. Later steps that end with in the popup work in it.", template: "Click {locator:loc} and wait for the popup", example: 'Click the "Terms" link and wait for the popup', fixed: { action: "click", opensPopup: true } },
    { id: "fill", group: ACT, for: "web", about: "Type text into a field. Use a {{credentials.password}} style placeholder for secrets.", template: "Type {value:str} into {locator:loc}", aliases: ["Enter {value:str} into {locator:loc}"], example: 'Type "{{credentials.username}}" into the "Email" field', fixed: { action: "fill" } },
    { id: "select", group: ACT, for: "web", about: "Choose an option of a drop-down list.", template: "Choose the option {value:str} in {locator:loc}", aliases: ["Select {value:str} in {locator:loc}"], example: 'Choose the option "Large" in the "Size" field', fixed: { action: "select" } },
    { id: "check", group: ACT, for: "web", about: "Tick a box or a switch.", template: "Check {locator:loc}", example: 'Check the "Remember me" field', fixed: { action: "check", checked: true } },
    { id: "uncheck", group: ACT, for: "web", about: "Clear a box or a switch.", template: "Uncheck {locator:loc}", example: 'Uncheck the "Newsletter" field', fixed: { action: "check", checked: false } },
    // Before the key phrases: it is a press with a fixed device key, and the printer takes the first phrase that fits.
    { id: "phone-permission", group: ACT, for: "mobile", about: "Phone tests: when the phone asks for a permission, tap this answer; when it does not ask, nothing happens.", template: "When the phone asks for a permission, tap {locator:loc}", example: `When the phone asks for a permission, tap the text "Don't allow"`, fixed: { action: "press", key: "device:permission" } },
    { id: "press-in", group: ACT, for: "web", about: "Press a key while an element has focus.", template: "Press the key {key:str} in {locator:loc}", example: 'Press the key "Enter" in the "Search" field', fixed: { action: "press" } },
    { id: "press", group: ACT, for: "web", about: "Press a key on the page.", template: "Press the key {key:str}", example: 'Press the key "Escape"', fixed: { action: "press" }, absent: ["locator"] },
    { id: "hover", group: ACT, for: "web", about: "Move the pointer over an element.", template: "Hover over {locator:loc}", example: 'Hover over the "Menu" button', fixed: { action: "hover" } },
    { id: "drop", group: ACT, for: "web", about: "Drop a file of the project's test files onto a drop zone (an area files are dragged onto).", template: "Drop {file:str} onto {locator:loc}", example: 'Drop "report.pdf" onto the "Drop files here" text', fixed: { action: "upload", drop: true } },
    { id: "dialog-accept-says", group: ACT, for: "web", about: "Accept the next alert, confirm or prompt dialog; the next step must open it, and it must contain this text.", template: "Accept the next dialog saying {message:str}", example: 'Accept the next dialog saying "Delete course?"', fixed: { action: "dialog", response: "accept" }, absent: ["promptText"] },
    { id: "dialog-answer", group: ACT, for: "web", about: "Answer the next prompt dialog with a text (the next step must open it).", template: "Answer the next dialog with {promptText:str}", example: 'Answer the next dialog with "Blue"', fixed: { action: "dialog", response: "accept" }, absent: ["message"] },
    { id: "dialog-accept", group: ACT, for: "web", about: "Accept the next alert, confirm or prompt dialog (the next step must open it). Without this, dialogs are dismissed.", template: "Accept the next dialog", example: "Accept the next dialog", fixed: { action: "dialog", response: "accept" }, absent: ["message", "promptText"] },
    { id: "dialog-dismiss", group: ACT, for: "web", about: "Dismiss (cancel) the next dialog (the next step must open it).", template: "Dismiss the next dialog", example: "Dismiss the next dialog", fixed: { action: "dialog", response: "dismiss" }, absent: ["message", "promptText"] },
    { id: "download-named", group: ACT, for: "web", about: "Click a link or button that downloads a file, and check the file is not empty and its name contains a text.", template: "Download from {locator:loc} a file named like {filename:str}", example: 'Download from the "Export" button a file named like "report"', fixed: { action: "download" } },
    { id: "download", group: ACT, for: "web", about: "Click a link or button that downloads a file, and check the file is not empty.", template: "Download from {locator:loc}", example: 'Download from the "Export" button', fixed: { action: "download" }, absent: ["filename"] },
    { id: "upload", group: ACT, for: "web", about: "Put a file of the project's test files into a file field (or the file chooser a button opens).", template: "Upload {file:str} to {locator:loc}", example: 'Upload "photo.png" to the "Avatar" field', fixed: { action: "upload" } },
    { id: "drag", group: ACT, for: "web", about: "Drag an element and drop it on another one.", template: "Drag {locator:loc} to {target:loc}", example: 'Drag the "Card 1" listitem to the "Done" list', fixed: { action: "drag" } },
    // Emailed codes and magic links (hard sign-ins): the platform reads the project's test mailbox while the test runs.
    { id: "email-code-after", group: ACT, for: "web", about: "Wait for an email to an address of the test mailbox, then type the code that follows this text into a field.", template: "Wait for an email to {to:str} and type its code after {after:str} into {locator:loc}", example: 'Wait for an email to "qa+{{unique}}@example.test" and type its code after "Your code is" into the "Code" field', fixed: { action: "email", use: "code" } },
    { id: "email-code", group: ACT, for: "web", about: "Wait for an email to an address of the test mailbox, then type the code it contains (4 to 8 digits after a word such as code) into a field.", template: "Wait for an email to {to:str} and type its code into {locator:loc}", example: 'Wait for an email to "qa+{{unique}}@example.test" and type its code into the "Code" field', fixed: { action: "email", use: "code" }, absent: ["after"] },
    { id: "email-link", group: ACT, for: "web", about: "Wait for an email to an address of the test mailbox, then open its link (only a link to the application's own site). Optionally the link whose address or words contain a text.", template: "Wait for an email to {to:str} and open its link[ containing {after:str}]", example: 'Wait for an email to "qa+{{unique}}@example.test" and open its link containing "sign-in"', fixed: { action: "email", use: "link" }, absent: ["locator"] },
    { id: "continue-as", group: ACT, for: "web", about: "From here on, act as another of the project's test accounts: the session is cleared and that account signs in (submit as one account, approve as another).", template: "Continue as the test account {account:str}", example: 'Continue as the test account "manager"', fixed: { action: "continueAs" } },
    // Time and conditions (engine/web/conditions.ts).
    { id: "clock-install-at", group: ACT, for: "web", about: "Take over the page's clock from a date and time: time then moves only when a step moves it.", template: "Take over the clock from {time:str}", example: 'Take over the clock from "2025-01-15T09:00:00Z"', fixed: { action: "clock", op: "install" } },
    { id: "clock-install", group: ACT, for: "web", about: "Take over the page's clock from now: time then moves only when a step moves it.", template: "Take over the clock", example: "Take over the clock", fixed: { action: "clock", op: "install" }, absent: ["time"] },
    { id: "clock-forward", group: ACT, for: "web", about: "Move the page's clock ahead by some minutes (timers due on the way fire), for timeouts, expiry and countdowns.", template: "Move the clock {minutes:int} minutes ahead", example: "Move the clock 30 minutes ahead", fixed: { action: "clock", op: "fastForward" } },
    { id: "clock-pause", group: ACT, for: "web", about: "Stop the page's clock at a date and time.", template: "Stop the clock at {time:str}", example: 'Stop the clock at "2025-01-15T10:00:00Z"', fixed: { action: "clock", op: "pauseAt" } },
    { id: "clock-resume", group: ACT, for: "web", about: "Let a stopped clock run again.", template: "Let the clock run again", example: "Let the clock run again", fixed: { action: "clock", op: "resume" } },
    { id: "condition", group: ACT, for: "web", about: "Change a condition from here on: offline, online, colorScheme (light or dark), reducedMotion, forcedColors (high contrast), media (print), viewport (390x844), grantPermissions (geolocation,notifications), denyPermissions, geolocation (52.52,13.40).", template: "Set the condition {set:str} to {value:str}", example: 'Set the condition "colorScheme" to "dark"', fixed: { action: "condition" } },
    { id: "condition-plain", group: ACT, for: "web", about: "Change a condition that takes no value: offline, online or denyPermissions.", template: "Set the condition {set:str}", example: 'Set the condition "offline"', fixed: { action: "condition" }, absent: ["value"] },
    { id: "remember-value", group: ACT, for: "web", about: "Remember what a field holds under a name, to compare later or use as {{name}}.", template: "Remember the value of {locator:loc} as {name:str}", example: 'Remember the value of the "Quantity" field as "qty"', fixed: { action: "remember", from: "value" } },
    { id: "remember", group: ACT, for: "web", about: "Remember an element's text under a name (such as a price), to compare later or use as {{name}}.", template: "Remember the text of {locator:loc} as {name:str}", example: 'Remember the text of the test id "price" as "price"', fixed: { action: "remember", from: "text" } },
    { id: "wait-url", group: ACT, for: "web", about: "Wait until the address contains this text.", template: "Wait until the address contains {value:str}", example: 'Wait until the address contains "/cart"', fixed: { action: "wait", until: "url", ms: 0 } },
    { id: "wait-response-keep", group: ACT, for: "web", about: "Wait for a response, keep it as the latest answer (for the checks that follow) and remember values of it for later steps.", template: "Wait for a response from {value:str}{extract:keep}", example: 'Wait for a response from "/api/cart" and remember "subtotal" from "subtotal"', fixed: { action: "wait", until: "response", ms: 0 } },
    { id: "wait-response", group: ACT, for: "web", about: "Wait for a response from an address that contains this text (the step before causes it).", template: "Wait for a response from {value:str}", example: 'Wait for a response from "/api/cart"', fixed: { action: "wait", until: "response", ms: 0 } },
    { id: "wait-hidden", group: ACT, for: "web", about: "Wait until an element is gone.", template: "Wait until {locator:loc} is gone", example: 'Wait until the text "Loading" is gone', fixed: { action: "wait", until: "hidden", ms: 0 } },
    { id: "wait-visible", group: ACT, for: "web", about: "Wait until an element shows.", template: "Wait until {locator:loc} shows", example: 'Wait until the text "Saved" shows', fixed: { action: "wait", until: "visible", ms: 0 } },
    { id: "wait", group: ACT, for: "web", about: "Wait a fixed time, in milliseconds (at most 10000). Prefer an expectation: it waits only as long as needed.", template: "Wait {ms:int} ms", example: "Wait 500 ms", fixed: { action: "wait" } },
    { id: "launchApp", group: ACT, for: "desktop", about: "Start the Windows application of a desktop test.", template: "Start the application", example: "Start the application", fixed: { action: "launchApp" } },
    { id: "closeApp", group: ACT, for: "desktop", about: "Close the Windows application of a desktop test.", template: "Close the application", example: "Close the application", fixed: { action: "closeApp" } },

    // ── what the page shows ────────────────────────────────────────────
    { id: "see-visible-text", group: SEE, for: "web", about: "The page shows this text somewhere.", template: "Expect the page to show {expected:scalar}", example: 'Expect the page to show "Welcome back"', fixed: a("visible"), absent: ["locator"] },
    { id: "see-hidden-text", group: SEE, for: "web", about: "The page does not show this text.", template: "Expect the page not to show {expected:scalar}", example: 'Expect the page not to show "Error"', fixed: a("hidden"), absent: ["locator"] },
    { id: "see-visible", group: SEE, for: "web", about: "An element is visible.", template: "Expect {locator:loc} to be visible", example: 'Expect the text "Welcome back" to be visible', fixed: a("visible") },
    { id: "see-hidden", group: SEE, for: "web", about: "An element is not visible.", template: "Expect {locator:loc} to be hidden", example: 'Expect the test id "spinner" to be hidden', fixed: a("hidden") },
    { id: "see-enabled", group: SEE, for: "web", about: "An element can be used.", template: "Expect {locator:loc} to be enabled", example: 'Expect the "Pay" button to be enabled', fixed: a("enabled") },
    { id: "see-disabled", group: SEE, for: "web", about: "An element cannot be used yet.", template: "Expect {locator:loc} to be disabled", example: 'Expect the "Pay" button to be disabled', fixed: a("disabled") },
    { id: "see-page-text", group: SEE, for: "web", about: "The page contains this text.", template: "Expect the page to contain the text {expected:scalar}", example: 'Expect the page to contain the text "Order placed"', fixed: a("text"), absent: ["locator"] },
    { id: "see-text", group: SEE, for: "web", about: "An element contains this text.", template: "Expect {locator:loc} to contain the text {expected:scalar}", example: 'Expect the "Total" heading to contain the text "$12"', fixed: a("text") },
    { id: "see-value", group: SEE, for: "web", about: "A field holds this value.", template: "Expect {locator:loc} to have the value {expected:scalar}", example: 'Expect the "Email" field to have the value "ada@example.test"', fixed: a("value") },
    { id: "see-count", group: SEE, for: "web", about: "This many elements match.", template: "Expect {locator:loc} to appear {expected:scalar} times", aliases: ["Expect {locator:loc} to appear {expected:scalar} time"], example: 'Expect the "Item" listitem to appear 3 times', fixed: a("count") },
    { id: "see-url", group: SEE, for: "web", about: "The address of the page contains this text.", template: "Expect the address to contain {expected:scalar}", example: 'Expect the address to contain "/dashboard"', fixed: a("url") },
    { id: "see-title", group: SEE, for: "web", about: "The title of the page contains this text.", template: "Expect the page title to contain {expected:scalar}", example: 'Expect the page title to contain "Dashboard"', fixed: a("title") },
    { id: "see-checked", group: SEE, for: "web", about: "A box or switch is ticked.", template: "Expect {locator:loc} to be ticked", example: 'Expect the "Gift wrap" field to be ticked', fixed: a("checked") },
    { id: "see-unchecked", group: SEE, for: "web", about: "A box or switch is not ticked.", template: "Expect {locator:loc} not to be ticked", example: 'Expect the "Express" field not to be ticked', fixed: a("unchecked") },
    { id: "see-focused", group: SEE, for: "web", about: "An element has the keyboard focus.", template: "Expect {locator:loc} to have the focus", example: 'Expect the "Email" field to have the focus', fixed: a("focused") },
    { id: "see-editable", group: SEE, for: "web", about: "A field can be typed in.", template: "Expect {locator:loc} to be editable", example: 'Expect the "Email" field to be editable', fixed: a("editable") },
    { id: "see-in-view", group: SEE, for: "web", about: "An element is in the visible part of the page.", template: "Expect {locator:loc} to be in view", example: 'Expect the "Pay" button to be in view', fixed: a("inViewport") },
    { id: "see-attribute-value", group: SEE, for: "web", about: "An element's attribute has this value.", template: "Expect {locator:loc} to have the attribute {name:str} set to {expected:scalar}", example: 'Expect the "Email" field to have the attribute "aria-invalid" set to "true"', fixed: a("attribute") },
    { id: "see-attribute", group: SEE, for: "web", about: "An element has this attribute.", template: "Expect {locator:loc} to have the attribute {name:str}", example: 'Expect the "Email" field to have the attribute "required"', fixed: a("attribute"), absent: ["expected"] },
    { id: "see-class", group: SEE, for: "web", about: "An element has this class among its classes.", template: "Expect {locator:loc} to have the class {expected:scalar}", example: 'Expect the "Save" button to have the class "primary"', fixed: a("class") },
    { id: "see-css", group: SEE, for: "web", about: "An element's computed style property has this value.", template: "Expect {locator:loc} to have the style {name:str} set to {expected:scalar}", example: 'Expect the "Save" button to have the style "color" set to "rgb(200, 0, 0)"', fixed: a("css") },
    { id: "see-accessible-name", group: SEE, for: "web", about: "An element's accessible name is this.", template: "Expect {locator:loc} to have the accessible name {expected:scalar}", example: 'Expect the test id "close" to have the accessible name "Close"', fixed: a("accessibleName") },
    { id: "see-error-message", group: SEE, for: "web", about: "A field's error message (aria-errormessage) contains this text.", template: "Expect {locator:loc} to have the error message {expected:scalar}", example: 'Expect the "Email" field to have the error message "Enter a valid email"', fixed: a("accessibleErrorMessage") },
    { id: "see-exact-text", group: SEE, for: "web", about: "An element's whole text is exactly this.", template: "Expect {locator:loc} to show exactly {expected:scalar}", example: 'Expect the test id "total" to show exactly "Total: $15.50"', fixed: a("exactText") },
    { id: "see-page-no-text", group: SEE, for: "web", about: "The page does not contain this text anywhere.", template: "Expect the page not to contain the text {expected:scalar}", example: 'Expect the page not to contain the text "undefined"', fixed: a("notText"), absent: ["locator"] },
    { id: "see-no-text", group: SEE, for: "web", about: "An element does not contain this text.", template: "Expect {locator:loc} not to contain the text {expected:scalar}", example: 'Expect the "Cart" list not to contain the text "Red cup"', fixed: a("notText") },
    { id: "see-url-pattern", group: SEE, for: "web", about: "The address matches a pattern: * is any characters within one part, ** anything.", template: "Expect the address to match {expected:scalar}", example: 'Expect the address to match "/orders/*"', fixed: a("urlPattern") },
    { id: "see-structure", group: SEE, for: "web", about: "A region (a list, a table, a summary) has this structure, written as an ARIA snapshot; parts that change are /patterns/.", template: "Expect {locator:loc} to have the structure {expected:str}", example: 'Expect the "Cart" list to have the structure "- listitem: Blue mug"', fixed: a("ariaSnapshot") },
    { id: "see-remembered-contains", group: SEE, for: "web", about: "An element contains the value remembered earlier under this name.", template: "Expect {locator:loc} to contain the remembered {name:str}", example: 'Expect the test id "line" to contain the remembered "price"', fixed: a("remembered", { compare: "contains" }) },
    { id: "see-remembered-greater", group: SEE, for: "web", about: "An element's number is bigger than the remembered one.", template: "Expect {locator:loc} to be more than the remembered {name:str}", example: 'Expect the test id "total" to be more than the remembered "price"', fixed: a("remembered", { compare: "greater" }) },
    { id: "see-remembered-less", group: SEE, for: "web", about: "An element's number is smaller than the remembered one.", template: "Expect {locator:loc} to be less than the remembered {name:str}", example: 'Expect the test id "discount" to be less than the remembered "price"', fixed: a("remembered", { compare: "less" }) },
    { id: "see-remembered", group: SEE, for: "web", about: "An element shows exactly the value remembered earlier under this name.", template: "Expect {locator:loc} to equal the remembered {name:str}", example: 'Expect the test id "cart-price" to equal the remembered "price"', fixed: a("remembered", { compare: "equals" }) },
    { id: "see-a11y", group: SEE, for: "web", about: "No accessibility problems (axe-core). The impact is minor, moderate, serious (default) or critical.", template: "Expect no accessibility problems[ of impact {expected:str} or worse][ in {locator:loc}]", example: 'Expect no accessibility problems of impact "moderate" or worse', fixed: a("a11y") },
    { id: "see-screenshot-of", group: SEE, for: "web", about: "An element looks like its approved screenshot. The number is how many pixels may differ.", template: "Expect {locator:loc} to match its approved screenshot[ within {expected:scalar} pixels]", example: 'Expect the test id "header" to match its approved screenshot within 50 pixels', fixed: a("screenshot") },
    { id: "see-screenshot", group: SEE, for: "web", about: "The page looks like its approved screenshot. The first run saves it.", template: "Expect the page to match its approved screenshot[ within {expected:scalar} pixels]", example: "Expect the page to match its approved screenshot", fixed: a("screenshot"), absent: ["locator"] },
    { id: "ai-looks-right-of", group: SEE, for: "web", about: "A model looks at an element and says whether it looks right. Needs an AI model; never passes without one.", template: "Ask the AI whether {locator:loc} looks right[ checking {expected:str}]", example: 'Ask the AI whether the test id "cart" looks right checking "the total is visible"', fixed: a("looksRight") },
    { id: "ai-looks-right", group: SEE, for: "web", about: "A model looks at the page and says whether it looks right. Needs an AI model; never passes without one.", template: "Ask the AI whether the page looks right[ checking {expected:str}]", example: "Ask the AI whether the page looks right", fixed: a("looksRight"), absent: ["locator"] },

    // ── the page as a whole ────────────────────────────────────────────
    { id: "health-console", group: HEALTH, for: "web", about: "The page reports no JavaScript errors while it loads.", template: "Expect the page to have no JavaScript errors", example: "Expect the page to have no JavaScript errors", fixed: a("noConsoleErrors"), absent: ["locator", "expected"] },
    { id: "health-requests", group: HEALTH, for: "web", about: "No request to this site fails.", template: "Expect no failed requests", example: "Expect no failed requests", fixed: a("noFailedRequests"), absent: ["locator", "expected"] },
    { id: "health-links", group: HEALTH, for: "web", about: "No link to this site's own pages is broken.", template: "Expect no broken links", example: "Expect no broken links", fixed: a("noBrokenLinks"), absent: ["locator", "expected"] },
    { id: "health-mixed", group: HEALTH, for: "web", about: "No insecure (http) content is loaded on a secure page.", template: "Expect no insecure content", example: "Expect no insecure content", fixed: a("noMixedContent"), absent: ["locator", "expected"] },
    { id: "health-basics", group: HEALTH, for: "web", about: "The page has a title, a language, a viewport setting and one main heading.", template: "Expect the page basics to be in place", example: "Expect the page basics to be in place", fixed: a("pageBasics"), absent: ["locator", "expected"] },
    { id: "speed", group: HEALTH, for: "web", about: "The page loads within its speed budgets. Optional budgets look like lcp:2500 ttfb:800.", template: "Expect the page to load within its speed budget[ of {expected:str}]", example: 'Expect the page to load within its speed budget of "lcp:2500 ttfb:800"', fixed: a("pageSpeed"), absent: ["locator"] },
    { id: "input-handling", group: HEALTH, for: "web", about: "Forms handle unusual input safely. The setting is safe (default) or all.", template: "Expect forms to handle unusual input[ in mode {expected:str}]", example: "Expect forms to handle unusual input", fixed: a("inputHandling"), absent: ["locator"] },
    { id: "access", group: HEALTH, for: "web", about: "A page is closed to people who may not see it. The setting is the JSON the access check takes.", template: "Expect access to the page to be restricted as {expected:str}", example: 'Expect access to the page to be restricted as "{\\"as\\":\\"anonymous\\",\\"path\\":\\"/admin\\"}"', fixed: a("accessDenied"), absent: ["locator"] },

    // ── calling an API ─────────────────────────────────────────────────
    { id: "request", group: CALL, for: "both", about: "Send a request. Add with the query, with the header, with the body (JSON), without signing in, and remember a value of the answer for later steps.", template: "Send a {method:method} request to {path:url}{opts:reqopts}", example: 'Send a POST request to /api/orders with the header "X-Trace" = "1" with the body {"sku":"A1"} and remember "orderId" from "id"', fixed: { action: "request" } },

    // ── checking the answer ────────────────────────────────────────────
    { id: "answer-status-below", group: ANSWER, for: "api", about: "The status is lower than this number (500 means no server error).", template: "Expect the status to be below {expected:scalar}", example: "Expect the status to be below 500", fixed: r("statusBelow") },
    { id: "answer-status", group: ANSWER, for: "api", about: "The status is exactly this.", template: "Expect the status to be {expected:scalar}", example: "Expect the status to be 200", fixed: r("status") },
    { id: "answer-status-class", group: ANSWER, for: "api", about: "The status is in this family, such as 2xx.", template: "Expect the status class to be {expected:scalar}", example: 'Expect the status class to be "2xx"', fixed: r("statusClass") },
    { id: "answer-field-exists", group: ANSWER, for: "api", about: "The answer has this field (a dotted path such as items.0.id).", template: "Expect the response field {path:str} to exist", example: 'Expect the response field "items.0.id" to exist', fixed: r("jsonPath"), absent: ["expected"] },
    { id: "answer-field-type", group: ANSWER, for: "api", about: "The field is of this type: string, number, boolean, array, object or null.", template: "Expect the response field {path:str} to be of type {expected:scalar}", example: 'Expect the response field "items" to be of type "array"', fixed: r("jsonType") },
    { id: "answer-type", group: ANSWER, for: "api", about: "The whole answer is of this type.", template: "Expect the response to be of type {expected:scalar}", example: 'Expect the response to be of type "array"', fixed: r("jsonType"), absent: ["path"] },
    { id: "answer-field", group: ANSWER, for: "api", about: "The field has exactly this value.", template: "Expect the response field {path:str} to be {expected:scalar}", example: 'Expect the response field "name" to be "Mug"', fixed: r("jsonPath") },
    { id: "answer-header", group: ANSWER, for: "api", about: "A header of the answer contains this text.", template: "Expect the response header {path:str} to contain {expected:scalar}", example: 'Expect the response header "content-type" to contain "json"', fixed: r("header") },
    { id: "answer-not-body", group: ANSWER, for: "api", about: "The answer body does not contain this text.", template: "Expect the response body not to contain {expected:scalar}", example: 'Expect the response body not to contain "error"', fixed: r("bodyNotContains") },
    { id: "answer-body", group: ANSWER, for: "api", about: "The answer body contains this text.", template: "Expect the response body to contain {expected:scalar}", example: 'Expect the response body to contain "Mug"', fixed: r("bodyContains") },
    { id: "answer-relation", group: ANSWER, for: "both", about: "A relation between values of the latest answer (and $values of the test) holds, such as subtotal == sum(lines[*].lineTotal). End it with as stated in to name the requirement it comes from.", template: "Expect the relation {expression:str} to hold", example: 'Expect the relation "subtotal == sum(lines[*].lineTotal)" to hold', fixed: r("relation") },
    { id: "answer-db-check", group: ANSWER, for: "both", about: "A check of the stored data, run through the project's read-only database access.", template: "Expect the database check {name:str} to pass", example: 'Expect the database check "orders-have-lines" to pass', fixed: r("dbCheck") },
    { id: "answer-schema", group: ANSWER, for: "api", about: "The answer matches a documented JSON schema (a subset of JSON Schema).", template: "Expect the response to match the schema {schema:json}", example: 'Expect the response to match the schema {"type":"object","required":["id"]}', fixed: r("matchesSchema") },
    { id: "safe-headers", group: ANSWER_SAFE, for: "api", about: "Browser security headers are set. The setting lists csp, frame, nosniff, referrer, hsts.", template: "Expect the browser security headers to be set[ for {expected:str}]", example: 'Expect the browser security headers to be set for "csp,hsts"', fixed: r("securityHeaders"), absent: ["path"] },
    { id: "safe-cookies", group: ANSWER_SAFE, for: "api", about: "Session cookies are protected (HttpOnly, Secure, SameSite). The setting lists httponly, secure, samesite.", template: "Expect session cookies to be protected[ by {expected:str}]", example: "Expect session cookies to be protected", fixed: r("cookieFlags"), absent: ["path"] },
    { id: "safe-cors", group: ANSWER_SAFE, for: "api", about: "Cross-origin access (CORS) is not wide open.", template: "Expect the CORS policy to be safe", example: "Expect the CORS policy to be safe", fixed: r("corsPolicy"), absent: ["path", "expected"] },
    { id: "safe-files", group: ANSWER_SAFE, for: "api", about: "No sensitive file can be read.", template: "Expect no sensitive files to be exposed", example: "Expect no sensitive files to be exposed", fixed: r("noExposedFiles"), absent: ["path", "expected"] },
    { id: "safe-banners", group: ANSWER_SAFE, for: "api", about: "The server does not reveal software versions or list folders.", template: "Expect no software versions to be revealed", example: "Expect no software versions to be revealed", fixed: r("noInfoDisclosure"), absent: ["path", "expected"] },
    { id: "safe-tls", group: ANSWER_SAFE, for: "api", about: "The HTTPS certificate is valid and not about to expire (default 14 days).", template: "Expect the HTTPS certificate to be valid[ for at least {expected:scalar} days]", example: "Expect the HTTPS certificate to be valid for at least 30 days", fixed: r("tlsCertificate"), absent: ["path"] },
    { id: "safe-redirect", group: ANSWER_SAFE, for: "api", about: "No request of the test is redirected to the outside address it carried in a parameter (open redirect).", template: "Expect no redirect to an outside site", example: "Expect no redirect to an outside site", fixed: r("openRedirect"), absent: ["path", "expected"] },
    { id: "safe-latency", group: ANSWER_SAFE, for: "api", about: "The request before this step answers fast enough, measured on repeated calls. Optional budgets look like p95:1000.", template: "Expect the response time to stay within its budget[ of {expected:str}]", example: 'Expect the response time to stay within its budget of "p95:800"', fixed: r("latency"), absent: ["path"] },
    { id: "safe-load", group: ANSWER_SAFE, for: "api", about: "The GET request before this step holds up with several users at once. Optional limits look like users:5.", template: "Expect the endpoint to hold up under load[ within {expected:str}]", example: 'Expect the endpoint to hold up under load within "users:5 seconds:5"', fixed: r("load"), absent: ["path"] },
    { id: "safe-denied", group: ANSWER_SAFE, for: "api", about: "The request is refused (401, 403, 404 or a redirect). The setting is the JSON the access check takes.", template: "Expect the request to be refused[ as {expected:str}]", example: "Expect the request to be refused", fixed: r("statusDenied"), absent: ["path"] },

    // ── reusing steps ──────────────────────────────────────────────────
    { id: "use-block", group: REUSE, for: "both", about: "Run a group of steps saved once for the project. Give values for its parameters after with.", template: "Run the reusable steps {block:str}[ with {args:args}]", example: 'Run the reusable steps "Open the cart" with item = "Mug"', fixed: { action: "useBlock" } },
];

// ── templates ───────────────────────────────────────────────────────────

export type El = { t: "lit"; w: string } | { t: "slot"; name: string; type: SlotType } | { t: "opt"; els: El[] };

const compiled = new Map<string, El[]>();

/** Template text into elements. Throws on a malformed template (a mistake in this file, caught by the unit test). */
export function compileTemplate(template: string): El[] {
    const hit = compiled.get(template);
    if (hit) return hit;
    const parse = (s: string): El[] => {
        const els: El[] = [];
        let i = 0;
        while (i < s.length) {
            const ch = s[i]!;
            if (ch === " ") {
                i++;
                continue;
            }
            if (ch === "[") {
                const close = s.indexOf("]", i);
                if (close < 0) throw new Error(`Unclosed [ in template: ${template}`);
                els.push({ t: "opt", els: parse(s.slice(i + 1, close)) });
                i = close + 1;
                continue;
            }
            if (ch === "{" && s[i + 1] !== "{") {
                const close = s.indexOf("}", i);
                if (close < 0) throw new Error(`Unclosed { in template: ${template}`);
                const [name, type] = s.slice(i + 1, close).split(":");
                if (!name || !type) throw new Error(`Bad slot in template: ${template}`);
                els.push({ t: "slot", name, type: type as SlotType });
                i = close + 1;
                continue;
            }
            let j = i;
            while (j < s.length && s[j] !== " " && s[j] !== "[" && !(s[j] === "{" && s[j + 1] !== "{")) j++;
            els.push({ t: "lit", w: s.slice(i, j) });
            i = j;
        }
        return els;
    };
    const els = parse(template);
    compiled.set(template, els);
    return els;
}

/** The words a template starts with, before its first slot (used to find the nearest phrase for a mistyped line). */
export function headWords(template: string): string[] {
    const out: string[] = [];
    for (const el of compileTemplate(template)) {
        if (el.t !== "lit") break;
        out.push(el.w.toLowerCase());
    }
    return out;
}

/** A plain-language placeholder form of a template: `Click <element>`. For the reference list. */
export function readableTemplate(template: string): string {
    const words = (els: El[]): string =>
        els
            .map((el) => {
                if (el.t === "lit") return el.w;
                if (el.t === "opt") return `[${words(el.els)}]`;
                return `<${SLOT_WORDS[el.type]}>`;
            })
            .join(" ");
    return words(compileTemplate(template));
}

/** How a frame is written after an element: `inside the frame "name"`, `inside the frame titled "x"`, `inside the frame at "address part"`. */
export const FRAME_LEAD: Record<"name" | "title" | "url", string[]> = { name: [], title: ["titled"], url: ["at"] };

/** The words before the text a check ends with to name the stated expectation it proves (its `source`). */
export const SOURCE_LEAD = ["as", "stated", "in"] as const;
/** The steps that carry a `source`. */
export const SOURCE_ACTIONS = new Set(["assert", "assertResponse"]);

/** The words a step line ends with when the step works in the popup an earlier click opened. */
export const POPUP_SUFFIX = ["in", "the", "popup"] as const;

export const SLOT_WORDS: Record<SlotType, string> = {
    str: "text",
    url: "address",
    int: "number",
    scalar: "text or number",
    loc: "element",
    json: "JSON",
    method: "method",
    args: "values",
    reqopts: "options",
    keep: "values to remember",
};

/** The fields a phrase's slots fill, in the order the template names them. */
export function slotsOf(template: string): Array<{ name: string; type: SlotType; optional: boolean }> {
    const out: Array<{ name: string; type: SlotType; optional: boolean }> = [];
    const walk = (els: El[], optional: boolean) => {
        for (const el of els) {
            if (el.t === "slot") out.push({ name: el.name, type: el.type, optional: optional || el.type === "reqopts" });
            else if (el.t === "opt") walk(el.els, true);
        }
    };
    walk(compileTemplate(template), false);
    return out;
}

/**
 * Words that name something else than an ARIA role right after `the` (so `the page` is never read as an element called page).
 * Only an UNNAMED element is affected: after a name in quotes (`the "Cart updated" status`) any word is a role. An unnamed element
 * whose role is one of these words (a status message, say) is written `the role "status"`.
 */
export const RESERVED_ROLE_WORDS = new Set(["page", "text", "test", "element", "shared", "field", "placeholder", "address", "response", "status", "endpoint", "application", "key", "role"]);

/** The header lines of a text test, in the order the printer writes them. */
export const HEADER_KEYS = ["test", "kind", "category", "type", "priority", "description", "tag", "precondition", "result", "data", "date"] as const;
export type HeaderKey = (typeof HEADER_KEYS)[number];

/** Other names a header line is read under (never printed). */
export const HEADER_ALIASES: Record<string, HeaderKey> = { title: "test" };

export const HEADER_INFO: Record<HeaderKey, { line: string; about: string; repeats: boolean }> = {
    test: { line: "Test: Sign in and see the dashboard", about: "The title of the test (3 to 160 characters). Required.", repeats: false },
    kind: { line: "Kind: web", about: "web (default) or api.", repeats: false },
    category: { line: "Category: Authentication", about: "The group the test is listed under.", repeats: false },
    type: { line: "Type: functional", about: "What the test is for: functional, negative, boundary, security, smoke, validation, navigation, accessibility, workflow, visual, health, performance, input or vision.", repeats: false },
    priority: { line: "Priority: high", about: "critical, high, medium (default) or low.", repeats: false },
    description: { line: "Description: Checks the sign-in form", about: "A sentence about the test.", repeats: false },
    tag: { line: "Tag: smoke", about: "A label. Repeat the line for more.", repeats: true },
    precondition: { line: "Precondition: The account exists", about: "Something that must be true before the test. Repeat the line for more.", repeats: true },
    result: { line: "Result: The dashboard is shown", about: "What a person should see when it works. Repeat the line for more.", repeats: true },
    data: { line: 'Data: name = "Ada"', about: 'A value steps can use as {{name}}. Repeat the line for more.', repeats: true },
    date: { line: "Date: 2025-01-15T12:00:00Z", about: "Web tests: the page's date and time stay at this moment for the whole test, so dates on the page read the same every day.", repeats: false },
};

/** What the editor shows as "Phrases you can use": made from the table, nothing hand-written twice. */
export function phraseReference() {
    return {
        headers: HEADER_KEYS.map((k) => ({ key: k, ...HEADER_INFO[k] })),
        phrases: PHRASES.filter((p) => p.for !== "desktop" && p.for !== "mobile").map((p) => ({ id: p.id, group: p.group, for: p.for, about: p.about, template: readableTemplate(p.template), example: p.example, aliases: (p.aliases ?? []).map(readableTemplate) })),
        notes: [
            'Elements are written as: the "Email" field, the "Sign in" button, the text "Welcome", the test id "cart", the element "#id" (a CSS selector), the shared element "Cart / Checkout button". Another role works as the "Name" tab. An element with a role and no name is written the button, or the role "status" for a role whose word the grammar also uses. Add exactly or loosely, and number 2 to pick the second match.',
            'Texts are in double quotes. Write \\" for a quote, \\\\ for a backslash and \\n for a new line. Placeholders such as {{credentials.password}} and {{name}} are kept as they are.',
            'Add note "why" at the end of a step to keep a description with it.',
            'End a check with as stated in "4.1" (before any note) to name the stated expectation it proves, such as a requirement.',
            'An element inside a frame is written with the frame after it: the "Pay" button inside the frame "checkout". A frame can also be named by its title (inside the frame titled "Payment") or a part of its address (inside the frame at "pay.example.com/form"). Frames in frames: the inner one first.',
            'An element inside a container is written with the container after it: the "Remove" button inside the "Pocket Notebook" row. To keep only the matches that contain a text, add with the text: the listitem with the text "Headphones".',
            "End a step with in the popup to do it in the window that a step written Click ... and wait for the popup opened.",
            "Blank lines and lines that start with # are ignored, and are not kept when the test is saved.",
        ],
    };
}
