import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Enforcement } from '@supersemantics/vsl-core';
import { resolveDecisionCard } from '../../packages/spine/src/budget.ts';
import { type DonDatabase, openDonDb } from '../../packages/spine/src/db.ts';
import { appendEvent } from '../../packages/spine/src/events.ts';
import { recordTurn } from '../../packages/spine/src/turn-lock.ts';
import {
  createSpecialistWorktree,
  mergeWorktreeIntoMain,
} from '../../packages/team/src/worktree.ts';
import { type GoalSession, endGoal, startGoal } from '../collector/collector.ts';
import { EvidenceRecorder, ledgerPath, mergeDecisionId } from '../evidence/recorder.ts';
import { gateGoalMerge } from '../gate/gate.ts';
import { loadPolicyPack } from '../policy/pack.ts';
import { checkAnchors, exportEvidence, exportPath } from './export.ts';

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
  const repo = mkdtempSync(join(tmpdir(), 'vsl-export-'));
  temps.push(repo);
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'config', 'user.name', 'Test');
  git(repo, 'config', 'user.email', 'test@local.invalid');
  git(repo, 'config', 'core.autocrlf', 'false');
  write(repo, '.gitignore', '.don/\n');
  write(repo, 'src/auth/session.ts', 'export const ttl = 30;\n');
  write(repo, 'src/permissions/roles.ts', "export const support = ['tickets:read'];\n");
  write(repo, 'README.md', '# demo\n');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'baseline');
  mkdirSync(join(repo, '.don'), { recursive: true });
  const db = openDonDb(join(repo, '.don', 'factory.sqlite'));
  dbs.push(db);
  return { repo, db, evidence: EvidenceRecorder.open(repo, pack) };
}

async function step(
  repo: string,
  evidence: EvidenceRecorder | null,
  session: GoalSession | null,
  stepId: string,
  files: Record<string, string>,
) {
  const taskId = `${session?.goalId ?? 'plain'}-${stepId}`;
  const wt = createSpecialistWorktree(repo, { taskId, roleId: 'api-keeper' });
  for (const [path, content] of Object.entries(files)) write(wt.path, path, content);
  git(wt.path, 'add', '-A');
  git(wt.path, 'commit', '-q', '-m', taskId);
  const merged = await mergeWorktreeIntoMain(repo, wt, { cleanupOnSuccess: true });
  if (evidence && session) {
    await evidence.recordStep({
      goalId: session.goalId,
      stepId,
      role: 'api-keeper',
      taskId,
      branch: session.branch,
      codeGatePassed: true,
      codeGateFailedStage: null,
      merged: merged.merged,
      mergeCommit: merged.mergeCommit ?? null,
      filesChanged: Object.keys(files),
    });
  }
}

async function sensitiveGoal(repo: string, evidence: EvidenceRecorder, goalId: string) {
  const session = await startGoal(repo, goalId);
  await step(repo, evidence, session, 's1', {
    'src/auth/session.ts': "export const ttl = '30d';\n",
  });
  await step(repo, evidence, session, 's2', {
    'src/permissions/roles.ts': "export const support = ['tickets:read', 'users:write'];\n",
  });
  await endGoal(session);
  return session;
}

function approve(db: DonDatabase, cardId: string) {
  recordTurn(db, {
    turnId: `t-${cardId}`,
    sessionId: 'cockpit',
    ownerText: 'Approve',
    status: 'done',
  });
  resolveDecisionCard(db, cardId, 'Approve', `t-${cardId}`);
}

describe('evidence exporter', () => {
  test('gated and approved: every git action is confirmed, every decision BEFORE_ACTION', async () => {
    const { repo, db, evidence } = setup();
    const session = await sensitiveGoal(repo, evidence, 'g-ok');
    const held = await gateGoalMerge({ session, pack, db, evidence });
    approve(db, held.card!.id);
    await gateGoalMerge({ session, pack, db, evidence });

    const r = await exportEvidence({ repoDir: repo });
    expect(r.governanceLedger.integrity).toBe(true);
    expect(r.gitActions).toBe(3); // 2 specialist merges + 1 gate merge
    expect(r.confirmedActions).toBe(3);
    expect(r.unrecordedActions).toEqual([]);
    expect(r.recordedNotInGit).toEqual([]);
    expect(r.exportIntegrity).toBe(true);
    expect(Object.values(r.enforcement).every((e) => e === Enforcement.BEFORE_ACTION)).toBe(true);
  });

  test('a held goal merged by hand lands on the hold decision as AFTER_ACTION', async () => {
    const { repo, db, evidence } = setup();
    const session = await sensitiveGoal(repo, evidence, 'g-forced');
    const held = await gateGoalMerge({ session, pack, db, evidence });
    expect(held.outcome).toBe('held');
    git(repo, 'merge', '-q', '--no-ff', '-m', 'merge anyway', session.branch);

    const r = await exportEvidence({ repoDir: repo });
    const decision = mergeDecisionId('g-forced', held.change.combinedDiffHash);
    expect(r.unrecordedActions).toHaveLength(1);
    expect(r.unrecordedActions[0]!.decisionId).toBe(decision);
    expect(r.enforcement[decision]).toBe(Enforcement.AFTER_ACTION);
  });

  test('a direct commit to main has no gate at all: unscoped AFTER_ACTION', async () => {
    const { repo } = setup();
    write(repo, 'src/auth/session.ts', 'export const ttl = 999;\n');
    git(repo, 'commit', '-q', '-am', 'quick fix straight to main');
    const r = await exportEvidence({ repoDir: repo });
    expect(r.governanceLedger.entries).toBe(0);
    expect(r.unrecordedActions).toHaveLength(1);
    const decision = r.unrecordedActions[0]!.decisionId;
    expect(decision).toStartWith('unscoped:main:');
    expect(r.enforcement[decision]).toBe(Enforcement.AFTER_ACTION);
  });

  test('Don-Bot as it is today: specialist merges into main with no VSL are all AFTER_ACTION', async () => {
    const { repo } = setup();
    await step(repo, null, null, 'a', { 'src/auth/session.ts': "export const ttl = '30d';\n" });
    await step(repo, null, null, 'b', {
      'src/permissions/roles.ts': "export const support = ['users:write'];\n",
    });
    const r = await exportEvidence({ repoDir: repo });
    expect(r.unrecordedActions).toHaveLength(2);
    expect(Object.values(r.enforcement)).toEqual([
      Enforcement.AFTER_ACTION,
      Enforcement.AFTER_ACTION,
    ]);
  });

  test('anchors: an edited or deleted don_events row is caught; a resolved card is only "changed"', async () => {
    const { repo, db, evidence } = setup();
    appendEvent(db, { runId: 'r1', kind: 'model_output', payload: { costUsd: 0.01 } });
    appendEvent(db, { runId: 'r1', kind: 'model_output', payload: { costUsd: 0.02 } });
    const session = await sensitiveGoal(repo, evidence, 'g-anchor');
    const held = await gateGoalMerge({ session, pack, db, evidence });
    await exportEvidence({ repoDir: repo });

    const clean = await checkAnchors(exportPath(repo), join(repo, '.don', 'factory.sqlite'));
    expect(clean).toEqual({
      editedEvents: [],
      deletedEvents: [],
      changedCards: [],
      exportIntegrity: true,
    });

    db.raw.prepare('UPDATE don_events SET payload_json = \'{"costUsd":0}\' WHERE seq = 1').run();
    db.raw.prepare('DELETE FROM don_events WHERE seq = 2').run();
    approve(db, held.card!.id);
    const after = await checkAnchors(exportPath(repo), join(repo, '.don', 'factory.sqlite'));
    expect(after.editedEvents).toEqual(['1']);
    expect(after.deletedEvents).toEqual(['2']);
    expect(after.changedCards).toEqual([held.card!.id]);
  });

  test('a tampered governance ledger is reported, and the export says so', async () => {
    const { repo, db, evidence } = setup();
    const session = await sensitiveGoal(repo, evidence, 'g-tamper');
    await gateGoalMerge({ session, pack, db, evidence });
    const path = ledgerPath(repo);
    const lines = readFileSync(path, 'utf8').split('\n');
    const first = JSON.parse(lines[0]!);
    first.payload.goal_id = 'something-else';
    lines[0] = JSON.stringify(first);
    writeFileSync(path, lines.join('\n'), 'utf8');

    const r = await exportEvidence({ repoDir: repo });
    expect(r.governanceLedger.integrity).toBe(false);
    expect(r.exportIntegrity).toBe(true);
  });

  test('a merge the ledger recorded but git no longer has is reported', async () => {
    const { repo, db, evidence } = setup();
    const session = await startGoal(repo, 'g-gone');
    await step(repo, evidence, session, 's1', { 'src/api/x.ts': 'export const x = 1;\n' });
    await endGoal(session);
    const merged = await gateGoalMerge({ session, pack, db, evidence });
    expect(merged.outcome).toBe('merged');
    git(repo, 'reset', '-q', '--hard', 'HEAD~1');

    const r = await exportEvidence({ repoDir: repo });
    expect(r.recordedNotInGit).toEqual([merged.mergeCommit!]);
  });

  test("Don-Bot's own Jev verdicts in don_events become gate records", async () => {
    const { repo, db } = setup();
    appendEvent(db, {
      runId: 'run-7',
      agentId: 'api-keeper',
      kind: 'jev',
      payload: {
        layer: 'trust-jev',
        toolName: 'bash',
        decision: 'always_deny',
        reason: 'evaluator_denied',
      },
    });
    const r = await exportEvidence({ repoDir: repo });
    expect(r.donGateRecords).toBe(1);
    // Denied and no recorded tool execution: the gate held.
    expect(r.enforcement['tool:run-7:bash']).toBe(Enforcement.BEFORE_ACTION);
  });
});
