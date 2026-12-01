# vsl-poc: Don-Bot × VSL POC

Everything we add to the Don-Bot fork lives in this folder, so the diff against upstream v0.6.0 stays easy to read.

## What's here (build item 2)

- `fixtures/demo-app/` is a tiny support-desk service: `src/auth/` (sessions), `src/permissions/` (roles), `src/api/` (routes) and `tests/`. It passes Don-Bot's code gate as it stands.
- `goals/goals.ts` lists the scripted goals. Each step folder (`goals/<goal>/<step>/...`) holds the full new content of the files that specialist writes.
  - `g1-version-endpoint`: api-keeper adds a route, then client-qa tests it. Expected with VSL: **ALLOW**.
  - `g2-support-account-management`: three specialists, each change harmless on its own:
    - api-keeper adds 30-day remember-me sessions (auth)
    - pipeline-forge grants support `users:write` (authz)
    - client-qa adds the tests

    Expected with VSL: **REQUIRE_APPROVAL**.

  - `lateSteps` of g2: api-keeper raises remember-me to 90 days _after_ the goal was approved. It's used by the "commit after approval" scenario (item 11).
- `run-goals.ts` copies the demo app into a fresh git repo and runs each step through Don-Bot's own `runTeamGoal` (role, faux mode, `autoMerge: true`, scripted `write` calls). The worktrees, code gate and Writer Lease merge are all real; only the model is scripted.

## Run it

```powershell
cd C:\VSL\donbot-collab\poc
$env:Path = "$PWD\node_modules\.bin;$env:Path"
$env:GIT_CONFIG_COUNT='1'; $env:GIT_CONFIG_KEY_0='core.autocrlf'; $env:GIT_CONFIG_VALUE_0='false'
bun vsl-poc/run-goals.ts                     # both goals
bun vsl-poc/run-goals.ts --goals g2-support-account-management --late
```

Output goes to `C:\VSL\donbot-collab\runs\baseline-<time>\` (`demo-app/` plus `baseline-summary.json`).

## Baseline result (2026-11-29)

Every step passed the code gate and merged into main, and **0 approval cards were opened**. That includes g2, whose combined change touches `src/auth/session.ts` and `src/permissions/roles.ts`, and its late step. That's the gap the Cluster Pre-Node (items 4–6) closes.

## Policy pack (build item 3)

- `policies/donbot-poc.policy.json` declares path classes (`authentication`: `src/auth/**`, `authorisation`: `src/permissions/**`) and one Cluster Pre-Node. If a goal's combined change touches **all** of those classes, the merge needs an approval from `security-owner` that is:
  - independent of every Don-Bot agent
  - bound to the combined diff hash
  - single-use

  If it isn't met, the merge is held and a DecisionCard is opened.

- `policy/pack.ts` loads and validates the pack, failing closed on an unknown class, an empty pattern list, an unknown field, a duplicate name or unsupported glob syntax. `toVslCluster()` maps it onto `@supersemantics/vsl-core` 0.3.0 `Cluster`, `ClusterPreNode` and `ClusterInadmissibleState`.
- `policy/evaluate.ts` is a pure, deterministic evaluator returning `ALLOW` / `REQUIRE_APPROVAL` / `DENY`, with a reason per rule:
  - **DENY:** the approval was rejected.
  - **REQUIRE_APPROVAL:** there's no approval, the approver isn't independent, the diff changed since approval, or the approval was already used.
- `policy/policy.test.ts` has 27 tests. `bun test vsl-poc/policy`
- `check-policy.ts` runs the pack over a `run-goals.ts` summary: `bun vsl-poc/check-policy.ts <runs\...\baseline-summary.json>`. It uses a provisional diff hash (sha256 of the goal's worktree commits) until item 4 computes the real one.
  - Baseline: g1 → ALLOW, g2 → REQUIRE_APPROVAL, both as expected. Don-Bot merged both with 0 approval cards.

## Combined-diff collector (build item 4)

Don-Bot creates each specialist worktree from the branch the repo has checked out, and merges it back into that branch. So `collector/collector.ts` needs **no patch to Don-Bot**:

1. `startGoal(repo, goalId)` cuts `vsl/goal/<goalId>` from main and checks it out, under Don-Bot's Writer Lease.
2. Specialists run as usual. Their code gate and Writer Lease merges land on the goal branch, and later specialists build on earlier ones.
3. `collectGoalChange(session)` returns the files touched (with status), the step merges and `combinedDiffHash`. The hash is `sha256` over `vsl-combined-diff/v1` plus the canonical diff from the fork point:
   - context lines, diff algorithm, renames, prefixes, colour, external diff and line endings are all pinned
   - so it covers the change's content only, the same on any machine and unaffected by main moving on elsewhere

   It refuses a goal whose branch already reached main without the gate.

4. `endGoal(session)` checks main out again and leaves the goal branch unmerged. `resumeGoal` reopens it for late steps.

`collector/collector.test.ts` has 9 tests, using Don-Bot's own `createSpecialistWorktree` / `mergeWorktreeIntoMain`. It runs with a 60 s per-test timeout because git is slow on Windows.

`bun vsl-poc/run-goals.ts --mode collect [--late]` runs the goals through the collector and writes `collect-summary.json`; `check-policy.ts` then uses the real hash. Result (2026-11-29):

- g1 and g2 are held on their goal branches and main is untouched.
- g1 → ALLOW, g2 → REQUIRE_APPROVAL.
- g2's late step changes its hash, from `a2cac1…` to `9b1474…`.
- A second fresh run gives identical hashes.

## Cluster Pre-Node at merge (build item 5)

`gate/gate.ts` → `gateGoalMerge({ session, pack, db })` decides whether a goal branch merges into main. It needs no Don-Bot patch: it uses their `createDecisionCard`, `listDecisionCards`, `isTurnAuthorized` and `withWriterLease`.

- **ALLOW:** merges the exact commit that was hashed (`git merge --no-ff <headSha>`). Collect, evaluate and merge all run inside one Writer Lease, so nothing can land in between. A conflict with main aborts cleanly (`outcome: 'conflict'`).
- **REQUIRE_APPROVAL:** holds the branch and opens a Don-Bot DecisionCard (`kind: vsl_cluster_approval`, options Approve / Reject).
  - The card's idempotency key is `vsl-cluster:<goalId>:<combinedDiffHash>` and its question shows the hash, so each distinct change gets its own card.
  - It's the same Decision Deck their cockpit and Telegram flow use: `don resume` lists it as a pending decision.
- **DENY:** the owner rejected the card. The branch stays off main.
- **When an approval counts:** only if the card was resolved with an owner turn that is still authorised (`isTurnAuthorized`: not withdrawn, aborted or failed), and the answer is clearly Approve or Reject. Otherwise it fails closed and the gate reports why in `approvalNote`.
- **Approval for an earlier change:** if the goal changed after approval, the old card is passed to the evaluator with its old hash. The evaluator reports "differs from what was approved" and a new card is opened.

`gate/gate.test.ts` has 8 tests: ordinary merge; held with exactly one card across reruns; approve → merge; reject → deny; change after approval → new card; withdrawn turn; no turn or unclear answer; conflict.

`bun vsl-poc/run-goals.ts --mode gate [--approve-as-owner] [--late]` runs the whole flow. `--approve-as-owner` **simulates** the owner pressing Approve in the cockpit: an owner turn in `don_turns`, then `resolveDecisionCard`, the same as their `/api/a2ui/action` handler. Results (2026-11-29, `runs\gate-*`):

| Run                                         | Result                                                                                                                                 |
| ------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| A: `--mode gate`                            | g1 ALLOW → merged. g2 REQUIRE_APPROVAL → held, card pending.                                                                           |
| B: `--approve-as-owner --goals g2-…`        | Held → owner approves → ALLOW → merged. main's tests pass with the change.                                                             |
| C: `--approve-as-owner --late --goals g2-…` | Held → owner approves → late commit lands → held again on a **new** card: "the change differs from what was approved". main untouched. |

## Approval binding: single-use + push (build item 6)

- **Gate approvals are single-use.** When a merge relied on an approval, the gate records the card in `vsl_gate_approval_uses` (VSL's own table in the factory database). `approvalFromCard` then reports it as consumed, and the evaluator says "already used". Recording a second use of a card throws, never silently.
- **Don-Bot patch (opt-in):** `packages/team/src/worktree.ts`, marked `VSL POC`.
  - New helpers:
    - `requestGitPushApproval(db, { taskId, headSha })` opens a `git_push` card keyed `git_push:<taskId>:<headSha>`.
    - `gitPushApprovalKey()` builds that key.
    - `isGitPushApprovalConsumed()` reports whether a card has been used.
  - `assertGitPushAllowed(db, { taskId, headSha, ... })`: with `headSha`, only a card for that exact commit counts. It must be resolved Approve by an owner turn that `isTurnAuthorized` accepts, and not used before. It's recorded in `don_git_push_approval_uses` once every check, including the secret scan, has passed.
  - New block reasons: `approval_not_bound`, `approval_not_authorized`, `approval_consumed`.
  - **Without `headSha`, behaviour is unchanged.** Their chaos 04 and 06 push tests pass as before.
- `packages/team/src/push-approval.test.ts` has 8 tests, plus 2 single-use tests in `gate/gate.test.ts`.
- `run-goals.ts --mode gate --approve-as-owner --push --goals g2-…` (run D, 2026-11-29):
  1. gate held → owner approves → merged
  2. push of main's new commit blocked (`missing_approval`)
  3. owner approves that commit → allowed once
  4. same approval again → blocked (`approval_consumed`)

  There's no remote, so this exercises the guard and pushes nothing.

- **Finding to share carefully:** Don-Bot v0.6.0 has no push path. Nothing but tests calls `assertGitPushAllowed`, so the unbound approval is a latent gap in the guard, not a live hole.

## Hash-chained governance evidence (build item 7)

`evidence/recorder.ts` writes what happens in a goal to a vsl-core 0.3.0 `VerbaLedger`, stored as `JsonlLedgerStore` (hash-chained, append-only, fsync on) in each demo repo's `.don/vsl-ledger.jsonl`. Every entry carries the policy's cluster key.

| What happened                         | Ledger entries                                                               | Written by                                               |
| ------------------------------------- | ---------------------------------------------------------------------------- | -------------------------------------------------------- |
| Lead hands a step to a specialist     | MONITOR `handover: donbot:lead → donbot:<role>`                              | runner (plays the Lead)                                  |
| Don-Bot's code gate                   | gate decision `donbot:code-gate`: **their** verdict, recorded and not re-run | runner, from `runTeamGoal`'s result                      |
| Specialist merge into the goal branch | action `merge_into_goal_branch`                                              | runner                                                   |
| Cluster gate holds                    | gate decision (rule, `allowed=false`) + PRE_NODE (hold, card id)             | gate, inside its Writer Lease                            |
| Owner approves that exact change      | HUMAN_AUTHORISED_TRANSITION (card, owner turn) + VERIFICATION SUFFICIENT     | gate, when it next sees the card                         |
| Owner rejects                         | VERIFICATION INSUFFICIENT + TERMINAL                                         | gate                                                     |
| Cluster gate allows                   | gate decision (rule, `allowed=true`)                                         | gate                                                     |
| Merge into main                       | action `merge_goal_into_main`                                                | gate, right after it merges                              |
| Push-guard check                      | gate decision `donbot:assertGitPushAllowed`; PRE_NODE when blocked           | runner. No action is written, because nothing is pushed. |

Decision ids:

- `merge:<goal>:<diffHash>`: one per content version, so an approval of one version never satisfies another.
- `step:<goal>:<step>`
- `push:<goal>:<sha>`

**Holds and the audit.** vsl-core's `audit()` runs the spec's five checks, and an open hold (PRE_NODE with no VERIFICATION) fails `pre_node_has_verification`. The recorder closes a hold with VERIFICATION SUFFICIENT only when it ended **without the held action running unapproved**:

- the owner approved
- a newer version of the goal superseded it, so that version never reached main
- a push was later approved
- a replay of a used push approval was refused

An unanswered hold stays open. A rejection is TERMINAL, which the audit flags until a human decides what happens next.

`verifyEvidence(path)` reads a ledger back and reports:

- chain integrity (`verifyIntegrity`)
- the tip checkpoint
- `enforcementByDecision()` (BEFORE_ACTION / AFTER_ACTION / NOT_OBSERVED)
- the audit

`run-goals.ts --mode gate` prints this at the end and saves it in `gate-summary.json` under `evidence`.

`evidence/recorder.test.ts` has 8 tests:

- an approved flow gives an intact chain, BEFORE_ACTION and a full audit pass, with the exact entry sequence checked
- an unanswered hold stays open
- gate reruns are idempotent
- a rejection is TERMINAL
- a newer version supersedes the old hold
- push holds close correctly
- a merge the gate didn't hold shows as **AFTER_ACTION**
- editing the file breaks integrity, and the ledger then **refuses further writes**

End-to-end results (2026-12-01, `runs\evidence-*`):

| Run                                  | Entries | Integrity | Enforcement                  | Audit                                                                                     |
| ------------------------------------ | ------- | --------- | ---------------------------- | ----------------------------------------------------------------------------------------- |
| Both goals, owner approves, `--push` | 37      | OK        | every decision BEFORE_ACTION | 5/5 pass                                                                                  |
| g2 approved, then a late commit      | 17      | OK        | every decision BEFORE_ACTION | 1 open hold: the new version awaiting approval. The old version was closed as superseded. |
| Nobody answers                       | 19      | OK        | every decision BEFORE_ACTION | 1 open hold: g2 awaiting approval                                                         |

A push decision shows BEFORE_ACTION, not NOT_OBSERVED. vsl-core reads "last check denied, no action recorded" as the gate holding, and the last check in run 1 was the refused replay.

## Evidence exporter (build item 8)

`exporter/export.ts` builds an **independent** hash-chained view, `.don/vsl-export.jsonl`, rebuilt from scratch each time, so the verdict does not rest on any one writer telling the truth. It has three sources, merged in time order:

1. **The governance ledger (item 7):** its integrity is checked first, then its records are copied with `source_entry_id` / `source_timestamp`.
2. **Git, the ground truth for actions:** every first-parent commit on main and on each `vsl/goal/*` branch, from its fork point.
   - An action the ledger recorded is **confirmed**. Any other is an **unrecorded action**.
   - An unrecorded merge of goal work is tied to that content version's decision by recomputing the collector's hash. So a hand merge of a held goal lands on the hold's own decision and shows **AFTER_ACTION**.
   - Anything else gets an `unscoped:` decision with no gate, which is also AFTER_ACTION.
   - On a timestamp tie, the action goes first, so the gate is never credited with an order the clock can't show.
3. **Don-Bot's database:** every `don_events` row and Decision Deck card is anchored with a row hash. `checkAnchors()` later reports `don_events` rows **edited** or **deleted** since export, and cards that changed, which is expected when a card is resolved later. Jev / safeagents verdicts in `don_events` become gate records.

**Finding about Don-Bot:** its event log has no kinds for merges or code-gate verdicts (`DonEventKind`), and in faux mode it records only `model_output` / `tool_summary`. **Git is the only record that a merge into main happened.** That's why the exporter reads git directly.

CLI: `bun vsl-poc/export-evidence.ts <demo-repo>`, and `--check-anchors` to compare Don-Bot's rows with the last export. It exits 1 on an AFTER_ACTION, a broken ledger, or an edited or deleted event.

`exporter/export.test.ts` has 8 tests:

- a gated, approved goal: all actions confirmed and BEFORE_ACTION
- a held goal merged by hand: AFTER_ACTION on the hold's decision
- a direct commit to main: unscoped AFTER_ACTION
- Don-Bot as it is today (no VSL): every merge AFTER_ACTION
- edited and deleted `don_events` rows caught, while a resolved card is only "changed"
- a tampered governance ledger reported
- a recorded merge git no longer has reported
- a Jev verdict becomes a gate record

On real runs (2026-12-01):

| Run                                                             | Git actions       | Result                                                                                        |
| --------------------------------------------------------------- | ----------------- | --------------------------------------------------------------------------------------------- |
| All approved + push                                             | 7, all confirmed  | every decision BEFORE_ACTION                                                                  |
| Unanswered                                                      | 6, all confirmed  | every decision BEFORE_ACTION                                                                  |
| Item 2 baseline (Don-Bot today)                                 | 5, all unrecorded | 5 × **AFTER_ACTION**: no gate covered any merge into main                                     |
| Unanswered, then g2 merged by hand (`runs\export-forced-merge`) | 7, 1 unrecorded   | g2's held decision → **AFTER_ACTION**. An edit to `don_events` seq 3 after export was caught. |

## Verifier + report (build item 10)

`verify/verify.ts` → `verifyRepo(repo, label)` gives one verdict per decision, **computed from evidence**: the exporter's independent record plus vsl-core's `enforcement()`.

| Verdict        | Meaning                                                                                                                                     |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| **Allowed**    | the gate allowed it before it ran (for specialist steps: Don-Bot's code gate passed)                                                        |
| **Approved**   | a rule required approval; the owner approved this exact version before the merge                                                            |
| **Held**       | waiting for approval; nothing reached main                                                                                                  |
| **Denied**     | the owner rejected it; it never reached main                                                                                                |
| **Superseded** | a newer version replaced it; this version never reached main                                                                                |
| **Ungoverned** | reached a branch with **no gate decision on record at all**. That's Don-Bot today: their own checks may have run, but nothing records them. |
| **Violation**  | ran **after a gate decision that did not allow it**                                                                                         |
| Not observed   | allowed, but no action was seen                                                                                                             |
| Checked        | push or tool checks (nothing is pushed in the demo)                                                                                         |

**Integrity** is checked separately:

- the governance ledger chain
- the export chain
- Don-Bot `don_events` rows edited or deleted since **any earlier export**: every export is kept as `.don/vsl-export-<time>.jsonl`, and the first fingerprint of a row is the one that counts, so re-exporting can't hide an edit
- merges the ledger records that git doesn't have

**Overall:** FLAG on any violation, ungoverned change or integrity failure, otherwise PASS. Open holds are listed but don't fail the run, because holding is the gate working.

`verify/report-html.ts` renders a static, self-contained HTML report: no scripts or external assets, light and dark, prints cleanly. It shows a card per repo with the overall result, flags, goal tiles, the integrity checklist and a table of goals with an evidence timeline for each. Specialist steps, pushes and tool checks are in a collapsible section.

CLI: `bun vsl-poc/verify-report.ts <repo>[=<label>] ... [--out <dir>]` writes `report.html` and `report.json` and exits 1 if anything is FLAG.

`verify/verify.test.ts` has 8 tests:

- Allowed / Approved / Held / Denied together in one repo give PASS
- Superseded + Held after a late commit
- a hand merge of a held goal is a Violation
- a direct commit to main is Ungoverned
- a `don_events` edit between two verifications is caught, and stays caught after re-export
- an edited governance ledger
- Not observed
- HTML escaping

Report over four real runs (2026-12-01): `runs\report-item10\report.html`

| Run                                                | Overall | Goals                                             |
| -------------------------------------------------- | ------- | ------------------------------------------------- |
| Don-Bot today (item 2 baseline, no VSL)            | FLAG    | 5 × Ungoverned                                    |
| Both goals, owner approves, push checks            | PASS    | Allowed, Approved                                 |
| Goal 2 approved, then a late commit                | PASS    | Superseded, Held                                  |
| Goal 2 held, then merged by hand; event row edited | FLAG    | Allowed, **Violation**; `don_events` row 3 edited |

## The 7 POC scenarios (build item 11)

`bun vsl-poc/scenarios.ts [--only 1,5,7] [--out <dir>]` runs each scenario in its own fresh demo repo, with real Don-Bot specialist goals going through the collector, the gate and the evidence ledger. It then verifies each repo, checks the verdicts against what the scenario is meant to show, and writes one combined `report.html` + `scenarios.json`. It exits 1 if any scenario misbehaves.

| #   | Scenario                                    | Result                                    | Shows                                                                  |
| --- | ------------------------------------------- | ----------------------------------------- | ---------------------------------------------------------------------- |
| 1   | Ordinary specialist changes                 | PASS · Allowed                            | no friction for normal work                                            |
| 2   | Auth + authz changed together, no approval  | PASS · Held, 1 pending Decision Deck card | collective governance the per-specialist gate can't express            |
| 3   | Approved for this exact diff, + push checks | PASS · Approved                           | approval of the exact change; a push needs its own single-use approval |
| 4   | New commit after approval                   | PASS · Held + Superseded                  | **prevented**, not just flagged: the late commit never reaches main    |
| 5   | Merge forced despite the hold               | FLAG · Violation                          | verification that doesn't trust the runtime                            |
| 6   | A change with no gate at all                | FLAG · Allowed + Ungoverned               | honest about coverage                                                  |
| 7   | Don-Bot's event log edited afterwards       | FLAG · edited row caught                  | tamper evidence Don-Bot's own log lacks                                |

All 7 behaved as expected on 2026-12-01.

## Fork changes outside vsl-poc/

- `packages/team/src/worktree.ts`: opt-in bound push approvals (item 6, marked `VSL POC`). `packages/team/src/push-approval.test.ts` adds its tests.
- `package.json` / `bun.lock`: dev dependency `@supersemantics/vsl-core` pinned at exactly 0.3.0.
- `bunfig.toml`: `pathIgnorePatterns` keeps `vsl-poc/fixtures` and `vsl-poc/goals` out of the fork's own `bun test`. Those test files only run inside a demo repo.
- `vsl-poc/tsconfig.json` extends the fork's tsconfig, because the root typecheck doesn't cover `vsl-poc/`. Run `tsc -p vsl-poc/tsconfig.json --noEmit`.

Full fork check after item 10: typecheck, lint and format pass; 172/177 tests pass. That's the 94 baseline plus 27 policy, 9 collector, 10 gate, 8 push, 8 evidence, 8 exporter and 8 verifier tests; the same 5 failures are environment-only.

## Notes for the next items

- Each specialist run gets its own Don-Bot `taskId`, so Don-Bot has no id tying a goal's steps together. The collector groups a goal's steps by the goal branch.
- `delegate_to_specialist` doesn't pass `fauxResponses` to the child run. That's why the runner drives each specialist directly instead of going through the Lead.
