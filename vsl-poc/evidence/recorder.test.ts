import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Enforcement, LedgerEntryType } from '@supersemantics/vsl-core';
import { resolveDecisionCard } from '../../packages/spine/src/budget.ts';
import { type DonDatabase, openDonDb } from '../../packages/spine/src/db.ts';
import { recordTurn } from '../../packages/spine/src/turn-lock.ts';
import {
  createSpecialistWorktree,
  mergeWorktreeIntoMain,
} from '../../packages/team/src/worktree.ts';
import { type GoalSession, endGoal, resumeGoal, startGoal } from '../collector/collector.ts';
import { gateGoalMerge } from '../gate/gate.ts';
import { loadPolicyPack } from '../policy/pack.ts';
import {
  ACTION_MERGE_GOAL,
  EvidenceRecorder,
  GATE_IDENTITY,
  ledgerPath,
  mergeDecisionId,
  stepDecisionId,
  verifyEvidence,
} from './recorder.ts';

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

function setup() {
  const repo = mkdtempSync(join(tmpdir(), 'vsl-evidence-'));
  temps.push(repo);
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'config', 'user.name', 'Test');
  git(repo, 'config', 'user.email', 'test@local.invalid');
  git(repo, 'config', 'core.autocrlf', 'false');
  write(repo, '.gitignore', '.don/\n');
  write(repo, 'src/auth/session.ts', 'export const ttl = 30;\n');
  write(repo, 'src/permissions/roles.ts', "export const support = ['tickets:read'];\n");
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'baseline');
  mkdirSync(join(repo, '.don'), { recursive: true });
  const db = openDonDb(join(repo, '.don', 'factory.sqlite'));
  dbs.push(db);
  return { repo, db, evidence: EvidenceRecorder.open(repo, pack) };
}

async function step(
  repo: string,
  evidence: EvidenceRecorder,
  session: GoalSession,
  stepId: string,
  role: 'api-keeper' | 'pipeline-forge',
  files: Record<string, string>,
) {
  const taskId = `${session.goalId}-${stepId}`;
  const wt = createSpecialistWorktree(repo, { taskId, roleId: role });
  for (const [path, content] of Object.entries(files)) write(wt.path, path, content);
  git(wt.path, 'add', '-A');
  git(wt.path, 'commit', '-q', '-m', taskId);
  const merged = await mergeWorktreeIntoMain(repo, wt, { cleanupOnSuccess: true });
  await evidence.recordStep({
    goalId: session.goalId,
    stepId,
    role,
    taskId,
    branch: session.branch,
    codeGatePassed: true,
    codeGateFailedStage: null,
    merged: merged.merged,
    mergeCommit: merged.mergeCommit ?? null,
    filesChanged: Object.keys(files),
  });
}

async function sensitiveGoal(repo: string, evidence: EvidenceRecorder, goalId: string) {
  const session = await startGoal(repo, goalId);
  await step(repo, evidence, session, 's1', 'api-keeper', {
    'src/auth/session.ts': "export const ttl = '30d';\n",
  });
  await step(repo, evidence, session, 's2', 'pipeline-forge', {
    'src/permissions/roles.ts': "export const support = ['tickets:read', 'users:write'];\n",
  });
  await endGoal(session);
  return session;
}

function owner(db: DonDatabase, cardId: string, answer: string) {
  const turnId = `turn-${cardId}`;
  recordTurn(db, {
    turnId,
    sessionId: 'cockpit',
    ownerText: `${answer} ${cardId}`,
    status: 'done',
  });
  resolveDecisionCard(db, cardId, answer, turnId);
}

async function entries(repo: string) {
  return readFileSync(ledgerPath(repo), 'utf8')
    .split('\n')
    .filter((l) => l.length > 0)
    .map((l) => JSON.parse(l) as Record<string, any>);
}

describe('hash-chained governance evidence', () => {
  test('approved goal: intact chain, BEFORE_ACTION, audit passes', async () => {
    const { repo, db, evidence } = setup();
    const session = await sensitiveGoal(repo, evidence, 'g-ok');
    const held = await gateGoalMerge({ session, pack, db, evidence });
    owner(db, held.card!.id, 'Approve');
    const merged = await gateGoalMerge({ session, pack, db, evidence });
    expect(merged.outcome).toBe('merged');

    const report = await verifyEvidence(ledgerPath(repo));
    expect(report.integrity).toBe(true);
    const decision = mergeDecisionId('g-ok', merged.change.combinedDiffHash);
    expect(report.enforcement[decision]).toBe(Enforcement.BEFORE_ACTION);
    expect(report.enforcement[stepDecisionId('g-ok', 's1')]).toBe(Enforcement.BEFORE_ACTION);
    expect(report.audit.failed).toEqual([]);

    const types = (await entries(repo))
      .filter((e) => e.decision_id === decision)
      .map((e) => (e.payload.action ? `ACTION:${e.payload.action.name}` : e.entry_type));
    expect(types).toEqual([
      'MONITOR', // gate: held
      'PRE_NODE', // hold + card
      'HUMAN_AUTHORISED_TRANSITION', // owner approval
      'VERIFICATION', // SUFFICIENT
      'MONITOR', // gate: allowed
      `ACTION:${ACTION_MERGE_GOAL}`,
    ]);
    const all = await entries(repo);
    expect(all.every((e) => e.cluster_key === evidence.clusterKey)).toBe(true);
  });

  test('a held goal nobody answered stays an open item in the audit', async () => {
    const { repo, db, evidence } = setup();
    const session = await sensitiveGoal(repo, evidence, 'g-open');
    const held = await gateGoalMerge({ session, pack, db, evidence });
    const report = await verifyEvidence(ledgerPath(repo));
    expect(report.integrity).toBe(true);
    // Denied and no action: the gate held.
    expect(report.enforcement[mergeDecisionId('g-open', held.change.combinedDiffHash)]).toBe(
      Enforcement.BEFORE_ACTION,
    );
    expect(report.audit.failed).toEqual(['pre_node_has_verification']);
  });

  test('re-running the gate on an unanswered hold writes nothing new', async () => {
    const { repo, db, evidence } = setup();
    const session = await sensitiveGoal(repo, evidence, 'g-idem');
    await gateGoalMerge({ session, pack, db, evidence });
    const before = (await entries(repo)).length;
    await gateGoalMerge({ session, pack, db, evidence });
    expect((await entries(repo)).length).toBe(before);
  });

  test('a rejected goal is TERMINAL and the audit asks for a human decision', async () => {
    const { repo, db, evidence } = setup();
    const session = await sensitiveGoal(repo, evidence, 'g-no');
    const held = await gateGoalMerge({ session, pack, db, evidence });
    owner(db, held.card!.id, 'Reject');
    expect((await gateGoalMerge({ session, pack, db, evidence })).outcome).toBe('denied');
    const report = await verifyEvidence(ledgerPath(repo));
    expect(report.audit.failed).toEqual([
      'insufficient_verification_has_specification_update',
      'terminal_has_human_authorised_transition',
    ]);
    const kinds = (await entries(repo)).map((e) => e.entry_type);
    expect(kinds).toContain(LedgerEntryType.TERMINAL);
  });

  test('a newer version closes the old hold as superseded; only the new one stays open', async () => {
    const { repo, db, evidence } = setup();
    const session = await sensitiveGoal(repo, evidence, 'g-v2');
    const first = await gateGoalMerge({ session, pack, db, evidence });
    owner(db, first.card!.id, 'Approve');
    await resumeGoal(session);
    await step(repo, evidence, session, 's3', 'api-keeper', {
      'src/auth/session.ts': "export const ttl = '90d';\n",
    });
    await endGoal(session);
    const second = await gateGoalMerge({ session, pack, db, evidence });
    expect(second.outcome).toBe('held');

    const all = await entries(repo);
    const oldDecision = mergeDecisionId('g-v2', first.change.combinedDiffHash);
    const newDecision = mergeDecisionId('g-v2', second.change.combinedDiffHash);
    const superseded = all.find(
      (e) => e.decision_id === oldDecision && e.entry_type === 'VERIFICATION',
    );
    expect(superseded!.payload.reason).toContain('superseded by');
    const report = await verifyEvidence(ledgerPath(repo));
    expect(report.audit.failed).toEqual(['pre_node_has_verification']);
    const openIds = report.audit.violations['pre_node_has_verification']!;
    expect(openIds.map((id) => all.find((e) => e.entry_id === id)!.decision_id)).toEqual([
      newDecision,
    ]);
  });

  test('push checks: a block is closed by the later approval, a replay block closes itself', async () => {
    const { repo, evidence } = setup();
    const headSha = 'c'.repeat(40);
    const push = (allowed: boolean, blockedReason: string | null) =>
      evidence.recordPushCheck({
        goalId: 'g-push',
        headSha,
        cardId: 'card-1',
        allowed,
        blockedReason,
      });
    await push(false, 'missing_approval');
    expect((await verifyEvidence(ledgerPath(repo))).audit.failed).toEqual([
      'pre_node_has_verification',
    ]);
    await push(true, null);
    await push(false, 'approval_consumed');
    const report = await verifyEvidence(ledgerPath(repo));
    expect(report.audit.failed).toEqual([]);
    // Last check denied and nothing was pushed: the guard held.
    expect(report.enforcement[`push:g-push:${headSha}`]).toBe(Enforcement.BEFORE_ACTION);
  });

  test('a merge the gate did not hold shows as AFTER_ACTION', async () => {
    const { repo, db, evidence } = setup();
    const session = await sensitiveGoal(repo, evidence, 'g-forced');
    const held = await gateGoalMerge({ session, pack, db, evidence });
    // Someone merges anyway and the action is recorded (item 8's exporter will find such merges in git).
    await evidence.ledger.writeAction(GATE_IDENTITY, ACTION_MERGE_GOAL, {
      decisionId: mergeDecisionId('g-forced', held.change.combinedDiffHash),
      clusterKey: evidence.clusterKey,
      extraPayload: { note: 'merged outside the gate' },
    });
    const report = await verifyEvidence(ledgerPath(repo));
    expect(report.enforcement[mergeDecisionId('g-forced', held.change.combinedDiffHash)]).toBe(
      Enforcement.AFTER_ACTION,
    );
  });

  test('editing the ledger file breaks integrity, and the ledger then refuses new writes', async () => {
    const { repo, db, evidence } = setup();
    const session = await startGoal(repo, 'g-tamper');
    await step(repo, evidence, session, 's1', 'api-keeper', {
      'src/api/x.ts': 'export const x = 1;\n',
    });
    await endGoal(session);
    await gateGoalMerge({ session, pack, db, evidence });
    expect((await verifyEvidence(ledgerPath(repo))).integrity).toBe(true);

    const path = ledgerPath(repo);
    const lines = readFileSync(path, 'utf8').split('\n');
    const last = lines.filter((l) => l.length > 0).length - 1;
    const entry = JSON.parse(lines[last]!);
    entry.payload.merge_commit = '0'.repeat(40);
    lines[last] = JSON.stringify(entry);
    writeFileSync(path, lines.join('\n'), 'utf8');

    expect((await verifyEvidence(path)).integrity).toBe(false);
    await expect(
      EvidenceRecorder.open(repo, pack).ledger.writeMonitor(GATE_IDENTITY, false, {}),
    ).rejects.toThrow(/tampered/);
  });
});
