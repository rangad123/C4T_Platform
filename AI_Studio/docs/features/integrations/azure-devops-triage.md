# Azure DevOps bug triage

Each new Bug saved in Azure DevOps (ADO) is triaged by AI Studio's bug-triage engine, the same one a Bug Triage project uses, and the
results are written back to that same work item. Nobody has to leave Azure DevOps, and AI Studio keeps no copy of the bug.

This page is for the Azure DevOps administrator who connects a project and for the developer who looks after the integration.

## What it does

1. A tester or developer saves a new Bug in Azure DevOps, as usual.
2. The Service Hook tells AI Studio that a Bug was created. AI Studio answers at once and queues the work item (once).
3. The work item's **AI Triage Status** becomes **Processing**.
4. AI Studio reads the Bug and the same Azure DevOps project's recent Bugs (up to 500), and analyses it with the project's triage options:
   clarity, missing information, possible duplicates, severity, priority, category and impact.
5. It writes a clearer title, description and repro steps to the work item, keeping the original text (the original title included)
   underneath, adds tags and Related links, and posts one comment with everything it found.
6. The AI Triage Status becomes **Triaged**, or **Needs Information** when the report is missing something a developer needs.
   The environment counts as given when System Info is filled, or when the report names a browser, system or device in its text
   ("Chrome 120 on Windows 11"). The expected and actual results count as given under their own line in the repro steps
   ("Expected: ...", also as an item of a numbered list) or under their heading in the description.
7. People review the work item in Azure DevOps and decide: they set State themselves, follow up with the reporter or mark a duplicate.
   Severity and Priority are suggestions too, unless the connection lets the AI set them (see below).

## What is written to the work item

| Part | What happens |
|---|---|
| Title | Replaced by the clearer title only when it adds nothing the report does not say, only the first time (not on a work item tagged `AI Triaged`), and only when the original title can be kept on the work item: it goes under **Original title (as submitted)**, just above the original repro steps (or, when the repro steps are empty, above the original description). A Bug with neither keeps its title. The first comment quotes the original title too. |
| Description (`System.Description`) | The improved, structured version on top, then a line and **Original report (as submitted)** with the original text unchanged. |
| Repro Steps (`Microsoft.VSTS.TCM.ReproSteps`) | Steps, then **Expected result** and **Actual result**, then **Original steps (as submitted)** verbatim. |
| Empty fields | Never filled with AI text. Anything missing is listed in the comment as missing information. |
| Tags | `AI Triaged`, plus `AI: Possible Duplicate` and `AI: Needs Information` when they apply. Every existing tag is kept. |
| Links | A **Related** link to each exact, likely or related match, with a comment such as "AI triage: exact duplicate (95%)". Two Bugs that share only their area path are not a match. |
| Severity, Priority | Only when the connection's **Let the AI set Severity and Priority** is on (see below). Otherwise unchanged; the suggestion is in the comment. |
| Comment | One Markdown comment: summary, suggested severity, priority, category, impact, a rough effort estimate ("Suggested effort: about 4 hours (AI estimate)", when the root cause option is on and the AI gave one; no effort field is written), confidence, next action, possible duplicates, missing information, and the original title when it was changed. Its last line, `AI Studio triage reference: ai-studio-triage-<id>-<key>`, names the triage so it is never posted twice (see below). |
| AI Triage Status | The `Custom.AITriageStatus` field when it is set up; otherwise a tag `AI Triage: <status>`. |

### What is never changed

* **State** is never changed.
* **Severity** and **Priority** are not changed either, unless the connection's switch below is on. With it off (the default), the AI's
  opinion on severity and priority is in the comment only.
* A work item is never closed, merged, deleted, or linked with the Duplicate link type.
* No original text is dropped: the original title, description and repro steps stay on the work item.
* Each update starts with a check of the work item's revision. If a person edited it in the meantime, AI Studio reads it again and
  builds the update on top of their change, so a person's edit is never overwritten. That second update leaves the title, description
  and repro steps as they are (the clearer wording was made from the text before their edit); tags, links, the status and the comment
  still go. If they save once more in between, the work item is tried again later.
* An effort field (Original Estimate, Remaining Work, Effort) is never written. The AI's rough estimate, when it gives one, is in the
  comment only.
* Text hidden for privacy before the AI saw the report (for example an e-mail address shown to the AI as `[email hidden]`) is never
  written back: a reworded field that holds such a mask is left as the reporter wrote it, with a note in the comment.

### Letting the AI set Severity and Priority

Each connection in AI Studio's panel has the switch **Let the AI set Severity and Priority**. It is off for a new connection; changing it
needs the permission to manage keys and connections. When it is on, a triage (and a re-triage) sets:

* **Severity** (`Microsoft.VSTS.Common.Severity`) to the suggested `1 - Critical`, `2 - High`, `3 - Medium` or `4 - Low`, and
* **Priority** (`Microsoft.VSTS.Common.Priority`) to the suggested 1 to 4 (P0 is 1, P1 is 2, P2 is 3, P3 is 4),

each only when the AI is at least 80% sure of that suggestion, only when it differs from the current value, and only when the work item
has that field. The comment then says what changed, for example `Severity: 3 - Medium → 2 - High (set by the AI, 90%)`, so the old
value is kept there. A person's edit wins: when someone saved the work item while the AI worked and changed Severity or Priority in
between, that field is left as they set it. State is never set.

## AI Triage Status and Bug State

The **AI Triage Status** says where the AI is with a Bug. It is separate from the Bug's **State** (New, Active, Resolved, Closed), which
belongs to the team and is never touched.

| AI Triage Status | Meaning |
|---|---|
| Pending | Queued in AI Studio, not started yet (shown in AI Studio; the work item shows it only once work starts). |
| Processing | The AI is working on it. |
| Triaged | Done. The results are on the work item. |
| Needs Information | Done, and the report is missing something a developer needs (see the comment). |
| Failed | It could not be triaged after 5 attempts. The reason shows in AI Studio; choose Retry there. |

## Personal access token (PAT) scopes

Create the PAT in Azure DevOps under **User settings → Personal access tokens**, for the one organisation, with only these scopes:

* **Work Items: Read & write**. This is all triage needs: reading Bugs (WIQL and batch reads), updating them, and reading and adding
  comments. It also covers creating the shared queries.
* To let **Set up field and queries** create the field as well: **Work Items: Read, write & manage** (process and field changes) and
  **Project and team: Read** (to find the project's process). Creating the field also needs the person who owns the PAT to be allowed to
  edit the organisation's process (a Project Collection Administrator, or someone given that permission). Without it, setup lists the
  manual steps below and the connection still works.

## Server settings

Set on the AI Studio server (environment variables):

* **`PUBLIC_URL`**: the HTTPS address people and Azure DevOps reach AI Studio at, for example `https://studio.example.com`. The Service
  Hook URL is built from it; Azure DevOps must reach it over HTTPS.
* **`AZURE_DEVOPS_SERVER_URL`** (only for Azure DevOps Server, on premises): the collection address, for example
  `https://ado.example.com/tfs/DefaultCollection`. A PAT is only ever sent to `https://dev.azure.com/<organisation>`,
  `https://<organisation>.visualstudio.com`, or addresses under this one; any other Organisation URL is refused when connecting.

The AI work uses the **AI key of the person who created the connection** (their personal key, or the organisational key assigned to
them), and is counted against their usage like any triage run.

## Connecting

1. Open the Bug Triage project in AI Studio, then **Settings**. Under **Azure DevOps**, fill in:
   * **Organisation URL**: `https://dev.azure.com/your-organisation` (or your Azure DevOps Server collection URL).
   * **Project name**: the Azure DevOps project, exactly as it is named there.
   * **Personal access token**: see the scopes above. It is stored encrypted and never shown again.
2. Choose **Connect Azure DevOps**. AI Studio shows the **Service Hook URL** and **secret** once, with copy buttons. Copy both now;
   if the secret is lost, remove the connection and connect again.
3. Create the Service Hook (below).
4. Choose **Set up field and queries** (below).

Connecting, setting up, switching **Let the AI set Severity and Priority** and removing a connection need the permission to manage
keys and connections in AI Studio, since the connection
holds a personal access token. **Retry** and **Re-triage** need the permission to run AI triage ("Generate tests"), since they spend the
connection owner's AI key. When that person can no longer use the project, new Bugs end Failed with a plain reason; remove the connection
and connect it again. One AI Studio project can have several Azure DevOps
connections (other organisations or projects); each is triaged with that AI Studio project's triage options. An Azure DevOps project can
be connected to only one AI Studio project, so no Bug is triaged twice.

## Creating the Service Hook

In Azure DevOps:

1. **Project settings → Service hooks → Create subscription** (the + button).
2. Service: **Web Hooks**. Next.
3. Trigger: **Work item created**. Filters: **Work item type = Bug**. Leave Area path and Tag empty (or narrow them if you only want
   some bugs triaged). Next.
4. Action settings:
   * **URL**: the Service Hook URL AI Studio showed.
   * **Basic authentication username**: anything, for example `ai-studio`.
   * **Basic authentication password**: the secret AI Studio showed.
   * **Resource details to send: All**. Messages to send and Detailed messages to send can be None.
5. **Test** sends a sample event; a success shows the address and secret work. The sample names a made-up work item, so it may leave a
   Failed row in AI Studio's list, which you can ignore. Then **Finish**.

The hook must reach AI Studio's address over HTTPS from Azure DevOps. A wrong or missing secret is answered with 401.

## Setting up the field and queries

**Set up field and queries** in AI Studio tries to:

* add the picklist field **AI Triage Status** (`Custom.AITriageStatus`) to the Bug type of the project's process, and
* create five shared queries in **Shared Queries / AI Triage**.

Each item is reported as **Created**, **Updated**, **Already there** or **Do by hand**. Running it again is safe: when Azure DevOps refuses
the process calls on a later run (a token with fewer rights), a field that already works stays in use. Until the field exists, the status is
kept as an `AI Triage: <status>` tag, so everything works without the field. Each run reads the existing AI Triage queries and rewrites any
whose WIQL is out of date (for example the tag form, after the field was added), reported as **Updated**; when Azure DevOps refuses that,
the new WIQL is listed as a manual step.

When the project's process has no **Bug** type (the **Basic** process, which uses Issue instead), nothing in that project can be
triaged: only Bugs are. Setup says so, and AI Studio's panel shows a warning on that connection until setup finds a Bug type. Move the
project first (see the manual steps below), then run setup again.

### Manual steps when setup is refused

**A project on the Basic process** (no Bug type):

1. **Organization settings → Boards → Process**. On **Agile** (or Scrum or CMMI), open the **…** menu and choose **Create inherited
   process**, for example "Agile with AI triage".
2. In the new process, open the **Bug** work item type and add the **AI Triage Status** field (steps 3 to 5 below).
3. On the new process choose **Change team projects to use …** and pick the project.
4. Map the board columns to the new states (**Boards → Board → Configure board settings → Columns**): To Do to New, Doing to Active,
   Done to Closed. Azure DevOps shows "column configurations are not valid" until this is done.
5. Back in AI Studio, choose **Set up field and queries** again.

**The field** (needs process edit rights):

1. **Organization settings → Boards → Process**.
2. If the project uses a system process (Agile, Scrum, CMMI), open its **…** menu and choose **Create inherited process**, name it
   (for example "Agile with AI triage"), then on the new process choose **Change team projects to use …** and pick the project. If the
   project already uses an inherited process, use that one.
3. In the inherited process, open the **Bug** work item type and choose **New field**.
4. Name: **AI Triage Status**. Type: **Picklist (string)**. Values, in this order: `Pending`, `Processing`, `Triaged`,
   `Needs Information`, `Failed`. No default value. Add it to the layout (for example a new group "AI triage" on the Details page).
5. Check the reference name is `Custom.AITriageStatus` (Organization settings → Boards → Process → Fields).
6. Back in AI Studio, choose **Set up field and queries** again, so the connection starts using the field.

**The queries**: in Azure DevOps, **Boards → Queries → New query**, switch to the WIQL editor (or the query editor with the same clauses),
paste the query and save it under **Shared Queries**, in a folder **AI Triage**, with the name given. Use the field form when the field is
set up, else the tag form. These are the exact queries **Set up field and queries** creates.

1. **Bugs**

   With the AI Triage Status field:

   ```sql
   SELECT [System.Id], [System.Title], [System.State], [System.Tags], [Custom.AITriageStatus] FROM WorkItems WHERE [System.TeamProject] = @project AND [System.WorkItemType] = 'Bug' ORDER BY [System.Id] DESC
   ```

   With status tags (no field):

   ```sql
   SELECT [System.Id], [System.Title], [System.State], [System.Tags] FROM WorkItems WHERE [System.TeamProject] = @project AND [System.WorkItemType] = 'Bug' ORDER BY [System.Id] DESC
   ```

2. **Triaged Bugs**

   With the AI Triage Status field:

   ```sql
   SELECT [System.Id], [System.Title], [System.State], [System.Tags], [Custom.AITriageStatus] FROM WorkItems WHERE [System.TeamProject] = @project AND [System.WorkItemType] = 'Bug' AND [Custom.AITriageStatus] = 'Triaged' ORDER BY [System.Id] DESC
   ```

   With status tags (no field):

   ```sql
   SELECT [System.Id], [System.Title], [System.State], [System.Tags] FROM WorkItems WHERE [System.TeamProject] = @project AND [System.WorkItemType] = 'Bug' AND [System.Tags] CONTAINS 'AI Triage: Triaged' ORDER BY [System.Id] DESC
   ```

3. **Pending Triage**

   With the AI Triage Status field:

   ```sql
   SELECT [System.Id], [System.Title], [System.State], [System.Tags], [Custom.AITriageStatus] FROM WorkItems WHERE [System.TeamProject] = @project AND [System.WorkItemType] = 'Bug' AND ([Custom.AITriageStatus] = 'Pending' OR [Custom.AITriageStatus] = 'Processing') ORDER BY [System.Id] DESC
   ```

   With status tags (no field):

   ```sql
   SELECT [System.Id], [System.Title], [System.State], [System.Tags] FROM WorkItems WHERE [System.TeamProject] = @project AND [System.WorkItemType] = 'Bug' AND ([System.Tags] CONTAINS 'AI Triage: Pending' OR [System.Tags] CONTAINS 'AI Triage: Processing') ORDER BY [System.Id] DESC
   ```

4. **Needs Attention**

   With the AI Triage Status field:

   ```sql
   SELECT [System.Id], [System.Title], [System.State], [System.Tags], [Custom.AITriageStatus] FROM WorkItems WHERE [System.TeamProject] = @project AND [System.WorkItemType] = 'Bug' AND ([System.Tags] CONTAINS 'AI: Possible Duplicate' OR [System.Tags] CONTAINS 'AI: Needs Information' OR [Custom.AITriageStatus] = 'Needs Information') ORDER BY [System.Id] DESC
   ```

   With status tags (no field):

   ```sql
   SELECT [System.Id], [System.Title], [System.State], [System.Tags] FROM WorkItems WHERE [System.TeamProject] = @project AND [System.WorkItemType] = 'Bug' AND ([System.Tags] CONTAINS 'AI: Possible Duplicate' OR [System.Tags] CONTAINS 'AI: Needs Information' OR [System.Tags] CONTAINS 'AI Triage: Needs Information') ORDER BY [System.Id] DESC
   ```

5. **Triage Failed**

   With the AI Triage Status field:

   ```sql
   SELECT [System.Id], [System.Title], [System.State], [System.Tags], [Custom.AITriageStatus] FROM WorkItems WHERE [System.TeamProject] = @project AND [System.WorkItemType] = 'Bug' AND [Custom.AITriageStatus] = 'Failed' ORDER BY [System.Id] DESC
   ```

   With status tags (no field):

   ```sql
   SELECT [System.Id], [System.Title], [System.State], [System.Tags] FROM WorkItems WHERE [System.TeamProject] = @project AND [System.WorkItemType] = 'Bug' AND [System.Tags] CONTAINS 'AI Triage: Failed' ORDER BY [System.Id] DESC
   ```

## Loop prevention and idempotency

* Only **Work item created** events for a **Bug** are acted on. Every other event (including **Work item updated**) is answered with
  202 and ignored. AI Studio's own updates fire "updated" events, so they can never start another triage.
* Each work item is triaged **once** per connection: AI Studio records `(connection, work item id)` with a unique key. If Azure DevOps
  delivers the same event again (it retries when it gets no answer), the delivery is answered "duplicate" and nothing happens.
* Each triage has its own attempt key, written in the comment's last line (`ai-studio-triage-<work item id>-<key>`). Before posting,
  AI Studio reads the work item's comments and posts nothing when one already carries that line. The comment is sent once, never
  re-sent by the client: a POST that timed out or answered 5xx may have been saved, so AI Studio reads the comments again before
  trying. A **Retry** of a Failed triage keeps the key; a **Re-triage** gets a new one, so it adds one new comment.
* The webhook only records the work item and answers within milliseconds; the triage runs afterwards in AI Studio's background worker.

## Retries and the Failed state

* The worker retries a triage that failed for a passing reason (Azure DevOps busy or rate-limited, a network error, the AI provider
  briefly unavailable): up to **5 attempts**, waiting 30 seconds, then 1, 2, 4 minutes, longer when Azure DevOps asks for it
  (Retry-After).
* After the last attempt the status becomes **Failed** and the reason shows in AI Studio's list (for example "The person who connected
  Azure DevOps has no AI key"). Fix the cause and choose **Retry** on that row.
* Azure DevOps answering "busy" with a wait longer than a minute (Retry-After) is not waited out in one go: the work item is queued again
  for after that wait.
* Queued work survives a restart of AI Studio: it is kept in AI Studio's database, not in memory. A worker holds a work item for 5
  minutes and renews that hold before each write and every 100 seconds while the triage goes (AI calls that take minutes included);
  if it stops (the process died), another worker takes the work item over and the first
  one writes nothing more. A work item whose last attempt stopped this way becomes **Failed**, on the work item too.
* An attempt that fails after the comment was posted (while recording the result, or because its hold ran out and another worker took
  the work item over) does not post the comment again: the comment's reference line is found.

## Manual re-triage

On a work item in AI Studio's list, **Re-triage** runs the triage again, for example after the reporter added the missing information.
The work item goes back to Pending and is analysed again. The AI reads only the report as submitted: the part under **Original report (as
submitted)** and **Original steps (as submitted)**, and the title under **Original title (as submitted)** when the first triage replaced
it (not the current title, even if a person edited it since). Only the improved part above those headings is replaced, so the original is
kept once and AI text never piles up. Add new information below those headings: text above them is treated as the AI's and replaced. The
title is not reworded again. The previous comment stays; a new one is added. While a work item
is being triaged (Processing), Re-triage answers that it is busy; try again when it has finished.

## Privacy

* The Bug's text (title, description, repro steps) and the recent Bugs it is compared with are sent to the **AI provider of the person
  who created the connection**, under their key. Nothing else from Azure DevOps is sent.
* The PAT and the hook secret are stored **encrypted**, never logged and never shown again after connecting.
* AI Studio keeps **no copy of the bugs**: only the work item id, its triage status, attempt count, last error and times. The recent
  Bugs used for duplicate matching are held in memory for 10 minutes at most.
* Logs carry the work item id, connection id, status, timing and error class, never bug text, the PAT or the secret.

## Limits

* Only work items of type **Bug**. (The Basic process has no Bug type; it uses Issue, which is not triaged. Setup warns about it.)
* Only bugs **created after** the Service Hook was added. Earlier bugs are not triaged automatically.
* Duplicate matching looks at the same Azure DevOps project's 500 most recent Bugs, not other projects. A Bug joins that list as soon
  as its own triage starts, so Bugs saved close together are compared with each other.
* No assignee is suggested for Azure DevOps bugs in this version.
* One AI Studio project's triage options apply to every connection of that project.
* Removing a connection stops triage for new bugs; work items already updated keep their changes. Remove the Service Hook in Azure
  DevOps as well.
