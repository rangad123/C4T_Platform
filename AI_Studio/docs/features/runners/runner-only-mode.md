# Moved

See [runner-settings.md](runner-settings.md): one runner per person, set up in Settings and used for every run.

## Exploring in runners mode

With `EXECUTION_MODE=runners` the server still never opens a browser, and **exploring an application works**: the exploration
runs on the runner of the person who starts it, the AI staying on the platform. See [explore-on-runner.md](explore-on-runner.md).
These run on a runner the same way too: explorations started by a schedule or a deploy trigger (on the runner of the
person who made the schedule or the trigger), tests described in words, and agent runs; and exploring a phone app (on the phone attached to
the runner) and security assessments (their checks sent from the runner). Still refused there, with a sentence: recordings "on the server".
