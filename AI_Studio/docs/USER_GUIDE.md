  # AI Testing Platform: user guide

This guide is for testers and product managers. You do not need to know how to program. Whoever installs or runs the platform reads the [admin guide](ADMIN_GUIDE.md). Programs that talk to the platform use the [API reference](API_REFERENCE.md).

## Contents

- [What this is](#what-this-is)
- [Start in 10 minutes](#start-in-10-minutes)
- [Find your way around](#find-your-way-around)
- [Which feature do I need?](#which-feature-do-i-need)
- [Features](#features)
  - [Making tests](#making-tests)
  - [Looking after one test](#looking-after-one-test)
  - [Running tests](#running-tests)
  - [What the platform checks besides clicks](#what-the-platform-checks-besides-clicks)
  - [Seeing the big picture](#seeing-the-big-picture)
  - [Connecting other tools](#connecting-other-tools)
  - [Looking after the platform](#looking-after-the-platform)
- [Security assessment](#security-assessment)
- [Staying in control](#staying-in-control)
- [Words you will meet](#words-you-will-meet)
- [When something goes wrong](#when-something-goes-wrong)
- [Honest limits](#honest-limits)

---

## What this is

The platform tests your application for you. You give it the address of a website, an API or an app. An AI looks around, plans tests, builds them, runs them and shows you what passes and what does not. It also checks things people often forget: accessibility, speed, broken links and basic security. For an Android app the AI taps through the app on an emulator, a phone on your desk or a phone at a device farm. A separate **Security assessment** part runs passive, read-only security assessments of websites a client has authorized, with findings and reports, kept apart from your tests.

It is for testers who want to build and run tests without writing code, and for product managers who want to know whether a release is healthy. If you do write code, you can add your own tests too.

Before you start you need three things:

- The address of the application you want to test.
- A test account for it, if it has a sign-in page. Use an account made for testing, never a real person's.
- An AI service, connected by whoever set up the platform. The sidebar shows **AI connected** when it is. Testing an API on its own works without the AI.

If you can, test a staging copy of your application (a spare copy used for testing). The platform avoids actions that cannot be undone, such as payments and deletions, but tests do run against the real application.

---

## Start in 10 minutes

1. Open the platform in your browser. On your own computer the address is usually `http://127.0.0.1:4000`. On a shared server, your admin gives you the address.
2. On the Projects page choose **Create a project** (on your first visit) or **New project**. Give it a name, choose **Web** and **AI agent**, type the **Application URL** (the address of the site you want to test), keep or change the testing agents, and choose **Create project**.
3. If the site has a sign-in page, add a test account in the project's **Settings**, then **Sign-in**. The agents can then see what is behind the sign-in page. Requirements, and the **OpenAPI document URL** the API Testing Agent needs, go on the **Requirements** tab.
4. The project opens on its **Workspace**: each agent once, as one row. **Needs attention** comes first (a run that failed, something found, or something it could not check), then **Running or finished** with each result in one line, then **Not run yet** with what each agent does, or the input it still needs.
5. Choose **Run** on an agent that has not run yet; later runs start on the agent's own page. Each run is that agent's alone, with its own checks only. The **Test Case Generation** agent explores the site and writes test cases; the check agents (API, Accessibility, Security, Responsive UI, UX, Performance) test it.
6. Choose **Open** on the agent's row. **Outcome** shows that agent's result only. Below it, a check agent has **Confirm, dismiss or file these problems**: open it and choose **Confirm**, **Not a bug** with a reason, or **File issue** once an issue tracker is connected. **Full report, to read or download** is there too. **Runs** lists that agent's runs; **Settings** its own defaults.
7. Back on the Workspace, **How work moves between agents** (folded) says what the agents share (one memory of the site) and what you move by hand (the test case workbook, security evidence). Its links open **Schedules** (run an agent on a timetable) and **After a deploy** (run when your pipeline reports a new version; pull request lines show there too). The **Quality** card below appears once there is something to say.

---

## Find your way around

The left sidebar has **Projects** (your applications), **Settings** (the platform itself) and **Help**. When the security assessment module is switched on, the projects are listed under **Functional testing** and a separate **Security assessment** entry appears under **Security** (see [Security assessment](#security-assessment)). At the bottom the sidebar shows whether the AI is connected and, once people have accounts, who is signed in and their role.

Inside a project, its places appear as tabs under the project's name. Which tabs a project has depends on how it is tested (a **Security assessment** tab is added when the project includes it):

- A project tested by the **AI agent** has **Workspace**, **Requirements** and **Settings** (an older one with no testing agents chosen keeps **Dashboard** and **Runs**).
- A **code** project has **Dashboard**, **Requirements**, **Test cases**, **Test scripts**, **Test suites**, **Runs** and **Settings**. A project made with both ways of testing, before a project had one, has the same tabs as a code project.
- A **Bug Triage** project (chosen on **Create a project**) holds bug reports, not tests: people bring the bugs in from a file or one by one, the AI analyses them on request, and people approve, assign, fix, retest and close them. More: [bug-triage.md](features/triage/bug-triage.md); bugs from Azure DevOps: [azure-devops-triage.md](features/integrations/azure-devops-triage.md).

| Place | The question it answers |
|---|---|
| **Dashboard** | Is everything healthy, and what needs me? (An AI agent project has the **Workspace** instead: each agent's status and outcome.) |
| **Requirements** | What must the application do? For an AI agent project, also what the agents need: sign-in details, API access and the OpenAPI document. |
| **Test cases** | What do we check, in writing? Each test case has a title, steps, what should happen and a requirement, and is **Automated** (a tool can do it) or **Manual** (a person does it). |
| **Test scripts** | What runs? Every runnable test, with search and filters, its review, and the reusable steps, shared elements and helpers scripts share. |
| **Test suites** | Which tests run together, in which order? |
| **Runs** | What happened and when? Past runs, schedules, runs after a deploy, trends, releases. |
| **Settings** | How is the project set up? Members, testing agents, environments, test data and accounts, alerts, the issue tracker, storage. |

A place with several parts shows a row of sections under its title. In **Test scripts**, one search box finds reusable steps, shared elements and helpers by name.

Test scripts has the buttons you will use all the time: **Run** (choose what to run and where), **New test script** (the one menu for making a script), **Import** (scripts from a file, Maestro flows or Git) and **More actions** (export, check other browsers). The Projects page also has **New project**. Old bookmarks to earlier pages open the place and section that now holds them.

Words you may not know are underlined with dots. Press one for a one-sentence explanation. Press Escape to close it.

### Help inside the app

You never need to leave the platform to find out how something works.

- **The Help button.** Every page has a **Help** button in the top bar, and the sidebar has one below Settings. It opens the Help panel beside the page (on a phone it covers the page until you close it). The panel says what this page is, what you can do here (each item has a button that takes you there or opens the matching topic), the words used on the page, and what to do next. It never starts a run or changes anything. When you go to another page, the panel shows that page's help. Press **Escape** or **Close help** to close it.
- **Search.** The box at the top of the panel searches the whole guide. Type a question the way you would ask a colleague, such as “run tests every night”. Small typos and plurals do not matter.
- **The Guide.** **Open the full guide** (or the address `#/guide`) starts with **I want to…**, a list of plain goals. Each opens a topic: what it is, why you would use it, numbered steps with the names of the buttons in bold, things to know, and an **Open it in the app** button that goes to the right place. With several projects and none open, it first asks which project. **Words** lists every word the platform uses, in alphabetical order, and also finds the older names.
- **The tour.** **Take the tour** in the Help panel (or on the Guide page) walks you through the platform in up to 63 short cards, each pinned to a real button or tab, in seven chapters: **Getting around**, **Making tests**, **Running and results**, **Release and Setup**, **Phones**, **Security assessment** and **Help**. You first see the list of chapters and can start at any of them. Each card says "Step N of M" and its chapter, and has **Back**, **Next**, **Skip chapter** and **End tour**; **Chapters** jumps to another chapter, and the arrow keys and Escape work too. Cards that do not apply to you are left out before the tour starts (for example the security chapter when that module is off, or the project tabs when you have no project yet). The tour only opens pages; it never starts a run or changes anything. If you stop half-way, the next **Take the tour** offers to carry on where you stopped. The first time you open the platform it offers the tour once, in a small card you can close with **Not now**.
- **See how.** On a page with nothing in it yet, such as a new project's Test scripts, a line says “Not sure how this works? See how”. It opens the matching topic in the Help panel.
- **Explanations in place.** Rest the mouse on a button, status or number for a moment, or reach it with the Tab key, and a small panel says what it does or what it means, for example what **Needs a look** means or how the pass rate is counted. Buttons that show only an icon say their name. A small **?** next to a field, setting or number explains it: hover it, Tab to it, or tap it on a phone (tap again or anywhere else to close it). Escape closes the explanation and nothing else. What you must know to fill in a form, such as limits and warnings, is always written on the page, never only in these panels. In a list or table the status badges are not Tab stops (there would be one per row): the **?** beside the list's heading lists the statuses that list shows, each with what it means. A button that is greyed out with a reason can still be reached with Tab, so you can read why; pressing it does nothing.

---

## Which feature do I need?

| I want to... | Use... | Read |
|---|---|---|
| Get tests for my app without writing any | Explore my app | [Explore my app](#explore-my-app) |
| Check what the AI found, and confirm or dismiss it | Findings to check | [Findings](#findings) |
| Add one test by describing it | Describe it | [Describe a test in plain English](#describe-a-test-in-plain-english) |
| Make a test by clicking through my app | Record (Test development) | [Record a test](#record-a-test) |
| Build a test step by step | Build steps by hand | [Build steps by hand](#build-steps-by-hand) |
| Write a test as lines of text | Write it as text | [Write a test as text](#write-a-test-as-text) |
| Write code for a test | Write code | [Write code and switch to code](#write-code-and-switch-to-code) |
| Bring in tests I already have | Import (Test scripts) | [Import tests](#import-tests) |
| Reuse the same steps in many tests | Reusable steps | [Reusable steps](#reusable-steps) |
| Fix one renamed button for all tests | Shared elements | [Shared elements](#shared-elements) |
| Run a test many times with different values | Test data | [Test data and test accounts](#test-data-and-test-accounts) |
| Understand why a test failed | The test page | [The test page](#the-test-page) |
| Fix a test after my app changed | Repair suggestions | [Repair suggestions](#repair-suggestions) |
| Run tests now, or only some of them | Run | [The Run panel](#the-run-panel) |
| Run tests every night | Schedules | [Schedules](#schedules) |
| Run tests when a new version goes live | After a deploy | [Run after a deploy](#run-after-a-deploy) |
| Run only the tests a pull request calls for | Connect GitHub | [Pull requests](#pull-requests) |
| Check what my database stored after a test | Database checks | [Database checks](#database-checks) |
| Test against staging and production | Environments | [Environments](#environments) |
| Run tests inside my company network | Your runner | [Your runner](#your-runner-your-own-computer) |
| See if my app breaks on Firefox or a phone | Other browsers | [Other browsers and screen sizes](#other-browsers-and-screen-sizes) |
| Check accessibility, speed or security | Checks | [What the platform checks besides clicks](#what-the-platform-checks-besides-clicks) |
| Know if my API changed | API changes, API contracts | [API changes between runs](#api-changes-between-runs) |
| Stop a flaky test from raising alarms | Quarantine | [Quarantine](#quarantine) |
| Share a report with people outside the platform | Export | [Reports and sharing](#reports-and-sharing) |
| See confirmed bugs and failing areas over the last weeks | Quality card | [The quality card](#the-quality-card) |
| Decide whether we can ship | Release sign-off | [Release sign-off and manual checks](#release-sign-off-and-manual-checks) |
| Be told when something breaks | Alerts | [Alerts](#alerts) |
| File a problem in GitHub, Jira or Notion | File issue, Create issue | [Issue trackers](#issue-trackers) |
| Test a phone app or a Windows program | Mobile app, Windows apps | [Phones and emulators](#phones-and-emulators), [Windows desktop apps](#windows-desktop-apps) |
| Have the AI tap through my Android app and plan tests | Explore with AI | [Phones and emulators](#phones-and-emulators) |
| Test on a real phone on my desk | A runner with the phone on USB | [Phones on a runner](#phones-on-a-runner) |
| Test on many real phones without owning them | Device farm | [Phones in the cloud (device farms)](#phones-in-the-cloud-device-farms) |
| Find crashes and slow starts in my phone app | Phone quality checks | [Crashes, slow starts and accessibility in a phone app](#crashes-slow-starts-and-accessibility-in-a-phone-app) |
| Test pages behind single sign-on, a captcha or an emailed code | Saved sign-ins, Test mailbox | [Test data and test accounts](#test-data-and-test-accounts) |
| Run a client-authorized security assessment of a website | Security assessment | [Security assessment](#security-assessment) |
| Give colleagues their own sign-in and role | People | [People, roles and sign-in](#people-roles-and-sign-in) |
| Let a client see only their own project | Only these projects | [People, roles and sign-in](#people-roles-and-sign-in) |
| Make a runner work behind my company's proxy | Runner network settings | [Runners on a company network](#runners-on-a-company-network) |
| Find out why a runner does not connect | Check this computer | [Check this computer](#check-this-computer) |
| Stop a bad release automatically | Pipeline | [Running in a pipeline](#running-in-a-pipeline) |
| Ask my AI assistant to run tests | AI tool connection | [Using it from an AI tool](#using-it-from-an-ai-tool) |
| Control AI cost | AI usage | [AI usage and limits](#ai-usage-and-limits) |
| Spend less on the AI without worse tests | The AI model switches in Settings | [Reuse of repeated instructions](#reuse-of-repeated-instructions-prompt-caching), [Smaller page snapshots](#smaller-page-snapshots), [A fast model](#a-fast-model-for-routine-steps), [Without AI](#repairs-and-re-explorations-without-ai) |
| Prove a change did not make the AI tester worse | Quality of the AI tester | [Quality of the AI tester](#quality-of-the-ai-tester) |
| Learn the platform by clicking through it | The tour | [Help inside the app](#help-inside-the-app) |
| Free disk space, or back up a project | Storage and backup | [Storage and backup](#storage-and-backup) |

---

## Features

### Making tests

#### Explore my app

*The AI looks around your application and builds tests for it.*

- **Why you'd use it:** It is the fastest way to a first set of tests.
- **How:** On an AI agent project's **Workspace** choose **Run** on an agent that has not run yet; for the others choose **Open**, then **Run** on the agent's page. Check the address, give an optional **Focus**, and choose how much to explore. Each run is that agent's, and its result is on the agent's page (**Open**).
- **Which checks run:** the project's **Testing agents** decide, in **Settings**, then **General**. A new project starts with the Accessibility, Security, UX and Test Case Generation agents; tick the API agent there once the project has an OpenAPI document or API calls to test. Visual changes come with Responsive UI, speed checks with Performance. The load check is asked for per exploration through the API or an AI assistant. The AI screen review is on at **Deep** and **Everything** when the project has the UX agent and your model can read images (screenshots of key pages go to your AI provider); at those levels the Explore page shows an **AI screen review** box, ticked, so you can leave it out for one exploration. Each check is explained in [What the platform checks besides clicks](#what-the-platform-checks-besides-clicks).
- **What the agents need:** in the project's **Settings**, then **Sign-in**, keep a test account, so the platform can see pages behind a sign-in. For an API that needs a sign-in, add a **Bearer token** (a secret code that lets a program use your API) or OAuth2 details (another way for programs to sign in) there too. The **OpenAPI document URL** (your API's description document) goes on the **Requirements** tab, under **What the agents need**. They are saved only there: exploring uses them and never changes them. The requirements on the Requirements tab are what the AI plans tests from. When an agent needs something that is missing, Explore asks for it first. An exploration started through the API, the command line or an AI assistant that names another API address or OpenAPI document while sign-in details or API credentials are saved is refused (409) with the reason, so saved credentials never go to another site. The Explore page itself has one optional field, a **Focus** such as "search and checkout only", and the choice of how much to explore.
- **Include API tests that change data:** this is off, because those tests create and delete real records. Turn it on (under **What the agents need**) only for a test environment. Whether the records are removed afterwards is set in **Settings**, then **Test data**.
- **How much to explore:** on the Explore page, and as the project's default in **Settings**, then **General**. **Thorough** (the default and the least any exploration does): up to 60 pages, 4 clicks deep, about 50 tests from the AI, with accessibility, page health and visual checks on 12 key pages. **Deep**: up to 120 pages, 5 clicks deep, about 100 tests, about twice the key pages. **Everything**: up to 250 pages, 6 clicks deep, about 150 tests, checks on every key page. Deep and Everything use more AI and take longer. Schedules and runner explorations use the project's choice. **Explore every page again** (on **Explore again** only, off by default; a first exploration has nothing to reuse) sends every page to the AI again instead of reusing pages unchanged since the last exploration. More: [ux-first-run.md](features/ux/ux-first-run.md).
- **Good to know:** Pages behind a sign-in are in the plan only if you gave sign-in details. After you create the tests, the platform runs each one, tries to fix failures by itself and keeps what it could not fix as **Failing**. Web tests need the AI. **Stop exploring** keeps the tests already created.

#### Watch the AI explore

*A live picture of the browser the AI is using.*

- **Why you'd use it:** You see what the AI does, instead of reading a log, and you can stop it if it goes somewhere you did not expect.
- **How:** While an exploration runs (or while a test is built from a sentence), turn on **Watch live** under the steps. An **Explorer view** appears with a picture of the page, its address and title, one line saying what the AI just did, the stage it is in, how many pages it has seen and how fresh the picture is. **Stop exploring** is in the panel. The switch is off until you turn it on, and your choice is remembered in this browser.
- **Good to know:** It is a picture that refreshes about once a second, not the real window; it is taken on the platform's computer. Password, one-time-code and card fields are covered, and so is any field that holds your stored sign-in details. A user name you gave may show. Nothing is taken unless someone is watching, the picture is kept in the platform's memory only and is never saved or logged, and it is let go when the exploration ends. When the exploration ends, this page keeps the last picture until you leave. Tests that run on another computer cannot be shown. For a rule-based agent's run (Accessibility, Security, Responsive UI, Performance), the panel speaks of "this run", not "the AI": those agents check pages without the AI. More: [ux-explorer-view.md](features/exploration/ux-explorer-view.md).

#### Describe a test in plain English

*You write one sentence and the AI builds the test.*

- **Why you'd use it:** You add one specific test without learning anything.
- **How:** On Test scripts choose **New test script**, then **Describe it**. Write a sentence such as "add a product to the cart and check the total is shown". The platform opens your app, builds the test and runs it for real.
- **Good to know:** If the platform cannot make a meaningful check, it keeps the attempt as **Needs a look** with the reason, never as a pass. It refuses unsafe requests (such as attacks, or a full card number), pays for something only when **Include API tests that change data** is on, and never builds on a production environment. The test page shows your sentence, and **Change the description** rebuilds the test. More: [plain-english-tests.md](features/authoring/plain-english-tests.md).

#### Record a test

*You click through your app and the platform turns what you do into steps.*

- **Why you'd use it:** You know the journey but want the steps written for you. No AI is needed.
- **How:** Open **Test development** in the sidebar and choose **Record** beside the project (or **Record a test** on the welcome page). A browser window opens. Click through your application and each step appears on the page. **Pick an element** shows how the platform would find something, without clicking it. **Add a check** turns a click into a check, such as "this text is visible". Choose **Save as a test**.
- **Good to know:** Password and one-time-code fields are never recorded. The step uses a stand-in instead. An email address or user name typed into a form that makes something, such as a sign-up, is saved with `{{unique}}` (`jane+{{unique}}@shop.test`, `jane{{unique}}`), so each run sends a new one; the step says so, and typing the recorded value back keeps it the same. A sign-in form keeps what you typed. A **Live view** panel shows the page. If a runner that can record is connected, **Record on** lets you record on that computer, which is useful when your app is reachable only from there. A recording that does not replay stays **Needs a look**. Clicks and typing inside frames (also frames from other sites, up to 3 deep), file uploads (the file's name only: add a file of that name under **Test files**), drag and drop, and what you do in a pop-up window the page opens are recorded too; see [Upload files, drag and drop, frames and popups](#upload-files-drag-and-drop-frames-and-popups). Canvas drawing, hover menus, right-clicks and touch gestures are not recorded. More: [recorder.md](features/authoring/recorder.md).

#### Build steps by hand

*Add the steps one by one in a form. The script is made for you.*

- **Why you'd use it:** You get full control with no code and no AI.
- **How:** Choose **New test script**, then **Build steps by hand**. You start with one valid step. On the **Steps** tab add steps from the list. Each step is a form in plain words. To say which button or field a step acts on, pick it by what it is called on screen (its role, label, text or placeholder), or choose a shared element. Reorder steps by dragging, with the buttons, or with Alt and the arrow keys. You can also duplicate or delete a step.
- **Good to know:** A preview of the script updates as you type. Problems point at the step. **Save** stores a version without running. **Save and run** also runs it. More: [visual-builder.md](features/authoring/visual-builder.md).

#### Write a test as text

*One readable line per step, such as `Click the "Sign in" button`.*

- **Why you'd use it:** Writing lines is quicker than filling forms, and you can paste them in.
- **How:** Choose **New test script**, then **Write it as text** (the DSL). Or open any test and use the **DSL** tab. Mistakes are reported with the line and the nearest phrase ("did you mean").
- **Good to know:** No AI is involved. A fixed set of phrases turns each line into a step. If part of a test has no text form, the DSL tab shows it read-only and offers **Edit the steps** and **Switch to code**, so a save never loses anything. Comments are not kept. Phone and Windows tests have no text form. More: [text-tests.md](features/authoring/text-tests.md).

#### Upload files, drag and drop, frames and popups

*Steps that fill a file field, drag one element onto another, act inside a frame (iframe) and work in a popup window.*

- **Why you'd use it:** Real pages have photos to upload, boards to sort, payment forms in frames and sign-in or terms windows.
- **How:** Put the files your tests upload under **Library**, **Test data**, **Test files** (up to 5 MB each, 50 per project). Add an **Upload a test file** or **Drag and drop** step, or record yourself doing it. Every element can say **Inside a frame**. Tick **Opens a popup** on the click that opens a window, then **Do this in the popup window** on the steps that happen there. As text: `Upload "photo.png" to the "Avatar" field`, `Drag the "Card 1" listitem to the "Done" list`, `Click the "Pay" button inside the frame "checkout"`, `Click the "Terms" link and wait for the popup`, `Click the "Accept" button in the popup`.
- **Reset the test data before a run:** under **Library**, **Test data**, the platform can call one address of your application (for example `POST /test/reset`) before every run, so tests start from the same data. Header values are stored encrypted and never shown again. If the call fails, the run stops before any test and no result changes. Production environments are never reset.
- **Good to know:** The recorder keeps only a chosen file's name: add a file of that name to Test files. Frames are followed 3 deep. Browser and screen-size checks and environment runs do not get test files yet. More: [frames-uploads-popups.md](features/authoring/frames-uploads-popups.md).

#### Write code and switch to code

*A code test is a script you write or edit yourself.*

- **Why you'd use it:** You need something the steps cannot say.
- **How:** Choose **New test script**, then **Write code**. It starts from a short working example. For a test the platform made, open the **Code** tab and choose **Switch to code**. A dialog lists what you give up: repair suggestions, shared-element updates, and the steps no longer driving the test. You can return with **Go back to the generated version**.
- **Good to know:** The editor has line numbers, colours, search and a problems list that checks as you type. Every save is a version you can compare and restore. **Helpers (code)** in the Library keeps small shared code files. A code test is a program, so it runs only where the platform's owner allowed it (see [Honest limits](#honest-limits)). More: [custom-scripts.md](features/authoring/custom-scripts.md).

#### Import tests

*Bring in tests you already have.*

- **Why you'd use it:** You can move tests from another project, from Maestro (a phone testing tool) or from a Git repository (the folder where developers keep their code).
- **How:** On Test scripts choose **Import**. Pick a JSON file (the platform's own test file format), Maestro flows, or a Git repository. A preview shows what will be created and what is left out and why, before anything is stored.
- **Good to know:** **Export…** gives you the JSON file back, so you can copy tests between projects. Imported phone tests run on an emulator. The file format is in the [admin guide](ADMIN_GUIDE.md#14-test-file-format-json-import). More: [notifications-and-import.md](features/integrations/notifications-and-import.md).

#### Import from Git

*Read Playwright test files (a popular web testing tool) from a Git repository and make one code test for each.*

- **Why you'd use it:** Your developers already wrote tests, and you want them kept in step with the repository.
- **How:** Choose **Import** on Test scripts, pick the Git option and enter the repository address (https). Check the preview, then confirm. Later, **Check for updates** and **Refresh** add a new version only for files that changed.
- **Good to know:** The repository is read without running anything from it. If it is private, you give an access token (a secret code for the repository), used for that one request and never stored. Imported tests are code tests. More: [git-import.md](features/integrations/git-import.md).

#### Reusable steps

*A named group of steps, such as "Sign in", that many tests use.*

- **Why you'd use it:** You change the steps once and every test follows.
- **How:** Open **Library**, then **Reusable steps**. Or, in the step editor, choose **Save these steps as reusable steps** on a range of steps. Add a group to a test from **Add a step**. A group can take values (for example the account name) that each test fills in.
- **Good to know:** When a group changes, every test that uses it is rebuilt and run again. A change that would break a test, for example by sending saved sign-in details to another site, is refused and the affected tests are listed. A group still in use cannot be deleted. Groups can contain other groups, up to three levels. More: [step-blocks.md](features/authoring/step-blocks.md).

#### Shared elements

*A button or field named once ("Cart / Checkout button") and used by many tests.*

- **Why you'd use it:** When the button is renamed in your app, you fix it in one place.
- **How:** Open **Library**, then **Shared elements**. **Find elements to share** looks through your tests for the same element used in two or more places and suggests names. Nothing changes until you confirm. On a step in the editor, choose **Use as shared element**.
- **Good to know:** When a shared element changes, the scripts of all tests that use it are rebuilt and a run is queued. Scripts you download still contain the real details, so they work without the platform. More: [object-repository.md](features/authoring/object-repository.md).

#### Test data and test accounts

*Tables of values a test can read, and the sign-ins a test uses.*

- **Why you'd use it:** You can run one test with many sets of values, or test as different kinds of user.
- **Test data:** Open **Library**, then **Test data**. Import a table as a CSV, JSON or YAML file. A test that names the table runs once per row (up to 25 rows) and can use the column names as stand-ins in its steps. How a test names a table is in [environments-and-data.md](features/authoring/environments-and-data.md). Do not put passwords in a table: tables are part of the scripts you download.
- **Test accounts:** Open the project's **Settings**, then **Sign-in**. Add up to six named accounts, for example *user* and *admin*. When a flow passes from one person to another (an employee submits, a manager approves) and the project allows tests that change data, a planned test signs in as each of them in turn, and the plan says who does what.
- **Good to know:** Passwords and secrets are write-only and stored encrypted, and are never shown again. If a sign-in asks for a code from an authenticator app, paste the account's setup key as the **Authenticator secret**. The platform then enters the current code when asked. Codes sent by text message cannot be used. Test accounts go only to exactly the project's address: an environment on another address, even another one under the same domain (for example `staging.` or a sibling site on a shared host), runs without them and needs accounts of its own. More: [identity.md](features/checks/identity.md), [environments-and-data.md](features/authoring/environments-and-data.md).
- **Sign-ins a test can't fill in** (single sign-on, Google or Microsoft sign-in, a captcha, or a sign-in on another address than the project's, even its `www.` version, which exploration reports as "The sign-in is on another site"): under the account's **Signed in by hand** part on the same tab, choose **Sign in once yourself**, sign in in the browser that opens, then **I'm signed in, save it** (or upload a saved sign-in file). Runs and explorations then start signed in; under a test account, the checks that sign in as that account (access checks, its API tests, its signed-in speed and visual checks) start from it. Before each run the platform checks you're still signed in; if not, the run stops before any test and asks you to **Sign in again**. If it runs out during the run, a test that started signed in and ends on the sign-in page fails with "The saved sign-in ran out during the run", a problem with the environment, not a bug; when the test account has a password, the second such test in a row signs in again for the tests after it. Tests that type the password themselves still start signed out.
- **Codes and links sent by email:** set up the **Test mailbox** (forward mail to a private platform address, or let the platform read an IMAP mailbox), then add the step **Use an emailed code or link**. With an IMAP mailbox, exploration and the access checks also read a sign-in code that is emailed to a test account whose user name is an email address (an authenticator secret, when saved, is used instead); this works on the platform's computer, not on a runner. A page with a captcha is reported in plain words, never solved. More: [hard-sign-ins.md](features/authoring/hard-sign-ins.md).

### Looking after one test

#### The test page

*One page per test, with four tabs: Steps, Text, Code and History.*

- **Why you'd use it:** It is where you see why a test failed and change it.
- **At the top:** the name, the status, **Run again** (the arrow beside it opens the Run panel) and **More actions** (quarantine, download the script, create a mobile version). The last result stays in a column beside your work whichever tab is open.
- **Where it came from:** one line such as "Recorded in a browser" or "Written from your description". **Why this test?** shows the idea behind it when that is stored.
- **What failed:** for a failing test, the step in plain words, **Expected** and **Got**, and links to the screenshot, recording and trace (a step-by-step recording of what the test did). **What you can do** lists only what applies: *Add an API token*, *Apply the repair*, *Edit steps*, *Switch to code*, *Quarantine* or *Run again*.
- **Saving:** when you change something, a bar shows the number of unsaved changes with **Preview changes**, **Discard changes**, **Save** and **Save and run**. **Save** stores a version and runs nothing. After a save, **Undo** goes back one version.
- **Other actions:** **Accept new screenshot** (for an intended visual change), **Check again** (other browsers), **Create issue**, and, under **More actions**, **Create mobile version** (a phone script you can take elsewhere; the platform does not run it). In the script view the platform's own set-up code is folded behind **Show setup code**. **Copy** and **Download** give the whole script.
- **Good to know:** After a run, each step on the Steps tab shows a mark for passed or failed. The marks disappear when you edit, because they would no longer be true. A test has no duplicate or delete action. More: [ux-workbench.md](features/authoring/ux-workbench.md).

#### History and undo

*Every version, run, repair and import of one test, in one list.*

- **Why you'd use it:** You see what changed and when, and you can go back.
- **How:** Open the test and choose the **History** tab. Tick two versions of the same kind to compare them. **Restore this version** saves an old version as the newest and runs the test. **Undo my last edit** appears in the results column when a test passed, you saved an edit, and it then stopped passing.
- **Good to know:** Nothing is deleted when you undo. The platform keeps no step-by-step results for old runs, so only the last run marks steps. More: [ux-workbench.md](features/authoring/ux-workbench.md).

#### Repair suggestions

*When your app renamed or moved a button, the platform suggests the new one.*

- **Why you'd use it:** You fix tests broken by harmless changes without hunting for the cause.
- **How:** On a failing test, a card says "We found a likely replacement". Choose **Apply and run again** or **Dismiss**. After you apply, the page says **Repair applied**, shows before and now, and offers **Undo this repair**.
- **Good to know:** Nothing changes until you apply. A repair is offered only when the page has one clear replacement. A check that your app got wrong is never "repaired". Repairing a shared element changes other tests too, so it has no one-press undo. A repair is not the same as [auto-fix](#auto-fix). More: [healing-and-triggers.md](features/runs/healing-and-triggers.md).

#### Auto-fix

*Fixes the platform made by itself while it created a test.*

- **Why you'd use it:** You see how much a test needed fixing before it passed.
- **How:** A test that passed only after more than one try says **Auto-fixed during creation**, with the attempts that did not pass and why.
- **Good to know:** The platform keeps the result of each attempt, not the earlier steps, so there is no before-and-after of the steps.

#### What the page did

*The requests the page made and the errors it showed when a web test failed.*

- **Why you'd use it:** Many failures are explained by a failed request or a script error.
- **How:** Open a failing web test. The results column lists the requests (failed and slow ones first) and the errors, with a one-sentence summary. The same sentence appears in issues and reports.
- **Good to know:** The contents of requests, cookies and anything that looks like a secret are never stored. Phone and API tests are not covered. More: [failure-evidence.md](features/runs/failure-evidence.md).

#### Quarantine

*Keep an unreliable test running and visible, but stop it from counting against you.*

- **Why you'd use it:** One flaky test should not turn alerts red or block a release.
- **How:** Choose **Quarantine** on a flaky test's page (under **More actions**), or in the unreliable tests list under **Runs**, then **Trends**. A quarantined test no longer counts in pass rates, alerts, release sign-off, run sequences or deploy status. Everything that ignores it says how many it ignored.
- **Good to know:** Only genuinely flaky tests qualify. Security, health, accessibility and API contract findings are refused, and so are tests that fail every time and tests whose bug is confirmed. A quarantine ends after 14 days by default (60 at most), or earlier if you choose **Release from quarantine**. The page suggests releasing a test that passed 10 runs in a row. Nothing is quarantined automatically. More: [quarantine.md](features/runs/quarantine.md).

### Running tests

#### The Run panel

*One panel for choosing what to run and where.*

- **Why you'd use it:** It is the same choice everywhere: on Test scripts, on a test's page and on the Runs page.
- **How:** Choose **Run**. Under **What**, pick *Failing now*, *This group*, *Selected tests* (choose **Select scripts** in the list and tick rows), *All tests* or *Not run yet*, each with its count. Under **Where**, pick this server, a runner, or an environment. Under **How** you can also check other browsers and screen sizes, or run failing tests once more straight away. One sentence says what will happen, for example "Runs 7 tests on Maya's laptop."
- **Good to know:** No time is promised. Results replace the last results of the tests that run. A production environment asks for confirmation. More: [ux-run-control.md](features/runs/ux-run-control.md).

#### Stopping a run

*Stop a run that is going, and keep what already finished.*

- **Why you'd use it:** You started the wrong run, or it is taking too long.
- **How:** While a run goes, a strip at the top of the project names it, for example "Running 7 tests, 3 done, 1 failing". Choose **Stop run**. For an AI exploration the button says **Stop exploring**. A confirmation says how many results are already recorded.
- **Good to know:** Tests that did not finish keep their previous result. A stopped run reads "Stopped: 3 of 7 ran" on the Runs page, the Overview and the run's own page. Tests run together and report when they finish, so during a run most tests read "running" rather than showing a live step.

#### The Runs page

*Everything that happened, run by run.*

- **Why you'd use it:** It answers "what happened last night?"
- **How:** Open **Runs**, then **All runs**. The newest 200 runs are listed; **Show older runs** loads the 200 before them. Open a run to see every test (failures first, with the reason), who started it (a person, a schedule, a deploy or a run sequence), what changed since the last run, and **Run failing tests again** or **Run these tests again**.
- **Good to know:** "Changed since the last run" compares each test with its own previous result. It covers runs of your existing tests, not environment runs, browser checks or explorations. Progress updates live, including from a runner. If the live connection is lost, the page refreshes every few seconds and says so. More: [live-stream.md](features/runs/live-stream.md).

#### Findings

*What an exploration found wrong in your application, checked again before it is called a bug.*

- **Why you'd use it:** A finding is a possible bug. The platform replays it from a fresh start before it says **Confirmed**, so you spend your time on the real ones.
- **How:** In an AI agent project, open the agent's page from the **Workspace** (**Open** on its row): on its **Outcome** tab, below the results, open **Confirm, dismiss or file these problems**. In other projects, open **Runs** and the exploration's run. The **Bugs confirmed** number on the **Quality** card opens the run with the latest one. Under **Findings to check**, confirmed bugs come first, worst severity first, then those that need a person (**Needs manual review**). The rest are folded by state, for example **Reproduced** or **Candidate**. Each finding shows what was observed, what was expected and where that comes from, how sure the platform is, and **Evidence** (screenshots, requests, console lines). Choose **Confirm**, or **Not a bug** with a reason, and **File issue** once an issue tracker is connected; a filed finding then says **Filed as** with the issue's link. On an accessibility page, **Not a bug** also holds in later runs until the page's problems change.
- **Once it is fixed:** Choose **Check the fix** on a confirmed (or reported, or needs-review) finding. Its test runs again on the application, and the finding says how the check went: still being checked, "Fix claimed — still reproduces", or **Fixed** (only if every attempt passes; it then folds under **Fixed**). A fixed finding's test joins the **Regression** suite, and if a later run finds the bug again, the finding goes back to checking and the **Quality** card counts it under **Came back after a fix**. A pull request that says "Fixes #n" for an issue filed from a finding starts the same check by itself (with GitHub connected); while another run of the project is going it waits and runs afterwards, and if it cannot run, the finding's history says so. **Check the fix** by hand is refused while another run is going, with why. Checking a fix needs permission to run tests.
- **Good to know:** Only a high-confidence finding is labelled **Confirmed**; one the replays reproduced with less confidence goes to **Needs manual review**. When you confirm one of medium confidence it reads "Possible ... bug, needs review", and a sentence under it says why. The replays start signed in with the project's saved sign-in, as the run's tests did. An **Unconfirmed** finding that a later run finds again is checked again. A finding filed from a test links to that finding's own issue, so a second bug of the same test gets an issue of its own. In a project with the Test Case Generation agent there are no test scripts to open: each finding lists the steps of its test instead. More: [bug-verification.md](features/runs/bug-verification.md), [change-aware-testing.md](features/runs/change-aware-testing.md).

#### Other browsers and screen sizes

*Check whether tests that pass in Chrome also pass in Firefox, Safari, on a phone and on a tablet.*

- **Why you'd use it:** You catch problems that only some visitors see.
- **How:** Tick **Also check on** when exploring. Or choose **More actions**, then **Check other browsers & screen sizes**. Or choose **Check again** on one test. The choices are **Firefox**, **Safari (WebKit)**, **Phone** and **Tablet**. A test that passes in Chrome but fails elsewhere gets a badge such as "Fails on Safari", and its page shows a grid of passes and fails with the failing step, screenshot and video. The **Differs by browser** filter lists them.
- **Good to know:** A test's main status never changes because of this. Accessibility, visual, security, health and API tests are skipped, with the reason. A browser that is not installed shows as unavailable (ask your admin). Safari, phone and tablet are imitations running on a computer, not real devices. More: [variants.md](features/checks/variants.md).

#### Schedules

*Run tests on a timetable, with nobody watching.*

- **Why you'd use it:** You learn about a break the morning after it happens.
- **How:** Open **Runs**, then **Schedules**, then **New schedule**. Choose **Re-run all tests** (no AI needed) or **Explore again**. Choose every few minutes or hours (at least 5 minutes), daily at a time, or weekly. Times use the server's clock, shown on the page. You can run a schedule now, pause it, resume it or delete it.
- **Good to know:** A schedule never overlaps a running job. It is skipped and tried at the next check. After downtime a missed run happens once. Runs a schedule starts carry a **Scheduled** badge. If a scheduled run fails a test, it runs that test once more. If it then passes, it counts as passed and is listed as unreliable. More: [schedules.md](features/runs/schedules.md).

#### Run after a deploy

*Your build pipeline asks the platform to run the tests when a new version goes live.*

- **Why you'd use it:** You test every release without anyone clicking. (A build pipeline is the automatic process that builds and releases your software.)
- **How:** Open **Runs**, then **After a deploy** (in an AI agent project: the **After a deploy** link on the Workspace). Choose **Create a token**. A deploy token is a secret code your pipeline sends to the platform. It is shown once, and you can revoke it. Give it to the person who runs your pipeline.
- **In an AI agent project:** each run is one agent's, so a token runs the agent you choose when you make it (**Agent to run after each deploy**, which starts on the first agent that needs no more input), as its **Run** button does; make one token per agent. Its results are on that agent's page. A pull request line explains which saved tests its change touches and offers **Run the agent** for an agent you choose; running only the proposed tests belongs to a code project.
- **Good to know:** A token can start a run sequence instead of a plain re-run. A token allows one run per 30 seconds. A deploy while tests are running waits and starts after them (one that starts a run sequence is refused instead; try it again later). The step shown with a new token is the supported way to gate a pipeline: it fails the build unless the run passed. The technical details are in the [admin guide](ADMIN_GUIDE.md#8-deploy-trigger). More: [healing-and-triggers.md](features/runs/healing-and-triggers.md).

#### Run sequences

*A chain of steps with branches, such as "run the quick tests, and only if they pass, run everything".*

- **Why you'd use it:** You automate a release routine.
- **How:** Open **Runs**, then **Schedules**, and find **Run sequences**. Choose **From a template** (*Smoke then full run*, *Release gate* or *Nightly with alert*) or **New run sequence**. A step can run tests, check a condition (pass rate, no failures, no high-severity findings, no breaking API change, project is ready), send a message through an alert channel, wait, or explore again. Each step says what happens if it passes or fails.
- **Good to know:** Routes only go forward, so a sequence always ends. Start one by hand, from a schedule or from a deploy token. A production step needs the confirmation box. One sequence runs per project at a time. More: [runbooks.md](features/runs/runbooks.md).

#### Environments

*Named places to run against: staging, production and so on.*

- **Why you'd use it:** You run the same tests against a different address and sign-in.
- **How:** Open **Setup**, then **Environments**. Add one with its address, its sign-in or API token and its own variables. Pick it under **Where** in the Run panel. The environment marked **Default** (the first one you add, or the one you choose with **Make default**) is already picked there, and in the run steps of a new run sequence; choose **Project address** or another environment to run somewhere else.
- **Good to know:** Results are kept per environment. A **production** environment is read-only: it needs the confirmation box, and tests that change data are skipped with the reason. Environment runs leave out phone and Windows tests. More: [environments-and-data.md](features/authoring/environments-and-data.md).

#### Your runner: your own computer

*A runner is the program on your computer that runs your tests. Each person has one, set up once in Settings.*

- **Why you'd use it:** Your tests run on your computer, so they reach an application only your network can reach, in a real browser, or on a phone on a USB cable. On a platform that runs tests only on runners (the hosted platform), every run you start goes to your runner.
- **How:** Open **Settings**, then **Your runner**. Choose **Download for Windows** (or Mac, or Linux: your browser's guess is chosen; **For another computer?** picks another system or processor). The download is one file with a one-time code inside, so don't share it.
  - **Windows:** double-click **AITestingRunnerSetup.exe**. There is nothing to unzip. Windows may say "Windows protected your PC", because the program is not signed yet: choose **More info**, then **Run anyway**. A window checks what the computer has and downloads only what is missing, without administrator rights. The runner then works in the background with an icon next to the clock; right-click it to open the platform, show the log, stop the runner or remove it. More: [runner-installer.md](features/runners/runner-installer.md).
  - **Mac:** open **ai-testing-runner-mac.pkg** from your downloads. There is nothing to unzip. The first time, macOS blocks it because the package is not signed yet: choose **Done**, open **System Settings**, then **Privacy & Security**, scroll to **Security** and choose **Open Anyway** next to "ai-testing-runner-mac.pkg", then **Open Anyway** again and sign in (on macOS 14 and older: right-click the file, choose **Open**, then **Open**). In the installer choose **Continue**, then **Install**: it installs for you only, with no administrator password, and the runner then starts by itself whenever you sign in. Delete the package afterwards: it holds a one-time code. More: [runner-installer-mac.md](features/runners/runner-installer-mac.md).
  - **Linux:** in a terminal, run `sh ai-testing-runner.sh` in the folder you downloaded it to. It installs into `~/.local/share/ai-testing-runner` and starts the runner in that window. More: [runner-kit.md](features/runners/runner-kit.md).

  Settings says "Waiting for the computer to connect", then shows your runner as connected, with its name, status and the switches **Run code scripts**, **Test private and local addresses**, **Use my connected phone** and **Show the browser while exploring** (a real browser window opens on that computer while it explores, so you can watch; clicking in it can disturb the exploration). You can delete the downloaded file once it is connected. From then on every run you start, and your schedules, go to it; nobody picks a runner anywhere else. **Rename** changes its name. **Set up a different computer** replaces it once the new one connects, and **Remove this computer** stops it.
- **Good to know:** The runner connects out to the platform, so nobody opens a door into your network. If your runner is not set up or is offline, a run is refused with that reason and a link to **Your runner** in Settings, and the page says so before you click. There are no team or project runners: a runner set up that way before is refused and tells you to download your own. If the download is not offered, the platform has not prepared it: ask whoever runs the platform. More: [runner-settings.md](features/runners/runner-settings.md), [admin guide](ADMIN_GUIDE.md#6-runner-agents-tests-on-another-computer).

#### Exploring on your runner

*On a platform that runs tests only on runners, the AI explores your application with a browser on your computer.*

- **Why you'd use it:** You can use **Explore my app** on the hosted platform, and the AI can reach an application that only your computer can reach.
- **How:** Start exploring as usual (**Explore my app**, **Start exploring** or **Explore again**). The page says "Explores on your runner, Office laptop." If your runner is not set up or is offline, it says so with **Open Your runner in Settings**, and the start stays off until the runner is back. While it explores, the progress card says "Exploring on Office laptop."
- **Good to know:** The browser, the sign-in to your application and every test run are on your runner. The AI stays on the platform: your runner sends it each question and gets the answer back, so the AI key never reaches your computer. Your chosen AI key is used (Settings, AI keys), with the same budgets. What it makes is saved on the platform. If your runner sleeps or loses the network, the exploration says so, waits up to 10 minutes for it and carries on when it is back; after that it ends: start it again. It is never moved to another computer. **Stop exploring** stops it on your runner. A schedule's or a deploy trigger's exploration runs on the runner of the person who made the schedule or the trigger, and waits for it while it is offline. **Describe it** (a test in your own words) and **Agent runs** work the same way on your runner: the menu item and the agent run form say so, ask you to update a runner that is too old ("Update your runner"), and the progress says "Building the test on Office laptop" or "Working on Office laptop". Exploring a phone app works the same way: it runs on your runner, on the phone or emulator attached to it (a phone you plug in only when **Use my connected phone** is on; install the app on it first), and the panel says which runner or what to fix. More: [explore-on-runner.md](features/runners/explore-on-runner.md).

#### Which browser a runner uses

*A runner uses a good browser the computer already has, and downloads one only when it must.*

- **Why you'd use it:** You want tests to run in the Chrome or Edge your users have, or a runner computer should not download a browser.
- **How:** Usually nothing. When the runner starts it uses Playwright's own Chromium if it is already there, else Google Chrome, else Microsoft Edge, else it downloads Chromium once (about 150 MB). Its window says which, for example "Ready for web tests in Microsoft Edge 155, installed on this computer." To choose yourself, start it with `--browser chrome`, `--browser msedge` or `--browser bundled` (Playwright's Chromium), or add `"browser": "msedge"` to `runner.json` in its folder. Your runner in **Settings**, **Your runner** says which browser its web tests run in, and **Show details** lists the Chrome and Edge it found and why one is not used (for example too old). Each run on a runner says it in its details: "Ran in Microsoft Edge 155, installed on Maya's laptop."
- **Good to know:** A Chrome or Edge more than 3 versions older than Playwright's own Chromium is not used. Firefox and WebKit, for **Ran on other browsers**, are downloaded the first time such a run arrives; if that fails, the run says so as a runner problem, never as a failing test. A download follows the company proxy (see below). More: [runner-browsers.md](features/runners/runner-browsers.md).

#### Runners on a company network

*A runner works behind a company proxy and a security tool that checks https traffic.*

- **Why you'd use it:** Your computer reaches the internet only through the company's proxy, or IT installed its own certificate on it.
- **How:** Usually nothing. The runner uses the proxy set in Windows (or the `HTTPS_PROXY` variable) and trusts the certificates installed on the computer. Its window says what it uses, for example "Network: connecting through the proxy http://proxy.example:8080, from the Windows proxy setting." If the proxy needs a password, start the runner with `--proxy http://user:password@proxy.example:8080` (the password is never shown, and never sent to the platform), or add a `"proxy"` line to `runner.json` in the runner's folder. If IT gave you a certificate file, start it with `--ca-file` and the file.
- **Good to know:** When the network is the problem, the window says which problem and what to do: the proxy wants a password, the proxy blocks the platform's address, the proxy cannot be reached, or the platform's certificate is not trusted. Once the runner is connected, **Settings**, **Your runner** shows the proxy (**Show details**) and its last network problem. Your tests reach your app directly unless you start the runner with `--proxy-tests`. Automatic proxy scripts and proxies that accept only your Windows sign-in are not supported: ask IT for the proxy's address and a user name and password. More: [company-networks.md](features/runners/company-networks.md).

#### Check this computer

*When a runner does not connect, one double-click says why.*

- **Why you'd use it:** The runner window closed, or it keeps saying it cannot reach the platform, and you want to know what to fix.
- **How:** In the runner's folder, double-click `check-computer.cmd` (Windows), or run `sh check-computer.sh` in Terminal (Mac and Linux; on a Mac `check-computer.command` can be double-clicked). It prints one line per thing with **ok**, **missing** or **optional** and how to fix it: Node.js, the runner's files, the test tools, the browser web tests will use, Firefox and WebKit, the proxy and certificates, whether the platform answers and accepts the runner's token (never shown), free disk space, the clock, phone tools, and on a Mac the processor and the quarantine flag. The installers run the same check when they finish and show its lines.
- **Good to know:** It changes nothing and installs nothing. A connected runner sends the same check when it starts: **Settings**, **Your runner** says "2 things need a look" with the lines, and **Show details** lists them all. More: [runner-check.md](features/runners/runner-check.md).

#### Runners keep themselves up to date

*When the platform is updated, a runner you downloaded updates itself between tests.*

- **Why you'd use it:** You never download a new runner after an update of the platform.
- **How:** Nothing to do. The runner finishes the tests it is running, takes no new ones, downloads the new version, checks every file and starts again; its window says "The runner updated itself. Starting the new version." and **Settings**, **Your runner** says it updated itself. To keep a runner on its version, switch off **Update automatically** on its row; the row then offers **Update this runner** when a new version is there.
- **Good to know:** A damaged or failed update changes nothing: the row says "Could not update: … Still on version …" and when it tries again (at most 3 times an hour). To go back to the previous version, stop the runner and run `node runner.mjs --rollback` in its folder. Runners downloaded before this version, and runners started from the project folder, do not update themselves: download a new runner once. More: [runner-updates.md](features/runners/runner-updates.md).

#### Phones and emulators

*Test an Android app on an emulator (a phone imitation on a computer) or on a real phone through a runner.*

- **Why you'd use it:** You check a phone app, not only a website.
- **How, the AI way (start here):** The admin sets up the Android tools once (**Settings**, then **Platform**: **Mobile tooling on this computer** shows **Ready**), or a runner on a computer with an emulator or a phone is connected (**Settings**, **Your runner**). In a project open **Setup**, then **Mobile app**, choose **Change**, and enter the app's package name (its unique name on Android; an `.apk` file, the Android app file, can be added to be installed first, over the app on the phone and keeping its data; a phone that has its own copy, from the store or newer, keeps it, and the results say they tested that copy). Then start the AI in either of two ways: **Explore with AI** next to **Change**, or, on the welcome page, **Explore my app** with **An Android app** chosen. A panel says what will happen and where it will run (**This server** or a runner, with the reason when a place cannot be used), and has **Advanced options** for a test account. Choose **Start exploring**. The AI opens the app, taps through it like a careful user and plans tests; nothing is created until you read the plan and choose **Create the tests**. The plan says "We found 9 screens. We will create about 12 phone tests: ..." with **Edit the plan** (each kind of test and each test idea, with the screens it goes through), **What we found**, **What the AI left alone** and **Discard the plan**.
- **Watching it:** Under the steps, turn on **Watch live** to see the phone screen in a phone-shaped picture, what the AI just did, the screens, activities, actions and AI calls so far (and at the end why it stopped, for example "no new screens after 80 actions: the app looks fully explored"), and a list of what it left alone ("Skipped “Delete account” because it looks destructive"). **Stop exploring** stops it at any time. The AI never taps buttons that look like paying, deleting or sending; passwords are hidden; it signs in with the test account but never answers a one-time code or captcha itself (it pauses and asks you, see below), never uses a fingerprint check, and does not explore games. How far it goes is the project's **How thorough** setting.
- **How, the other way:** Import phone tests (**Import** on Test scripts). A project can be phone-only.
- **Good to know:** Phone exploration works on Android only; for an iPhone app, import tests. It needs the AI model and the app's package name. Each test starts from the app's first screen. The first emulator start takes a few minutes, and the emulator needs 2 to 3 GB of free memory. A failed test shows the failing step, a screenshot and a trace. More: [ux-phone-ai.md](features/phone/ux-phone-ai.md), [phone-ai-tests.md](features/phone/phone-ai-tests.md).

#### Phones on a runner

*A real Android phone on USB needs only Google's small phone tools (adb), not the Android SDK, and a downloaded runner gets them itself.*

- **How:** On the phone, turn on USB debugging: **Settings**, **About phone**, tap **Build number** seven times; then **Settings**, **System**, **Developer options**, **USB debugging** on. Plug the phone into the runner's computer, unlock it and tap **Allow** on "Allow USB debugging?". Start the AI exploration on that runner as usual. If the computer has no adb, the runner downloads Google's platform-tools (about 10 MB) into its own folder the first time a phone session arrives, checks it against Google's size and checksum, and the steps appear while it does. **Settings**, **Your runner** (**Details**) says **Android phone tools** and their state.
- **Good to know:** Nothing is installed system-wide. Add `"phoneTools": "now"` to `runner.json` to fetch them when the runner starts, or `"off"` to never fetch them. Emulators still need the Android SDK (`npx @taqwright/taqwright install --with-avd`), and phone **test runs** (Taqwright) still need Taqwright's own tools; the phone tools alone are enough for AI exploration. Google publishes no phone tools for Linux on ARM. More: [phone-setup-simple.md](features/phone/phone-setup-simple.md).

#### Is this phone ready? Where phone tests run, how thorough, signing in

*Before tests run on a real phone, the platform checks it and says exactly what to change; you choose which device runs the project's phone tests and how far the AI explores.*

- **Why you'd use it:** Most failures on a real phone have nothing to do with your app: USB debugging not allowed, a locked screen, animations, the app installed only as a "parallel app", or a maker's battery manager freezing the test helper.
- **How:** Plug in the phone with USB debugging on and open **Setup**, then **Mobile app**. **Is this phone ready?** lists each phone and emulator connected to the platform's computer (model, serial, Android version) with **Ready**, **Check** or **Not ready**, what needs doing with the exact steps, and **Settings this maker's phones need** for OnePlus, OPPO and realme (**Disable permission monitoring**, background activity for the test helper), Xiaomi (**USB debugging (Security settings)**), Samsung (**Auto Blocker** off), vivo and Huawei. **Turn animations off for tests** and **Keep the screen on while charging** do it for you; **Restore animations** and **Put the screen setting back** undo it. Under **Phone test settings** choose **Where phone tests run** (**Choose for me**, **The phone the AI explored on**, a named phone, **An emulator**, **A device farm**), **How thorough** (**Quick** about 40 screens, **Standard** about 150, **Thorough** about 300; it stops earlier when it finds nothing new and says why) and **Already signed in on this phone**, then **Save phone settings**.
- **Signing in:** Give a test account under **Advanced options** when you start exploring; the AI fills sign-in screens with it (the password stays hidden) and never taps log out. When the app asks for a one-time code or shows a captcha, the exploration pauses and its page says "Enter the code on the phone, then choose Continue." with **Continue** and **Go on without signing in**; after 5 minutes without an answer it goes on without signing in. With **Already signed in on this phone** the app's data is kept, so an app you signed into by hand is explored and tested signed in.
- **Good to know:** Nothing on the phone changes unless you press a button. A phone on a runner is checked by **Check this computer** on that computer. **Already signed in on this phone** and **Start every test from a fresh install of the app's data** cannot be on together. The plan says how much was explored ("Explored 142 screens across 31 activities; stopped because ..."). Not yet tried on a real phone by the people who built it. More: [phone-ready-and-sign-in.md](features/phone/phone-ready-and-sign-in.md).

#### Reliable phone tests: a clean start, permission answers, repair

*Every phone test can start from fresh app data with the permissions it needs, answers permission questions the way the AI did, and gets a repair suggestion when an element was renamed.*

- **Why you'd use it:** A test that passes only after another test ran, or that stops at a permission question, is not a test you can trust.
- **How:** In **Setup**, **Mobile app**, open **How each test starts**. Tick **Start every test from a fresh install of the app's data** (off unless you switch it on; only this app's data is cleared) and, under **Grant these permissions before each test**, choose **Read the app's permissions** or add names such as `android.permission.CAMERA`. The plan and every run say how the tests start. Tests the AI writes start with a step such as `Don't allow "send you notifications" when asked`, which answers only if the phone asks. When a phone test fails because an element was not found, a run looks at the phone, the AI picks the matching element on that screen, the test is tried once with it, and a **Repair** waits on the test for you to apply or dismiss.
- **Good to know:** With a clean start each test runs on its own, so a run takes longer. An `.aab` app bundle can be uploaded when the platform's computer has Java and bundletool; otherwise upload an `.apk`. Text with accents or other scripts can be typed only when the phone's keyboard is ADBKeyboard. More: [phone-reliability.md](features/phone/phone-reliability.md).

#### Crashes, slow starts and accessibility in a phone app

*The platform watches the phone's own log for crashes and freezes of your Android app, times how long it takes to open, and checks each screen for accessibility.*

- **Why you'd use it:** You find the crashes and slow starts your users would hit first, with the app's own error message, the screen before it and the steps that led to it.
- **How:** Nothing to switch on. While the AI explores, a crash appears in the job's events ("The app crashed: …"); the app is started again and the exploration goes on. The plan lists the crashes, the start-up time against the budget (5 seconds unless the project sets another one) and the accessibility of each screen. **Create the tests** keeps each crash and a slow start as a test that reads **Needs a look**; run it again after a fix to check it on the phone. Accessibility checks for phone screens (labels for screen readers, touch targets of at least 48 dp, duplicate labels) become tests only when **Accessibility** is switched on.
- **Good to know:** A crash or freeze during any phone test fails that test with the app's error and the stack trace, as a finding of high severity; it is never a silent pass. During exploring, crashes and the start-up time are checked only when the phone is connected to the computer that runs the platform. Text size and colour contrast are not checked on phones. More: [phone-quality-checks.md](features/phone/phone-quality-checks.md).

#### Phones in the cloud (device farms)

*Run phone tests on real phones at BrowserStack, Sauce Labs or LambdaTest, or on your own Appium server, instead of a phone on this computer.*

- **Why you'd use it:** No emulator to install, real phones, and several tests or several phones at once.
- **How:** **Setup**, **Mobile app**, **Device farm**, **Connect a device farm**: pick the provider, give the account's user name and access key, and list the phones (one per line: name, comma, Android version, for example `Google Pixel 8, 14`). **Check connection** says whether the account works. Under **Device farm or this computer** choose **A device farm** (or choose **A device farm** under **Phone test settings**, **Where phone tests run**), set **Phone tests at once**, and with more than one phone tick **Run on several phones** to run every test on each of them. Choose **Save choice**. Then run tests as usual.
- **Good to know:** Upload the app's `.apk` under **Mobile app** first (an Appium server needs the app already installed). The access key is stored encrypted and never shown again. Each test's note or reason links to the provider's video and logs, and **Recent farm sessions** lists the latest ones. The test account's password is typed on the farm's phone, so use a test account. Code tests, data-set tests and phone checks (start-up time, accessibility) do not run on a farm; they say why. "Phone tests at once" also works on this computer when several phones are connected. This has only been tried against a stand-in farm, not a real provider. More: [device-farms.md](features/phone/device-farms.md).

#### Windows desktop apps

*Test a program that runs on Windows.*

- **Why you'd use it:** Not everything is a website.
- **How:** Import desktop tests. They run on a Windows computer that is logged in and unlocked: the platform's own computer if it runs Windows, or a runner on Windows. The test works on the program without moving your mouse or pressing keys, so a person on the same computer is not disturbed.
- **Good to know:** Every computer has a list of programs it may start, set by its owner. A program not on the list is refused with a plain message and is not counted as a failing test. Command shells and script programs can never be started. A failed step attaches a screenshot of the program's window and an outline of its controls. Password fields are never read. More: [windows-desktop-tests.md](features/authoring/windows-desktop-tests.md).

#### iOS tests

*Test an iPhone app on a simulator (an iPhone imitation on a Mac).*

- **Why you'd use it:** You cover your iOS app.
- **How:** Imported iPhone tests run only on a runner that is a Mac with Xcode (Apple's developer tools). Without one, a run is refused up front with the reason. The app must already be installed on the simulator.
- **Good to know:** This has been tried only with stand-ins for the Apple tools, not on a real Mac. Read [ios-tests.md](features/phone/ios-tests.md) before you rely on it.

### What the platform checks besides clicks

On a first exploration most of these checks are on by default. Each finding says what is wrong and how to fix it. Which checks run is decided by the project's **Testing agents** (**Settings**, then **General**); each check below names the agent it comes with.

#### Visual changes

*The platform remembers what a page looks like and tells you when it changes.*

- **Why you'd use it:** You catch layout accidents no click test sees.
- **How:** Choose the **Responsive UI** testing agent. The first run saves a baseline (a reference picture of the page) and checks that the page looks the same twice. Later runs compare against it. A difference shows as **Needs a look** with the new picture and the difference in red. If the change is intended, choose **Accept new screenshot** on the test, or **Approve the new picture** on the agent's page.
- **Good to know:** Pages that change on every load (clocks, ads) cannot be compared; the agent's page lists them under **Not fully checked**. Save and compare on the same kind of computer, because fonts look different on different systems.

#### Accessibility

*Checks that people with disabilities can use your pages.*

- **Why you'd use it:** You find pages that people who use a keyboard or a screen reader cannot use.
- **How:** On by default, with the **Accessibility** testing agent. Key pages are audited against the WCAG guidelines (the standard rules for accessible websites, levels A and AA). Serious problems become findings that name the rule, how bad it is and the affected elements. Problems below the level that fails a page (moderate and minor ones, by default) are listed too, but only as issues to consider: the agent's report then reads, for example, "2 moderate issues to consider", without a "Problems found" badge.
- **Good to know:** Automatic checks find many problems but not all. They do not replace a person using a screen reader.

#### Page health

*Loads a page like a visitor and looks for broken things.*

- **Why you'd use it:** You find script errors and broken links before your users do.
- **How:** On by default, with the **UX** testing agent. For up to six key pages that anyone can open, one test looks for script errors, failed requests to your own site, broken links, insecure (http) content on secure pages and page basics (title, language, a setting that makes the page fit phone screens, one main heading). One run reports every problem on the page.
- **Good to know:** A server error or network failure is rated high. A script error, missing page (404), broken link or insecure content is medium. Page basics are low. Known noise such as favicons, analytics and browser extensions is ignored. More: [checks.md](features/checks/checks.md).

#### Speed checks

*Times key pages and API calls against budgets.*

- **Why you'd use it:** You notice when the app gets slower.
- **How:** Choose the **Performance** testing agent. Up to five key pages are each loaded three times from scratch, and the middle result is compared with budgets for how soon content appears, how much the layout jumps, page size and number of requests. Up to eight safe API reads are timed.
- **Good to know:** A page over budget is a finding with the numbers and a hint. The agent's page shows one row per kind of problem with its pages and what to do, and keeps every timing, and every check that gave none with its reason, folded below. The Overview lists **Slowest pages**. Timings reflect the computer and network they ran on. This is not a load test. Custom budgets are in [performance.md](features/checks/performance.md).

#### Load check

*Asks "does this stay fast with 10 people at once?"*

- **Why you'd use it:** It is a quick sign that an API call struggles under a little pressure.
- **How:** With the **Performance** testing agent chosen, ask for it when you start an exploration through the API or an AI assistant (`loadChecks`); the Explore page has no switch for it. It uses up to 3 read-only API calls for about 10 seconds, with at most 300 requests each.
- **Good to know:** It stops early if the app starts failing and never runs on a production environment. A finding appears only if the call also struggled at half the users. It is not a capacity test. More: [load-testing.md](features/checks/load-testing.md).

#### Form input checks

*Tries harmless odd text in search forms and checks a form's own limits.*

- **Why you'd use it:** You find forms that break on emoji, quotes or very long text.
- **How:** On by default, with the **Test Case Generation** testing agent. For search forms only, the platform tries seven harmless inputs, such as nothing, only spaces, 5,000 characters and emoji. It reports a finding if the text shows up as real page content, the server fails, the page goes blank or a script errors. It also checks that a field with a length limit stops at the limit, that empty required fields are reported, and that email, web address and number fields reject clearly wrong values.
- **Good to know:** Sign-in, sign-up, payment and checkout forms, and any form with a password, card or one-time-code field, are never touched. The limit checks submit nothing. More: [input-checks.md](features/checks/input-checks.md).

#### Basic security checks

*A read-only look at your site from the outside.*

- **Why you'd use it:** You catch common hygiene problems quickly.
- **How:** On by default, with the **Security** testing agent. It reads your site and checks the security settings your server sends, cookies, files that should never be public (such as backups and configuration files), version banners, directory listings and the HTTPS certificate. Where the crawl found a link with a "where to go next" parameter (such as `?next=`), it sets that parameter to an outside address that does not exist and reports a medium finding when the site redirects there (open redirect); the redirect is never followed.
- **Good to know:** It changes nothing, signs in nowhere and sends no attack text. Exposed secrets are rated critical, permissive sharing with credentials high, a missing content policy or insecure session cookie medium, the rest low. A file is reported only when its real contents are confirmed, so sites that answer "found" for every address do not cause false alarms. This is a hygiene check, not a penetration test (a hired attack on your site).

#### API tests

*Tests of your API, built from its description or from what the platform saw the app send.*

- **Why you'd use it:** You cover the API without writing any request.
- **How:** On when an API is found. The platform tries valid requests, missing and invalid fields, wrong types, unknown ids, extreme values, odd text, access without signing in, and multi-step flows such as list then detail.
- **Good to know:** Server errors, and access that should have been refused, are reported as findings. A failed API test that verification has not shown to be a bug of the application (for example a documented 401 or 403 answer to a valid call, whose expected result may be wrong) is listed under **To review** in the agent's report and is not counted as a problem. Tests that create, change or delete records are off until you switch on **Include API tests that change data**. Add an API token or sign-in details so tests of protected calls work.

#### Database checks

*After a test changes data, check what your database actually stored.*

- **Why you'd use it:** A page can say "Saved" while nothing was saved. This check asks your database.
- **How:** Whoever runs your database starts a small read-only probe (the steps are in the document below). In the project's **Settings**, then **Test data**, under **Database checks**, tick **Check the database after tests that change data**, give the **Probe address** and **Probe token**, and save. It needs **Include API tests that change data** on the Requirements tab.
- **Good to know:** Only counts are kept, never your data, and the token is stored encrypted. More: [database-checks.md](features/checks/database-checks.md).

#### API changes between runs

*Notices when your API changed shape.*

- **Why you'd use it:** You learn that a field disappeared before a client breaks.
- **How:** Nothing to switch on. The API tests remember the shape of each successful read (field names and types, never values). After two runs the Overview shows an **API changes** card with breaking changes (a field removed or changed, a call now failing or gone) and harmless ones (new fields or calls). Alerts for breaking changes are opt-in on each alert channel.
- **Good to know:** An empty list is never counted as a removal, and re-running a single test never reports calls as gone. More: [api-drift.md](features/checks/api-drift.md).

#### API contract checks

*Compares each documented API call's real answer with its description.*

- **Why you'd use it:** The documentation and the real API disagree more often than you think.
- **How:** On with the **API** testing agent when your API has an OpenAPI (Swagger) description, which is the document that lists the API's calls (its address goes under **What the agents need** on the Requirements tab). A missing required field or wrong type is rated high, a value outside the allowed values medium, and a wrong format or extra field low.
- **Good to know:** Parts of the description that allow several shapes are skipped to avoid false alarms. To compare two versions of a description, ask your admin to use the command in the [admin guide](ADMIN_GUIDE.md#7-pipelines-and-the-command-line-ai-test). More: [contracts.md](features/checks/contracts.md).

#### Access-control checks

*Checks that pages meant for admins cannot be opened by other people.*

- **Why you'd use it:** You catch "anyone can open the admin page" mistakes.
- **How:** Add named accounts, for example *user* and *admin*, in the project's **Settings**, then **Sign-in**. While exploring, the platform signs in as each account and as a visitor, and opens pages that only a stronger account normally reaches. If the page content shows, it reports "possible broken access control". If you give an account an API token, the API's privileged-looking reads are checked too.
- **Good to know:** Addresses such as `/admin` are rated high, others low. It is a guess based on addresses, so check each finding. More: [identity.md](features/checks/identity.md).
- **Signed-in checks:** with a sign-in or a test account saved, speed, visual, accessibility and page health tests of pages behind the sign-in sign in first, for up to 3 pages per account and 2 accounts. A failed sign-in is reported as "could not sign in", never as a finding. More: [role-aware-checks.md](features/checks/role-aware-checks.md).

#### AI screen review

*An AI that can read images judges screenshots for overlapping or cut-off elements and broken pictures.*

- **Why you'd use it:** You catch visual faults no fixed rule can describe.
- **How:** With the **UX** testing agent chosen, ask for it when you start an exploration through the API (`visionChecks`); the Explore page has no switch for it. It is off by default and uses your configured AI, which must be able to read images.
- **Good to know:** A verdict becomes a finding only when the AI is confident, and it is labelled as an AI judgement with the screenshot. If the AI cannot read images, the test fails with a clear reason instead of passing. More: [vision-judgement.md](features/ai/vision-judgement.md).

#### Requirements coverage

*Checks that every requirement you supplied has a test.*

- **Why you'd use it:** You show that nothing on the list was forgotten.
- **How:** Add your requirements on the project's **Requirements** tab, or import them from a requirements document. In an AI agent project, exploring plans tests from them; each test lists the requirements it covers and the job shows "X of Y requirements covered".
- **Good to know:** A requirement with no matching screen is listed as uncovered in the activity log, never faked.

#### Test cases from requirements, test scripts from test cases

*In a code project the AI can write the test cases for your requirements, and a runnable test script for each automated test case.*

- **Why you'd use it:** You go from what the application must do to written checks, and from the checks a tool can do to scripts that run, without typing each one.
- **How:** On **Requirements**, choose **Generate test cases using AI**, pick the requirements (or all of them) and confirm. Each new test case has its steps, what should happen, its requirement and a type: **Automated** (a tool can do it) or **Manual** (a person does it). They are listed on **Test cases**, where **All**, **Automated** and **Manual** show one type at a time and **Add test case (manual)** adds one by hand. Under the list, **Generate test scripts** makes a test script for each automated test case that has none yet; in a web project each is built the way **Describe it** on Test scripts builds a test (in a real browser on the application, signed in with the project's sign-in, checking what the page really shows), one case at a time. The scripts are on **Test scripts**, each with a **DSL** view and a **Code** view.
- **Good to know:** Both need an AI model, and the page says so before you click when none is set up. Both also need two permissions on the project: **Write tests** (create and edit tests) and **Generate tests with AI** (use the AI to write tests); without either, the card is not offered and the server refuses. Test scripts are made for web and API projects only. A test case keeps its requirement, so coverage shows on both. Each test case also keeps the test data the AI wrote for it (valid, invalid and boundary values), shown when you open the case and in the workbook.
- **In an AI agent project with the Test Case Generation agent:** its outcome shows only each requirement's latest test cases (after a requirement is edited and its cases are written again, the old ones go) and none for a requirement that was retired or deleted. The **Requirements** tab shows a requirement those cases cite as **Covered**. In the downloaded workbook the **Requirement** cell names each requirement with its title, one per line (`REQ-1: Reset the password`), and **Import** links a case only to a requirement with that number and title. A new run never replaces a test case with a similar one: only the same test case written again (the same title, starting on the same page) is updated in place; two that one run wrote under the same title but with other steps are both kept. A reworded one is added beside it with a number of its own (`TC-021-2` was written after `TC-021` and is much like it), and two that are very alike are marked **May be the same as TC-021** on the page and in the workbook's **Check** column (the workbook of one run adds **from another run** when that one is not in the file). Open the mark to see them together. Both are kept and counted; you decide whether to use one or both. The exception is a test case written from a requirement alone: as said above, only the latest ones of each requirement are shown.

#### Compliance

*Shows which security-control topics your tests touch.*

- **Why you'd use it:** You spot gaps before an audit.
- **How:** Open **Release**, then **Compliance**. Each control (from NIST 800-53, HIPAA and ISO 27001, three well-known security standards) shows **Covered**, **Needs attention** or **No tests yet**. A security or accessibility test's page has a **Compliance** line that opens its controls and says why.
- **Good to know:** It is an indication, not a certification. Other tests show nothing about controls.

### Seeing the big picture

#### The Overview

*Is it healthy, and what needs me?*

- **Why you'd use it:** It is the first page to open each day.
- **How:** Open a project. You see the latest result, a ribbon of passing, needing a look, failing and not run yet, **Needs your attention** (the five most serious tests) and the next scheduled run. Cards appear only when they have something to say: **API changes**, **Slowest pages**, **Test data cleanup**, **What we remember about this site**, and other-browser and environment results.
- **Good to know:** A finished exploration reads **Test suite ready** only when every planned test was made and passed. Otherwise it reads **Ready, some tests need a look** (with the reason) or **Exploration failed** (with what to do next). A run of a rule-based agent (Accessibility, Security, Responsive UI, Performance, or UX without the AI screen review) in which every test gave a result and some found problems reads **Completed, found problems**: its findings are the result. For pipelines and deploy gates such a run still counts as not passed. A finished run reads **Run finished** or **Run failed**. A project with a plan and no tests reads **Plan ready**. Detailed activity is under **View technical details**.
- **Severity:** a finding is rated critical (for example a protected page open without signing in), high (a server error, or a critical accessibility problem), medium (a serious accessibility problem) or low (a visual change, or a minor accessibility problem). A defect takes the priority of the journey it broke.

#### The Tests list

*Every test in the project, with search and filters.*

- **Why you'd use it:** You find a test, or all the tests in one state.
- **How:** Open **Test scripts**. Tests are grouped by feature area, 50 at a time per area (**Show more** loads the rest). Use **Search scripts**, the status buttons (**Passing**, **Failing**, **Needs a look**, **Not run yet**) and, under **Filters**, the type and priority. When some tests qualify, extra buttons appear: **Weak checks**, **Quarantined** and **Differs by browser**. **Select tests** adds a tick box to each row so you can choose **Run selected**.
- **Weak checks:** a test that opens a page or clicks without checking the result passes even when the feature is broken. Such tests carry a **Weak checks** badge (hover for the reason) and a filter lists them. This is advice only: status and runs do not change. More: [test-quality.md](features/authoring/test-quality.md).
- **Good to know:** Each test has a reference number (like `API-007`) in grey small print after its type and priority. The status words are the same on every screen.

#### The fleet dashboard

*One page for all your projects.*

- **Why you'd use it:** You see at a glance which application needs you.
- **How:** With two or more projects, the **Projects** page shows each one as **ready**, **needs attention**, **blocked** or **unknown**, with reasons in words ("2 high-severity findings", "last run 12 days ago"), a ribbon and a recent trend. "How readiness is decided" lists every rule.
- **Good to know:** A project is blocked by any critical or high finding, or when its latest run failed. The page is read-only and starts nothing. More: [dashboard.md](features/runs/dashboard.md).

#### The quality card

*How the project has done over the last weeks, on its Dashboard or Workspace.*

- **Why you'd use it:** It answers "are we finding bugs, and do they come back?"
- **How:** Open the project's **Dashboard** (an AI agent project's **Workspace**). **Quality** shows **Bugs confirmed** (choose the number to open the run with the latest one), **Came back after a fix**, the pass rate of the latest runs (on a Dashboard; a Workspace's agents list what did not pass), **Workflow steps tried** and **Pull requests checked**. Under them, **Areas that keep failing** and **Unreliable tests to fix**, each a link to the test to look at.
- **Good to know:** Zeros and empty lists are left out, and the card is not there when nothing is left. More: [change-aware-testing.md](features/runs/change-aware-testing.md).

#### Trends and unreliable tests

*How results develop over time, and which tests flip between pass and fail.*

- **Why you'd use it:** You tell a real decline from noise.
- **How:** Open **Runs**, then **Trends**. You see pass rate and counts over 7, 30 or 90 days, and the **Unreliable tests** list.
- **Good to know:** A test is unreliable (flaky) when its result changes without anything changing in your app. It can be put in [quarantine](#quarantine). More: [schedules.md](features/runs/schedules.md).

#### Reports and sharing

*A report for people who will never open the platform.*

- **Why you'd use it:** You send results to a manager, a client or an auditor.
- **How:** Open **Test scripts**, then **More actions**, then **Export…**. The dialog offers **Download PDF**, a web page version, **Download tests** (the passing tests as a zip you can run in your own pipeline), **Export as JSON** (every test, in the format **Import** understands) and **Download results** (a results file in the standard JUnit format that other tools read). An AI agent project has no **Test scripts** tab: open the agent from the **Workspace** instead. The **Test Case Generation** agent's **Outcome** has **Download test cases** (a workbook of every test case), and the **API** agent's **Outcome** has **Download report (web page)** and **Download report (PDF)**. The other agents show their results and findings on their own pages.
- **Good to know:** The report has a plain headline, the most serious findings (only failures shown to be bugs of the application count; a failed test that verification has not shown to be one, such as one whose expected result may be wrong, is listed under **To review** instead) (screenshots stay in AI Studio; the report only says one exists), coverage by area, security-control coverage, browser differences, slowest pages, weak tests and the full test list. Text from your application is made safe, and credentials are never included. More: [reports.md](features/runs/reports.md).

#### Run downloaded tests on your own computer

*Take the tests with you: they run anywhere with Node.js 20 or newer, nothing else installed first.*

- **Why you'd use it:** You run the tests in your own pipeline, or keep them in your own Git repository.
- **How:** For every passing test, **Download tests** in **Export…** (above). For one test, open it, then **Code**, then **Download ready to run**. Unpack the zip, then in that folder: `npm ci`, `npx playwright install`, `npx playwright test`. The README in the folder says which settings (such as `BASE_URL` and the test account) the tests read.
- **Good to know:** The folder pins the exact versions the platform runs the tests with, with a lockfile, so every computer gets the same ones. Tests made from steps also work with Playwright 1.42.1 or newer; code tests may need the version they were written with. Phone tests run with `npm run test:phone` and need an emulator or phone. Tests made by a plug-in framework are not run by `npx playwright test`: the README says so. The tests use the language and time zone the project's runs use, when the project has saved them, and tests that create records make new ones on every run. Screenshot comparisons start without their approved screenshots, and email steps only work on the platform. The folder can go into Git as it is; the platform does not push it there for you. More: [portable-code-tests.md](features/authoring/portable-code-tests.md).

#### Release sign-off and manual checks

*Decide whether a version can ship, using tests and people's checks together.*

- **Why you'd use it:** You keep a record of who approved what and why.
- **How:** Add the checks a person does by hand on **Test cases**, as test cases of type **Manual** (or import them from the test case workbook, .xlsx, a Test Case Generation project downloads). In **Runs**, then **Releases**, create a release, mark each listed test case passed, failed, blocked or skipped, then approve or reject the release. A release made from now on lists the **Manual** test cases and the **Automated** ones that have no test script yet; an automated case with a script is covered by that script's run. Releases made before keep the list they had. A signed release downloads as a report.
- **Good to know:** Approval is refused, with reasons, while the automatic result is blocked, a manual check failed, or a critical or high check was not run. You can override this in writing. Every decision goes into a record with the name typed in the decision dialog; **Activity** (Settings) also records which account made it. More: [manual-cases-and-signoff.md](features/authoring/manual-cases-and-signoff.md).

### Connecting other tools

#### Issue trackers

*Turn a problem a test found into an issue in GitHub, Jira or Notion.*

- **Why you'd use it:** You hand a problem to the people who fix it, with the evidence.
- **How:** Open **Integrations** and choose **Set up GitHub Issues**, **Set up Jira** or **Set up Notion**. Fill in GitHub (owner, repository and **Access token**), Jira (your Jira address, project key, account email and **API token**) or Notion (database link and **Integration token**). A token is a secret code you create in that tool so the platform can act for you. The platform tests the connection before saving. Then, under **Use in a project**, choose the project and **Use it**. A project can also connect its own tracker in its **Settings**, then **Connections**, under **Issue tracker**. To file: on an exploration's run page, choose **File issue** on a confirmed finding or one that needs manual review; or open a failing test, or one that needs a look, and choose **Create issue**.
- **Good to know:** Until a tracker is connected, the findings card says where to connect one. The title starts with the severity. The body has what failed, the steps and a link back. Choosing twice never creates a duplicate. More: [issues.md](features/integrations/issues.md), [notion-and-sentry.md](features/integrations/notion-and-sentry.md).

#### Pull requests

*Connect a project's GitHub repository, so each pull request gets the tests its change calls for.*

- **Why you'd use it:** You see before the merge which tests a change touches, and can run just those.
- **How:** Open **Integrations** and find **Connect GitHub**. Choose the project, type the **Repository** (owner/name) and an **Access token** that can read its pull requests, and choose whether **Pull request feedback** (a comment and a check on each pull request) is on. Choose **Connect GitHub**. The page shows the webhook's **Payload URL** and **Secret** once: add them in the repository's Settings, Webhooks, with the events Pull requests and Deployment statuses.
- **Good to know:** Each pull request then shows on **Runs**, then **After a deploy**, with the proposed tests and why, and **Run all tests** or **Run only the proposed tests**. Nothing runs until you choose. The check appears when your pipeline's deploy trigger runs the tests with the pull request's head commit as `commit`. More: [change-aware-testing.md](features/runs/change-aware-testing.md).

#### Sentry

*Shows errors from your live app that might relate to a failed test.*

- **Why you'd use it:** A failure may already be known to your error tracker.
- **How:** Open **Setup**, then **Issue tracker**, and connect Sentry (organisation, project and **Sentry auth token**). A failed test's page then shows **Related errors in Sentry**.
- **Good to know:** Matches are by time and address, so they only might be related. The platform reads titles, counts and links only. The connection is read-only.

#### Alerts

*Be told when a run finds something.*

- **Why you'd use it:** You hear about a break without opening the platform.
- **How:** Open **Setup**, then **Alerts**, then **Add channel**. Under **Send alerts to**, choose Slack, Microsoft Teams, **Email** or **Any web address** (another system receives the message at that address). Choose the events: **A test starts failing**, **A run has failures**, **A test is unreliable**, **A failing test is fixed** and **The API changed in a breaking way**. Use **Send test** to see the real result.
- **Good to know:** Repeats of the same unchanged failure are suppressed. A list of recent alerts is on the page. Email needs a mail server set up by your admin. More: [notifications-and-import.md](features/integrations/notifications-and-import.md).

#### Running in a pipeline

*Your build pipeline replays your tests and passes or fails the build.*

- **Why you'd use it:** You stop a bad release automatically.
- **How:** Export the tests as JSON once, keep the file with your code, and ask your admin or a developer to run the `ai-test` command in the pipeline. It uses no AI and gives the same result every time. It can write reports in several formats and keep one comment up to date on a GitHub pull request (a proposed code change).
- **Good to know:** The details and examples are in the [admin guide](ADMIN_GUIDE.md#7-pipelines-and-the-command-line-ai-test). The pipeline files were tested against stand-ins, not real services. More: [ci.md](features/integrations/ci.md).

#### Using it from an AI tool

*Let Claude, Cursor or another AI assistant drive the platform.*

- **Why you'd use it:** You can ask your assistant "run the tests and tell me what failed".
- **How:** Your admin connects the assistant (see the [admin guide](ADMIN_GUIDE.md#9-use-the-platform-from-an-ai-tool-mcp)). It can then list projects, start an exploration, read failures, re-run tests, write a test and drive a live browser step by step, then save what it did as a test that is run for real.
- **Good to know:** Risky switches stay off unless asked. A run on production still needs a confirmation. Passwords, codes and card fields are never typed from the assistant's input. More: [mcp-server.md](features/integrations/mcp-server.md), [live-session.md](features/integrations/live-session.md).

#### Plug-in frameworks

*An owner can add another testing technology as a plug-in.*

- **Why you'd use it:** You run tests written for a tool the platform does not include.
- **How:** Your admin adds it. It then appears in **Settings** under **Test formats**, marked **Plug-in**.
- **Good to know:** A plug-in runs with the full power of the platform, so load only plug-ins that someone wrote or reviewed. Plug-ins run on the platform's computer only, not on runners. If a plug-in is missing, its tests stay in place and the page says what is missing. More: [adapter-plugins.md](features/integrations/adapter-plugins.md).

### Looking after the platform

#### The Settings page

*How the platform itself is set up.*

- **Why you'd use it:** You see whether the AI is connected and the platform is ready.
- **How:** Choose **Settings** in the sidebar. You see:
  - **AI model**: connected or not set up, how its recent requests went, **Fallback models**, and the switches that make AI work cheaper (prompt caching, smaller page snapshots, repairs and re-explorations without AI, a fast model for routine steps; each is described below).
  - **People**, **Your account**, **Activity** and **Single sign-on** (see [People, roles and sign-in](#people-roles-and-sign-in)).
  - **Platform** (Mobile tooling on this computer, Test formats, Storage), **AI usage** and **Quality of the AI tester**.
- **Good to know:** Viewers and editors can read these settings; owners change them. A choice saved here wins over the server's own setting, and **Use the server's setting** goes back to it. Pages for the whole platform (AI usage, Storage, Quality of the AI tester, People, Activity) are shown only to people with access to all projects. Your admin, not you, connects the AI service and changes other server settings. See the [admin guide](ADMIN_GUIDE.md#2-settings-env).

#### People, roles and sign-in

*Everyone signs in with their own account and has a role; Activity shows who changed what.*

- **Why you'd use it:** Each colleague gets the access they need (Owner, Editor or Viewer), nobody shares one key, and you can see who did what.
- **How:** While nobody has an account, enter the access key, open **Settings** and, under **People**, create your owner account. Then choose **Add a person**, enter the email and a role, and send the **invite link** you get to that person yourself; they choose their own password with it. Under **Your account** you change your password and make **API tokens** for scripts. **Activity** lists every change with who made it. Owners can set up **Single sign-on** with the company's OpenID Connect provider.
- **Good to know:** Owner can do everything (people, runner tokens, connections to other systems, backups). Editor creates, changes and runs tests and projects. Viewer looks at everything and downloads reports but cannot change anything. The access key keeps working for scripts and runners. The platform sends no e-mail: forgotten passwords need a reset link from an owner. More: [people-and-access.md](features/administration/people-and-access.md).
- **Limit a person to some projects:** for a client who should see only their own work, open the person's **Projects … can see** in **Settings, People**, choose **Only these projects**, tick their projects, choose the role in each (never above their own role) and **Save access**. They then see only those projects everywhere (projects list, dashboard, security), and anything of another project looks as if it did not exist. Everyone starts with **All projects**, so nothing changes until you limit someone.

#### When the AI provider has a bad minute

*The platform asks again, or uses a fallback model, and tells you.*

- **Why you'd use it:** A busy or out-of-credit AI provider does not quietly ruin a job, and you know what happened.
- **How:** Under **Settings**, **AI model** shows how the model's recent requests went (share that worked, how long answers take, the last problem in plain words). **Check the connection** sends one tiny request. **Fallback models** lists the models to ask, in order, when the main one is unavailable or out of credit. During a job, its activity says when the platform asked again, switched to a fallback model, or paused calls to a failing provider, and which model answered.
- **Good to know:** A connection check counts as AI usage ("Connection checks" under AI usage). A fallback on another provider needs that provider's key on the server; one the server cannot use is listed with the reason. More: [ai-model-reliability.md](features/ai/ai-model-reliability.md).

#### Storage and backup

*See how much disk the files use, remove old files, and back up a project.*

- **Why you'd use it:** You keep the disk from filling up, and you keep a copy.
- **How:** Open **Setup**, then **Storage and backup** (or **Settings**, then **Storage** for the whole platform). Turn on automatic clean-up to remove old screenshots, videos, traces and evidence after the number of days you choose. A preview shows exactly what would go before you confirm. **Download backup** saves a project as a zip file. **Restore from a backup** makes a new project from it.
- **Good to know:** Clean-up is off by default. Tests, run history, issues, releases, approved reference pictures, the newest runs and the files behind an open issue or a signed release are never removed. A backup contains no secrets. After a restore, the tests wait to be run, and you get a list of secrets to enter again. More: [storage-and-backup.md](features/administration/storage-and-backup.md).

#### AI usage and limits

*See what the AI costs in use, and set limits.*

- **Why you'd use it:** You avoid surprise bills.
- **How:** Open **Settings**, then **AI usage**. It shows tokens (the small units an AI service bills in) used this month by day, project, purpose and model. Set an optional monthly limit for the platform, a monthly limit per project and a limit per job. Enter a price per model to see a cost.
- **Good to know:** When a limit is reached, the job stops cleanly, keeps the tests it made and still runs them. A scheduled exploration is skipped. No prices are built in. Only counts are stored, never questions or answers. More: [ai-usage-budgets.md](features/ai/ai-usage-budgets.md).

#### Reuse of repeated instructions (prompt caching)

*The same instructions are not paid for in full on every AI call.*

- **Why you'd use it:** AI work costs less. A web test written step by step resends its instructions and the conversation so far at every step; a provider with a prompt cache reads that part at a fraction of the price.
- **How:** Nothing to do: it is on by default. **Settings**, **AI model** has the switch **Reuse repeated instructions (prompt caching)** and one sentence on what it does for your model. **AI usage** then shows how much of the input came from the cache (**From cache**), and a job's technical details say it too. Under **Prices** you can enter your provider's price for cached input and cache writes.
- **Good to know:** The model gets exactly the same request either way, so the tests and their results do not change. It works with Anthropic directly and with Anthropic models on OpenRouter; OpenAI and Google cache on their own. Toward the limits, a token read from the cache counts as a tenth of a token. More: [prompt-caching.md](features/ai/prompt-caching.md).

#### Smaller page snapshots

*The AI reads a shorter version of each page while it writes a test.*

- **Why you'd use it:** AI work costs less. After every action the AI reads the page again, and every earlier look stays in the conversation, so long pages make up most of the cost.
- **How:** Nothing to do: it is on by default. The AI gets a compact first look at each page (decorations left out, long lists shortened to the first few plus the names of the rest) and then only what changed; it can ask for the whole page whenever it needs it. **Settings**, **AI model**, **Send smaller page snapshots to the AI** turns it off. A job's technical details show about how many tokens it saved.
- **Good to know:** Names and roles the AI copies into a test are never changed, so the tests stay the same. Phone exploration uses shorter screen descriptions the same way. More: [smaller-snapshots.md](features/ai/smaller-snapshots.md).

#### A fast model for routine steps

*Routine AI steps go to a cheaper model; the main model keeps the hard work and takes over when the fast one struggles.*

- **Why you'd use it:** AI work costs less. Most calls of a job are the next step of a test being written or the next tap of a phone exploration, and a smaller model handles those.
- **How:** In **Settings**, **AI model**, type a model under **Fast model for routine steps** (for example `claude-haiku-4-5`) and choose **Save fast model**. **What goes to which model** lists the split. Understanding the application, planning, repairs and anything with a screenshot stay on the main model. When the fast model gives an unusable answer, fails the same action twice, repeats itself or makes no progress, the main model does the rest of that test, and the job's activity says so.
- **Good to know:** Empty (the default) means the main model does everything, as before. Hand-overs are counted in **AI usage** ("escalated to the main model"), and each model's tokens are listed separately so its own price applies. A fast model on another provider needs that provider's key on the server. More: [model-routing.md](features/ai/model-routing.md).

#### Repairs and re-explorations without AI

*Simple repairs and unchanged pages do not go to the AI.*

- **Why you'd use it:** AI work costs less. A button renamed from "Sign In" to "Sign in", or a button that became a link with the same text, does not need the AI to be fixed; a page that did not change since the last exploration does not need to be read again.
- **How:** Nothing to do: both are on by default. When a test being created cannot find an element, the platform first tries plain fixes (another way to find a shared element, the same role and name, the same text, the element's own attributes) and keeps one only if the test then passes; the AI is asked only when none does. When you explore a site again, pages that have not changed are not sent to the AI again. **Settings**, **AI model** has a switch for each. To have every page looked at afresh once, ask for a full exploration through the API (`fullExploration`) when you start it.
- **Good to know:** The job's activity says which fixes were made without AI and which pages were reused, and its technical details count them under **Done without AI**. To check these savings and the others do not cost quality, run `node scripts/eval.mjs --compare` (see the next section). More: [repair-and-reuse-without-ai.md](features/ai/repair-and-reuse-without-ai.md).

#### Quality of the AI tester

*Measure how well the AI tester does on your own list of websites and apps.*

- **Why you'd use it:** You see in numbers whether a new version or another AI model makes better tests, instead of guessing.
- **How:** List your apps in `eval/corpus.json`, then run `node scripts/eval.mjs` on the computer that has the platform. For each app the AI explores, plans and creates tests, then every test is run 3 more times. Open **Settings**, then **Quality of the AI tester**, to see each run: stable, flaky, passing first time, coverage, and whether it is better or worse than the run before.
- **Good to know:** It uses your AI model, so it costs money; `--plan-only` is cheaper. `--compare --warm` runs the list twice, with the AI savings off and then on, and says whether the quality held (pass rate at most 2 points lower, no more false failures) and how many tokens were saved. Sign-in details in the list are names of environment variables, never the values. Whether a failing test is a product problem or a wrong test is a guess from the reason, so check a few. More: [evaluation.md](features/ai/evaluation.md).

#### Site memory

*The platform remembers the structure of your site between explorations.*

- **Why you'd use it:** The next exploration starts from what is known and shows what changed.
- **How:** After an exploration, the Overview shows **What we remember about this site**, with what changed ("2 new pages, 1 page changed"). Choose **Forget what we learned** to clear it. You can turn it off for a single run with **Start from what we learned last time**.
- **Good to know:** It remembers pages, journeys and API addresses, never page text, credentials or user data. Until something is remembered, the card is not shown. More: [site-memory.md](features/exploration/site-memory.md).

#### Test data cleanup

*Removes the records your tests created.*

- **Why you'd use it:** Tests that change data leave no mess in your app.
- **How:** When tests that change data are on, the platform notes each record a test creates and removes only those afterwards, using the same sign-in. The Overview card **Test data cleanup** shows what was removed and what stayed and why, with a retry for failures. The Library's **Test data** section shows the same list. You can switch cleanup off per project.
- **Good to know:** Scripts you download delete their own records. A record the platform cannot safely delete is left and listed. More: [test-data-cleanup.md](features/authoring/test-data-cleanup.md).

#### Framework settings

*The few settings that change how each kind of test runs.*

- **Why you'd use it:** You raise a time limit for a slow app, or turn a kind of test off.
- **How:** Open **Setup**, then **Frameworks**, then **Change**. Each kind of test (web, API, Android, Windows desktop) shows where it can run, an on and off switch, and settings such as the test time limit, how many tests run at once, showing the browser (only on a runner where someone can watch), the default emulator and the Windows start time limit.
- **Good to know:** A kind that is turned off is refused with a plain reason. Retries are deliberately not offered because they hide flaky tests. A project that never touches these runs as before. More: [framework-settings.md](features/authoring/framework-settings.md).

#### Check a new machine (doctor)

*A check that a computer is ready to run the platform.*

- **Why you'd use it:** You find out what is missing before a test fails for a reason that has nothing to do with your app.
- **How:** Ask your admin, or the person who set the computer up, to run it. It lists what is ready, missing or optional, with a fix for each.
- **Good to know:** It never shows secret values and never starts a browser or a server. See the [admin guide](ADMIN_GUIDE.md#4-check-a-new-machine-doctor). More: [doctor.md](features/administration/doctor.md).

---

## Security assessment

A separate part of the platform for **passive, read-only security assessments** of applications a client has authorized you to assess,
and for managing what they find. It is not functional testing and its results never mix with your tests. It sends only the ordinary
requests a visitor's browser makes (no attack payloads, no forms submitted, nothing outside the scope you set) and judges the answers for
configuration problems: security headers, cookie flags, HTTPS, cross-site access (CORS), files that should not be public, version banners,
directory listings. When your admin has turned the module off, none of this shows.

- **Where:** *Security assessment* in the sidebar (under its own heading; the projects you test are under *Functional testing*). Inside a
  project: the *Security assessment* tab, with Overview, Applications, New assessment, Assessments, Findings, Reports, Activity and
  Notifications.
- **Choose what a project is for:** *Create a project* does not ask; a new project is for functional testing. *New security project* on
  the *Security assessment* page makes a project for security assessment only, from a name. To change what a project is for (Functional
  testing, Security assessment or Both), open its *Settings*, *General*, then *Functional or security testing*, Change. Nothing is deleted
  when you change it.
- **1. Register the application:** its name, target address, environment and anything else in scope; under *Advanced*, paths never to
  request, the most requests per second (1 to 10) and an API document address. To look at signed-in pages too, choose a **saved
  sign-in** (the project's own or a test account's; the page says whether it is ready or has expired). Under *Advanced*, list
  **sensitive workflows** (payments, deleting an account): their paths are never requested. On the application's page you can upload a
  saved sign-in file and an **API document** (OpenAPI or Swagger, JSON or YAML, up to 2 MB); the page lists its operations and which
  ones an assessment would request (only GET operations that need no values).
- **2. Record the authorization:** who approved the assessment, their email, the permission document and any restrictions, then tick the
  statement that names the client, the target and the scope. Only a project owner can record or withdraw one. Changing the target, scope,
  exclusions, request limit, saved sign-in or sensitive workflows makes it **out of date**: the page says so and asks for it again before the next assessment.
- **3. Run a passive assessment:** *New assessment* says exactly what it does and does not do and shows the limits; Start. On the hosted
  platform (which runs tests only on runners) it runs on your runner: the page says "Runs on your runner, Office laptop", every check is sent
  from that computer and never from the platform, and a private or local address needs **Test private and local addresses** on for your
  runner. A runner that is not set up, offline or too old is named before the click, with a link to Settings. The progress page
  says what is happening in plain words; **Stop assessment** stops it within seconds and keeps what was found. **Emergency stop** (top right
  of every security page) stops every running assessment of the project at once. A signed-in assessment checks every few pages that the
  saved sign-in still works; if the session ends, it carries on signed out (it never signs in again) and the coverage says after how many
  pages signed-in pages were no longer inspected: save the sign-in again in *Setup*.
- **4. Work through the findings:** filter by application, severity, category, state, date, location or words. A finding shows its evidence
  (secret-looking values are hidden), why it matters, how to fix it and how to see it yourself in a browser. Change its state (Needs a
  look, Probable, Confirmed, Risk accepted, Not a problem, Fixed) with a reason; the history keeps who, when and why. *Risk accepted* is an
  owner's decision. **Add a finding by hand** for something the client's own tools found.
- **5. Retest and report:** *Retest* on a finished assessment re-checks the open findings; those no longer seen are marked fixed.
  *Reports* shows the report in the page and downloads it as PDF, the findings as CSV, or an **Excel workbook** with a Summary sheet
  and a Findings sheet (every cell plain text or a number, never a formula).
- **Activity and notifications:** *Activity* lists who did what and when in the project's security work, with filters. *Notifications*
  chooses when the project's alert channels hear about an assessment (new critical or high findings, including ones marked fixed that
  came back, and failures are on unless you change them; every finish is off) and which channels; the alert channels themselves are set up under *Setup*, *Alerts*.
- **Backups:** a project's backup (*Storage and backup*, *Download backup*) includes its security work: applications, authorizations,
  assessments, findings with their history, and the activity, with secrets left out as everywhere. Restoring it makes a new project in
  which nothing is authorized and nothing runs: record a new authorization before the next assessment, and sign in again for a signed-in
  assessment. To restore a project on a platform version from before the security data was in backups, an owner ticks **Leave out the
  security assessment data** before *Download backup* (recorded in Activity).
- **Who can do what:** viewers read everything; editors register and change applications, run assessments and set the testing type;
  owners record and withdraw authorizations, accept risks and delete applications. A person limited to some projects (see
  [People, roles and sign-in](#people-roles-and-sign-in)) sees only the security work of those projects.
- **What it never does:** it never sends attack text, never submits a form, never signs in by itself (a signed-in assessment only
  loads a saved sign-in) and never requests anything but plain reads (GET, HEAD, OPTIONS). It stays on the authorized addresses: excluded
  and sensitive paths are never requested, every redirect is checked again, a redirect that leaves the scope is not followed, and
  addresses inside a company network or a cloud provider's internal addresses are refused (private ones only when your admin allows
  them). It keeps to the request rate you set (1 to 10 per second, 2 unless you change it).
- **Good to know:** the overview's risk line comes with the rules that decide it, and every assessment says what it could not inspect
  (for example signed-in areas). It is never a statement that an application is secure. More:
  [security-assessment.md](features/security/security-assessment.md).
- **Optional extra tools:** an admin can switch on ZAP, Nuclei, Schemathesis or Promptfoo for chosen projects
  ([security-scanners.md](features/security/security-scanners.md)). Nothing runs until both an admin names the tool for the platform and an editor
  allows it for that project, and the report says in plain words which tools ran, which did not, and why.

---

## Staying in control

These ideas run through the whole product.

- **You can always see the test.** Every test shows its steps, its text and its script. Nothing is hidden in a black box.
- **Nothing is created behind your back.** An exploration stops at a plan. You approve it before any test exists.
- **The AI's work is labelled.** Where the AI acted, the page says so. A test says where it came from. An AI judgement of a screenshot is marked as one.
- **Nothing risky runs on production without asking.** A production environment is read-only and always asks for confirmation. Tests that change data are skipped there.
- **You can stop a run.** Stop says what it keeps. Tests that did not finish keep their previous result.
- **Changes can be undone.** Every edit is a version. **Undo**, **Undo this repair** and **Restore this version** go back. Nothing is deleted.
- **Secrets are never shown.** Passwords and tokens are write-only, stored encrypted and hidden in reports, issues and logs.
- **Dangerous things are opt-in.** Tests that change data, load checks, code tests, plug-ins and desktop programs are off until an owner turns them on.
- **Each person sees what they should.** Everyone signs in with their own account and role, a person can be limited to some projects, and **Activity** lists who changed what.
- **No security assessment without permission.** An assessment runs only with a current authorization recorded by a project owner, stays inside its scope, and **Emergency stop** stops all of them at once.
- **Saving on the AI never changes what is judged.** Each saving can be switched off in **Settings**, **AI model**, triage and repairs stay on the main model, and **Quality of the AI tester** can compare results with the savings off and on.

---

## Words you will meet

- **Accessibility:** how usable a page is for people with disabilities, for example people who use a screen reader.
- **Alert:** a message sent to Slack, Teams, email or another system when a run finds something.
- **API:** the way programs talk to your application. A website's screens are for people, and its API is for programs. Like a restaurant's kitchen window: customers use the menu, the waiters use the window.
- **API endpoint:** one place in an API where a program asks for something, such as "the list of products".
- **Access key** (also called the API key): a secret code the owner may set so that only people who have it can use the platform. You type it on the first screen. It is not the AI provider key. The AI provider key stays on the server, and nobody who uses the platform ever sees or needs it.
- **API token:** a secret code that lets a program use your API as a signed-in user. Other tools use the same word, or "access token", for a secret code you create there. The sign-in form calls it a **Bearer token**.
- **Authorization:** in a security assessment, the record that the client owns the application, or that its owner agreed in writing, to have it assessed within a stated scope. No assessment runs without a current one.
- **Auto-fix:** a fix the platform makes by itself while it creates a test. It is listed in the test's history. Compare *repair*.
- **Baseline:** the saved picture a page is compared against. Like a "before" photo.
- **Build pipeline:** the automatic process that builds your software and releases it, often called CI. It can ask this platform to run tests.
- **Code test:** a test written as a script. Also called a hand-written test. You get one with **Write code** or **Switch to code**.
- **Contract:** the promise your API's description makes about what its answers look like. A contract check compares the real answer with the promise.
- **Deploy token:** a secret code your build pipeline sends to ask the platform to run tests after a new version goes live.
- **Device farm:** a company such as BrowserStack, Sauce Labs or LambdaTest that rents out real phones over the internet for running tests.
- **Drift (API changes):** the API's answers slowly changing shape between runs.
- **Emulator:** a phone imitation that runs on a computer. Like a flight simulator, but for phones.
- **Environment:** a named place to run against, such as staging or production, with its own address and sign-in.
- **Escalation (escalated to the main model):** the fast model handing the rest of a test to the main model because it gave an unusable answer, repeated itself or made no progress.
- **Evidence:** what a failed test leaves behind: screenshot, recording, trace and the requests the page made.
- **Exploration:** the AI looking around your application and planning tests. Also called analysis. Not the same as a run.
- **Failing:** a check did not pass, or the test could not run.
- **Fast model:** a cheaper AI model the owner can name in **Settings**, **AI model**, for routine steps. The main model keeps the hard work.
- **Finding:** a problem the platform found in your application, such as a missing security setting. A finding is not a broken test. A test that found one reads **Needs a look**. A security assessment's findings are kept apart from your tests and have their own states (Needs a look, Probable, Confirmed, Risk accepted, Not a problem, Fixed).
- **Flaky (unreliable):** a test that sometimes passes and sometimes fails without any change in your app. Like a light that flickers.
- **Frameworks:** the different technologies tests are written in, such as web, API, Android or Windows desktop. **Setup**, then **Frameworks**, holds their settings.
- **Git repository:** a project folder kept in Git, where developers store their code and its history.
- **Journey:** a path a real person takes through your app, such as searching and then buying.
- **Library:** the project place where shared things live: reusable steps, shared elements, helpers, test data and test accounts.
- **Needs a look:** a test that ran and found something wrong in your application. Its job worked. Open it to see what.
- **Not run yet:** a test that has never been run.
- **Passing:** the test ran and every check passed.
- **Phone tools (adb):** Google's small program that lets a computer talk to an Android phone over USB. A downloaded runner fetches it by itself when it needs it.
- **Plan:** what an exploration proposes to create. Nothing is built until you choose **Create the tests**.
- **Plug-in:** an extra piece of code an owner adds to teach the platform a new testing technology.
- **Prompt caching:** the AI provider keeping the instructions that repeat on every call, so they are billed at a fraction of the price the next time.
- **Quarantine:** setting a flaky test aside so it still runs but stops counting. Like benching a player who is not fit.
- **Repair:** a suggestion to fix a test after your app moved a button. You apply it. Compare *auto-fix*.
- **Reusable steps:** a named group of steps, such as "Sign in", used in many tests. Also called a block.
- **Role:** what a person may do: **Owner** (everything), **Editor** (create, change and run) or **Viewer** (look and download). A person limited to some projects has a role per project.
- **Run:** executing tests that already exist. Not the same as an exploration.
- **Run sequence:** a chain of steps with branches, for example run quick tests, then everything only if they pass. Also called a runbook.
- **Runner:** a computer that runs your tests, other than the platform's own. Also called a runner agent.
- **Saved sign-in:** the state of a browser after you signed in yourself once, kept so tests, explorations and signed-in security assessments start signed in without typing a password.
- **Schedule:** a timetable that runs tests or an exploration by itself.
- **Scope:** in a security assessment, the addresses the client authorized. Nothing outside it is ever requested.
- **Security assessment:** a passive, read-only look at a client-authorized application's security settings, kept apart from functional testing.
- **Severity:** how serious a finding is: critical, high, medium or low.
- **Shared element:** a button or field named once and used in many tests. Also called an object.
- **Site memory:** the platform's notes about the structure of your site, kept between explorations.
- **Test:** one check of one thing in your app, made of steps. Each test is **Passing**, **Failing**, **Needs a look** or **Not run yet**.
- **Test account:** a sign-in made for testing, not a real person's login.
- **Test data:** a table of values a test can run with, one row at a time.
- **Trace:** a recording of everything a failed test did, which you open in a browser to step through.
- **Weak checks:** a badge on a test that passes while checking very little.

---

## When something goes wrong

| Problem | What to do |
|---|---|
| **The AI is not set up.** The sidebar says **AI not set up**, or AI work says you have no AI key. | Add your own key in **Settings, AI keys**, or ask a Crowd4Test admin to assign you an organisational key, then choose it there. Each person uses their own chosen key in every project ([ai-keys.md](features/ai/ai-keys.md)). API tests, and the Accessibility, Security, Responsive UI, Performance and UX agents (the UX agent without the AI screen review), still work without it. |
| **I cannot reach the platform, or it asks for a key.** | Check the address. If it says access is denied, ask the owner for the access key and type it on the first screen. |
| **"We couldn't access this application".** | Check that the address is right and that the app is running and reachable from the platform's computer. A site on your own network may need a runner. |
| **Only sign-in tests were made.** | Add a test account when you explore, so the platform can see past the sign-in page. |
| **Protected API tests fail.** | Give an API token, or OAuth2 sign-in details, when you explore. |
| **Few or no API tests.** | Give the address of your API description, or an API token. If appropriate, switch on **Include API tests that change data**. |
| **Lots of findings on the first run.** | This is expected. The health and security checks find real small problems, and each says how to fix it. You can switch a check off when exploring. |
| **A test fails only sometimes.** | It is flaky. Run it again and look at **Trends**. If it cannot be fixed, use **Quarantine**. |
| **A visual test says the page is "not visually stable".** | The page changes on every load, so it cannot be compared. Visual checks do not suit that page. |
| **Some test ideas "could not be authored".** | Check that the platform can reach the site, then explore again. |
| **A phone test "couldn't find" something.** | Compare the text or label in the test with what the emulator shows. The failed step's screenshot shows what was visible. |
| **A test failed after my app changed.** | Open the test. If a repair is offered, read it and apply it. Otherwise edit the steps. |
| **The runner shows offline.** | The computer is off, lost its network or the runner program stopped. Ask whoever owns that computer. See the [admin guide](ADMIN_GUIDE.md#6-runner-agents-tests-on-another-computer). |
| **Firefox or Safari show "unavailable".** | The browser is not installed on that computer. Ask your admin. |
| **A code test will not run.** | Code tests run only where the owner allowed them. Ask your admin to allow it, or use a runner started for it. |
| **"Mobile tests need an app to test".** | Open **Setup**, **Mobile app**, **Change**, and add a package name or an `.apk` file. |
| **"This computer can't run mobile tests yet".** | The Android tools are not installed. Ask your admin ([admin guide](ADMIN_GUIDE.md#5-mobile-desktop-and-ios-tests)). |
| **Scheduled runs do not happen.** | Check the schedule's note for "skipped" (an earlier job was still running), and that scheduling is on. Ask your admin if it is switched off. |
| **Alerts do not arrive.** | Choose **Send test** on the channel. The recent alerts list shows the real result. |
| **I hit an AI limit.** | Raise the limit under **Settings**, **AI usage**, or wait until next month. Tests already made are kept. The switches under **Settings**, **AI model** (prompt caching, smaller snapshots, a fast model, without AI) make each job use less. |
| **The runner does not connect.** | Run **Check this computer** in the runner's folder (`check-computer.cmd` on Windows, `sh check-computer.sh` on Mac and Linux). It names what is wrong: Node.js, the proxy, a certificate, the platform's address or the token. See [Runners on a company network](#runners-on-a-company-network). |
| **The phone is not found on the runner.** | Unlock the phone and tap **Allow** on "Allow USB debugging?". **Settings**, **Your runner** (**Details**) shows the state of the **Android phone tools**; the first phone session downloads them, which needs internet access. |
| **A device farm run fails at once.** | Choose **Check connection** under **Setup**, **Mobile app**, **Device farm**, and check that the app's `.apk` was uploaded. |
| **A page says "This is for people with access to all projects".** | You are limited to some projects, and that page covers the whole platform. Ask an owner. |
| **A project I expected is missing.** | You may be limited to some projects. An owner can add it under **Settings**, **People**. |
| **A security assessment will not start: the authorization is out of date.** | The target, scope, exclusions, request rate, saved sign-in or sensitive workflows changed after it was recorded. A project owner records it again. |
| **A signed-in security assessment stopped seeing signed-in pages.** | The saved sign-in expired during the assessment. Save the sign-in again under **Setup** and run the assessment again; the coverage says how far it got. |
| **The AI wrote a different test after I turned on a fast model.** | Turn **Fast model for routine steps** off (leave it empty) and compare. To measure it properly, ask your admin to run `node scripts/eval.mjs --compare --warm`. |

---

## Honest limits

- **iOS is not proven on real hardware.** It has been tried only with stand-ins for the Apple tools, not on a real Mac.
- **Phones are imitations.** Phone and tablet checks in browsers, and Android tests, run in imitations on a computer. A real phone on a runner is also not verified on real hardware.
- **Code tests and plug-ins are not sandboxed.** They run with the rights of the computer that runs them, and only where an owner allowed it. The check before saving catches mistakes, not attackers.
- **The AI explores Android apps, not iPhone apps or Windows programs.** For an Android app it taps through the app on an emulator or phone and plans tests; it cannot get past captchas or a fingerprint check, and it does not explore games or screens drawn without labels. For an iPhone app or a Windows program you write or import the tests. Phone exploration was tried on an Android emulator with Android's own Settings app; real phones and other apps are untested.
- **Some sign-ins need you once.** A test cannot type its way through a CAPTCHA (the "I am not a robot" puzzle), single sign-on or a Google or Microsoft sign-in: sign in yourself once and save the sign-in. Codes from an authenticator app and codes or links sent by email (through the test mailbox) work; codes sent by text message do not.
- **Security, compliance and accessibility results are indications.** The security checks and the security assessment are a passive, read-only look from outside, not a penetration test: they send no attack text and find configuration problems, not every weakness. A report never says an application is secure. Compliance shows coverage, not certification. Automatic accessibility checks find many problems, not all.
- **Device farms were tried only against a stand-in**, not a real BrowserStack, Sauce Labs or LambdaTest account.
- **The AI savings were measured with stand-in AI models.** How much they save, and that tests stay as good, is checked on your own apps with `node scripts/eval.mjs --compare --warm`, which uses your AI model and costs money.
- **Timings depend on the computer and network.** Speed and load checks are quick signals, not capacity tests.
- **A server can have tests switched off.** When nothing on a server can run tests (no worker), **Run**, **Explore again**, **Start exploring** and **Describe it** say so and are disabled, the setup checklist does not tick "Tests run on this server", and the API refuses such requests (409) instead of queueing work that never starts. Writing, importing and reviewing tests still work; imported tests are saved and marked as not run.
- **Pipeline files and the GitHub and Jira connections were tested against stand-ins**, not live services.
- **Names in a release sign-off are typed.** The decision dialog asks for a name; **Activity** records which account made the decision.
- **The platform sends no email to people.** Invite and password reset links are made by an owner and passed on by hand. (Alerts can go to email when your admin set up a mail server.)
- **A test has no duplicate or delete action.**
