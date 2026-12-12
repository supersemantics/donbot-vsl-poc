# Don-Bot × VSL: governing what agents do together

This fork of [Don-Bot](https://github.com/aegntic/don-bot) v0.6.0 adds a proof of concept from Super Semantics. It shows how **VSL** (VERBA Specification Language) can complement Don-Bot's own security and verification. VSL does not replace any of them: it adds governance at the level of a whole goal, and evidence that can be checked afterwards.

Everything new lives in [`vsl-poc/`](vsl-poc/). The only change to Don-Bot's own code is a small, opt-in addition to its push guard (see [Notes for Don-Bot maintainers](#notes-for-don-bot-maintainers)).

**See it first:**
- **[The architecture](vsl-poc/docs/ARCHITECTURE.md):** how a goal flows through Don-Bot, the VSL gate and the evidence, and [what was applied to Don-Bot](vsl-poc/docs/ARCHITECTURE.md#what-was-applied-to-don-bot), with a command to check each claim.
- **[The brief](vsl-poc/docs/brief.pdf)** (three pages) or **[the one-pager](vsl-poc/docs/one-pager.pdf):** the whole idea, in more or less detail.
- **[The sample report](vsl-poc/sample-report/report.html):** the verification report from a run of the seven scenarios below. Download it and open it in a browser.

[![Don-Bot × VSL architecture](vsl-poc/docs/architecture.svg)](vsl-poc/docs/ARCHITECTURE.md)

## What Don-Bot already does well

Don-Bot checks each specialist's work thoroughly, and this POC relies on that:
- isolated git worktrees per specialist
- the `oxc` code gate
- a serialised Writer Lease for merges
- System-One Jev
- the Decision Deck with owner turns
- the Rust `don-guard` sandbox

## The gaps this POC closes

1. **What agents change *together* is not governed.** Each specialist merges once its own checks pass. In the demo goal, one specialist lengthens login sessions, another lets support staff change user accounts, and a third writes tests. Each change passes on its own. Together they are a privilege change that no human ever saw.
2. **An approval should cover exactly what was approved.** If more changes land after an approval, the approval should not cover them.
3. **What happened should be provable afterwards.** Don-Bot's event log has no record kinds for merges or code-gate results, and its rows can be edited. So "did every merge into main pass the gates first?" can't be answered from the evidence today.

## How it works, built on Don-Bot's own parts

| Piece | What it does | Uses from Don-Bot |
| --- | --- | --- |
| **Policy pack** (`vsl-poc/policies/`) | A declared rule: if one goal's combined change touches authentication **and** authorisation paths, an independent human must approve that exact change before it merges. Loaded into [`@supersemantics/vsl-core`](https://www.npmjs.com/package/@supersemantics/vsl-core) Cluster constructs. | nothing; it's plain JSON |
| **Combined-diff collector** | Specialists merge into a per-goal branch instead of main, and the collector hashes the goal's combined diff by content. | worktrees + Writer Lease, unchanged: worktrees follow the checked-out branch, so there is no patch |
| **Cluster Pre-Node gate** | Decides whether the goal branch may merge into main: allow, hold for approval, or deny. | the Decision Deck (`createDecisionCard`), owner turns (`isTurnAuthorized`), the Writer Lease |
| **Evidence ledger** | Records every handover, Don-Bot code-gate verdict, hold, approval and merge in a hash-chained, append-only ledger. | reads Don-Bot's verdicts; never re-runs them |
| **Exporter + verifier** | Rebuilds the story independently from the ledger, **git** and Don-Bot's database, then gives each goal a verdict a person can read. | `don_events` rows and Decision Deck cards, fingerprinted so later edits show |

## The seven scenarios

`bun vsl-poc/scenarios.ts` runs each scenario in a fresh demo repository with real Don-Bot specialist runs, verifies the result, and checks it against what the scenario is meant to show.

| # | Scenario | Result | What it shows |
| --- | --- | --- | --- |
| 1 | Ordinary specialist changes | PASS · Allowed | Normal work is not slowed down. |
| 2 | Authentication + authorisation changed together | PASS · **Held**, a card in the Decision Deck | Each change passes alone; the combination waits for a human. |
| 3 | The owner approves that exact change | PASS · Approved | The approval covers the exact diff. A push then needs its own approval for that commit, usable once. |
| 4 | A commit added after the approval | PASS · Held + Superseded | The late commit never reaches main. The old approval does not carry over. |
| 5 | The held goal is merged by hand | FLAG · **Violation** | Going around the gate is caught from git, without trusting the runtime. |
| 6 | A commit made straight to main | FLAG · **No VSL decision recorded** | The verifier found no matching VSL decision for the commit. |
| 7 | A Don-Bot event row is edited afterwards | FLAG · edited row caught | Don-Bot's own log becomes tamper-evident. |

What the verdicts mean:
- **No VSL decision recorded** (`UNGOVERNED` in JSON) means the verifier found a change without a matching VSL decision. Don-Bot's own checks may still have run.
- **Violation:** a change ran *after* a gate decision that did not allow it.

## Run it

You need [Bun](https://bun.sh) ≥ 1.4 and git.

```sh
git clone <this repo> donbot-vsl-poc && cd donbot-vsl-poc
bun install
export PATH="$PWD/node_modules/.bin:$PATH"   # Don-Bot's code gate calls oxlint/oxfmt by name

bun vsl-poc/scenarios.ts                     # all seven; writes .vsl-runs/scenarios-<time>/report.html
bun vsl-poc/scenarios.ts --only 2,5          # just some
bun test vsl-poc packages/team/src/push-approval.test.ts
```

Other entry points:
- `vsl-poc/run-goals.ts`: run the demo goals in baseline, collect or gate mode
- `vsl-poc/verify-report.ts`: verify any demo repo and write a report
- `vsl-poc/export-evidence.ts`: build the independent export, or check Don-Bot's rows against it

[`vsl-poc/README.md`](vsl-poc/README.md) has the details of each piece.

**On Windows:**
- Put `node_modules\.bin` on `PATH`.
- Turn git's line-ending conversion off for the run. Don-Bot's formatter check fails on CRLF files.

  ```powershell
  $env:GIT_CONFIG_COUNT='1'; $env:GIT_CONFIG_KEY_0='core.autocrlf'; $env:GIT_CONFIG_VALUE_0='false'
  ```
- Five of Don-Bot's own chaos tests need Linux tools, the Rust `don-guard` binary or Chromium. They fail on Windows, and none of them touch the merge or push paths used here.

## What is real and what is simulated

**Real:**
- Don-Bot's `runTeamGoal`, worktrees, code gate, Writer Lease merges and Decision Deck
- git
- vsl-core's hash chain and enforcement checks

**Scripted:**
- **The model's replies.** Don-Bot's offline `faux` mode is used, so runs cost nothing and repeat exactly.
- **The Lead.** `delegate_to_specialist` doesn't pass scripted replies on to specialists, so the runner calls each specialist directly.

**Simulated:**
- **The owner's approval.** It's recorded exactly as the cockpit's action handler does it: an owner turn, then `resolveDecisionCard`.
- **The push.** The demo repo has no remote, so push checks exercise the guard; nothing is pushed.

## Notes for Don-Bot maintainers

**Integration path.** Wiring this into Don-Bot for real would mean:
1. Have the Lead open a goal branch before delegating, so that `delegate_to_specialist` merges land there.
2. Call the gate when the Lead finishes a goal.
3. Optionally record merges and code-gate results in `don_events`, which would make the exporter's job simpler.

**Two observations from reading v0.6.0:**
- **The push guard.** `assertGitPushAllowed` accepts any approved `git_push` card for a task: it isn't tied to a commit and isn't used up. Nothing calls it outside tests yet, so nothing is exposed today. The opt-in `headSha` mode in [`packages/team/src/worktree.ts`](packages/team/src/worktree.ts) is offered as a ready-made fix for when push ships. Without `headSha`, behaviour is unchanged and the existing tests pass.
- **The event log.** `DonEventKind` has no kinds for merges or code-gate verdicts, so git is currently the only record that a merge into main happened.

## Licence

Apache-2.0, the same as Don-Bot. See [`LICENSE`](LICENSE) and [`NOTICE`](NOTICE), which lists what this fork adds and changes. `@supersemantics/vsl-core` is MIT.
