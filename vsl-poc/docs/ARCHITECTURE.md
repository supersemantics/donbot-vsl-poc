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
| Verifier + report | `vsl-poc/verify/` | Uses vsl-core's enforcement check (did every gate come before its action?) to give each goal a verdict: **Allowed, Approved, Held, Denied, Superseded, Ungoverned** (no gate on record) or **Violation** (ran after a gate said no). It also checks integrity: both chains, Don-Bot rows edited since any earlier export, and merges the ledger records that git doesn't have. |

## How one sensitive goal flows

1. The Lead hands the work to three specialists. Each passes the code gate and merges into `vsl/goal/g2`; `main` is untouched.
2. The collector hashes the combined diff. The gate sees that authentication and authorisation both changed, so it **holds** the goal and opens a Decision Deck card for that hash.
3. The owner approves the card. On its next run the gate **allows** the goal and merges exactly the approved commit into `main`. The approval is now used up.
4. If anything is added to the goal after the approval, the hash changes, so the gate holds it again on a new card, and the old approval doesn't carry over.
5. Afterwards, the verifier reads the ledger, git and Don-Bot's database and reports **Approved**, with the evidence timeline. If someone had merged the goal by hand, it would report **Violation**.

Each step above is one of the seven scenarios in [`VSL-POC.md`](../../VSL-POC.md); `bun vsl-poc/scenarios.ts` runs them all.
