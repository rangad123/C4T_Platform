# Bug Triage projects

A Bug Triage project holds a list of bug reports, not tests. People bring the bugs in, the AI analyses them on request, and people decide:
they approve, assign, fix, retest and close. The AI only suggests. It never approves or closes a bug, and it never replaces a value a
person set. The engine is the same one Crowd4Test uses for its triage; the differences are listed under
[Differences from Crowd4Test](#differences-from-crowd4test).

This page is for the people who run triage and for the developer who looks after it. The code is in `src/platform/triage/`.
[azure-devops-triage.md](../integrations/azure-devops-triage.md) describes the Azure DevOps integration, which uses the same engine.

## Setup: sources and options

A Bug Triage project is chosen on **Create a project**. Its setup (also in the project's **Settings**) has two parts.

**Bug data source**, at least one of:

* **Import file**: a CSV or XLSX bug list (see [Importing a file](#importing-a-file)).
* **Manual entry**: bugs entered one by one.

A source switched off is refused with 409 and a sentence saying to turn it on in Settings.

**Triage options**, all on for a new project. An option switched off is skipped by the AI and hidden on each bug.

| Option | When it is on | When it is off |
|---|---|---|
| Bug description analysis | The AI writes a summary, lists missing information and describes the impact, with impact flags (data loss, security, financial loss, blocks the workflow, workaround). | None of these, so no impact flag can raise a bug's severity or priority. |
| Bug categorisation | The AI classifies the bug, and the run sets its category. | No classification and no category from the run. |
| Duplicate detection (with review) | Each bug is matched with the project's other bugs, and the AI compares the candidates. | No matching; no matches are stored, and no duplicate count shows (dashboard, report). |
| Severity recommendation | The priority model's severity is suggested and set. | No severity from the run; Approve does not ask for one. |
| Priority recommendation | The priority model's priority is suggested and set. | No priority from the run; Approve does not ask for one. |
| Developer assignment | The member who fixed most earlier bugs of the same category is suggested. Nobody is suggested without that history. | No suggestion; Approve does not ask for an assignee. |
| Root cause analysis (assist only) | The AI gives a root-cause guess and investigation steps. | Neither. |
| Final triage approval (human decision) | A bug needs **Approve** before work starts. | No Approve step: assigning a bug moves it straight to Assigned. With assignment off as well, work starts from review. |
| Bug closure (human verification) | A verified bug can be closed. | Verified is the end. |

Turning an option off never clears what an earlier run wrote for it.

## The dashboard

**What to do next** comes first: the bugs to fix now, those waiting for approval, the possible duplicates to decide, then the less urgent
counts. Each count is there once, without zeros, and opens the list of exactly those bugs (search and filters are cleared).

* **One current value per bug:** the counts read the bug's current severity and priority. A value from the report or a person is kept; the
  AI's value is there only where the report gave none. So a bug filed Critical counts as Critical even when the AI suggests less.
* **To fix now** is an open bug with severity Critical or priority P0. Such a bug is in no other priority count, whatever its priority.
* **One main action:** **Run AI triage** while bugs are new or changed, else **Review the waiting bugs**. **More** holds **Re-analyse all
  bugs** and the report. The last run's model, time and tokens are folded.

Below it, **Bugs** lists every bug as it was filed and **Triaged bugs** those the AI has analysed, with their current values. A column that
is empty on every row of the page is left out.

## Bugs and statuses

Each bug has a reference (`BUG-1`, `BUG-2`, ... per project) and one fixed workflow: New, AI analysed, In review, Assigned, In progress,
Fixed, Retesting, Verified, Closed, with the side exits Reopened, Not a bug, Duplicate and Needs info. Verified, Closed, Not a bug and
Duplicate count as done. The server sends the steps a person may take on each bug (`machine.ts`); the web app does not work them out.

* Approving, closing, Not a bug, accepting a duplicate and undoing one need `ai_studio.tests.approve` and the Project Admin role. Other
  steps need `ai_studio.tests.write`.
* The only status move the AI makes is New to AI analysed, when a run has analysed the bug.
* Editing a bug's text moves a New, AI analysed or Needs info bug to In review, and the bug counts as changed for the next run.
* Only an exact or likely match can be accepted as a duplicate. The newer bug becomes the duplicate of the older one. Undo reopens that
  match for a decision.

## The AI run

**Run AI triage** starts a run; it needs `ai_studio.tests.generate`.

* **Whose key:** the AI key of the person who starts it, and their usage counts it. There is no fallback key. With no usable key, a run
  is recorded as blocked and the answer is 422 with the reason. When the monthly AI token limit is reached, the answer is 409.
* **Which bugs:** open bugs that are new or changed since their last analysis (their text differs from the text last analysed), oldest
  first, at most 200 per run. A message says when more are waiting; run again for the rest. **Re-analyse all** takes every open bug
  instead, longest since its last analysis first.
* **One run per project at a time:** four bugs are analysed at once, each with up to two AI calls (the duplicate comparison, then the
  analysis). A second start while a run is going is 409.
* **Stop:** a person can stop a run. What it analysed so far stays, and a bug still being analysed is not stored.
* **Failures:** one bug failing is counted and the run goes on. A refused key, no credit or the token limit stops the run.
* **Stale runs:** a run with no progress for 10 minutes has stopped (for example after a restart). It is shown as failed with "Stopped:
  no progress for 10 minutes.", and the next run marks it failed in the database and takes over.

The run shows the bugs it is working on, the last problem, and (for people who may see AI usage) the tokens used. At the end the person
who started it is told it finished.

### What a run writes

A run writes four values on each bug: severity, priority, category and root cause. It also stores its recommendations (with rationale,
quoted evidence, confidence, model and prompt version) and its duplicate matches.

* **A person's value always wins.** A value counts as a person's when the run did not write it (entered by hand or imported), or when a
  person set it or accepted the AI's suggestion for it. A run never changes it.
* **A value a person sets or accepts during a run is kept.** The run reads the bug's decisions again just before it stores its result,
  so a value set or accepted while the AI was working is not overwritten, even when it is the same value.
* **Re-analysis clears what the AI no longer gives.** When a new analysis leaves out a value an earlier run wrote, that value goes back
  to the value the bug was filed with (a root cause goes back to empty), as it does when a person rejects the suggestion.
* **It never clears:**
  * a value whose option is switched off: it was not asked for, so what the AI gave before stays;
  * a value a person set or accepted.
* **Recommendations:** each analysis supersedes every earlier proposed recommendation of the bug, including kinds it leaves out.
  Accepted and rejected ones stay as decided.
* **Matches:** a pair a person accepted or rejected stays as decided, and a rejected pair is never offered again. A proposed pair the new
  analysis no longer makes is superseded.

## Duplicates

Matching follows the same rules as Crowd4Test. It runs only when **Duplicate detection** is on, as part of a bug's analysis: a bug
not analysed yet says "Not checked yet. AI triage looks for duplicates when it analyses this bug." instead of "No duplicates found."

1. **Facts** (`extract.ts`): from each bug's text the engine reads an error signature, web addresses, endpoints, stack frames,
   components and a fingerprint of the steps. A minified bundle's stack frame (no function name, or one of one or two letters) is not
   kept, and the address of a script or style file is not a page. Only the app's own frames count: a frame of an installed package
   (`node_modules`, `site-packages`), of Node itself, of the JDK or of a Java framework (Spring, Tomcat, Hibernate, Jetty, Netty) is in
   every error that passes through it. A Python traceback is read from its last frame, where it failed. An exception that only reports
   an HTTP status (axios' "Request failed with status code 500") counts as that bare status. A Java exception that a framework wraps
   (Spring's "NestedServletException") is named by its last "Caused by". The same TypeError worded by Firefox, Safari or an older
   Chrome is written as current Chrome words it. What the expected result says (an "Expected" part, "should return 400") is not the
   bug's error. `NORMALISER_VERSION` (now 5) changes when these rules change.
2. **Rule matches** (`score.ts`), against every other bug of the project that is not a duplicate; the top five are kept:
   * **Exact:** the same error signature naming a cause, with the same endpoint, the same top of the stack, or the same page and steps.
   * **Likely:** a bug already marked as the other's duplicate; the same top of the stack; the same steps on the same page or endpoint;
     the same error signature naming a cause.
   * **Related:** anything else shared. A shared component alone (the same area, or a path segment such as a locale "en") connects
     nothing; next to another fact it counts.
   * **Bare HTTP status:** an error signature that is only an HTTP status ("http 500") is shared by unrelated bugs. On its own it makes
     the pair related; with the same endpoint or page as well, likely; never exact.
   * **Bare error name:** the same error name without its message ("NullPointerException") also only makes the pair related on its own.
     Next to any other shared fact except a component it counts as a full error signature.
3. **AI comparison** (`ai.ts`, `ai-merge.ts`): the non-exact matches and up to 10 of the closest other bugs (by meaning) go to the AI.
   * The AI can raise a pair: never to exact (an AI "exact" becomes likely, at most 89%); a related pair at most 60%.
   * It lowers a pair in one case. A rule-made likely duplicate that rests only on the same page, steps or component becomes related
     (at most 60%) when the AI calls the pair related or independent.
   * It drops a related pair it calls independent, unless a person marked one bug a duplicate of the other. The pair is dropped
     whichever of the two bugs proposed it.
   * Every verdict must say why and quote the candidate it is about, and a duplicate verdict must quote the bug too. Anything else
     is dropped.
   * When the comparison cannot be used, the rule matches stand.

**Possible duplicates** on the dashboard counts the open bugs in a proposed exact or likely pair: a pair of two
closed bugs can no longer be decided, so it counts nothing.

A bare HTTP status is also ignored by **Seen elsewhere** (the same defect in another Bug Triage project of the same organisation that the
person can see) and by the history check for earlier bugs with a similar root cause.

## Severity and priority

The priority model (`priority.ts`) is a port of Crowd4Test's, with fixed weights and no setting.

* **Severity:** Critical when the bug is a security defect, or the AI quotes a security risk, data loss or financial loss from the report.
  A crash or freeze that blocks the workflow is also Critical. Blocking or crashing alone raises it to High (a filed Critical stays
  Critical). A UI or UX defect not filed High or Critical is Low. Otherwise it is the filed severity, else Medium.
* **Priority:** points from the severity, blocking (+15), coming back after a fix (+10) and a workaround (-10, not for Critical) give P0
  at 75, P1 at 50, P2 at 25, else P3. A security risk, data loss or financial loss keeps it at P1 or above. When a person set the
  severity (or it was filed), the priority follows that severity: the AI's own view of the severity moves only the suggestion.
* **AI confidence:**
  * the AI's own severity, priority and category count at 50% confidence or more;
  * its impact flags count at 80% or more;
  * its security label makes a bug filed without a category Critical only at 80% or more;
  * the confidence shown for a value the triage rules decided starts at the mean of the AI's confidences (50% without the AI) and loses
    10 points each for missing steps, actual and expected result.

  A category a person set or accepted counts as filed, at any confidence.

## Importing a file

**Import bugs** takes a `.csv` or `.xlsx` file (the first sheet), up to 10 MB, 5,000 bugs and 100 columns. An old `.xls` file is
refused; save it as `.xlsx` or `.csv`. Importing needs `ai_studio.tests.write` and the import source switched on.

1. **Preview:** AI Studio finds the header row and guesses which column fills which field. It shows five sample rows and any problems,
   and a person can change the mapping before importing.
2. **Import:** the rows are added in one transaction, so a failure part-way leaves nothing behind.

How a file is read:

* **The header** is the first of the top 10 rows that names at least two known columns, so a title line or a blank line above it is
  fine. Each field takes the first column that names it, for example Title or Summary, Steps to reproduce or Repro steps, Bug ID or
  Issue key. A Jira export's "Custom field (Severity)" counts as Severity, and so on for every field.
* **Category** comes from a Category or Bug type column. A Type or Issue Type column is not read as the category: a tracker's work-item
  type (Bug, Story) says nothing about the kind of defect.
* **Area** comes from Component, Components, Area, Area Path, Module or Feature.
* **Environment:** Environment, Browser, OS, Device, Platform and System Info columns all describe it. Beyond the column mapped to the environment,
  every other column named like one is joined in, each value labelled with its column's name, for example
  `Browser: Chrome; OS: Windows 11`.
* **Encoding:** UTF-8, else Windows-1252 (what Excel's "CSV (Comma delimited)" writes on Windows), so curly quotes, dashes and accents
  come through.
* **Delimiter:** comma, semicolon or tab, taken from the header line, not from a title line above it.
* **Severity, priority and category values** are turned into AI Studio's values. Common tracker words such as Blocker, Major, Minor,
  Highest and Trivial work, and so do numbers: severity 1 to 4 is Critical to Low, and priority 1 to 4 is P0 to P3, as Azure DevOps
  numbers them. A value such as "2 - High" is read by its first word. An unknown value is left empty, with a line in the problems.

What happens to each row:

* **No title:** skipped.
* **A bug ID that is already in the project:** that bug is updated. Text the file leaves empty keeps what the bug has. A severity,
  priority or category replaces the bug's only when it differs from the value the bug was filed with, so importing the same file again
  keeps people's triage decisions.
* **No bug ID, and the same text as a bug already in the project** (for example the same file imported twice): skipped, and the result
  says how many rows were skipped this way.
* **Otherwise:** added as a new bug.

## Report

The project's report is an Excel workbook (`GET /api/projects/:id/triage/report.xlsx`, default the last 90 days, `days` from 1 to 366).
It needs `ai_studio.reports.export`. It holds counts, area names and Jira status names only: no names, e-mail addresses or bug text.
The sections, in order:

1. **Intake:** bugs added, imported, entered by hand, marked duplicate.
2. **Time to fix:** bugs fixed, median days to fix and from fix to verified, and the share reopened after a fix.
3. **Bugs added in this period, by status.**
4. **Now, as on the dashboard:** the dashboard's counts, by the same code: total bugs, Critical (fix immediately), High, Medium
   and Low priority, possible duplicates (left out when Duplicate detection is off) and awaiting approval. A critical bug counts under
   Critical, not under its priority.
5. **Open bugs by priority** and **Open bugs by severity**, each with "Not set".
6. **Decisions made in this period.**
7. **AI recommendations in this period:** accepted, rejected and open, per kind.
8. **Retesting:** retests sent, passed, reopened, waiting for a result, and sent again before a result.
9. **Areas with most bugs** (the top 10 added in this period).
10. **Jira (as last checked):** bugs in Jira, those that could not be checked, and the count per Jira status.

## Notifications

Notices go only to active people who can still open the project:

* An assignment or a retest request goes to the person chosen.
* A reopened bug goes to its assignee and retester.
* A bug that became critical, new duplicates, and bugs awaiting review go to the project's approvers.
* "Run finished" goes to the person who started the run.

The person who acted is never told. An identical notice is not repeated while it is unread, a critical notice is sent once per bug, and
each person gets at most 10 unread notices per project, except critical and assignment notices.

## Prompt versions

| Task | Version |
|---|---|
| Analysis | `triage-analyse/5` |
| Duplicate comparison | `triage-compare/5` |
| Clearer wording (Azure DevOps only) | `triage-rewrite/1` |

`prompts.ts` holds every version. Crowd4Test runs `triage-compare/3`, which asks for the same two-sided quotes in the longer answer
form; older versions stay so that a stored version always names one text. AI Studio runs Crowd4Test's triage prompts for it on the
requesting person's key (`POST /api/internal/c4t/triage-ai`) and refuses any version that is not listed.

## Differences from Crowd4Test

* **One bug, not an issue of reports:** a Bug Triage bug is one report. A duplicate is marked on the bug (status Duplicate), and only a
  person accepts it. AI Studio never merges bugs by itself.
* **The run is on request:** nothing is analysed when a bug is added; a person starts a run on their own key.
* **Impact flags** come from the current analysis only and count at 80% or more. Crowd4Test also counts a flag a person accepted, at any
  confidence.
* **Priority weights:** a bug has no test executions, attachments or reproducibility field, so those weights are left out. Financial loss
  counts like data loss, and blocking or crashing raises the filed severity to High but never lowers a filed Critical.
