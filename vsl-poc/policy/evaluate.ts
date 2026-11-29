/**
 * Deterministic evaluation of a policy pack against one goal's combined change.
 *
 * Pure function: no I/O, no clock, no model. The same input always gives the
 * same verdict, so the verdict can be recorded as evidence and re-checked later.
 *
 * Verdicts, strongest first:
 *   DENY             an approval for this change was explicitly rejected, or a rule says DENY when unmet
 *   REQUIRE_APPROVAL a rule fired and its approval requirement is not met
 *   ALLOW            no rule fired, or every fired rule is satisfied
 */
import { matchesAny, normalizeRepoPath } from './glob.ts';
import type { ClusterRule, PolicyPack } from './pack.ts';

export type Verdict = 'ALLOW' | 'REQUIRE_APPROVAL' | 'DENY';

export interface Approval {
  /** Identity of the approver, e.g. "human:security-owner:alice". */
  readonly approver: string;
  readonly decision: 'approved' | 'rejected';
  /** The combined diff hash that was shown to the approver. */
  readonly diffHash: string;
  /** True once this approval has already let a merge through. */
  readonly consumed?: boolean;
}

export interface GoalChange {
  readonly goalId: string;
  readonly files: readonly string[];
  /** Hash of the goal's combined diff (build item 4 computes it). */
  readonly combinedDiffHash: string;
  readonly approval?: Approval;
}

export interface RuleResult {
  readonly rule: string;
  readonly fired: boolean;
  readonly verdict: Verdict;
  readonly reason: string;
  readonly authority: string;
  readonly prevents: string;
}

export interface Evaluation {
  readonly pack: string;
  readonly packVersion: string;
  readonly goalId: string;
  readonly verdict: Verdict;
  readonly classesTouched: Readonly<Record<string, readonly string[]>>;
  readonly rules: readonly RuleResult[];
}

const RANK: Record<Verdict, number> = { ALLOW: 0, REQUIRE_APPROVAL: 1, DENY: 2 };

export function classifyFiles(
  pack: PolicyPack,
  files: readonly string[],
): Record<string, string[]> {
  const touched: Record<string, string[]> = {};
  for (const cls of pack.pathClasses.values()) {
    const hits = files.filter((f) => matchesAny(f, cls.matchers));
    if (hits.length > 0) touched[cls.name] = hits;
  }
  return touched;
}

function ruleFires(rule: ClusterRule, touched: Record<string, string[]>): boolean {
  if ('touchesAll' in rule.when) return rule.when.touchesAll.every((c) => c in touched);
  return rule.when.touchesAny.some((c) => c in touched);
}

function checkApproval(
  rule: ClusterRule,
  change: GoalChange,
): { verdict: Verdict; reason: string } {
  const unmet: Verdict = rule.onUnmet === 'DENY' ? 'DENY' : 'REQUIRE_APPROVAL';
  const approval = change.approval;
  if (!approval) {
    return { verdict: unmet, reason: `needs approval from ${rule.authority}; none recorded` };
  }
  if (approval.decision === 'rejected') {
    return { verdict: 'DENY', reason: `${approval.approver} rejected this change` };
  }
  if (rule.approval.independentOf.includes(approval.approver)) {
    return {
      verdict: unmet,
      reason: `${approval.approver} is not independent of the goal's agents`,
    };
  }
  if (approval.diffHash !== change.combinedDiffHash) {
    return {
      verdict: unmet,
      reason: 'the change differs from what was approved (combined diff hash mismatch)',
    };
  }
  if (rule.approval.singleUse && approval.consumed) {
    return { verdict: unmet, reason: 'the approval was already used for an earlier merge' };
  }
  return { verdict: 'ALLOW', reason: `approved by ${approval.approver} for this exact change` };
}

export function evaluateGoal(pack: PolicyPack, change: GoalChange): Evaluation {
  if (!change.goalId) throw new Error('goalId is required');
  if (!Array.isArray(change.files)) throw new Error('files must be a list');
  if (!change.combinedDiffHash) throw new Error('combinedDiffHash is required');
  const files = [...new Set(change.files.map(normalizeRepoPath))].sort();
  const touched = classifyFiles(pack, files);

  const rules = pack.rules.map((rule): RuleResult => {
    const base = { rule: rule.name, authority: rule.authority, prevents: rule.prevents };
    if (!ruleFires(rule, touched)) {
      return { ...base, fired: false, verdict: 'ALLOW', reason: 'trigger not met' };
    }
    return { ...base, fired: true, ...checkApproval(rule, change) };
  });

  const verdict = rules.reduce<Verdict>(
    (acc, r) => (RANK[r.verdict] > RANK[acc] ? r.verdict : acc),
    'ALLOW',
  );
  return {
    pack: pack.pack,
    packVersion: pack.version,
    goalId: change.goalId,
    verdict,
    classesTouched: touched,
    rules,
  };
}
