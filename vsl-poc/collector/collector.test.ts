import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  createSpecialistWorktree,
  mergeWorktreeIntoMain,
} from '../../packages/team/src/worktree.ts';
import {
  CollectorError,
  collectGoalChange,
  endGoal,
  goalBranchName,
  resumeGoal,
  startGoal,
} from './collector.ts';

// Each test builds real git repos and worktrees; git is slow on Windows.
setDefaultTimeout(60_000);

const temps: string[] = [];
afterEach(() => {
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

function initRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), 'vsl-collector-'));
  temps.push(dir);
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'user.name', 'Test');
  git(dir, 'config', 'user.email', 'test@local.invalid');
  git(dir, 'config', 'core.autocrlf', 'false');
  write(dir, '.gitignore', '.don/\n');
  write(dir, 'src/auth/session.ts', 'export const ttl = 30;\n');
  write(dir, 'src/permissions/roles.ts', "export const support = ['tickets:read'];\n");
  write(dir, 'README.md', '# demo\n');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'baseline');
  return dir;
}

/** One specialist step through Don-Bot's own worktree + Writer Lease merge. */
async function specialistStep(
  repo: string,
  taskId: string,
  roleId: 'api-keeper' | 'pipeline-forge' | 'client-qa',
  files: Record<string, string>,
) {
  const wt = createSpecialistWorktree(repo, { taskId, roleId });
  for (const [path, content] of Object.entries(files)) write(wt.path, path, content);
  git(wt.path, 'add', '-A');
  git(wt.path, 'commit', '-q', '-m', `${roleId}: ${taskId}`);
  const merged = await mergeWorktreeIntoMain(repo, wt, { cleanupOnSuccess: true });
  expect(merged.merged).toBe(true);
  return wt;
}

async function goalWithTwoSpecialists(repo: string, goalId: string, ttl = '30d') {
  const session = await startGoal(repo, goalId);
  await specialistStep(repo, `${goalId}-a`, 'api-keeper', {
    'src/auth/session.ts': `export const ttl = '${ttl}';\n`,
  });
  await specialistStep(repo, `${goalId}-b`, 'pipeline-forge', {
    'src/permissions/roles.ts': "export const support = ['tickets:read', 'users:write'];\n",
  });
  return session;
}

describe('collector', () => {
  test('specialist merges land on the goal branch, not main', async () => {
    const repo = initRepo();
    const mainBefore = git(repo, 'rev-parse', 'main');
    const session = await goalWithTwoSpecialists(repo, 'g-two');
    expect(session.branch).toBe('vsl/goal/g-two');
    expect(git(repo, 'rev-parse', 'main')).toBe(mainBefore);

    const change = collectGoalChange(session);
    expect(change.files).toEqual([
      { path: 'src/auth/session.ts', status: 'modified' },
      { path: 'src/permissions/roles.ts', status: 'modified' },
    ]);
    expect(change.forkPointSha).toBe(mainBefore);
    expect(change.baseTipSha).toBe(mainBefore);
    expect(change.stepCommits).toHaveLength(2);
    expect(change.stepCommits[0]!.subject).toContain('don/g-two-a/api-keeper');
    expect(change.combinedDiffHash).toMatch(/^sha256:[0-9a-f]{64}$/);

    await endGoal(session);
    expect(git(repo, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('main');
    expect(git(repo, 'rev-parse', 'main')).toBe(mainBefore);
  });

  test('later specialists build on earlier ones within the goal', async () => {
    const repo = initRepo();
    const session = await startGoal(repo, 'g-stack');
    await specialistStep(repo, 'g-stack-a', 'api-keeper', {
      'src/api/version.ts': 'export const v = 1;\n',
    });
    const wt = createSpecialistWorktree(repo, { taskId: 'g-stack-b', roleId: 'client-qa' });
    expect(wt.baseBranch).toBe('vsl/goal/g-stack');
    expect(
      spawnSync('git', ['cat-file', '-e', 'HEAD:src/api/version.ts'], { cwd: wt.path }).status,
    ).toBe(0);
    rmSync(wt.path, { recursive: true, force: true });
    git(repo, 'worktree', 'prune');
    void session;
  });

  test('same content gives the same hash in another repo; different content does not', async () => {
    const a = collectGoalChange(await goalWithTwoSpecialists(initRepo(), 'g-same'));
    const b = collectGoalChange(await goalWithTwoSpecialists(initRepo(), 'g-same'));
    const c = collectGoalChange(await goalWithTwoSpecialists(initRepo(), 'g-same', '90d'));
    expect(b.combinedDiffHash).toBe(a.combinedDiffHash);
    expect(c.combinedDiffHash).not.toBe(a.combinedDiffHash);
  });

  test('main moving on elsewhere does not change the hash', async () => {
    const repo = initRepo();
    const session = await goalWithTwoSpecialists(repo, 'g-moving');
    const before = collectGoalChange(session);
    await endGoal(session);
    write(repo, 'README.md', '# demo\n\nunrelated\n');
    git(repo, 'commit', '-q', '-am', 'unrelated change on main');
    const after = collectGoalChange(session);
    expect(after.combinedDiffHash).toBe(before.combinedDiffHash);
    expect(after.baseTipSha).not.toBe(before.baseTipSha);
  });

  test('a step added after collection changes the hash (commit-after-approval)', async () => {
    const repo = initRepo();
    const session = await goalWithTwoSpecialists(repo, 'g-late');
    const approved = collectGoalChange(session);
    await endGoal(session);
    await resumeGoal(session);
    await specialistStep(repo, 'g-late-c', 'api-keeper', {
      'src/auth/session.ts': "export const ttl = '90d';\n",
    });
    const later = collectGoalChange(session);
    expect(later.combinedDiffHash).not.toBe(approved.combinedDiffHash);
    expect(later.stepCommits).toHaveLength(3);
  });

  test('git config cannot change the hash', async () => {
    const repoA = initRepo();
    const a = collectGoalChange(await goalWithTwoSpecialists(repoA, 'g-cfg'));
    const repoB = initRepo();
    for (const [k, v] of [
      ['diff.noprefix', 'true'],
      ['diff.context', '10'],
      ['diff.algorithm', 'histogram'],
      ['diff.renames', 'copies'],
      ['color.diff', 'always'],
    ]) {
      git(repoB, 'config', k!, v!);
    }
    const b = collectGoalChange(await goalWithTwoSpecialists(repoB, 'g-cfg'));
    expect(b.combinedDiffHash).toBe(a.combinedDiffHash);
  });

  test('refuses a goal that already reached main without the gate', async () => {
    const repo = initRepo();
    const session = await goalWithTwoSpecialists(repo, 'g-sneak');
    await endGoal(session);
    git(repo, 'merge', '-q', '--no-ff', '--no-edit', session.branch);
    expect(() => collectGoalChange(session)).toThrow(/without the gate/);
  });

  test('refuses dirty trees, duplicate goals and bad goal ids', async () => {
    const repo = initRepo();
    write(repo, 'src/auth/session.ts', 'dirty\n');
    await expect(startGoal(repo, 'g-dirty')).rejects.toThrow(CollectorError);
    git(repo, 'checkout', '--', 'src/auth/session.ts');

    const session = await startGoal(repo, 'g-dup');
    await endGoal(session);
    await expect(startGoal(repo, 'g-dup')).rejects.toThrow(/already exists/);

    expect(() => goalBranchName('Bad Id')).toThrow(CollectorError);
    expect(() => goalBranchName('../escape')).toThrow(CollectorError);
  });

  test('a goal with no merged steps has an empty change', async () => {
    const repo = initRepo();
    const session = await startGoal(repo, 'g-empty');
    const change = collectGoalChange(session);
    expect(change.files).toEqual([]);
    expect(change.stepCommits).toEqual([]);
  });
});
