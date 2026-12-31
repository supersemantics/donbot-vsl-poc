# Architecture: Don-Bot × VSL

![Don-Bot × VSL high-level architecture](architecture.svg)

The POC keeps Don-Bot as it is and adds two things around it: **a goal-level gate in front of `main`**, and **evidence that can be checked afterwards**.

## 1. Don-Bot, unchanged (grey)

A goal starts with Don-Bot's **Lead**, which plans and never writes code. **Specialists** do the work in isolated git worktrees. Each one's change passes Don-Bot's **code gate** (lint, format, tests) and is merged under the **Writer Lease**, one at a time. The owner answers approvals in the **Decision Deck**, from the cockpit or Telegram. Everything is stored in the **factory database**.

The POC relies on all of these and replaces none of them. The only change to Don-Bot code is an opt-in addition to the push guard (see below).

## 2. Added by VSL (blue)

| Piece | Code | What it does |
| --- | --- | --- |
| Policy pack | `vsl-poc/policies/`, `vsl-poc/policy/` | Declared rules in JSON, loaded into `@supersemantics/vsl-core` Cluster constructs. The demo rule: if one goal's combined change touches **authentication and authorisation**, an independent human must approve that exact change. A deterministic evaluator returns ALLOW, REQUIRE_APPROVAL or DENY. |
| Collector | `vsl-poc/collector/` | Before a goal starts, it checks out a goal branch `vsl/goal/<id>`. Don-Bot's worktrees branch from, and merge back into, the checked-out branch, so specialists' merges land there instead of on `main`, with no patch. It then hashes the goal's **combined diff** by content. |
| Cluster Pre-Node gate | `vsl-poc/gate/` | Judges the **whole goal**, not one agent, and decides whether the goal branch may merge into `main`. **ALLOW:** merge the exact commit that was hashed. **HOLD:** open a card in Don-Bot's own Decision Deck, keyed to the diff hash. **DENY:** keep it off `main`. An approval counts only from an authorised owner turn, only for that diff, and only once. |
| Push guard (opt-in) | `packages/team/src/worktree.ts` | `assertGitPushAllowed({ headSha })` requires an owner approval for that exact commit, usable once. Without `headSha`, it behaves exactly as before. |

## 3. Evidence (green)

| Piece | Code | What it does |
| --- | --- | --- |
| Governance ledger | `vsl-poc/evidence/` | A vsl-core hash-chained, append-only ledger of handovers, Don-Bot code-gate verdicts (recorded, never re-run), holds, approvals, rejections and merges. The gate writes its own records while it holds the Writer Lease. |
| Exporter | `vsl-poc/exporter/` | Rebuilds the story independently, so no single writer has to be trusted. It takes the ledger (after checking its chain), **git** (the only record of merges, since Don-Bot's event log has none) and Don-Bot's `don_events` rows and cards, each fingerprinted. A merge that went around the gate shows up because git has it and the ledger doesn't. |
| Verifier + report | `vsl-poc/verify/` | Uses vsl-core's enforcement check (did every gate come before its action?) to give each goal a verdict: **Allowed, Approved, Held, Denied, Superseded, No VSL decision recorded** (API value `UNGOVERNED`) or **Violation** (ran after a gate said no). It also checks integrity: both chains, Don-Bot rows edited since any earlier export, and merges the ledger records that git doesn't have. |

## How one sensitive goal flows

1. The Lead hands the work to three specialists. Each passes the code gate and merges into `vsl/goal/g2`; `main` is untouched.
2. The collector hashes the combined diff. The gate sees that authentication and authorisation both changed, so it **holds** the goal and opens a Decision Deck card for that hash.
3. The owner approves the card. On its next run the gate **allows** the goal and merges exactly the approved commit into `main`. The approval is now used up.
4. If anything is added to the goal after the approval, the hash changes, so the gate holds it again on a new card, and the old approval doesn't carry over.
5. Afterwards, the verifier reads the ledger, git and Don-Bot's database and reports **Approved**, with the evidence timeline. If someone had merged the goal by hand, it would report **Violation**.

Each step above is one of the seven scenarios in [`VSL-POC.md`](../../VSL-POC.md); `bun vsl-poc/scenarios.ts` runs them all.

## What was applied to Don-Bot

This repo is Don-Bot v0.6.0 (release commit `269e662c`) plus the POC commits on top. Compared with that release:

### Don-Bot source code: one file changed

| File | Change | Effect on Don-Bot |
| --- | --- | --- |
| `packages/team/src/worktree.ts` | **Modified** (+155 / −14 lines, marked `VSL POC`) | Adds an opt-in `headSha` option to `assertGitPushAllowed`, plus `requestGitPushApproval()`, `gitPushApprovalKey()` and `isGitPushApprovalConsumed()`. With `headSha`, a push needs an owner approval for that exact commit, usable once. **Without `headSha`, behaviour is unchanged.** |
| `packages/team/src/push-approval.test.ts` | **Added** | 8 tests for the option above. |

Nothing else in `packages/` or `crates/` was touched. The Lead, specialists, code gate, Writer Lease, Decision Deck, Jev and `don-guard` run exactly as released.

### Configuration and documentation

| File | Change |
| --- | --- |
| `package.json`, `bun.lock` | Adds the dev dependency `@supersemantics/vsl-core`, pinned at exactly 0.3.0 (MIT). |
| `bunfig.toml` | **Added.** Keeps the demo app's tests, the scripted goal files and `.vsl-runs/` out of the fork's own `bun test`. |
| `.gitignore` | Ignores `.vsl-runs/`, where the POC runners write. |
| `README.md` | A two-line note at the top saying this is a fork; Don-Bot's README below it is unchanged. |
| `NOTICE` | Attribution for what the fork adds and changes (Apache-2.0, like Don-Bot). |
| `VSL-POC.md` | **Added.** The front page for the POC. |

### Everything else is new, in `vsl-poc/`

| Path | What it is |
| --- | --- |
| `policies/`, `policy/` | The declared policy pack and its evaluator |
| `collector/` | Goal branch + combined-diff hash |
| `gate/` | The Cluster Pre-Node gate at merge |
| `evidence/` | The hash-chained governance ledger |
| `exporter/`, `export-evidence.ts` | The independent export (ledger + git + Don-Bot's rows) |
| `verify/`, `verify-report.ts` | Verdicts and the HTML report |
| `run-goals.ts`, `scenarios.ts`, `check-policy.ts` | Runners: the demo goals, and the seven scenarios |
| `fixtures/demo-app/`, `goals/` | The small demo app the goals change, and the scripted specialist edits |
| `sample-report/`, `docs/` | A sample report, this architecture, the one-pager |

### Check each claim yourself

From the repo root, after `bun install` with `node_modules/.bin` on `PATH` (see [`VSL-POC.md`](../../VSL-POC.md#run-it)):

| Claim | Command | What you should see |
| --- | --- | --- |
| Only one Don-Bot source file changed | `git diff --stat 269e662c HEAD -- packages crates` | `worktree.ts` changed and `push-approval.test.ts` added, nothing else |
| Don-Bot's own checks still pass | `bun run check` | Typecheck, lint, format and every test pass (on Linux; five chaos tests need Linux tools) |
| The push-guard change is opt-in | `bun test packages/team/src/push-approval.test.ts tests/chaos/04-worktree-merge-lease.test.ts` | The new tests pass, and Don-Bot's original push-guard test passes unchanged |
| The policy and evaluator behave as declared | `bun test vsl-poc/policy` | 27 tests pass |
| Specialists merge into a goal branch with no patch | `bun test vsl-poc/collector` | 9 tests pass, using Don-Bot's own worktree and merge functions |
| The gate uses Don-Bot's Decision Deck | `bun vsl-poc/scenarios.ts --only 2`, then `bun run don resume --dir .vsl-runs/<run>/scenario-2/demo-app` | Scenario 2 is Held, and Don-Bot's own `don resume` lists 1 pending decision |
| Evidence catches tampering and bypasses | `bun test vsl-poc/evidence vsl-poc/exporter vsl-poc/verify` | 24 tests pass, including an edited ledger, an edited `don_events` row and a merge done by hand |
| The seven scenarios behave as described | `bun vsl-poc/scenarios.ts` | "All 7 scenarios behaved as expected", plus `.vsl-runs/scenarios-<time>/report.html` |
