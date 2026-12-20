# Local execution runner: manual verification on real computers

The automated tests run on Linux, and the real-machine workflow runs on GitHub's machines (Windows Server, not Windows 10 or 11 desktop). Neither proves the runner on a person's own PC or Mac. This checklist does. Run it on each of:

- a Windows 11 PC (x64),
- a Windows 10 PC (22H2, x64),
- a Mac with an Apple chip (macOS 14 or newer),
- an Intel Mac (the newest macOS it can run).

If the build you are checking does not have a part, write "not in this build" and move on.

The update steps need the update-signing key: without it no runner updates itself, and those steps are "not possible in this build".

Expected results describe the design. If what you see differs, that is a finding: write down exactly what you saw.

## What GitHub's machines already proved, and what they did not

The real-machine workflow (`.github/workflows/runner-matrix.yml`) installs and runs the runner on GitHub's hosted machines: Windows Server 2022 and 2025 (x64), macOS 15 on an Apple chip, macOS 15 on Intel, and Ubuntu. Results are in `PROGRESS.md` with run ids. On those machines it has shown: the unattended install, the runner coming online, a web test and an API test run on it, a stop and a restart on the credential it saved in DPAPI or the Keychain, a forced credential renewal, revocation (the runner stops with exit code 3), an uninstall that leaves nothing, plus the platform's Mac package installed with `installer -pkg`, and the `.pkg` and `.dmg` builds (unsigned). The runner starts Android's adb server in the temp folder, because adb's server keeps running in the folder it was started from and Windows cannot delete a folder that is a running program's current folder; the uninstall leaves nothing on Windows Server 2022 and 2025. Steps 36 and 36a matter most on a real Windows PC.

It does **not** prove: a Windows 10 or Windows 11 **desktop** (GitHub's Windows machines are Windows Server, with no signed-in desktop user, no SmartScreen and no tray), the windowed installer and the tray menu, start at sign-in after a real sign-out and sign-in, sleep and wake, a network change, antivirus products, Gatekeeper and "Background items added" on a real Mac, or a person's own Chrome or Edge profile. Those are this checklist's job.

## Before you start

You need:

- [ ] A platform with the build you are checking, set to `EXECUTION_MODE=runners`. Use a test deployment unless the release has been approved.
- [ ] Person A: an account that can run tests in a project (a tester account is the important case). Person B: a second account in the same project, with no runner set up.
- [ ] A test project with **throwaway test accounts only**. A run's test accounts reach the computer of the runner it runs on. Never use real customer credentials for this.
- [ ] In that project: an approved Playwright web test against a public site that signs in with a test account and takes at least one minute, a short API test, and (if the project has one) a code script.
- [ ] On the computer: a normal user account, not an administrator, signed in. Note whether Node.js, Google Chrome and Microsoft Edge are installed. For the Windows 11 PC and one Mac, use a computer without Node.js.
- [ ] A way to take screenshots, and a stopwatch.

Never paste the enrollment code, the runner credential or any test password into the record, a chat or a ticket. Before sharing a log, search it for the test account's password and for the pattern below, and remove what you find.

Credential and code pattern (used in several steps): `ait[ge]_[A-Za-z0-9_-]{40,}`. It matches a real enrollment code (`aite_…`) or runner credential (`aitg_…`), not the short prefixes inside the program files.

## What to record

Copy this block once per computer and fill it in.

```
Date:
Platform address and version:
Runner version (Settings, Your runner, Details):
Computer: OS edition, version and build:
Processor (x64, Apple chip, Intel):          Memory:
Node.js installed before:   Chrome:   Edge:   Antivirus product:
Account type (standard or administrator):
Download file name, size and SHA-256:
Time from download to "connected":

Step | Result (pass, fail, not tried, not in this build) | Time | Screenshot | Exact text when wrong
```

Get the SHA-256 with `Get-FileHash <file>` (PowerShell) or `shasum -a 256 <file>` (Terminal). Get the OS details from Settings, System, About (Windows) or `sw_vers` and `uname -m` (Mac).

## Windows 11 (then repeat on Windows 10)

### Set up your runner and download

1. [ ] Sign in to the website as person A. Open **Settings** and find **Your runner**. Expected: it says **Not set up** and offers **Download for Windows** (under **For another computer?** you can choose another system and processor). Record the wording.
2. [ ] Download it. Expected: one file, `AITestingRunnerSetup.exe` (a zip only when the platform's Windows program is signed or not built; record which). Record the name, size and SHA-256. The page then says what to do and "Waiting for the computer to connect", with the time until which the one-time code works.
3. [ ] Expected: there is nothing to unzip. The runner files, `runner.json` and `runner.enroll` (the one-time code) are inside the program, and there is **no** `runner.token`.

### Install

4. [ ] Double-click `AITestingRunnerSetup.exe`. Expected: "Windows protected your PC" (the program is not signed). Choose **More info**, then **Run anyway**. Screenshot it. Record any antivirus warning.
5. [ ] The setup window lists six rows (Node.js, runner files, test tools, browser, extras, connection). Record each row's state. On a computer without Node.js, expect the Node.js row to download it (a Windows download never carries its own Node.js).
6. [ ] Check the options. Expected: **Start the runner when I sign in** is ticked by default. Leave it ticked. Choose **Install and start**.
7. [ ] Expected: the window says the runner is running, and a tray icon shows a green dot with "Connected to <platform> as <name>". Record the time from step 4.
7a. [ ] At the end of setup, the computer check is printed. Expected: "ok  Runner files match this download (version ...)". Record it if it says "Runner files do not match this download".
8. [ ] On the website, **Your runner** stops waiting and shows the runner: **Online**, the computer's name and when it was last heard from. Open **Details**: Computer, System (Windows), Processor (x64), Runner version and the computer check. Record anything missing or wrong.

### Credential checks

9. [ ] In PowerShell, run:

    ```
    Get-ChildItem "$env:LOCALAPPDATA\AITestingRunner" -Recurse -File -ErrorAction SilentlyContinue |
      Select-String -Pattern 'ait[ge]_[A-Za-z0-9_-]{40,}' -List | Select-Object Path
    ```

    Expected: no result. `runner.enroll` is gone from the install folder, and no `runner.token` is there. The credential is kept in `runner.credential` in the install folder, protected with Windows DPAPI for this user (the search above finds no `aitg_` in it). Record the result.
10. [ ] Delete the downloaded file. Expected: the runner stays connected.
11. [ ] Reuse the code: on a second computer (or after the uninstall at the end), run the setup from the same download. Expected: a plain message that the code was already used, telling the person to download the runner again from Settings. Record it. (The same install, with its `runner.machine` file, may trade the same code again only while the code is valid and its first credential was never used.)
12. [ ] Download again (a new code), wait 31 minutes, then install with it. Expected: a plain message that the code has expired, and **Your runner** offers **Download again**.

### Background start

13. [ ] Close the setup window. Expected: only the tray icon remains, and the runner stays online on the website.
14. [ ] Lock the screen for two minutes. Expected: still online.
15. [ ] Sign out and sign in again. Expected: the runner starts by itself, hidden, with the tray icon; online on the website within about a minute (sign-in start is the default). Record the time.
16. [ ] Restart the computer and sign in. Same as step 15.
17. [ ] Put the computer to sleep for five minutes while the runner is idle, then wake it. Record how long until the website shows it online again.

### Run a test from the website

18. [ ] As person A, open the project, then **Test scripts**, choose the Playwright web test and choose **Run**. Expected: there is no choice of where it runs: every run person A starts goes to person A's runner. Start the run.
19. [ ] Live view: the run shows its phase moving through queued, offered, accepted, preparing, running; the runner's name; the start time; the current test and step; steps done; live log lines; screenshots as they arrive. Record how long the first live step took to appear.
20. [ ] Reload the page in the middle of the run. Expected: everything shown before is still there and new events keep arriving. Then open another page and come back. Same.
21. [ ] When it ends: the final report shows the result, counts, steps, screenshots, duration and where it ran (this computer). Record anything missing.
22. [ ] Search the runner's logs for the test account's password:

    ```
    Select-String -Path "$env:LOCALAPPDATA\AITestingRunner\logs\*.log" -SimpleMatch "<the test password>"
    ```

    Expected: no result. Also run the pattern search from step 9 on the logs folder: no result.
23. [ ] Run the API test. Expected: it runs and reports.
24. [ ] If the project allows a visible browser for a run, start one. Expected: a browser window opens on the desktop and closes at the end.
24a. [ ] **Secrets in the failure trace.** Make the web test fail once (for example, change its expected text in a draft and approve it on the test deployment), run it, and download the failure trace from the run's page. Search the zip's contents for the test account's password:

    ```
    Expand-Archive trace.zip -DestinationPath trace-out
    Get-ChildItem -Recurse trace-out | Select-String -SimpleMatch "<the test password>"
    ```

    Expected: no result (the password is replaced). Also open the trace in Playwright's trace viewer (`npx playwright show-trace trace.zip` on a computer with Node.js): it opens, and the typed value shows as masked. Record whether the viewer opened.
24b. [ ] **Priority.** While a web test runs, open Task Manager, **Details**: the `node.exe` and `chrome.exe` (or `msedge.exe`) processes of the run show priority **Below normal**. The computer stays usable. Record what you see.
24c. [ ] **A platform restart during a run** (test deployment only; the person running the platform restarts it). Start the one-minute web test, and restart the platform while it runs. Expected: the run carries on, finishes once, shows one result, and its log says it was handed over and picked up again. Record whether the test ran once or twice (the sample app's or the site's own logs show it).

### Stop

25. [ ] Start the web test again, and choose **Stop** on the website while it runs. Expected: the run ends as cancelled within about 20 seconds and the browser the run opened closes. It is never shown as passed.
26. [ ] Start it again, and choose **Stop the runner** from the tray menu while it runs. Expected: the run reports "The agent was stopped." within about 25 seconds, instead of waiting for the server to give up on it. Record what the website shows and how long it took. Then choose **Start the runner**.
27. [ ] Start it again and turn off Wi-Fi (or unplug the network) for two minutes, then turn it back on. Record what the website shows during and after, how the run ends, and when the runner is online again. It must never show an interrupted run as passed.

### Switches and who may use the runner

28. [ ] In **Settings, Your runner, What it may run**, turn off **Run code scripts**. Run a code script on this computer. Expected: refused before it starts, with a sentence saying why. Turn it back on.
29. [ ] Run a test whose address is `http://localhost:9` (nothing needs to listen there). Expected: refused, with a sentence, because a runner refuses private and local addresses by default. Turn on **Test private and local addresses** in **Your runner** and try again: the run is let through and fails to connect, which is expected. Switch it back off.
30. [ ] Sign in as person B in another browser. Expected: **Settings, Your runner** shows only person B's own runner (not set up), never person A's computer.
31. [ ] As person B, start a run in the same project. Expected: refused with "Set up your runner in Settings to run tests." and a link to **Your runner**. It never runs on person A's computer.

### Update

These need the person running the platform to publish a newer runner version.

32. [ ] With the update-signing key set, publish a newer runner version (this checks the signature). Expected: the runner finishes its current work, updates itself, and **Your runner** says it updated, with the old and new versions. Record the time it took.
33. [ ] On a test deployment only, publish an update whose signature does not check (for example signed with another key). Expected: the runner refuses it, keeps running tests on its version, and **Your runner** says to download the runner again.
34. [ ] Publish another version and, while **Your runner** shows it waiting, choose **Update now**. Expected: the button reads "Update asked for" and the runner updates between tests. Record how long it took.

### Remove and uninstall

35. [ ] In **Settings, Your runner**, choose **Remove this computer** and confirm. Expected: the tray shows "Access removed" and the runner does not restart; **Your runner** says Not set up. Record the wording.
36. [ ] From the tray menu, choose **Remove this runner from the computer** and confirm. Expected: `%LOCALAPPDATA%\AITestingRunner` is gone, there is no "AI Testing Runner" in the Startup folder (`shell:startup`) or the Start menu, and the stored credential is deleted.
36a. [ ] On a PC with Android tools (Android Studio or platform-tools, so `adb` works in a terminal): run `adb kill-server` first, then install, start the runner, wait until it is online, and uninstall. Expected: the install folder is gone and the uninstall says nothing is left; `adb devices` still works afterwards. If the runner fetched its own phone tools instead (a PC without them, and the runner's phone tools setting on), record whether `app\work\phone-tools` is left and what the uninstall said: a running adb server from that folder holds its own program file (a known limit, see `docs/features/runners/runner-installer.md`).
37. [ ] Check that no runner process is left:

    ```
    Get-CimInstance Win32_Process -Filter "name='node.exe'" | Where-Object CommandLine -like '*AITestingRunner*'
    ```

    Expected: no result. Sign out and in: nothing starts.
38. [ ] Install again from a new download, then uninstall without removing it in Settings first. Expected: **Your runner** shows it offline, with the steps to bring it back. Record what it says.

### Windows 10 differences to watch

Repeat steps 1 to 38. Record any difference in the SmartScreen wording, the tray icon, sign-in start, and the credential store (Windows 10 uses the same DPAPI through Windows PowerShell 5.1).

## Mac (Apple chip, then Intel)

### Set up your runner and download

1. [ ] Sign in as person A, open **Settings** and find **Your runner**. Expected: it offers **Download for Mac**. A browser cannot always tell an Apple chip from an Intel one; record what the **Processor** under **For another computer?** shows. Pick the one that matches `uname -m` (`arm64` is an Apple chip, `x86_64` is Intel).
2. [ ] Download it. Expected: one file, `ai-testing-runner-mac.pkg` (a zip only when the platform's Mac app is signed or not built; record which). Record the name, size and SHA-256.
3. [ ] Expected: there is nothing to unzip. The package holds the app, the runner files and this download's one-time code, and no `runner.token`.
4. [ ] Record the size shown on the button, if any: it shows when the download carries its own Node.js and test tools.

### Install

5. [ ] Double-click the package. Expected: macOS blocks it because it is not signed or notarised. On macOS 15 and newer: choose **Done** (never Move to Bin), open System Settings, Privacy & Security, scroll to Security, choose **Open Anyway** next to "ai-testing-runner-mac.pkg", confirm and sign in; Installer then opens. On macOS 14 and older: right-click the package, choose **Open**, then **Open**. Screenshot each warning.
6. [ ] In Installer choose **Continue**, then **Install**. Expected: no administrator password is asked (it installs for you only). Record how long it takes and the last message.
7. [ ] Expected: **AI Testing Runner.app** is in `~/Applications`. No question about starting at sign-in: the package always sets up the sign-in start.
8. [ ] Record any "Background Items Added" notification and its wording.
9. [ ] Expected: **Your runner** on the website says **Online**. Its **Details** show macOS, arm64 or x64, and the runner version.
10. [ ] In Terminal:

    ```
    ls ~/Library/LaunchAgents/app.aitesting.runner.plist
    launchctl print gui/$(id -u)/app.aitesting.runner | head -20
    ```

    Expected: the file exists and the service is running.

### Credential checks

11. [ ] In Terminal:

    ```
    grep -rlIE 'ait[ge]_[A-Za-z0-9_-]{40,}' ~/Library/Application\ Support/AITestingRunner
    ```

    Expected: no result. `runner.enroll` is gone and there is no `runner.token`. Open Keychain Access, the login keychain, and find the runner's item: service "Crowd4Test AI Studio runner", account = the runner's folder. Record its name; do not reveal its value.
12. [ ] Delete the package. Expected: still online.
13. [ ] Reuse the code and try an expired code, as in Windows steps 11 and 12.

### Background start

14. [ ] Quit Installer. Expected: still online (the LaunchAgent runs it).
15. [ ] Lock the screen for two minutes. Expected: still online.
16. [ ] Log out and log in. Expected: online again within about a minute. Record the time.
17. [ ] Restart and log in. Same.
18. [ ] Sleep for five minutes while idle, then wake. Record how long until it is online.

### Run, watch, stop

19. [ ] Do Windows steps 18 to 25 (run, live view, reload, final report, API test, visible browser, Stop from the website). For the log search in step 22 use:

    ```
    grep -rF '<the test password>' ~/Library/Application\ Support/AITestingRunner/logs
    ```

    Expected: no result. (A password typed into Terminal goes into the shell history. Use a throwaway one.)
20. [ ] Stop the runner while a test runs:

    ```
    launchctl bootout gui/$(id -u)/app.aitesting.runner
    ```

    Expected: the run reports "The agent was stopped." Record the time. Start it again by opening the app in `~/Applications` (or log out and in).
21. [ ] Do Windows step 27 (network off for two minutes during a run).
21a. [ ] Do Windows steps 24a and 24c. For the trace search use `unzip -o trace.zip -d trace-out && grep -rF '<the test password>' trace-out`.
21b. [ ] **Priority.** While a web test runs: `ps -o pid,nice,comm -ax | grep -Ei 'node|chrom'`. Expected: the run's processes show nice 10.
22. [ ] Open the app a second time while the runner is running. Expected: it shows the status and the end of the log, and offers "Leave it running" or "Uninstall". It never starts a second runner.

### Switches, isolation and update

23. [ ] Do Windows steps 28 to 34.

### Logs

24. [ ] After a day of use, record the sizes of `runner.log` and `launchd.log` in `~/Library/Application Support/AITestingRunner/logs`. Expected: each is rotated at about 5 MB, with at most three older copies (`runner.log.1` …).

### Remove and uninstall

25. [ ] Choose **Remove this computer** in **Settings, Your runner**. Expected: the runner stops and stays stopped until the next sign-in; it does not retry every hour. Check with `launchctl print gui/$(id -u)/app.aitesting.runner`.
26. [ ] Uninstall: open the app in `~/Applications` and choose **Uninstall**, or run `sh ~/Library/Application\ Support/AITestingRunner/runner-setup.sh --uninstall`. Expected: the LaunchAgent is gone (`launchctl print` says it cannot find the service), the plist is gone, the install folder is removed after asking, and the Keychain item is deleted. The shared Playwright browser cache is kept, and the setup says where it is.
27. [ ] Log out and in: nothing starts.

## After the pass

- [ ] Record the computer, OS version, the build, and the result of each section. Call a part "verified on a real machine" only if it passed.
- [ ] For each failure, file an issue with the record block, the screenshots and the log lines (secrets removed).
- [ ] Note anything the docs promise that was not true on this computer, so the docs can be fixed.
