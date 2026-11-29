// VSL POC: bound push approvals (assertGitPushAllowed with headSha). Not in upstream v0.6.0.
import { describe, expect, test } from 'bun:test';
import {
  createDecisionCard,
  openDonDb,
  recordTurn,
  resolveDecisionCard,
  withdrawTurn,
  type DonDatabase,
} from '@don-bot/spine';
import {
  GitPushBlockedError,
  assertGitPushAllowed,
  gitPushApprovalKey,
  isGitPushApprovalConsumed,
  requestGitPushApproval,
} from './worktree.ts';

const SHA_A = 'a'.repeat(40);
const SHA_B = 'b'.repeat(40);
const CLEAN = '+export const ok = true;';

function withDb(fn: (db: DonDatabase) => void): void {
  const db = openDonDb(':memory:');
  try {
    fn(db);
  } finally {
    db.close();
  }
}

function ownerApproves(db: DonDatabase, cardId: string, turnId = `turn-${cardId}`): void {
  recordTurn(db, { turnId, sessionId: 'cockpit', ownerText: `Approve ${cardId}`, status: 'done' });
  resolveDecisionCard(db, cardId, 'Approve', turnId);
}

function reasonOf(fn: () => void): string | null {
  try {
    fn();
    return null;
  } catch (err) {
    if (err instanceof GitPushBlockedError) return err.reason;
    throw err;
  }
}

describe('bound push approvals (headSha)', () => {
  test('without headSha the check behaves exactly as before', () => {
    withDb((db) => {
      const card = createDecisionCard(db, {
        sourceAgentId: 'lead',
        taskId: 't1',
        kind: 'git_push',
        question: 'Push?',
      });
      resolveDecisionCard(db, card.id, 'Approve');
      expect(
        reasonOf(() => assertGitPushAllowed(db, { taskId: 't1', diffText: CLEAN })),
      ).toBeNull();
      // Unbound mode never consumes, so it passes again.
      expect(
        reasonOf(() => assertGitPushAllowed(db, { taskId: 't1', diffText: CLEAN })),
      ).toBeNull();
    });
  });

  test('an approval for this exact commit passes once, then is consumed', () => {
    withDb((db) => {
      const card = requestGitPushApproval(db, { taskId: 't1', headSha: SHA_A });
      expect(card.idempotencyKey).toBe(gitPushApprovalKey('t1', SHA_A));
      ownerApproves(db, card.id);

      const push = () =>
        assertGitPushAllowed(db, { taskId: 't1', headSha: SHA_A, diffText: CLEAN });
      expect(reasonOf(push)).toBeNull();
      expect(isGitPushApprovalConsumed(db, card.id)).toBe(true);
      expect(reasonOf(push)).toBe('approval_consumed');
    });
  });

  test('an approval for another commit, or an unbound one, does not cover this commit', () => {
    withDb((db) => {
      const card = requestGitPushApproval(db, { taskId: 't1', headSha: SHA_A });
      ownerApproves(db, card.id);
      expect(
        reasonOf(() => assertGitPushAllowed(db, { taskId: 't1', headSha: SHA_B, diffText: CLEAN })),
      ).toBe('approval_not_bound');

      const legacy = createDecisionCard(db, {
        sourceAgentId: 'lead',
        taskId: 't2',
        kind: 'git_push',
        question: 'Push?',
      });
      ownerApproves(db, legacy.id);
      expect(
        reasonOf(() => assertGitPushAllowed(db, { taskId: 't2', headSha: SHA_A, diffText: CLEAN })),
      ).toBe('approval_not_bound');
    });
  });

  test('no approval at all is still missing_approval', () => {
    withDb((db) => {
      expect(
        reasonOf(() => assertGitPushAllowed(db, { taskId: 't1', headSha: SHA_A, diffText: CLEAN })),
      ).toBe('missing_approval');
    });
  });

  test('a bound approval needs an authorised owner turn', () => {
    withDb((db) => {
      const noTurn = requestGitPushApproval(db, { taskId: 't1', headSha: SHA_A });
      resolveDecisionCard(db, noTurn.id, 'Approve');
      expect(
        reasonOf(() => assertGitPushAllowed(db, { taskId: 't1', headSha: SHA_A, diffText: CLEAN })),
      ).toBe('approval_not_authorized');

      const withdrawn = requestGitPushApproval(db, { taskId: 't2', headSha: SHA_A });
      ownerApproves(db, withdrawn.id, 'turn-gone');
      withdrawTurn(db, 'turn-gone');
      expect(
        reasonOf(() => assertGitPushAllowed(db, { taskId: 't2', headSha: SHA_A, diffText: CLEAN })),
      ).toBe('approval_not_authorized');
    });
  });

  test('a failed secret scan does not consume the approval', () => {
    withDb((db) => {
      const card = requestGitPushApproval(db, { taskId: 't1', headSha: SHA_A });
      ownerApproves(db, card.id);
      const secret = `+const k = "${['sk', 'ant', 'api03', 'abcdefghijklmnop123456'].join('-')}";`;
      expect(
        reasonOf(() =>
          assertGitPushAllowed(db, { taskId: 't1', headSha: SHA_A, diffText: secret }),
        ),
      ).toBe('secret_detected');
      expect(isGitPushApprovalConsumed(db, card.id)).toBe(false);
    });
  });

  test('a rejected card never approves', () => {
    withDb((db) => {
      const card = requestGitPushApproval(db, { taskId: 't1', headSha: SHA_A });
      recordTurn(db, {
        turnId: 'turn-r',
        sessionId: 'cockpit',
        ownerText: 'Reject',
        status: 'done',
      });
      resolveDecisionCard(db, card.id, 'Reject', 'turn-r');
      expect(
        reasonOf(() => assertGitPushAllowed(db, { taskId: 't1', headSha: SHA_A, diffText: CLEAN })),
      ).toBe('missing_approval');
    });
  });

  test('requestGitPushApproval refuses a short commit id', () => {
    withDb((db) => {
      expect(() => requestGitPushApproval(db, { taskId: 't1', headSha: 'abc123' })).toThrow();
    });
  });
});
