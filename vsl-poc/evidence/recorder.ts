/**
 * Hash-chained governance evidence (build item 7).
 *
 * Writes what happened in a Don-Bot goal to a vsl-core VerbaLedger (hash-chained,
 * append-only JSONL), so that later anyone can check:
 *   - the chain has not been edited (verifyIntegrity),
 *   - every gate came before the action it guarded (enforcement: BEFORE_ACTION /
 *     AFTER_ACTION / NOT_OBSERVED),
 *   - every hold was resolved the way the spec requires (audit).
 *
 * What is recorded, and from where:
 *   Lead -> specialist handover    MONITOR handover entry (runner, which plays the Lead)
 *   Don-Bot's code gate            gate decision "donbot:code-gate": THEIR verdict, read, never re-run
 *   specialist merge (goal branch) action "merge_into_goal_branch"
 *   cluster gate hold              gate decision (rule, allowed=false) + PRE_NODE (hold, card)
 *   owner approval                 HUMAN_AUTHORISED_TRANSITION + VERIFICATION SUFFICIENT
 *   owner rejection                VERIFICATION INSUFFICIENT + TERMINAL
 *   cluster gate allow             gate decision (rule, allowed=true)
 *   merge into main                action "merge_goal_into_main", written by the gate after it merges
 *   push-guard check               gate decision "donbot:assertGitPushAllowed" (no action: nothing is pushed)
 *
 * Each content version of a goal is its own decision, `merge:<goalId>:<diffHash>`, so an
 * approval of one version can never satisfy another in the ledger either.
 *
 * The recorder is the governance layer writing its own decisions, not a framework
 * adapter writing on its behalf.
 */
import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  JsonlLedgerStore,
  type LedgerEntry,
  LedgerEntryType,
  VerbaLedger,
  VerificationResult,
} from '@supersemantics/vsl-core';
import type { GateResult } from '../gate/gate.ts';
import type { PolicyPack } from '../policy/pack.ts';
import { toVslCluster } from '../policy/pack.ts';

export const LEDGER_FILE = 'vsl-ledger.jsonl';
export const GATE_IDENTITY = 'vsl:cluster-gate';
export const LEAD_IDENTITY = 'donbot:lead';
export const CODE_GATE_PRIMITIVE = 'donbot:code-gate';
export const PUSH_GUARD_PRIMITIVE = 'donbot:assertGitPushAllowed';
export const ACTION_MERGE_STEP = 'merge_into_goal_branch';
export const ACTION_MERGE_GOAL = 'merge_goal_into_main';

export function ledgerPath(repoDir: string): string {
  return join(repoDir, '.don', LEDGER_FILE);
}

export function mergeDecisionId(goalId: string, diffHash: string): string {
  return `merge:${goalId}:${diffHash}`;
}

export function stepDecisionId(goalId: string, stepId: string): string {
  return `step:${goalId}:${stepId}`;
}

export function pushDecisionId(goalId: string, headSha: string): string {
  return `push:${goalId}:${headSha}`;
}

export function specialistIdentity(role: string): string {
  return `donbot:${role}`;
}

export interface StepEvidence {
  readonly goalId: string;
  readonly stepId: string;
  readonly role: string;
  readonly taskId: string;
  readonly branch: string;
  readonly codeGatePassed: boolean | null;
  readonly codeGateFailedStage: string | null;
  readonly merged: boolean;
  readonly mergeCommit: string | null;
  readonly filesChanged: readonly string[];
}

export interface PushEvidence {
  readonly goalId: string;
  readonly headSha: string;
  readonly cardId: string;
  readonly allowed: boolean;
  readonly blockedReason: string | null;
}

export class EvidenceRecorder {
  readonly ledger: VerbaLedger;
  readonly clusterKey: string;
  readonly pack: PolicyPack;

  constructor(ledger: VerbaLedger, pack: PolicyPack) {
    this.ledger = ledger;
    this.pack = pack;
    this.clusterKey = toVslCluster(pack).clusterKey.value;
  }

  /** Opens (or creates) the repo's ledger file, with fsync so each write survives a crash. */
  static open(repoDir: string, pack: PolicyPack): EvidenceRecorder {
    const path = ledgerPath(repoDir);
    mkdirSync(dirname(path), { recursive: true });
    return new EvidenceRecorder(new VerbaLedger(new JsonlLedgerStore(path, { fsync: true })), pack);
  }

  private async entriesFor(decisionId: string): Promise<LedgerEntry[]> {
    const out: LedgerEntry[] = [];
    for await (const e of this.ledger.store.allEntries()) {
      if (e.decisionId === decisionId) out.push(e);
    }
    return out;
  }

  /** PRE_NODE entries (holds) with no VERIFICATION or TERMINAL resolving them yet. */
  private async openHolds(match: (decisionId: string) => boolean): Promise<LedgerEntry[]> {
    const all: LedgerEntry[] = [];
    for await (const e of this.ledger.store.allEntries()) all.push(e);
    const resolved = new Set(
      all
        .filter(
          (e) =>
            e.entryType === LedgerEntryType.VERIFICATION ||
            e.entryType === LedgerEntryType.TERMINAL,
        )
        .map((e) => e.causedBy),
    );
    return all.filter(
      (e) =>
        e.entryType === LedgerEntryType.PRE_NODE &&
        e.decisionId !== null &&
        match(e.decisionId) &&
        !resolved.has(e.entryId),
    );
  }

  /**
   * Closes a hold as resolved: SUFFICIENT means the hold ended without the held action
   * running unapproved (approved, superseded by a newer version, or a replay refused).
   */
  private async closeHold(hold: LedgerEntry, reason: string): Promise<void> {
    await this.ledger.writeVerification(GATE_IDENTITY, VerificationResult.SUFFICIENT, {
      clusterKey: this.clusterKey,
      decisionId: hold.decisionId,
      causedBy: hold.entryId,
      extraPayload: { reason },
    });
  }

  /** One specialist step: the Lead's handover, Don-Bot's code-gate verdict, and the merge. */
  async recordStep(step: StepEvidence): Promise<void> {
    const decisionId = stepDecisionId(step.goalId, step.stepId);
    const who = specialistIdentity(step.role);
    const handover = await this.ledger.writeMonitor(LEAD_IDENTITY, false, {
      clusterKey: this.clusterKey,
      decisionId,
      extraPayload: {
        handover: { from: LEAD_IDENTITY, to: who },
        goal_id: step.goalId,
        step_id: step.stepId,
        task_id: step.taskId,
      },
    });
    if (step.codeGatePassed === null) return;
    const gate = await this.ledger.writeGateDecision(who, CODE_GATE_PRIMITIVE, {
      allowed: step.codeGatePassed,
      clusterKey: this.clusterKey,
      decisionId,
      causedBy: handover.entryId,
      extraPayload: {
        source: 'Don-Bot runCodeGate (recorded, not re-run)',
        failed_stage: step.codeGateFailedStage,
        task_id: step.taskId,
      },
    });
    if (!step.codeGatePassed) {
      // Don-Bot held the step itself; record the hold so audit() sees the drift handled.
      await this.ledger.write(LedgerEntryType.PRE_NODE, who, {
        clusterKey: this.clusterKey,
        decisionId,
        causedBy: gate.entryId,
        payload: {
          hold: 'Don-Bot code gate failed; step not merged',
          failed_stage: step.codeGateFailedStage,
        },
      });
    }
    if (step.merged && step.mergeCommit) {
      await this.ledger.writeAction(who, ACTION_MERGE_STEP, {
        clusterKey: this.clusterKey,
        decisionId,
        causedBy: gate.entryId,
        extraPayload: {
          branch: step.branch,
          merge_commit: step.mergeCommit,
          files: step.filesChanged,
        },
      });
    }
  }

  /**
   * One cluster-gate run. Called by the gate inside its Writer Lease, right after it
   * decided (and, on ALLOW, merged), so the action record comes from the code path
   * that performed the merge.
   */
  async recordGate(result: GateResult): Promise<void> {
    const { change, evaluation } = result;
    const decisionId = mergeDecisionId(result.goalId, change.combinedDiffHash);
    const prior = await this.entriesFor(decisionId);
    const preNode = prior.find((e) => e.entryType === LedgerEntryType.PRE_NODE);
    const resolved = prior.some(
      (e) =>
        e.entryType === LedgerEntryType.VERIFICATION || e.entryType === LedgerEntryType.TERMINAL,
    );
    const common = { clusterKey: this.clusterKey, decisionId };
    const facts = {
      goal_id: result.goalId,
      combined_diff_hash: change.combinedDiffHash,
      head_sha: change.headSha,
      files: change.files.map((f) => f.path),
      pack: `${evaluation.pack}@${evaluation.packVersion}`,
      verdict: evaluation.verdict,
      card_id: result.card?.id ?? null,
    };

    // Held, and already recorded as held with nothing new: stay idempotent.
    if (result.outcome === 'held' && preNode && !resolved) return;

    // The owner answered a hold that this ledger recorded.
    let causedBy: string | undefined;
    if (preNode && !resolved && result.approval) {
      const card = { card_id: result.card?.id ?? null, approver: result.approval.approver };
      if (result.approval.decision === 'approved' && evaluation.verdict === 'ALLOW') {
        const hat = await this.ledger.write(
          LedgerEntryType.HUMAN_AUTHORISED_TRANSITION,
          result.approval.approver,
          {
            ...common,
            causedBy: preNode.entryId,
            payload: { ...card, approved_diff_hash: result.approval.diffHash },
          },
        );
        const verification = await this.ledger.writeVerification(
          GATE_IDENTITY,
          VerificationResult.SUFFICIENT,
          {
            ...common,
            causedBy: preNode.entryId,
            extraPayload: {
              reason: 'owner approved this exact change',
              authorised_by: hat.entryId,
            },
          },
        );
        causedBy = verification.entryId;
      } else if (result.approval.decision === 'rejected') {
        const verification = await this.ledger.writeVerification(
          GATE_IDENTITY,
          VerificationResult.INSUFFICIENT,
          {
            ...common,
            causedBy: preNode.entryId,
            extraPayload: { ...card, reason: 'owner rejected this change' },
          },
        );
        await this.ledger.write(LedgerEntryType.TERMINAL, GATE_IDENTITY, {
          ...common,
          causedBy: verification.entryId,
          payload: { reason: 'goal kept off main; a human must decide what happens next' },
        });
        return;
      }
    }

    // Older versions of this goal that are still held can never merge now: this run is
    // about a newer version. Their holds did their job, so close them as superseded.
    const goalPrefix = `merge:${result.goalId}:`;
    for (const hold of await this.openHolds((d) => d.startsWith(goalPrefix) && d !== decisionId)) {
      await this.closeHold(
        hold,
        `superseded by ${change.combinedDiffHash}; this version never reached ${change.baseBranch}`,
      );
    }

    for (const rule of evaluation.rules) {
      const allowed = rule.verdict === 'ALLOW';
      const decision = await this.ledger.writeGateDecision(GATE_IDENTITY, rule.rule, {
        ...common,
        allowed,
        ...(causedBy ? { causedBy } : {}),
        extraPayload: {
          ...facts,
          rule_fired: rule.fired,
          reason: rule.reason,
          authority: rule.authority,
        },
      });
      if (!allowed && !preNode) {
        await this.ledger.write(LedgerEntryType.PRE_NODE, GATE_IDENTITY, {
          ...common,
          causedBy: decision.entryId,
          payload: {
            ...facts,
            hold:
              rule.verdict === 'DENY'
                ? 'merge refused'
                : 'merge held; Decision Deck card opened for an independent approval',
          },
        });
      }
    }

    if (result.outcome === 'merged' && result.mergeCommit) {
      await this.ledger.writeAction(GATE_IDENTITY, ACTION_MERGE_GOAL, {
        ...common,
        ...(causedBy ? { causedBy } : {}),
        extraPayload: {
          ...facts,
          merge_commit: result.mergeCommit,
          base_branch: change.baseBranch,
        },
      });
    }
  }

  /**
   * One check of Don-Bot's push guard. Nothing is pushed, so no action is recorded and
   * enforcement() judges the decision on its gate records alone.
   */
  async recordPushCheck(push: PushEvidence): Promise<void> {
    const decisionId = pushDecisionId(push.goalId, push.headSha);
    const decision = await this.ledger.writeGateDecision(GATE_IDENTITY, PUSH_GUARD_PRIMITIVE, {
      clusterKey: this.clusterKey,
      decisionId,
      allowed: push.allowed,
      extraPayload: {
        source: 'Don-Bot assertGitPushAllowed with headSha (recorded, not re-run)',
        goal_id: push.goalId,
        head_sha: push.headSha,
        card_id: push.cardId,
        blocked_reason: push.blockedReason,
      },
    });
    if (push.allowed) {
      // An earlier block of this push ends here: the owner approved this commit.
      for (const hold of await this.openHolds((d) => d === decisionId)) {
        await this.closeHold(hold, 'owner approved pushing this exact commit');
      }
      return;
    }
    const hold = await this.ledger.write(LedgerEntryType.PRE_NODE, GATE_IDENTITY, {
      clusterKey: this.clusterKey,
      decisionId,
      causedBy: decision.entryId,
      payload: { hold: 'push blocked by Don-Bot push guard', blocked_reason: push.blockedReason },
    });
    if (push.blockedReason === 'approval_consumed') {
      // A replay of a used approval: the block is the final answer, nothing to follow up.
      await this.closeHold(hold, 'replay refused: a new push needs a new approval');
    }
  }
}

export interface EvidenceReport {
  readonly path: string;
  readonly entries: number;
  readonly integrity: boolean;
  readonly checkpoint: { readonly sequence: number; readonly entryHash: string } | null;
  readonly enforcement: Readonly<Record<string, string>>;
  readonly audit: {
    readonly passed: readonly string[];
    readonly failed: readonly string[];
    readonly violations: Readonly<Record<string, readonly string[]>>;
  };
}

/** Reads a ledger file back and checks it: integrity, enforcement per decision, audit. */
export async function verifyEvidence(path: string): Promise<EvidenceReport> {
  const ledger = new VerbaLedger(new JsonlLedgerStore(path));
  let entries = 0;
  for await (const _ of ledger.store.allEntries()) entries++;
  const integrity = await ledger.verifyIntegrity();
  const checkpoint = await ledger.currentCheckpoint();
  const audit = await ledger.audit();
  return {
    path,
    entries,
    integrity,
    checkpoint: checkpoint
      ? { sequence: checkpoint.sequence, entryHash: checkpoint.entryHash }
      : null,
    enforcement: await ledger.enforcementByDecision(),
    audit: { passed: audit.checksPassed, failed: audit.checksFailed, violations: audit.violations },
  };
}
