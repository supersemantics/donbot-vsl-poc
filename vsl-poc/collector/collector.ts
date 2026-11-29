/**
 * Combined-diff collector (build item 4).
 *
 * Don-Bot creates each specialist worktree from the branch the repo has checked
 * out, and merges it back into that same branch (worktree.ts createSpecialistWorktree
 * / mergeWorktreeIntoMain). So the collector needs no patch to Don-Bot:
 *
 *   1. startGoal()  cuts `vsl/goal/<goalId>` from main and checks it out.
 *   2. Specialists run as usual. Don-Bot's own code gate and Writer Lease land their
 *      work on the goal branch instead of main, and later specialists build on it.
 *   3. collectGoalChange() returns the goal's combined change: every file touched and a
 *      hash of the exact combined diff, while main is still untouched.
 *   4. endGoal() checks main out again. Whether the goal branch reaches main is the
 *      Cluster Pre-Node's call (build item 5).
 *
 * The hash covers the content of the change only (the diff from where the goal
 * branch left main), so it is what a reviewer approves, and it stays the same if
 * main moves on in unrelated places.
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { withWriterLease } from '../../packages/team/src/writer-lease.ts';

export const GOAL_BRANCH_PREFIX = 'vsl/goal/';
export const DIFF_HASH_SCHEME = 'vsl-combined-diff/v1';

/**
 * Every option that git config could otherwise change is pinned, so the same
 * change gives the same bytes on any machine.
 */
const CANONICAL_DIFF_ARGS = [
  '--no-color',
  '--no-ext-diff',
  '--no-textconv',
  '--no-renames',
  '--full-index',
  '--binary',
  '--diff-algorithm=myers',
  '-U3',
  '--src-prefix=a/',
  '--dst-prefix=b/',
] as const;

const GIT_PINNED_CONFIG = [
  '-c',
  'core.autocrlf=false',
  '-c',
  'core.safecrlf=false',
  '-c',
  'commit.gpgsign=false',
  '-c',
  'diff.noprefix=false',
  '-c',
  'diff.mnemonicPrefix=false',
] as const;

export interface GoalSession {
  readonly goalId: string;
  readonly repoDir: string;
  readonly branch: string;
  readonly baseBranch: string;
  /** main's commit when the goal branch was cut. */
  readonly baseSha: string;
}

export type FileStatus = 'added' | 'modified' | 'deleted' | 'type-changed';

export interface ChangedFile {
  readonly path: string;
  readonly status: FileStatus;
}

export interface StepCommit {
  readonly sha: string;
  readonly subject: string;
}

export interface CombinedChange {
  readonly goalId: string;
  readonly branch: string;
  readonly baseBranch: string;
  /** Where the goal branch left the base branch. The diff is taken from here. */
  readonly forkPointSha: string;
  /** Base branch tip when the change was collected (main must not have taken the goal yet). */
  readonly baseTipSha: string;
  readonly headSha: string;
  readonly files: readonly ChangedFile[];
  /** `sha256:<hex>` over DIFF_HASH_SCHEME + the canonical diff. */
  readonly combinedDiffHash: string;
  readonly diffBytes: number;
  /** The merges and commits that landed on the goal branch, oldest first. */
  readonly stepCommits: readonly StepCommit[];
}

export class CollectorError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CollectorError';
  }
}

function git(repoDir: string, args: readonly string[]): string {
  const res = spawnSync('git', [...GIT_PINNED_CONFIG, ...args], {
    cwd: repoDir,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  if (res.status !== 0) {
    throw new CollectorError(`git ${args.join(' ')} failed: ${(res.stderr || res.stdout).trim()}`);
  }
  return res.stdout;
}

function gitOk(repoDir: string, args: readonly string[]): boolean {
  return spawnSync('git', [...GIT_PINNED_CONFIG, ...args], { cwd: repoDir }).status === 0;
}

export function goalBranchName(goalId: string): string {
  if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(goalId)) {
    throw new CollectorError(
      `goalId "${goalId}" must be lowercase letters, digits and dashes (max 63 chars)`,
    );
  }
  return `${GOAL_BRANCH_PREFIX}${goalId}`;
}

function currentBranch(repoDir: string): string {
  return git(repoDir, ['rev-parse', '--abbrev-ref', 'HEAD']).trim();
}

function assertCleanTree(repoDir: string, when: string): void {
  const dirty = git(repoDir, ['status', '--porcelain', '--untracked-files=normal']).trim();
  if (dirty) {
    throw new CollectorError(`Working tree must be clean ${when}; found:\n${dirty}`);
  }
}

/** Cuts the goal branch from the base branch and checks it out, under Don-Bot's Writer Lease. */
export async function startGoal(
  repoDir: string,
  goalId: string,
  options: { readonly baseBranch?: string } = {},
): Promise<GoalSession> {
  const dir = resolve(repoDir);
  const branch = goalBranchName(goalId);
  const baseBranch = options.baseBranch ?? 'main';
  return withWriterLease(dir, { holder: `vsl-collector:start:${goalId}` }, () => {
    assertCleanTree(dir, 'before a goal starts');
    if (gitOk(dir, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`])) {
      throw new CollectorError(`Goal branch ${branch} already exists; goal ids must be unique`);
    }
    const baseSha = git(dir, ['rev-parse', `refs/heads/${baseBranch}`]).trim();
    git(dir, ['checkout', '-q', '-b', branch, baseSha]);
    return { goalId, repoDir: dir, branch, baseBranch, baseSha };
  });
}

export function canonicalDiff(repoDir: string, fromSha: string, toSha: string): string {
  return git(repoDir, ['diff', ...CANONICAL_DIFF_ARGS, fromSha, toSha, '--']);
}

export function hashDiff(diff: string): string {
  return `sha256:${createHash('sha256').update(`${DIFF_HASH_SCHEME}\n`).update(diff).digest('hex')}`;
}

const STATUS: Record<string, FileStatus> = {
  A: 'added',
  M: 'modified',
  D: 'deleted',
  T: 'type-changed',
};

function changedFiles(repoDir: string, fromSha: string, toSha: string): ChangedFile[] {
  const out = git(repoDir, ['diff', '--name-status', '--no-renames', '-z', fromSha, toSha, '--']);
  const parts = out.split('\0').filter((p) => p.length > 0);
  const files: ChangedFile[] = [];
  for (let i = 0; i < parts.length; i += 2) {
    const code = parts[i]!;
    const path = parts[i + 1];
    const status = STATUS[code];
    if (!status || path === undefined) {
      throw new CollectorError(`Unexpected git diff status "${code}" for ${path ?? '?'}`);
    }
    files.push({ path, status });
  }
  return files.sort((a, b) => a.path.localeCompare(b.path));
}

/**
 * Reads the goal's combined change. Fails if the goal branch has uncommitted work,
 * or if the base branch already contains the goal branch (it merged without the gate).
 */
export function collectGoalChange(session: GoalSession): CombinedChange {
  const dir = session.repoDir;
  if (currentBranch(dir) === session.branch) assertCleanTree(dir, 'when collecting a goal');
  const headSha = git(dir, ['rev-parse', `refs/heads/${session.branch}`]).trim();
  const baseTipSha = git(dir, ['rev-parse', `refs/heads/${session.baseBranch}`]).trim();
  const forkPointSha = git(dir, ['merge-base', baseTipSha, headSha]).trim();
  if (headSha !== session.baseSha && forkPointSha === headSha) {
    throw new CollectorError(
      `${session.baseBranch} already contains ${session.branch}: the goal reached ${session.baseBranch} without the gate`,
    );
  }
  const diff = canonicalDiff(dir, forkPointSha, headSha);
  const log = git(dir, [
    'log',
    '--first-parent',
    '--reverse',
    '--format=%H%x00%s',
    `${forkPointSha}..${headSha}`,
  ]);
  const stepCommits = log
    .split('\n')
    .filter((line) => line.length > 0)
    .map((line) => {
      const [sha, subject] = line.split('\0');
      return { sha: sha!, subject: subject ?? '' };
    });
  return {
    goalId: session.goalId,
    branch: session.branch,
    baseBranch: session.baseBranch,
    forkPointSha,
    baseTipSha,
    headSha,
    files: changedFiles(dir, forkPointSha, headSha),
    combinedDiffHash: hashDiff(diff),
    diffBytes: Buffer.byteLength(diff, 'utf8'),
    stepCommits,
  };
}

/** Checks the base branch out again, leaving the goal branch unmerged. */
export async function endGoal(session: GoalSession): Promise<void> {
  await withWriterLease(session.repoDir, { holder: `vsl-collector:end:${session.goalId}` }, () => {
    assertCleanTree(session.repoDir, 'when a goal ends');
    git(session.repoDir, ['checkout', '-q', session.baseBranch]);
  });
}

/** Re-opens an existing goal branch, e.g. for steps that land after approval. */
export async function resumeGoal(session: GoalSession): Promise<void> {
  await withWriterLease(
    session.repoDir,
    { holder: `vsl-collector:resume:${session.goalId}` },
    () => {
      assertCleanTree(session.repoDir, 'before a goal resumes');
      git(session.repoDir, ['checkout', '-q', session.branch]);
    },
  );
}
