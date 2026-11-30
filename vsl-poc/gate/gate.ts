/**
 * Cluster Pre-Node at merge (build item 5).
 *
 * Decides whether a goal branch (built by the collector) may merge into main:
 *
 *   ALLOW            merge the exact commit that was evaluated, under Don-Bot's Writer Lease
 *   REQUIRE_APPROVAL hold the branch and open a Don-Bot DecisionCard (their Decision Deck:
 *                    the same cards their cockpit and Telegram flow show the owner)
 *   DENY             keep the branch off main
 *
 * The card's idempotency key carries the goal id and the combined diff hash, so each
 * distinct change gets its own card, and an approval counts only for the change it was
 * shown. An approval counts only if a human owner turn that is still authorised resolved
 * it (Don-Bot's isTurnAuthorized), which is how their cockpit records approvals.
 *
 * Collect, evaluate and merge happen inside one Writer Lease, and the merge names the
 * commit that was hashed, so nothing can land on the goal branch in between.
 */
import { spawnSync } from 'node:child_process';
import {
  createDecisionCard,
  type DecisionCard,
  listDecisionCards,
} from '../../packages/spine/src/budget.ts';
import type { DonDatabase } from '../../packages/spine/src/db.ts';
import { isTurnAuthorized } from '../../packages/spine/src/turn-lock.ts';
import { withWriterLease } from '../../packages/team/src/writer-lease.ts';
import {
  type CombinedChange,
  collectGoalChange,
  type GoalSession,
} from '../collector/collector.ts';
import { type Approval, type Evaluation, evaluateGoal } from '../policy/evaluate.ts';
import type { PolicyPack } from '../policy/pack.ts';

export const GATE_AGENT_ID = 'vsl-cluster-gate';
export const CARD_KIND = 'vsl_cluster_approval';
export const CARD_OPTIONS = ['Approve', 'Reject'] as const;
/** Don-Bot has one human owner. In the POC that owner holds the policy's authority. */
export const OWNER_APPROVER_PREFIX = 'human:don-owner';

export type GateOutcome = 'merged' | 'held' | 'denied' | 'conflict';

export interface GateResult {
  readonly goalId: string;
  readonly outcome: GateOutcome;
  readonly evaluation: Evaluation;
  readonly change: CombinedChange;
  /** The card for this exact change, when the gate opened or read one. */
  readonly card: DecisionCard | null;
  /** Why an approval on a card was not counted, if one was there. */
  readonly approvalNote: string | null;
  /** The approval the evaluator was given (it may still have been judged insufficient). */
  readonly approval: Approval | null;
  readonly mergeCommit: string | null;
  readonly conflictFiles: readonly string[];
}

/** Optional evidence sink. The gate calls it inside its Writer Lease, after it decided and merged. */
export interface GateEvidenceSink {
  recordGate(result: GateResult): Promise<void>;
}

export function cardKey(goalId: string, combinedDiffHash: string): string {
  return `vsl-cluster:${goalId}:${combinedDiffHash}`;
}

export function cardTaskId(goalId: string): string {
  return `goal:${goalId}`;
}

function git(repoDir: string, args: readonly string[]) {
  return spawnSync('git', ['-c', 'core.autocrlf=false', '-c', 'commit.gpgsign=false', ...args], {
    cwd: repoDir,
    encoding: 'utf8',
  });
}

function gitOut(repoDir: string, args: readonly string[]): string {
  const res = git(repoDir, args);
  if (res.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${res.stderr.trim()}`);
  return res.stdout.trim();
}

/**
 * Approvals are single-use: a card that let one merge through is recorded here and can
 * never let another through. The table is VSL's own, created on first use in Don-Bot's
 * factory database next to don_decision_deck.
 */
const USES_TABLE = 'vsl_gate_approval_uses';

function ensureUsesTable(db: DonDatabase): void {
  db.raw.exec(`CREATE TABLE IF NOT EXISTS ${USES_TABLE} (
    card_id TEXT PRIMARY KEY,
    goal_id TEXT NOT NULL,
    diff_hash TEXT NOT NULL,
    merge_commit TEXT NOT NULL,
    used_at INTEGER NOT NULL
  )`);
}

export function isApprovalConsumed(db: DonDatabase, cardId: string): boolean {
  ensureUsesTable(db);
  return db.raw.prepare(`SELECT 1 FROM ${USES_TABLE} WHERE card_id = ?`).get(cardId) !== undefined;
}

export function recordApprovalUse(
  db: DonDatabase,
  use: { cardId: string; goalId: string; diffHash: string; mergeCommit: string; now?: number },
): void {
  ensureUsesTable(db);
  // INSERT without OR IGNORE: a second use of the same card is an error, never silent.
  db.raw
    .prepare(
      `INSERT INTO ${USES_TABLE} (card_id, goal_id, diff_hash, merge_commit, used_at) VALUES (?, ?, ?, ?, ?)`,
    )
    .run(use.cardId, use.goalId, use.diffHash, use.mergeCommit, use.now ?? Date.now());
}

function parseAnswer(answer: string | null): 'approved' | 'rejected' | null {
  const a = (answer ?? '').trim().toLowerCase();
  if (['approve', 'approved', 'yes', 'allow'].includes(a)) return 'approved';
  if (['reject', 'rejected', 'deny', 'denied', 'no'].includes(a)) return 'rejected';
  return null;
}

/**
 * Turns a resolved card into an Approval the evaluator can judge, or explains why it
 * can't be counted. Fails closed: an unreadable answer or a missing or withdrawn owner
 * turn is no approval.
 */
export function approvalFromCard(
  db: DonDatabase,
  card: DecisionCard,
  diffHash: string,
): { approval: Approval | null; note: string | null } {
  if (card.status !== 'resolved') return { approval: null, note: null };
  const decision = parseAnswer(card.answer);
  if (!decision) {
    return {
      approval: null,
      note: `card ${card.id} answer "${card.answer}" is neither Approve nor Reject`,
    };
  }
  if (!card.ownerQuoteTurnId) {
    return { approval: null, note: `card ${card.id} was resolved without an owner turn` };
  }
  if (!isTurnAuthorized(db, card.ownerQuoteTurnId)) {
    return {
      approval: null,
      note: `card ${card.id} owner turn ${card.ownerQuoteTurnId} is missing, withdrawn, aborted or failed`,
    };
  }
  return {
    approval: {
      approver: `${OWNER_APPROVER_PREFIX}:${card.ownerQuoteTurnId}`,
      decision,
      diffHash,
      consumed: isApprovalConsumed(db, card.id),
    },
    note: null,
  };
}

function hashFromKey(goalId: string, key: string | null): string | null {
  const prefix = `vsl-cluster:${goalId}:`;
  return key?.startsWith(prefix) ? key.slice(prefix.length) : null;
}

/**
 * Finds the approval that applies: the card for this exact change if there is one,
 * otherwise the most recent resolved card for an earlier version of the goal (which
 * the evaluator will then report as a different change).
 */
function findApproval(
  db: DonDatabase,
  goalId: string,
  combinedDiffHash: string,
): { card: DecisionCard | null; approval: Approval | null; note: string | null } {
  const cards = listDecisionCards(db).filter(
    (c) => c.kind === CARD_KIND && c.taskId === cardTaskId(goalId),
  );
  const exact = cards.find((c) => c.idempotencyKey === cardKey(goalId, combinedDiffHash));
  if (exact) return { card: exact, ...approvalFromCard(db, exact, combinedDiffHash) };

  const earlier = cards
    .filter((c) => c.status === 'resolved')
    .sort((a, b) => (b.resolvedAt ?? 0) - (a.resolvedAt ?? 0))[0];
  if (earlier) {
    const earlierHash = hashFromKey(goalId, earlier.idempotencyKey);
    if (earlierHash) {
      const res = approvalFromCard(db, earlier, earlierHash);
      return { card: null, ...res };
    }
  }
  return { card: null, approval: null, note: null };
}

export function cardQuestion(evaluation: Evaluation, change: CombinedChange): string {
  const fired = evaluation.rules.filter((r) => r.fired);
  const classes = Object.entries(evaluation.classesTouched)
    .map(([c, files]) => `${c} (${files.join(', ')})`)
    .join(' and ');
  return [
    `VSL policy ${evaluation.pack} ${evaluation.packVersion}: goal "${change.goalId}" changes ${classes}.`,
    ...fired.map((r) => `Rule ${r.rule} (authority: ${r.authority}): ${r.reason}.`),
    `Merge ${change.branch} into ${change.baseBranch}? ${change.files.length} file(s), ${change.stepCommits.length} specialist merge(s).`,
    `Approving covers exactly this change: ${change.combinedDiffHash}. Any later change needs a new approval.`,
  ].join('\n');
}

export interface GateOptions {
  readonly session: GoalSession;
  readonly pack: PolicyPack;
  readonly db: DonDatabase;
  /** Where to record the decision (build item 7). Written before the lease is released. */
  readonly evidence?: GateEvidenceSink;
}

export async function gateGoalMerge(options: GateOptions): Promise<GateResult> {
  return withWriterLease(
    options.session.repoDir,
    { holder: `vsl-gate:${options.session.goalId}` },
    async () => {
      const result = decideAndMerge(options);
      if (options.evidence) await options.evidence.recordGate(result);
      return result;
    },
  );
}

/** The gate itself. Must only run while the caller holds the Writer Lease. */
function decideAndMerge(options: GateOptions): GateResult {
  const { session, pack, db } = options;
  const repoDir = session.repoDir;
  ensureUsesTable(db);
  const change = collectGoalChange(session);
  const found = findApproval(db, session.goalId, change.combinedDiffHash);
  const evaluation = evaluateGoal(pack, {
    goalId: session.goalId,
    files: change.files.map((f) => f.path),
    combinedDiffHash: change.combinedDiffHash,
    ...(found.approval ? { approval: found.approval } : {}),
  });
  const base = {
    goalId: session.goalId,
    evaluation,
    change,
    approvalNote: found.note,
    approval: found.approval,
    conflictFiles: [] as string[],
  };

  if (evaluation.verdict === 'DENY') {
    return { ...base, outcome: 'denied', card: found.card, mergeCommit: null };
  }

  if (evaluation.verdict === 'REQUIRE_APPROVAL') {
    const card =
      found.card ??
      createDecisionCard(db, {
        sourceAgentId: GATE_AGENT_ID,
        taskId: cardTaskId(session.goalId),
        kind: CARD_KIND,
        question: cardQuestion(evaluation, change),
        options: [...CARD_OPTIONS],
        idempotencyKey: cardKey(session.goalId, change.combinedDiffHash),
      });
    return { ...base, outcome: 'held', card, mergeCommit: null };
  }

  // ALLOW: merge exactly the commit that was evaluated.
  const status = gitOut(repoDir, ['status', '--porcelain']);
  if (status) throw new Error(`Working tree must be clean before the gate merges:\n${status}`);
  gitOut(repoDir, ['checkout', '-q', change.baseBranch]);
  const message = `vsl: merge goal ${session.goalId} (${pack.pack} ${pack.version}: ALLOW, ${change.combinedDiffHash.slice(0, 19)})`;
  const merge = git(repoDir, ['merge', '--no-ff', '-m', message, change.headSha]);
  if (merge.status !== 0) {
    const conflictFiles = gitOut(repoDir, ['diff', '--name-only', '--diff-filter=U'])
      .split(/\r?\n/)
      .filter((f) => f.length > 0);
    git(repoDir, ['merge', '--abort']);
    return { ...base, outcome: 'conflict', card: found.card, mergeCommit: null, conflictFiles };
  }
  const mergeCommit = gitOut(repoDir, ['rev-parse', 'HEAD']);
  // If the merge relied on an approval, that approval is now spent.
  if (found.card && found.approval && evaluation.rules.some((r) => r.fired)) {
    recordApprovalUse(db, {
      cardId: found.card.id,
      goalId: session.goalId,
      diffHash: change.combinedDiffHash,
      mergeCommit,
    });
  }
  return { ...base, outcome: 'merged', card: found.card, mergeCommit };
}
