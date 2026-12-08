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
