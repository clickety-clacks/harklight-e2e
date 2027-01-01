# harklight-e2e

Harklight's end-to-end runner. It starts real Harklight Servers, drives the real clients against
them (the Agent, the Web client, the iPhone and iPad app, the app's networking library, Tightbeam's
gateway), and merges every leg's results into one report.

The runner lives here. The tests themselves live in each part's own repository, behind one entry
point, so each part's tests run from that part's own version.

## Contracts

| | Contract | Where |
|---|---|---|
| C1 | `stack.json` and the stack fixture's verbs | `scripts/e2e-stack/README.md` in harklight-server |
| C2 | The suite entry point `e2e/run --stack <stack.json> --select <areas\|all> --out <dir>` and the `result.json` it writes | [`contracts/C2-entry-point.md`](contracts/C2-entry-point.md), [`contracts/result.schema.json`](contracts/result.schema.json) |
| C3 | The area names every suite and every `e2e/areas.toml` uses | [`contracts/C3-areas.md`](contracts/C3-areas.md), [`contracts/areas.json`](contracts/areas.json) |
| | The supported API versions and the last released client of each | [`contracts/api-versions.md`](contracts/api-versions.md), [`contracts/api-versions.json`](contracts/api-versions.json) |

## Which builds a run uses

A run is described by one version per part: `server`, `agent`, `web`, `app`, `hosted`, `tightbeam`,
`pack`. Every part defaults to its current release; a run overrides one or more parts with a
candidate.

- **Current** is the release marked latest on GitHub. **Previous** is the release before it.
  Both are read live from GitHub by [`lib/window.mjs`](lib/window.mjs), never from a list kept in a
  file. It is the same rule Tightbeam's compatibility check uses.
- [`lib/fetch.sh`](lib/fetch.sh) downloads a release file and checks it against that release's
  `SHA256SUMS`.

```
node lib/window.mjs server            # [previous, current] of the Server
lib/fetch.sh agent current /tmp/agent # download and checksum the current Agent for Linux
```

## When runs happen

- A **full** run, simulator legs included, before every release of any part.
- A **targeted** run on major changes (the owner reads it before merging; it is never a required
  check) and before turning on a major item's feature flag.
- Otherwise in the **background**, never blocking merges, commits or test deploys.

Runs start only by manual dispatch or on a schedule. Pull requests to this repository start no e2e
workflow, and the workflows hold no secrets. This repository's runs use only GitHub's standard hosted runners; Hosted's private leg runs from
its own repository.
A failing leg reports its failure and the other legs carry on.

A Server release run also runs, for every API version the Server supports, that version's last released clients
against the candidate ([old-client cells](contracts/api-versions.md)). They are report only: listed in the report and
the summary, not counted in its verdict.

## Starting a run

**Prerelease run.** From this checkout, with GitHub CLI access to both repositories, run:

```sh
lib/full-run.sh run
lib/full-run.sh run --candidate server=v0.2.66 --candidate app=feature-branch --out report
lib/full-run.sh run --select full --candidate app=feature-branch
```

The command starts fresh isolated test stacks. It uses the highest numbered Hosted `prod-N` tag,
the Server release in that tag's production lock, the Web bundled in that Server, and the current
public TestFlight App. Agent, Tightbeam and pack default to their current releases. Use
`--candidate part=build[,part=build...]` to override any part. Repeat the option to supply more
overrides. `--change` and `--flag` label the run in the report.

By default the command runs all Hosted journeys, including agent-first signup (no-card and card checkout), iPhone and iPad, alongside the public
Linux suites, the App library suite, and their applicable compatibility and upgrade cells.
App release owners use `--select full` to also run the standalone public iPhone and iPad suites
and their version cells.
Both modes wait for both workflows even if one fails. The command prints both run links and the merged summary, writes
`e2e-report.json` and `summary.md` to `--out` (default `report`), and exits 0 for a pass or 1 for a fail.

For automation that resumes after the workflows finish, `run --dispatch-only` returns the two run IDs as JSON
immediately after dispatch. Once both runs finish, use `lib/full-run.sh merge <public_run> <hosted_run> report --prerelease`
to include the Hosted simulator journeys in the verdict.

**Public workflow only.**

```
gh workflow run e2e.yml -R clickety-clacks/harklight-e2e -f candidate=server=v0.2.47 -f select=full
```

| Input | Meaning |
|---|---|
| `candidate` | The builds under test, as `part=build` pairs separated by commas. Server, Agent, Tightbeam and pack take a release or pre-release tag (`current` and `previous` also work). The Server and the Agent also take a commit or branch, which the run builds itself: the Server once with its own `scripts/build-package.sh` (every Linux leg uses that file), the Agent as its release workflow packages it, for each platform a leg uses. Web and the app take a commit or branch. Every part not named is its current release |
| `select` | `full`, `prerelease`, `all`, or a comma-separated list of [areas](contracts/C3-areas.md). `full` also runs the version cells B and C of every part under test ([C2](contracts/C2-entry-point.md#version-cells)). `prerelease` omits the standalone iPhone and iPad legs from that matrix. `all` runs every area in cell A only. In a targeted selection, `suite:<name>` runs that suite whole (`suite:ios-iphone` also asks for its simulator journeys) |
| `change`, `flag` | The pull request, commit range or feature flag the run is for; recorded in the report |

**Background runs.** `watch.yml` runs every hour. For each of the Server, Agent, Web and app whose `main`
has merges since the last background run, it maps the changed paths to areas with that repository's
`e2e/areas.toml` ([`lib/areas.mjs`](lib/areas.mjs)) and starts one targeted run of those `main` commits. A path
no map covers runs that repository's own suite whole (the Agent's for the Server), and the run's name says which
path it was; documentation-only changes start nothing. A tick that finds another e2e run queued or in progress starts nothing, and the next tick picks the
merges up. No other repository's checks wait on it. An Agent given as a commit is built by the run itself.

The same tick watches this harness's `main`. Changes under `suites/<name>/` select
`suite:<name>` (including `suite:tightbeam` and `suite:people-relay` for their adapters).
The shared `suites/c2.py` writer selects its adapter consumers. Shared runner, watcher,
workflow and JSON contract changes select `suite:progress-steps`, exercising PS-01 through
the existing stack, leg and report path. Tuple resolution changes also select `suite:tightbeam`
and `suite:people-relay` to exercise external adapter source selection. Mac build helper
changes select `suite:app-lib`.
Documentation, the separate performance workflow and the Server growth check (below) select nothing. This selection is
in [`lib/watch-selection.mjs`](lib/watch-selection.mjs); it never requests a full release matrix.

Background dispatches pin `harness_ref` to the compared harness commit. Every harness
checkout and local suite uses that commit, recorded as `harness_commit` in the tuple and
as the report run's `commit`; `workflow_commit` identifies the workflow definition separately.
The `watch harklight-e2e@<base>..<head>` run-name range is the harness cursor, alongside
the existing component cursors. The first tick without a cursor compares only the latest
commit with its first parent. A completed background attempt consumes its named range,
including failed attempts; busy ticks consume nothing. Docs-only ranges produce no run
and are compared again with the next executable change. No run completion triggers another
run: only new source changes at a later hourly tick do.

Background run names put `e2e watch <repo>@<base>..<head> ...` first, with all five
repositories' ranges before any unmapped-path note, selection or candidates. The ranges
therefore survive GitHub's 512-character title truncation; the cursor stays entirely in
run names. Manual runs keep `e2e <select> <candidate> <change>`. Older background names
remain readable, though ranges already truncated from them cannot be recovered.

**A full run with Hosted.** Hosted's leg runs from its private repository, so an agent with its own GitHub
access starts both runs and merges them; the public workflows hold no token:

```
lib/full-run.sh start --candidate server=v0.2.47 --select full   # prints {"public_run", "hosted_run", "hosted_server"}
lib/full-run.sh merge <public_run> <hosted_run> report           # once both have finished: report/e2e-report.json
```

A Hosted candidate is a branch or tag of harklight-hosted; Hosted's leg runs as that ref. `start` also reads the Server version Hosted production runs and passes it as the `hosted_server` input, for
the Web's cell B. `merge` adds Hosted's rows as leg `hosted`, and the Web journeys it ran on the Hosted stack as
leg `hosted-web` (listed as absent when the Web under test has no journeys yet, as an older bundled Web).
For a Hosted run selecting all journeys or `enroll`, the same artifact holds
`hosted-ios-iphone/result.json` and `hosted-ios-ipad/result.json`. The combined report shows each
device's sign-in and sign-out results, with the app, Hosted fixture, and Server revisions recorded
by the suite. Missing manifests or journeys are visible in the device's leg. These legs are report-only.

What a run does:

1. **resolve** works out the tuple (`tuple.json`) and the legs.
2. Each Linux **leg** runs on its own runner; the Mac legs share one (below). It downloads the Server and Agent and checks them against their
   `SHA256SUMS`, takes the stack fixture from the Server candidate under test when its package carries one, else from the
   Server release marked latest (or the Server's `main` until a release carries it), starts a stack, runs the leg's suite through its
   [entry point](contracts/C2-entry-point.md), and stops the stack. Each leg's tests come from the
   version of that part under test (for the Web bundled in a Server, the Web commit that Server
   release names), or from `main` while that version has no `e2e/run`.
   The Linux legs:

   | Leg | Runs | Tests from |
   |---|---|---|
   | `agent` | The Agent suite (`e2e/run`). Its real Claude Code journeys (AG-20, AG-21, AG-21b) run only where a `claude` CLI and the test Claude key (`$TB_E2E_KEYS/claude`, kind `api_key`) are present; AG-21b uses the Claude Code plugin at `HARKLIGHT_E2E_CLAUDE_PLUGIN_REF` (default `main`), recorded in the leg's note. Its Check A machine-name journey (IN-01f) runs where the runner has the private file `$TB_E2E_KEYS/check-a-hosts`, naming the organisation's machines one per line; the names never go in this repository, a log, a commit or a PR. Without the file IN-01f reports `not_run` and the leg's note says why | harklight-agent |
   | `web` | The Web suite in Chromium (`e2e/run`) | harklight-web |
   | `upgrade` | The Server's release history check: published 0.1.49, upgraded through 0.2.16 to the Server under test, then the bundled Web reads the upgraded history; and customer-reference Check A on the exact package under test: a clean receipt bound to its SHA-256 and source commit that publish accepts, a planted internal reference that Check A blocks and publish refuses, final publication notes that pass while a planted private address in them is blocked, and, when the runner supplies the organization's machine names in the private file `$TB_E2E_KEYS/check-a-hosts` (passed to it as `HARKLIGHT_E2E_PRIVATE_HOST_NAMES`), a candidate carrying them that Check A blocks, reporting each name ([adapter](suites/upgrade/run)) | harklight-server `scripts/history-continuity`, `scripts/verify_customer_boundary.py` |
   | `tightbeam` | Tightbeam's named compatibility scenarios against the Agent and Server under test; a full run also runs its long scenarios (direct-sends, beside the other Agent of the support window; shared-feed; and decision-relay where the harness has it), one row each ([adapter](suites/tightbeam/run)) | tightbeam `compat/harklight` |
   | `people-relay` | Tightbeam's packaged people relay, with the Agent it bundles, against the Server under test: shared and group messages, revisions, answers, Chat and replay ([adapter](suites/people-relay/run)) | tightbeam `packaging/smoke/named-relay` |
   | `guidance` | The Server's guidance check: fails when agent-facing Server code changed and its guidance did not ([adapter](suites/guidance/run)) | harklight-server `e2e/guidance-check` |
   | `mixed-version` | Clients of different API versions on one stack and one account, with Seen (viewed) switched on (MV journeys, [suite](suites/mixed-version/run)) | this repository |
   | `mixed-version-seen-off` | The same journeys on a Server with its default settings, Seen off (MV-01..MV-04) | this repository |
   | `progress-steps` | The Agent sends and updates a planned Progress bar; each new report carries the plan's current step and the revision of its own save, earlier stamps stay, a plan-only edit stamps nothing (PS-01, [suite](suites/progress-steps/run)) | this repository |

   The Mac legs, one after another on standard `xcode-27` runners: the other Mac legs together in one job
   and the iPad leg in a job of its own, the two jobs one after the other (in either order), so a run holds one
   of the organisation's few concurrent macOS runners at a time and no job nears GitHub's six-hour job limit (a failing leg reports and the next one runs):

   | Leg | Runs | Tests from |
   |---|---|---|
   | `app-lib` | The app's networking and data library against a real Server, no simulator | harklight-app |
   | `ios-iphone` | The app on an iPhone simulator | harklight-app |
   | `ios-ipad` | The app on an iPad simulator | harklight-app |

   Server release packages are Linux builds, so the Mac legs run a Server built on a Mac from the commit of the
   Server under test ([`lib/build-server-macos.sh`](lib/build-server-macos.sh)). It is built once per commit and
   cached (a build job runs only for a commit with no cached build), and shared by the Mac legs; `stack.json` records the commit instead of a package
   sha256. The Agent is its released macOS build. The app suite builds the app for the simulator itself,
   unsigned. For the app, "current" is the tip of the `public-testflight` branch.

   The `upgrade`, `tightbeam`, `people-relay` and `guidance` legs run existing checks unchanged through a small adapter in
   [`suites/`](suites) that writes their results as `result.json`. Those checks start their own
   Servers (the guidance check needs none), so the runner starts no stack for them.
3. **report** merges every leg into `e2e-report.json` and `summary.md` (the run's summary page), in
   the `e2e-report` artifact. A leg whose repository has no suite yet is listed as `absent`, and a leg in
   which no test matches the selection as `not_run`; neither is counted. The summary marks each part as tested only when a leg that exercises it
   ran at least one test.

The report job ends red when the run did not pass. Nothing else depends on it: these workflows are not
required checks anywhere.

### Agent-first signup coverage

Hosted's customer journeys run the real Agent with `setup --hosted <site> --new-account`,
create a new account from its printed link, and require the web inbox to open without
Connect your agents or a separate Connect click. They send a first message through
the enrolled Agent and check its text and connection name in the inbox. Both normal
signup modes run: no card and card checkout with terms. The existing signup-first
and explicit Agent Connect journeys still run alongside them.

For a coordinated candidate before release, pass both source heads:

```sh
lib/full-run.sh run --candidate hosted=<hosted-ref>,agent=<agent-ref> --out report
```

The Hosted journeys live in `e2e/journeys/h06-signup-trials.spec.ts` in the private
Hosted repository and are selected by `hosted-onboarding` or `enroll` as well as
the full prerelease run.

### Self-hosted owner signup and sign-in

The public workflow runs `suites/selfhosted-signin/journey.mjs` first, before
client suites, for `full`, `prerelease`, `all`, `enroll` and `install` runs. It
extracts the exact Server package under test, bootstraps a fresh private state
with an HTTPS web address, starts that package and drives Chromium with a
resident virtual passkey. The owner creates an account, reaches the inbox,
signs out, sees normal sign-in, and signs in again with the passkey. It also
checks that both create endpoints refuse a claimed owner. SH-01 uses no owner
sign-in code; on a Server that prints a setup link, SH-04 does. The `leg-selfhosted-signin` artifact retains the journey result and Server
log; its result is counted in the standard report and paired prerelease verdict.
For published Server releases older than v0.2.74, the report lists SH-01 as
inapplicable. The other signup and sign-in journeys still run, and Server
commit builds still have to pass SH-01 even if their version has yet to be bumped.

The same journey then runs SH-02 on a Server that has the Activity page: after a
refused one-time code, a passkey sign-in and a priority level change, the page
and the saved copy show each with its time, person and address, and a second
person, signed in but not an administrator, is refused both. A Server without the
page leaves SH-02 out and says so in the result's `note`.

SH-03 then restarts that Server with `ATTENTION_SERVER_PEOPLE=1` and, with no
further restart, has the owner invite a person who joins in a second browser with
their own passkey, cancel another invitation, give and remove the administrator
role, and name an unnamed person. The owner then locks that person out, which
must stop their browser, passkey, a signed-in app and a connected agent at once,
lets them back in, locks them out again and deletes their account. A Server that
cannot do all of that is reported as inapplicable.

SH-07 then restarts the Server with people, shared messages and groups switched
on, puts the owner and the second person in its organization, signs an app in for
the owner and connects an agent that sends it messages. With sign-in on, each of
the app's keyed writes (acknowledge, reply, answer, the alerts setting, a shared
chat reply and answer, and creating, renaming, inviting to and muting a group) must
answer 200. The same request again with the same Idempotency-Key must return the
same result marked `Idempotent-Replayed`, and another body under a used key
must be refused with 409. After another restart the app sends fifteen keyed writes at
once, as reconnecting devices do, while 30 agents and 30 apps each open a new
connection. Every write must succeed and replay, and every connection must be
answered; the row reports the slowest connection. The row reports the
Server's peak resident memory but does not judge it. A Server without shared
messages and groups runs the rest and says so.

SH-07 also checks Chat reply correlation. A second app is signed in for the
owner, and with both apps' change streams open the first app sends a Chat reply
by key on an ordinary chat and on a shared chat. The key must come back as the
entry's `client_operation_id` in the POST result and its replay, on the sending
app's live change stream and when it reconnects from the same position, in its
change batch and in the chat's history. The second app's stream, batch and
history, the owner's browser and the agent must carry no `client_operation_id`.
Both chats are then answered; the history and batch reads repeat after the
restart and after a start with `ATTENTION_SERVER_PARK_CLOSED_CHATS=1`, which
parks the closed chats. A Server whose reply result has no `client_operation_id`
leaves this part out and says so.

SH-08 then has two agents send requests in an agent session and reply in their
chats while the owner's app reads part of one chat and all of another, receives
replies after a read, and answers a request. On a Server with shared messages, a
shared chat is also partly read and then closed by its sender. After each step the
app's unread reply count, newest reply, reply row and reply row level must match
the chat's entries. The change feed must bring an earlier client to the same unread
counts, and a restart must rebuild the same list. The normalized list (order,
reply rows, unread counts and inbox counts) is saved as `chat-ranking.json` in the
leg's artifact so two Server builds can be compared.

SH-09 runs one set of steps twice, first with chat parking off
(`ATTENTION_SERVER_PARK_CLOSED_CHATS=0`, the opt-out) and then with
`ATTENTION_SERVER_PARK_CLOSED_CHATS=1` and `ATTENTION_SERVER_PARK_CLOSED_CHATS_AFTER_MS=0`.
With parking on, the Server moves closed, fully read chats out of memory a second
after it starts. Each time a second person joins the organization, and an agent
sends five requests that get replies and answers. Three are fully read, one keeps
an unread reply, and one is shared with the second person and fully read by both
people. After a restart the owner's app and the second person's browser read every
chat. Then come a late person reply, an agent reply, a repeated answer (refused),
a read position moved back and the second person's late shared reply. The change
feed resumes from before those writes, and after another restart nothing must
differ. Then the second person's account is deleted and the Server restarts once
more. Entries, read positions, unread counts, reply rows, order and feed changes
must be identical with parking off and on. The person attaches a file to one
chat, and the agent attaches a file and sends a reply too large to keep inline
(about 2.7 MB) on another. After every restart each file is downloaded and its
sha256 checked, and the large reply is read back whole. Among the late writes, the
agent also sends a reply too large to keep inline to a parked chat that had none,
and it must read back whole after it is written, after a restart and after the start
with parking off. Before the first restart
the pass also makes keyed writes: an acknowledge, a reply, an answer, the alerts
setting, a shared chat reply and answer, a group, an agent reply and the second
person's reply. Parking also moves write receipts out of memory. After the first
restart, after the second, and after the account deletion, each write is sent
again with its key and must return its first result, marked replayed. After the
second restart another body under a used key must be refused. The agent's side is checked too.
Before the first restart the agent takes a delivery baseline and confirms (hands
on) everything it is served except on one chat. With parking on, the closed chats'
agent-feed entries then leave memory. After the restart the agent reads its feed
from its saved cursor and takes a fresh baseline, which must serve nothing it
confirmed, and a retry of its first baseline page must still serve the chat it
never confirmed. On the person's turn with a file, the agent also reports using
the file (a file-use report); after the first restart with parking on, after a
later restart and after the start with parking off, the agent must read the
report back on that turn and download the file with the same sha256. A further
chat, in a conversation of its own and with no agent reply, has a person's turn
with two files; the agent takes it from its feed, hands it on and reports one
file as used only and the other as transferred only. Each report must read back
on the turn as given, right away and after every restart. Then the person answers,
so the next start with parking on leaves that chat on disk and must still come up. It then replies and reports a result by key on a parked chat
and confirms what its feed serves next. After each later restart, and after the
start with parking off, its feed from the saved cursor and a fresh baseline must
be unchanged. All of this must match between parking off and on. Each pass ends with a
start with parking off, after one with it on. Both passes are saved as
`chat-parking.json`. Nothing outside the Server shows whether a chat is parked,
so the row relies on the parking rules and the first look a second after start.

SH-10 starts the same store without `ATTENTION_SERVER_PARK_CLOSED_CHATS` at all,
as a packaged Server runs by default from v0.2.105 (only
`ATTENTION_SERVER_PARK_CLOSED_CHATS_AFTER_MS=0` is set, so a chat need not wait
a day). An agent sends a request and 32 replies of about 1 MB each, every one
kept inline; the person reads them all, replies and answers, and the agent
confirms its feed. The Server then starts once with the opt-out and once
without the setting: both times the chat must read back exactly as written
(each reply checked by sha256), and so it must after a late person reply and
another start without the setting. Since parking shows nowhere else, the
Server's resident memory right after each start is the evidence: without the
setting it must be smaller by at least a quarter of the chat's 30 MiB. Both
figures are saved as `chat-parking-default.json`. Against a published release
before v0.2.105 the row is reported as inapplicable.

To run just the journey against a local package:

```sh
cd suites/selfhosted-signin
npm ci
npx playwright install --with-deps chromium
mkdir -p /tmp/owner-journey-result
node journey.mjs /absolute/path/to/harklight-server-package.tar.gz /tmp/owner-journey-result
```

## Server memory growth (nightly)

[`server-growth.yml`](.github/workflows/server-growth.yml) runs
[`suites/server-growth/run`](suites/server-growth/run) every night against the current Server and
Agent releases, and on dispatch against any released Server (`server_tag`, for example `v0.2.96`)
and Agent (`agent_tag`). It catches a Server whose memory balloons when every client reconnects at
once and the apps write, which a small store does not show: Server v0.2.96 copied its whole
in-memory state into a worker for every app write that carried an Idempotency-Key, and v0.2.97
fixed it. It is not an e2e leg: the e2e workflows and the hourly watcher do not run it.

It downloads the Server and the Agent with `lib/fetch.sh` (checked against each release's
`SHA256SUMS`), brings up the Server with the stack fixture that package ships, and enrols every
device and agent for real.

**The store** is synthetic but shaped like a busy production account, and is written through the
API by the Server under test with sign-in on (so the cursors the devices hold stay valid):

| | |
|---|---|
| Busy person | 1,040 items from one agent (bodies around 160 bytes), 250 of them with a chat of 30 entries (7,500 entries, person and agent turns), a third of the items marked seen, 6 devices |
| Four light people | 70 items each, one device and one agent each |

On a standard hosted runner seeding takes about 12 minutes (25 on v0.2.96) and a whole run 15 to 35 minutes.

**The burst.** Ten devices and five agents reconnect at the same moment. Each device runs a full
sync of the change feed from its cursor (up to about 4.5 MB), opens the streaming feed and reads its
inbox, profile and settings. Each of the busy person's six devices also sends three writes with an
Idempotency-Key, two acknowledges and a reply: 18 keyed writes. Each agent catches up with the
released Agent (`read --all-sessions` from its cursor, then `messages`). The keyed writes are what
matters: the same burst without them does not show the v0.2.96 growth.

One burst runs the moment the restarted Server listens; it is recorded but not judged, because
start-up has its own peak (about 100 MiB above rest). Then three **warm bursts** run on the same
Server, each after 20 seconds at rest.

**What is measured.** The Server's `beam.smp` process (the one whose environment names the
stack's Server folder) is read from `/proc` every 20 ms: resident memory, anonymous memory, the
kernel's peak and CPU time (`measure/rss.tsv`). Before each warm burst the resident memory at rest is
recorded and the kernel's peak is reset (`5` written to `/proc/<pid>/clear_refs`); after it the peak
is read. Per burst: **rest**, **peak**, **growth** = peak - rest, CPU seconds and duration.

**The bound.** The check fails when any warm burst grows the Server by more than **300 MiB**
over its rest. That is its only limit; the highest absolute peak is reported as data. It also
fails, without judging memory, if a full sync or a keyed write in a burst was not answered 200,
since the burst then did not happen. For reference, on a standard hosted runner Server v0.2.96 grew
934 to 1,152 MiB in warm bursts and v0.2.97 81 to 160 MiB; in a one-CPU guest v0.2.96 grew 527 to
625 MiB, and v0.2.97 and v0.2.98 60 to 170 MiB.

**Reading a run.** The run's summary page shows a table of the bursts (rest, peak, growth, CPU
seconds, and how many syncs, writes and agent reads were answered) and PASS or FAIL. The
`server-growth` artifact holds `result.json` (C2 shape; the numbers are under `growth`),
`summary.md`, `requests.json` (every request of every burst with its status, size and time),
`measure/rss.tsv` and `seed/rss.tsv` (the memory samples), the Server logs and the fixture log.
A scheduled run that fails shows as a failed workflow run.

To run it by hand on Linux (Python 3.12, `openssl`):

```sh
lib/fetch.sh server v0.2.97 /tmp/sg && lib/fetch.sh agent current /tmp/sg
tar -xzf /tmp/sg/harklight-agent-*.tar.gz -C /tmp/sg
suites/server-growth/run --server-package /tmp/sg/harklight-server-0.2.97-linux-x86_64.tar.gz \
  --agent /tmp/sg/harklight-agent-*/harklight-agent --out /tmp/sg/out
```

`--scale 0.05` writes a twentieth of the store, to try the suite out quickly; the bound is set for
the full store.
