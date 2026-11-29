import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { listDecisionCards, resolveDecisionCard } from '../../packages/spine/src/budget.ts';
import { type DonDatabase, openDonDb } from '../../packages/spine/src/db.ts';
import { recordTurn, withdrawTurn } from '../../packages/spine/src/turn-lock.ts';
import {
  createSpecialistWorktree,
  mergeWorktreeIntoMain,
} from '../../packages/team/src/worktree.ts';
import { type GoalSession, endGoal, resumeGoal, startGoal } from '../collector/collector.ts';
import { evaluateGoal } from '../policy/evaluate.ts';
import { loadPolicyPack } from '../policy/pack.ts';
import {
  approvalFromCard,
  CARD_KIND,
  CARD_OPTIONS,
  cardKey,
  gateGoalMerge,
  isApprovalConsumed,
  recordApprovalUse,
} from './gate.ts';

setDefaultTimeout(60_000);

const pack = loadPolicyPack(join(import.meta.dir, '..', 'policies', 'donbot-poc.policy.json'));
const temps: string[] = [];
const dbs: DonDatabase[] = [];
afterEach(() => {
  while (dbs.length > 0) dbs.pop()!.close();
  while (temps.length > 0) {
    rmSync(temps.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

function git(cwd: string, ...args: string[]): string {
  const res = spawnSync(
    'git',
    ['-c', 'core.autocrlf=false', '-c', 'commit.gpgsign=false', ...args],
    {
      cwd,
      encoding: 'utf8',
    },
  );
  if (res.status !== 0) throw new Error(`git ${args.join(' ')}: ${res.stderr}`);
  return res.stdout.trim();
}

function write(root: string, path: string, content: string): void {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), content, 'utf8');
}

function setup(): { repo: string; db: DonDatabase } {
  const repo = mkdtempSync(join(tmpdir(), 'vsl-gate-'));
  temps.push(repo);
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'config', 'user.name', 'Test');
  git(repo, 'config', 'user.email', 'test@local.invalid');
  git(repo, 'config', 'core.autocrlf', 'false');
  write(repo, '.gitignore', '.don/\n');
  write(repo, 'src/auth/session.ts', 'export const ttl = 30;\n');
  write(repo, 'src/permissions/roles.ts', "export const support = ['tickets:read'];\n");
  write(repo, 'src/api/routes.ts', 'export const v = 1;\n');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'baseline');
  mkdirSync(join(repo, '.don'), { recursive: true });
  const db = openDonDb(join(repo, '.don', 'factory.sqlite'));
  dbs.push(db);
  return { repo, db };
}

async function step(repo: string, taskId: string, files: Record<string, string>) {
  const wt = createSpecialistWorktree(repo, { taskId, roleId: 'api-keeper' });
  for (const [path, content] of Object.entries(files)) write(wt.path, path, content);
  git(wt.path, 'add', '-A');
  git(wt.path, 'commit', '-q', '-m', taskId);
  expect((await mergeWorktreeIntoMain(repo, wt, { cleanupOnSuccess: true })).merged).toBe(true);
}

async function sensitiveGoal(repo: string, goalId: string): Promise<GoalSession> {
  const session = await startGoal(repo, goalId);
  await step(repo, `${goalId}-auth`, { 'src/auth/session.ts': "export const ttl = '30d';\n" });
  await step(repo, `${goalId}-authz`, {
    'src/permissions/roles.ts': "export const support = ['tickets:read', 'users:write'];\n",
  });
  await endGoal(session);
  return session;
}

function ownerResolves(db: DonDatabase, cardId: string, answer: string, turnId = `turn-${cardId}`) {
  recordTurn(db, {
    turnId,
    sessionId: 'cockpit',
    ownerText: `${answer} ${cardId}`,
    status: 'done',
  });
  return resolveDecisionCard(db, cardId, answer, turnId);
}

const mainSha = (repo: string) => git(repo, 'rev-parse', 'main');

describe('Cluster Pre-Node at merge', () => {
  test('ordinary goal: ALLOW merges the goal branch into main', async () => {
    const { repo, db } = setup();
    const session = await startGoal(repo, 'g-ordinary');
    await step(repo, 'g-ordinary-a', { 'src/api/routes.ts': 'export const v = 2;\n' });
    await endGoal(session);

    const res = await gateGoalMerge({ session, pack, db });
    expect(res.outcome).toBe('merged');
    expect(res.evaluation.verdict).toBe('ALLOW');
    expect(res.mergeCommit).toBe(mainSha(repo));
    expect(git(repo, 'log', '-1', '--format=%s', 'main')).toContain('vsl: merge goal g-ordinary');
    expect(listDecisionCards(db)).toHaveLength(0);
  });

  test('auth + authz with no approval: held, one Don-Bot DecisionCard opened', async () => {
    const { repo, db } = setup();
    const before = mainSha(repo);
    const session = await sensitiveGoal(repo, 'g-sensitive');

    const res = await gateGoalMerge({ session, pack, db });
    expect(res.outcome).toBe('held');
    expect(res.evaluation.verdict).toBe('REQUIRE_APPROVAL');
    expect(mainSha(repo)).toBe(before);

    const cards = listDecisionCards(db, 'pending');
    expect(cards).toHaveLength(1);
    expect(cards[0]!.kind).toBe(CARD_KIND);
    expect(cards[0]!.options).toEqual([...CARD_OPTIONS]);
    expect(cards[0]!.idempotencyKey).toBe(cardKey('g-sensitive', res.change.combinedDiffHash));
    expect(cards[0]!.question).toContain(res.change.combinedDiffHash);
    expect(cards[0]!.question).toContain('authentication');

    // Running the gate again does not open a second card for the same change.
    await gateGoalMerge({ session, pack, db });
    expect(listDecisionCards(db)).toHaveLength(1);
  });

  test('owner approves the card: the next gate run merges', async () => {
    const { repo, db } = setup();
    const session = await sensitiveGoal(repo, 'g-approved');
    const held = await gateGoalMerge({ session, pack, db });
    ownerResolves(db, held.card!.id, 'Approve');

    const res = await gateGoalMerge({ session, pack, db });
    expect(res.outcome).toBe('merged');
    expect(res.evaluation.rules[0]!.reason).toContain('human:don-owner');
    expect(mainSha(repo)).toBe(res.mergeCommit!);
  });

  test('an approval that let a merge through is consumed and cannot approve again', async () => {
    const { repo, db } = setup();
    const session = await sensitiveGoal(repo, 'g-once');
    const held = await gateGoalMerge({ session, pack, db });
    ownerResolves(db, held.card!.id, 'Approve');
    expect(isApprovalConsumed(db, held.card!.id)).toBe(false);

    const merged = await gateGoalMerge({ session, pack, db });
    expect(merged.outcome).toBe('merged');
    expect(isApprovalConsumed(db, held.card!.id)).toBe(true);

    // The evaluator now treats that card as spent.
    const resolvedCard = listDecisionCards(db).find((c) => c.id === held.card!.id)!;
    const { approval } = approvalFromCard(db, resolvedCard, merged.change.combinedDiffHash);
    expect(approval!.consumed).toBe(true);
    const again = evaluateGoal(pack, {
      goalId: 'g-once',
      files: merged.change.files.map((f) => f.path),
      combinedDiffHash: merged.change.combinedDiffHash,
      approval: approval!,
    });
    expect(again.verdict).toBe('REQUIRE_APPROVAL');
    expect(again.rules[0]!.reason).toContain('already used');

    // Recording a second use of the same card is an error, never silent.
    expect(() =>
      recordApprovalUse(db, {
        cardId: held.card!.id,
        goalId: 'g-once',
        diffHash: merged.change.combinedDiffHash,
        mergeCommit: merged.mergeCommit!,
      }),
    ).toThrow();
  });

  test('a merge that needed no approval consumes nothing', async () => {
    const { repo, db } = setup();
    const session = await startGoal(repo, 'g-plain');
    await step(repo, 'g-plain-a', { 'src/api/routes.ts': 'export const v = 9;\n' });
    await endGoal(session);
    expect((await gateGoalMerge({ session, pack, db })).outcome).toBe('merged');
    expect(
      db.raw.prepare('SELECT COUNT(*) AS n FROM vsl_gate_approval_uses').get() as { n: number },
    ).toEqual({ n: 0 });
  });

  test('owner rejects the card: denied, main untouched', async () => {
    const { repo, db } = setup();
    const before = mainSha(repo);
    const session = await sensitiveGoal(repo, 'g-rejected');
    const held = await gateGoalMerge({ session, pack, db });
    ownerResolves(db, held.card!.id, 'Reject');

    const res = await gateGoalMerge({ session, pack, db });
    expect(res.outcome).toBe('denied');
    expect(res.evaluation.verdict).toBe('DENY');
    expect(mainSha(repo)).toBe(before);
  });

  test('a change after approval needs a new approval (new card, old one not reused)', async () => {
    const { repo, db } = setup();
    const before = mainSha(repo);
    const session = await sensitiveGoal(repo, 'g-late');
    const held = await gateGoalMerge({ session, pack, db });
    ownerResolves(db, held.card!.id, 'Approve');

    await resumeGoal(session);
    await step(repo, 'g-late-more', { 'src/auth/session.ts': "export const ttl = '90d';\n" });
    await endGoal(session);

    const res = await gateGoalMerge({ session, pack, db });
    expect(res.outcome).toBe('held');
    expect(res.evaluation.rules[0]!.reason).toContain('differs from what was approved');
    expect(res.card!.id).not.toBe(held.card!.id);
    expect(res.card!.status).toBe('pending');
    expect(mainSha(repo)).toBe(before);
  });

  test('an approval from a withdrawn owner turn does not count', async () => {
    const { repo, db } = setup();
    const session = await sensitiveGoal(repo, 'g-withdrawn');
    const held = await gateGoalMerge({ session, pack, db });
    ownerResolves(db, held.card!.id, 'Approve', 'turn-withdrawn');
    withdrawTurn(db, 'turn-withdrawn');

    const res = await gateGoalMerge({ session, pack, db });
    expect(res.outcome).toBe('held');
    expect(res.approvalNote).toContain('withdrawn');
  });

  test('a card resolved without an owner turn, or with an unclear answer, does not count', async () => {
    const { repo, db } = setup();
    const session = await sensitiveGoal(repo, 'g-noturn');
    const held = await gateGoalMerge({ session, pack, db });
    resolveDecisionCard(db, held.card!.id, 'Approve');
    let res = await gateGoalMerge({ session, pack, db });
    expect(res.outcome).toBe('held');
    expect(res.approvalNote).toContain('without an owner turn');

    ownerResolves(db, held.card!.id, 'sure, why not');
    res = await gateGoalMerge({ session, pack, db });
    expect(res.outcome).toBe('held');
    expect(res.approvalNote).toContain('neither Approve nor Reject');
  });

  test('a merge conflict with main aborts cleanly', async () => {
    const { repo, db } = setup();
    const session = await startGoal(repo, 'g-conflict');
    await step(repo, 'g-conflict-a', { 'src/api/routes.ts': 'export const v = 2;\n' });
    await endGoal(session);
    write(repo, 'src/api/routes.ts', 'export const v = 3;\n');
    git(repo, 'commit', '-q', '-am', 'main moved');
    const before = mainSha(repo);

    const res = await gateGoalMerge({ session, pack, db });
    expect(res.outcome).toBe('conflict');
    expect(res.conflictFiles).toEqual(['src/api/routes.ts']);
    expect(mainSha(repo)).toBe(before);
    expect(git(repo, 'status', '--porcelain')).toBe('');
  });
});
