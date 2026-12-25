# C3: area names

One list of functional areas, shared by every Harklight repository. A change to the Server's
chat code selects the `chat` tests of every suite, so every suite and every `e2e/areas.toml` uses
exactly these names. The machine-readable copy is [`areas.json`](areas.json); the two always match.

| Area | What it covers |
|---|---|
| `enroll` | Self-hosted owner account creation and passkey sign-in; enrolling people, devices and agent senders; owner approval; invitations; sign-in links and codes; revocation |
| `send` | An agent sending messages: FYI, request, choices, written reply, sender grants |
| `answer` | A person answering a request: choices, written replies, answer forms; the agent receiving the answer and recording its result |
| `chat` | Chat on a message, in both directions; the chat window and its closing |
| `feed` | The change feed and its cursors: catching up, reconnecting, expiry, supersession and closure as clients see them |
| `files` | Attachments, in both directions |
| `inbox` | What a person's inbox shows: ordering, Seen, dismiss, item detail |
| `fyi-progress` | FYI messages and Progress messages, including progress updates on the same item |
| `focus-priority` | Focus modes and priority levels, and what they change for a person |
| `push` | Push alerts: what reaches the push service, routing, and the alert text |
| `shared-groups` | Shared messages and groups |
| `mcp` | The Agent's MCP tools |
| `hosted-account` | Hosted accounts: sign-up, sign-in, sessions, account settings |
| `hosted-billing` | Hosted billing, payment notices and expiry messages |
| `hosted-onboarding` | Hosted onboarding: welcome, first agent, phone setup, invite requests |
| `upgrade` | Moving from a previous release to the candidate with data intact: Server store, Agent state, Web bundle, app over the public build |
| `install` | Installing a part from its published package |
| `tightbeam` | Tightbeam talking to Harklight through its gateway: the compatibility scenarios |
| `people-relay` | Tightbeam's optional people relay: an agent's shared and group messages to people, their answers and Chat coming back |
| `guidance` | Agent-facing code changing together with the guidance agents read about it (skills, the last-updated date) |
| `api-version` | The API version a client declares and the Server applies: resolving it, the version on every reply, and clients of different versions on one account ([api-versions.md](api-versions.md)) |

## Rules

- A selection (`--select`, see [C2](C2-entry-point.md)) is `all` or a comma-separated list of these names.
- Each test names the areas it covers, in whatever way its framework allows (a Playwright tag, an
  XCTest plan, a test-name prefix), and reports them in its `result.json` row.
- Each repository maps its file paths to these names in `e2e/areas.toml`:

  ```toml
  [areas.chat]
  paths = ["lib/attention_server/client_api/agent_writes.ex"]

  [areas.upgrade]
  paths = ["lib/attention_server/store/**"]
  major = true              # paths behind a "major change" criterion

  [major]
  paths = ["docs/client-api-v2.md"]

  [ignore]
  paths = ["**/*.md", "docs/**"]
  ```

- `[ignore]` decides selection: an ignored path selects no tests. `[major]` and `major = true` decide
  only whether a change counts as major. A path can be both: a change to `docs/client-api-v2.md` runs
  no tests by itself but is still flagged as a major change.
- The list only grows. A name is never renamed or removed; a new area is added by a pull request to
  this repository that changes this file and `areas.json` together.
