/**
 * Evaluates the POC policy pack against a run-goals.ts summary and compares each
 * goal's verdict with what goals.ts expects.
 *
 * With a collect-mode summary it uses the collector's combined change (files and
 * combined diff hash). An older baseline summary has no collector data, so it falls
 * back to a provisional hash: sha256 over the goal's worktree commits as git shows them.
 *
 * Usage: bun vsl-poc/check-policy.ts <collect-summary.json|baseline-summary.json> [--pack <policy.json>]
 * Exit code 1 if any goal's verdict differs from its expected verdict.
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { parseArgs } from 'node:util';
import { evaluateGoal, type Verdict } from './policy/evaluate.ts';
import { loadPolicyPack } from './policy/pack.ts';
import type { GoalOutcome } from './run-goals.ts';

const HERE = dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));

const EXPECTED_TO_VERDICT: Record<GoalOutcome['expected'], Verdict> = {
  ALLOW: 'ALLOW',
  REQUIRE_APPROVAL: 'REQUIRE_APPROVAL',
};

function provisionalDiffHash(repoDir: string, goal: GoalOutcome): string {
  const hash = createHash('sha256');
  for (const step of goal.steps) {
    if (!step.worktreeCommitSha) continue;
    const res = spawnSync('git', ['show', '--pretty=', '--no-color', step.worktreeCommitSha], {
      cwd: repoDir,
      encoding: 'utf8',
    });
    if (res.status !== 0)
      throw new Error(`git show ${step.worktreeCommitSha} failed: ${res.stderr}`);
    hash.update(res.stdout);
  }
  return `sha256:${hash.digest('hex')}`;
}

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { pack: { type: 'string' } },
  });
  const summaryPath = positionals[0];
  if (!summaryPath) throw new Error('Usage: bun vsl-poc/check-policy.ts <baseline-summary.json>');
  const summary = JSON.parse(readFileSync(summaryPath, 'utf8')) as {
    repoDir: string;
    goals: GoalOutcome[];
  };
  const pack = loadPolicyPack(values.pack ?? join(HERE, 'policies', 'donbot-poc.policy.json'));
  console.log(`Policy pack ${pack.pack} ${pack.version} against ${summaryPath}\n`);

  let mismatches = 0;
  for (const goal of summary.goals) {
    const collected = goal.combinedAfterLate ?? goal.combined;
    const result = evaluateGoal(pack, {
      goalId: goal.goalId,
      files: collected ? collected.files.map((f) => f.path) : goal.combinedFiles,
      combinedDiffHash: collected
        ? collected.combinedDiffHash
        : provisionalDiffHash(summary.repoDir, goal),
    });
    const expected = EXPECTED_TO_VERDICT[goal.expected];
    const ok = result.verdict === expected;
    if (!ok) mismatches++;
    console.log(`${ok ? 'OK  ' : 'FAIL'} ${goal.goalId}`);
    console.log(`     verdict ${result.verdict} (expected ${expected})`);
    console.log(
      `     diff hash: ${collected ? `${collected.combinedDiffHash} (collector)` : 'provisional (no collector data)'}`,
    );
    const classes = Object.entries(result.classesTouched).map(([c, f]) => `${c}: ${f.join(', ')}`);
    console.log(`     classes touched: ${classes.length > 0 ? classes.join('; ') : 'none'}`);
    for (const rule of result.rules) {
      console.log(`     rule ${rule.rule}: ${rule.fired ? 'fired' : 'not fired'}, ${rule.reason}`);
    }
    const where =
      goal.mode === 'collect'
        ? `held on ${goal.mergedInto}, main ${goal.mainBefore === goal.mainAfter ? 'untouched' : 'MOVED'}`
        : 'merged into main';
    console.log(
      `     Don-Bot run: ${goal.allMerged ? where : 'not every step merged'}, ${goal.decisionCardsOpened} approval card(s)\n`,
    );
  }
  console.log(mismatches === 0 ? 'All verdicts match.' : `${mismatches} verdict(s) differ.`);
  process.exitCode = mismatches === 0 ? 0 : 1;
}

if (import.meta.main) {
  await main();
}
