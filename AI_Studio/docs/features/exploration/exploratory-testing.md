# Exploring by objectives

When the AI agent explores a website, it can also work through a list of **objectives**: checks worked out from what the platform
knows about the application ([application-understanding.md](application-understanding.md)). Each objective asks one question, such as
"does the sign-up form refuse an invalid email?" or "does placing the same order twice charge once?", and says what the answer should
be and where that expectation comes from. The AI agent then tries it in a real browser, inside fixed limits, and every expected result it
checks against comes from a stated rule or requirement, never from what the application happened to do.

The result is a set of saved tests, a record of what was covered and what was left out, and, where the application did not behave as
expected, **candidate findings** for a person to review. A candidate finding is never presented as a confirmed bug.

## When it runs

- Only for websites tested by the AI agent, as part of **Explore my app**. There is no separate button, wizard or tab.
- Also on a project's first run, before the application has been analysed: the objectives then come from what this run explored
  (see below). If they cannot be made, the activity says "Exploring by objectives was skipped: the objectives could not be made from
  what this run explored (…)" and the rest of the run goes on.
- On every exploration level (Thorough, Deep, Everything) of an agent project, while the project's **Explore by objectives** switch is
  on. It sits in Settings → General, beside "How much to explore", and is on for every agent project until an owner turns it off
  (a project that never saved it counts as on). Exploring by objectives takes longer and uses more AI. Only people who may change the
  project's settings can change the switch; others see it greyed out.
- On a runner that supports it. An older runner runs the exploration as before, and the job says in one sentence that the runner is
  too old to explore by objectives and needs downloading again.
- It runs after the planned tests are written, in the same job, on the starter's own runner and with the starter's AI key, like the
  rest of the exploration ([explore-on-runner.md](../runners/explore-on-runner.md)).
- In a project with chosen testing agents, only the Test Case Generation agent's run explores by objectives: after its plan, in the
  same run, with the plan's ideas left as test cases and nothing else made or run. The run's page shows what the objectives found and
  how the session went. With the switch off, the run stops at its plan. The other agents' runs never explore by objectives.

## Where objectives come from

Objectives are worked out without AI, from the latest analysis. The same analysis always gives the same objectives, and an objective
found twice is kept once. On a project's first run there is no saved analysis yet (it is saved after the run), so the objectives are
made the same way from this run's own exploration: its pages' forms give form-field objectives, and the journeys it found are pages to
explore only, since no source states them. No document is read for them.

| Kind | One for each | Expected result taken from |
|---|---|---|
| Rule | rule that a source states or a person confirmed, and whose expected result says something checkable | the rule's own expected result |
| Workflow | workflow that a source states or a person confirmed (an API document's request chains run as API tests instead) | each stated outcome as its own expected result (a stated rule linked to the workflow gives one), or else "every step completes" |
| Form field | form field whose page declares a limit (required, a typed value such as an email, a minimum or maximum, a length, a pattern, a list of options) | the field's declared limits |
| State change | change of state (for example an order going from "placed" to "shipped") that a source states | the stated change |
| Coverage gap | change of state that the application showed, or the AI guessed, but no source states | nothing: no check is run |

A form that appears on many pages with the same name and the same limited fields (a footer newsletter box, a sign-in dialog, a header
search) gives form-field objectives once, on the first of those pages by address, so its copies do not fill the objective limit.

Rules that are only inferred and wait for a person, rejected rules, and rules whose evidence is gone are not used. A coverage gap is
listed so someone can say which document answers it; it never becomes a test, because nothing states what should happen.

Text from the application and its documents (page names, field labels, rule wording) is treated as data. It can appear in an
objective's question and expected result, but it cannot add an action, lengthen a session or change a limit.

### Priority

Objectives run highest priority first. The priority is a fixed score, not a learned one, and each objective carries the sentence that
explains it, for example "Priority 9: stated by a source, mentions order, a workflow of 4 steps, a workflow check." What raises it:

- how firmly the expectation is stated (confirmed by a person, then stated by a source);
- words that mark something critical: money (price, subtotal, total, discount, coupon, shipping, tax, refund, charge or a dollar
  amount, which counts one point more than the others), order, account, payment, delete;
- a longer workflow;
- the kind: rule and state-change checks first, coverage gaps last.

## What the AI agent tries

Each objective allows a fixed set of ways to test it, called **operators**. One operator of one objective is one **pursuit**: the AI
agent gets fixed instructions for it, and the objective's expected result, wrapped in fixed wording and naming its source.

| Operator | What is done | Used for | Changes data |
|---|---|---|---|
| As stated | do the preconditions, follow the stated steps, check the expected result | rules, workflows, state changes | submits forms |
| Invalid input | type each value the field's limits say must be refused, and submit | form fields | submits forms |
| Boundary input | type values at and one step past each declared limit, and submit | form fields | yes |
| Double submit | click the final submit twice in a row | workflows | yes |
| Repeat | do the same steps again with the same values | workflows, state changes | yes |
| Direct address | open a later step's page by its address before doing the earlier steps | workflows, state changes | on a workflow |
| Back | press the browser's Back button after a step has moved to a new page, then carry on | workflows | submits forms |
| Refresh | reload the current page by opening its address again, then carry on | workflows | submits forms |
| Cancel | stop at a stated step with Cancel, Close, Discard or Escape | workflows | yes |

The values for form fields are worked out from the field's limits with the browser's own rules: empty, an invalid format (an email,
address, number or date that is not valid, a value outside the listed options, a value that breaks the pattern), one below, at and one
above each limit, one character past the maximum length, and a few unicode values. Only values whose expected result a limit decides
are typed in. A pattern that could make the check hang is ignored, and no value is longer than 10,000 characters.

After a pursuit, the platform checks the recorded steps to see whether the operator was really applied (for example, two clicks on the
same control in a row for a double submit). It knows where the page was after each step, so a click that moved the page counts for
refresh like an opened address. Back counts only as the browser's Back button (a "Go back" step) after the page has moved; opening
the previous page's address again does not count. Cancel counts only as the last action, after an earlier step of the workflow (closing a banner
on the way does not count). If the operator was not applied, no test is saved for it, the activity says so, and the pursuit is not
finished. A test that found a defect is kept even then (its failing check is a stated result, and a bug found before the operator's
step is still a bug), except for invalid and boundary input: their expected results are about the listed values, so a failing check
without one of them typed shows nothing.

### What is skipped, and why

An operator that does not run is listed with its reason, never left out silently:

- **"data changes off"**, with the setting that is off. Submitting a form is a data change, so:
  - the two operators that submit forms (as stated, invalid input) run when the project's **Include API tests that change data**
    switch (Requirements tab) is on. With it off they are skipped with "data changes off: the project's “Include API tests that
    change data” is off";
  - the other data-changing operators (boundary input, double submit, repeat, cancel) need that switch **and** the server setting
    `EXPLORE_DATA_OPERATORS=true`. With the switch on and the setting missing they are skipped with "data changes off: this server
    does not allow this operator (EXPLORE_DATA_OPERATORS)". The setting is meant for the benchmark and test applications; a
    production platform does not set it.

  - a workflow's steps submit its forms, so with the project's switch off none of its operators run, back, refresh and direct
    address included.

  Both are off by default. With the project's switch off, only a state change's direct address runs: rules, workflows and form
  fields get no pursuit. Every skipped operator is listed under "not run" in the coverage record, and an objective none of whose operators ran shows
  the same reason.
- **"needs a second account: the project has fewer than two test accounts"**: an objective about another user's data or a hand-off
  between people (for example "can a customer see someone else's order?", or "the employee submits, the manager approves") needs a
  test that signs in as two accounts. With two test accounts or more (counting the project's own sign-in), it runs: the test writer is
  told which accounts there are and switches between them partway with the step **Continue as the test account "manager"**, which
  clears the browser's session and signs that account in (from its saved sign-in when it has one). A workflow whose source names the
  people who take part tells the writer who does what. The project's own sign-in is offered as the account "main" (a test account
  cannot take that name), so the own sign-in plus one test account is enough, and the writer can switch back to it (**Continue as the
  test account "main"**). The tests planned from the pages do the same when the project allows tests that change data and two people or
  more can sign in: the plan says which account does which step, the accounts are used one after another in one browser window, and a
  test that could not sign one of them in says so instead of blaming the application.
- **"no page for a later step"**: direct address needs a workflow step on a different page than the first one.
- **"no input classes"**: no value of the field fits the operator.

## Language and time zone

A project's first exploration records the language and time zone its browser used and saves them with the project. Every later
exploration, and every run of the project's tests on any computer (a runner, a schedule, "Check the fix"), uses the same ones, so a date,
time, price or number shows the same way it did when the test was written (`src/engine/validation/runner.ts`, `RunEnv.browserLocale`). The
"Another language and time zone" condition still runs in its own. A runner program that does not know this setting runs in its own computer's, and so do
the browsers of a recording, a test built from a sentence and an agent's run (known limit).

## Limits on a session

Every limit is counted by the platform, not asked of the AI, and is fixed before the first page of the session is read.

The actions and requests the explorer starts stay within the limits, except on the pages listed under [Known limits](#known-limits):
a control the page renames with other words or moves on every click, and the few other cases listed there. A counter or a price in
a control's name ("Buy now — 3 in cart", "Pay $12.50") does not make it a new control.
Each action is counted before it is done, and a request the application receives because of one is behind a counted action, the
page's first load included. A request that changes data (POST, PUT, PATCH, DELETE) is counted for the whole pursuit by its method and
address, per page the action ran on: once the same control or form on one page has sent it twice, sending it a third time from that
page is refused before it runs. The same button on another page (Add to cart on a third product page) is counted on its own. The run's own sign-in form may
be submitted again on every pass. Requests the page sends on its own, such as a timer that polls the server, are the application's,
not the explorer's, so they are not counted and no limit stops them. [Known limits](#known-limits) lists what a page can do to get
past the request count.

| Level | Objectives | Browser actions | AI calls | Time | Visits to one screen in one pursuit |
|---|---|---|---|---|---|
| Thorough | 50 | 750 | 750 | 90 minutes | 8 |
| Deep | 100 | 2,000 | 2,000 | 150 minutes | 10 |
| Everything | 200 | 5,000 | 5,000 | 180 minutes | 12 |

The objectives limit is on objectives: every pursuit of the objectives inside it is run (an objective with five operators is five
pursuits), until the session's actions, AI calls, tokens or time run out. AI tokens are limited to 7.5, 15 or 30 million for the
session. Each pursuit also has its own limits: the level's step limit for writing a test (45, 50 or 60 steps), 10 minutes, and 25,000
tokens a step (1.125 million, 1.25 million or 1.5 million). A pursuit that reaches its own limit before its test is finished is listed as not
finished, saying the steps done so far were not saved. Objectives beyond the session's limit are counted and listed as not reached.

The session also avoids going round in circles:

- the same action on the same state is not done twice in one pursuit. The state is the address with its query values (page 2 and page 3
  of a list, `?page=2` and `?page=3`, are two states; a record id in the path is not) plus the page's outline when the test writer read
  it, so a "Next" on step 2 of a wizard that keeps one address is a new state, not a repeat;
- a screen visited more often than the level allows ends the pursuit (a screen is its address with record numbers ignored, plus its
  layout of buttons, fields and headings, so the same screen with other data counts as the same);
- each pursuit starts in a fresh browser session;
- an objective already done in the session is not done again.

### Why a session stopped

Every session ends with exactly one stop reason, the first that applied:

| Stop reason | Meaning |
|---|---|
| Every objective done | each objective was pursued or skipped |
| Objectives limit | every pursuit of the objectives inside the level's limit was run |
| Time | the session's time ran out; a pursuit still running is abandoned |
| Actions, AI calls, AI tokens | the session's limit of that was reached |
| Instability | three environment failures in a row (a browser that stopped, an error the run could not recover from) |
| Safety | a pursuit reported an unsafe action |
| Cancelled | a person stopped the exploration |

Each pursuit's own outcome is kept too: completed, stopped (it repeated itself or went too deep), not finished, interrupted by the
session's stop, an environment failure, unsafe, skipped as already done, or not reached. A pursuit is completed only when its test was
finished: a saved test, a test the loop ended, or a defect the reviews judged not a real bug. It is not finished when the test writer
stopped before the end (its steps or time ran out, a page did not open, it gave up) or its steps did not apply the operator; its
objective then counts as not explored in the coverage record. A pursuit that never started because its objective's share of actions was
used counts as not reached.

## Candidate findings

When the AI agent ends a test because the application did not do what was expected, the test is saved for review with a candidate
finding. This applies to exploration by objectives and to the planned tests written before it.

- **Captured** (`capture: "captured"`): the test ends at a failing check of a stated expectation, and the saved test keeps that
  failing check. A stated expectation is a rule, an objective's expected result (which names its source), or a planned expected result
  that names a rule by its ref or cites a requirement the scenario covers ("(requirement 1.1)"; a requirement numbered only "1.1"
  counts only in that form, never as a bare number such as "1.1 kg"). Later repairs may not remove, loosen or re-point a check with
  a stated source.
- **Seen, not kept as a check** (`capture: "observed_only"`): the AI agent said something was wrong, but no failing check of a stated
  expectation was kept. It still gives a candidate finding, saved for review with low confidence, but it is not captured.

"Captured" always means the first kind. A defect is captured only from a stated source; a failure the AI agent only saw is never
called captured.

A captured finding is then replayed twice, each time in a fresh browser, without AI. If both replays stop at the same failing check,
the failure does not depend on what earlier tests left behind.

| Confidence | Meaning |
|---|---|
| High | a stated expectation, a kept failing check, and both fresh replays failed at that check |
| Medium | a stated expectation and a kept failing check, but the fresh replays did not fail the same way or could not run |
| Low | seen, not kept as a check: no failing check of a stated expectation was kept |

The test's review reason says this in words, for example: "The application did not behave as expected: the cart total stayed the same
after the quantity changed. The failing check is of rule R-3; both fresh replays failed at it (confidence high)."

Each candidate finding records the objective and operator it came from, the steps (the saved test is the way to reproduce it), the
expected result and its source, what was observed, the request and console lines noted as evidence, up to three screenshots of
the page where a fresh replay stopped (password fields and stored secrets covered), the two replays, its confidence
and the analysis version the objective came from. Text is cleaned of secrets and cut to a fixed length before it is stored.

A project keeps one record for a finding across runs. Two findings are the same when they come from the same place (the objective and
operator, else the start page), the same stated source, and the same check: its kind, its target and its expected value, with digits
blanked (`explore/finding.ts`, `explorationFingerprint`, `checkOf`). So one alert expecting two different messages is two findings, while
a total that depends on the test's data stays one. The scenario title and the expected-result wording, which a new plan may reword, take
no part. A finding seen but not kept as a check is matched by its failed requests and console errors instead; one with neither (and a
finding without those facts) is matched by its source, expected result and scenario, so it is never one record with every other bug on
its page. Migration slot 85 recomputes the stored findings' fingerprints this way (no schema change).

Confidence is a stated rule, not a judgement, and exploration itself marks no finding confirmed. A person reviews it like any other
test saved for review. After the run, bug verification replays each new candidate in fresh browsers and gives it its state
([bug-verification.md](../runs/bug-verification.md)).

## Coverage

At the end of a session the job keeps a coverage record, counted only from what was actually done (actions performed, tests saved),
never from what a pursuit claimed:

- pages, named elements, workflow steps, state changes, form-field input checks, rules and API endpoints: how many there are, how many
  were exercised, and which were not;
- pages reached that the analysis did not know;
- how many distinct screens and distinct pursuits there were;
- the objectives nothing of which ran, highest priority first, each with its priority sentence and what happened to it;
- every operator that did not run, with its reason (see "What is skipped").

The job also keeps the session's limits, each objective with its priority, the stop reason, each pursuit's outcome and the action log
(its first 2,000 rows, with a count of the rest).

## Where it shows

- **While the exploration runs**, the live view lists the objectives, highest priority first, each with its priority sentence and its
  state: Waiting, Exploring, Done, or Skipped (after the run, Not finished) with its reason. **Stop** is the run's own stop; afterwards the run's results show the
  stop reason "Cancelled". Which operators did not run, and why, is shown once the run is over.
- People who may only look at the project see the same list without **Stop**.
- **On the run's results**, the stop reason, the limits used and the coverage record, then **Findings to check**: each finding
  with what was observed, what it checked (the objective's kind and operator in words), the expected result and where it comes from (in
  words; the source's own reference is under Evidence), its evidence (screenshots, requests
  and console lines) and a link to the saved test. Its status, severity, confidence, reproduction, likely cause, order and the
  actions a person can take are described in [Bug verification](../runs/bug-verification.md). Up to three screenshots (where a fresh replay
  stopped, with password fields and stored secrets covered) show as thumbnails that open larger; a finding without one says "No
  screenshot was saved for this finding." A finding with no kept failing check is labelled "Seen, not kept as a check" and has a
  dashed border; a captured one (the usual case) has no extra label. An older run without findings says so in one sentence. A run with
  no coverage record has no "How the exploration went" card, unless it has checked layers to show.
- With an older runner, the view says in one sentence that the runner needs downloading again.
- A refusal from the server is shown as its sentence.

## Limits

- Websites only. Phone and desktop exploration work as before.
- Not yet tested: slow or failing network requests, several tabs, an expired session, keyboard use and rapid clicks beyond a double
  submit, and checks that need two accounts.
- A very large application can have more pages and form fields than fit; the analysis then says how many were left out of the
  objectives.
- Objectives are only as good as the analysis: a requirement nobody wrote down, or a rule waiting for a person, gives no objective.
  Confirming rules and workflows on the Requirements tab adds them.
- With the project's "Include API tests that change data" off (the default), nothing that submits a form is tried: no rule as stated, no
  workflow at all, no invalid or boundary values, no double submits, repeats or cancels.
- A pursuit is written as a newly registered account when the project allows it. When that account cannot finish it (a rule about a
  shipped order, which a new account never has), it is written once more on the shared test account, and the activity says it was
  not checked on clean state.
- Exploration only finds candidates. Confirming them (clean replays after the run) is bug verification's job
  ([bug-verification.md](../runs/bug-verification.md)); the same finding in a later run is the same record by its fingerprint (above).
- Exploring by objectives uses AI calls on the starter's key, within the AI budgets that apply to every exploration
  ([ai-usage-budgets.md](../ai/ai-usage-budgets.md)).

## Known limits

These are known, accepted gaps in the request count and in secret masking. They need the page itself to do something unusual, or
they are a small bias. The action, step and time limits above still hold in every case.

**A page that changes a repeated control** can send one request more than twice in a pursuit:
- a control the page replaces with a new element whose name has other words after every click (numbers, prices and count badges
  in a name are ignored, so a counter is not enough), or that it moves to another place among the controls beside it;
- a control that changes its tag or type on every click (a button, then a link, then a `div` with a button role);
- a control inside a section whose label changes on every click;
- a GraphQL endpoint whose operation name changes on every click;
- an address whose changing part is letters only (`/orders/bhx`, `/orders/cox`): numbers and long ids are recognised as record ids,
  letter-only words are not;
- a request the page sends more than 5 seconds after the action that caused it;
- a control that moves to a new address after every click (the count is per page, so each new address starts again).

**One action's own burst is not limited.** The count refuses the next action, not the requests already under way. One click whose
page script sends ten requests sends all ten, and a page's own timer sends what it likes.

**A saved sign-in has no sign-in exemption.** A run that starts from a saved session and has to sign in again more than twice in one
pursuit is refused on the third sign-in, which ends that pursuit.

**A quantity that ends a clause can read as a citation.** In "the length requirement 8." or "the age requirement 18;", the number
can be taken as requirement 8 or 18. It only matters when the scenario covers a requirement with that number.

**Some copies of a secret are not masked:**
- the secret written as hex, quoted-printable, in upper case, HTML-escaped (`&amp;`, `&quot;`) or split across lines;
- a field named with a word joined to a digit (`Clave1`, `senha1`, `pin1`): it is not recognised as a secret field, so what is typed
  into it is not masked by its name (a stored secret is still masked wherever it appears as written);
- the page title shown with the Explorer view's live picture.

## API

Under `/api/projects/:id`; reading needs access to the project.

| Request | Answer |
|---|---|
| `GET /candidate-findings?job=` | `{ findings }`, newest seen first; with `job`, the findings that run found first or last (404 for another project's run) |
| `GET /objectives` | the objectives the latest analysis gives, with priority and reason, without AI; one sentence when there is no analysis yet |
| `GET /jobs/:jobId/coverage` | the run's stop reason, limits, usage, coverage record and action log; one sentence for a run without a record (404 for another project's run) |

A finding's screenshots are job files read with `GET /api/artifacts/:id` (the ids in `evidence.screenshots`; JPEG; reading needs
access to the project, and another project's file answers 404).
