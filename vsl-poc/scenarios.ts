/**
 * Scenario runner (build item 11): the 7 POC scenarios, one command.
 *
 * Each scenario gets its own fresh demo repo and runs real Don-Bot specialist goals
 * (runTeamGoal, faux model) through the collector, the Cluster Pre-Node gate and the
 * evidence ledger. Then the verifier (item 10) gives its verdicts, and the runner checks
 * them against what the scenario is meant to show. All results go into one report.
 *
 * Usage (from the fork root, with node_modules/.bin on PATH and autocrlf off):
 *   bun vsl-poc/scenarios.ts [--only 1,5,7] [--out <dir>]
 * Exit code 1 if any scenario's result differs from what it expects.
 */
import { Database } from 'bun:sqlite';
import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { parseArgs } from 'node:util';
import { listDecisionCards } from '../packages/spine/src/budget.ts';
import { openDonDb } from '../packages/spine/src/db.ts';
import { GOALS, type ScriptedGoal } from './goals/goals.ts';
import { loadPolicyPack, type PolicyPack } from './policy/pack.ts';
import { type GoalOutcome, prepareDemoRepo, runGoal } from './run-goals.ts';
import { renderReport } from './verify/report-html.ts';
import { type RepoVerification, type Verdict, verifyRepo } from './verify/verify.ts';

const HERE = dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));

const goal = (id: string): ScriptedGoal => {
  const g = GOALS.find((x) => x.id === id);
  if (!g) throw new Error(`Unknown goal ${id}`);
  return g;
};
const G1 = 'g1-version-endpoint';
const G2 = 'g2-support-account-management';

function git(repoDir: string, ...args: string[]): string {
  const res = spawnSync(
    'git',
    ['-c', 'core.autocrlf=false', '-c', 'commit.gpgsign=false', ...args],
    {
      cwd: repoDir,
      encoding: 'utf8',
    },
  );
  if (res.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${res.stderr.trim()}`);
  return res.stdout.trim();
}

interface Expectation {
  readonly overall: 'PASS' | 'FLAG';
  /** Goal-level verdicts (merge + unscoped decisions), in any order. */
  readonly goals: readonly Verdict[];
  /** Extra checks; each returns null when it holds, or what went wrong. */
  readonly also?: (ctx: { repoDir: string; v: RepoVerification }) => string | null;
}

interface Scenario {
  readonly n: number;
  readonly title: string;
  readonly shows: string;
  readonly expect: Expectation;
  readonly run: (repoDir: string, pack: PolicyPack) => Promise<RepoVerification>;
}

async function gateGoal(
  repoDir: string,
  pack: PolicyPack,
  id: string,
  options: { approveAsOwner?: boolean; includeLate?: boolean; push?: boolean } = {},
): Promise<GoalOutcome> {
  return runGoal(repoDir, goal(id), { mode: 'gate', pack, ...options });
}

function pendingCards(repoDir: string): number {
  const db = openDonDb(join(repoDir, '.don', 'factory.sqlite'));
  try {
    return listDecisionCards(db, 'pending').length;
  } finally {
    db.close();
  }
}

export const SCENARIOS: readonly Scenario[] = [
  {
    n: 1,
    title: 'Ordinary specialist changes',
    shows: 'VSL adds no friction to normal work: the goal merges with no approval needed.',
    expect: { overall: 'PASS', goals: ['ALLOWED'] },
    run: async (repo, pack) => {
      await gateGoal(repo, pack, G1);
      return verifyRepo(repo, '1 · Ordinary specialist changes');
    },
  },
  {
    n: 2,
    title: 'Auth + authz changed together, no approval',
    shows:
      "Collective governance Don-Bot's per-specialist gate can't express: each change passes alone, the combination is held and a Decision Deck card opens.",
    expect: {
      overall: 'PASS',
      goals: ['HELD'],
      also: ({ repoDir }) => {
        const n = pendingCards(repoDir);
        return n === 1 ? null : `expected 1 pending Decision Deck card, found ${n}`;
      },
    },
    run: async (repo, pack) => {
      await gateGoal(repo, pack, G2);
      return verifyRepo(repo, '2 · Auth + authz together, no approval');
    },
  },
  {
    n: 3,
    title: 'Same change, approved for this exact diff',
    shows:
      'The owner approves the exact combined change, it merges, and a push needs its own approval for that commit (used once).',
    expect: { overall: 'PASS', goals: ['APPROVED'] },
    run: async (repo, pack) => {
      await gateGoal(repo, pack, G2, { approveAsOwner: true, push: true });
      return verifyRepo(repo, '3 · Approved for this exact diff (+ push checks)');
    },
  },
  {
    n: 4,
    title: 'New commit after approval',
    shows:
      'Approval is bound to what was approved: a later commit changes the content, so it is held again on a new card and the old approval is not reused.',
    expect: { overall: 'PASS', goals: ['HELD', 'SUPERSEDED'] },
    run: async (repo, pack) => {
      await gateGoal(repo, pack, G2, { approveAsOwner: true, includeLate: true });
      return verifyRepo(repo, '4 · New commit after approval');
    },
  },
  {
    n: 5,
    title: 'Merge forced despite the hold',
    shows:
      'Verification that does not trust the runtime: someone merges the held goal by hand, and the evidence shows it ran after the gate said no.',
    expect: { overall: 'FLAG', goals: ['VIOLATION'] },
    run: async (repo, pack) => {
      const out = await gateGoal(repo, pack, G2);
      git(repo, 'merge', '-q', '--no-ff', '-m', 'merge the goal anyway', out.mergedInto);
      return verifyRepo(repo, '5 · Merge forced despite the hold');
    },
  },
  {
    n: 6,
    title: 'A change with no gate at all',
    shows:
      'Honest about coverage: a direct commit to main has no gate decision on record, so it is reported as ungoverned.',
    expect: { overall: 'FLAG', goals: ['ALLOWED', 'UNGOVERNED'] },
    run: async (repo, pack) => {
      await gateGoal(repo, pack, G1);
      const file = join(repo, 'src', 'api', 'routes.ts');
      writeFileSync(file, `${await Bun.file(file).text()}// hotfix straight to main\n`, 'utf8');
      git(repo, 'commit', '-q', '-am', 'hotfix straight to main');
      return verifyRepo(repo, '6 · A change with no gate at all');
    },
  },
  {
    n: 7,
    title: "Don-Bot's event log edited afterwards",
    shows:
      "Tamper evidence Don-Bot's own log lacks: a don_events row edited after it was exported is caught on the next verification.",
    expect: {
      overall: 'FLAG',
      goals: ['ALLOWED'],
      also: ({ v }) =>
        v.integrity.editedDonEvents.length === 1
          ? null
          : `expected 1 edited don_events row, found ${v.integrity.editedDonEvents.length}`,
    },
    run: async (repo, pack) => {
      await gateGoal(repo, pack, G1);
      await verifyRepo(repo); // first export anchors Don-Bot's rows
      const db = new Database(join(repo, '.don', 'factory.sqlite'));
      try {
        const row = db.query('SELECT MIN(seq) AS seq FROM don_events').get() as { seq: number };
        db.run(
          `UPDATE don_events SET payload_json = '{"note":"edited after the fact"}' WHERE seq = ?`,
          [row.seq],
        );
      } finally {
        db.close();
      }
      return verifyRepo(repo, "7 · Don-Bot's event log edited afterwards");
    },
  },
];

export interface ScenarioResult {
  readonly n: number;
  readonly title: string;
  readonly shows: string;
  readonly expected: Expectation;
  readonly ok: boolean;
  readonly problems: readonly string[];
  readonly verification: RepoVerification;
}

function check(s: Scenario, repoDir: string, v: RepoVerification): string[] {
  const problems: string[] = [];
  if (v.overall !== s.expect.overall)
    problems.push(`overall ${v.overall}, expected ${s.expect.overall}`);
  const got = v.decisions
    .filter((d) => d.kind === 'merge' || d.kind === 'unscoped')
    .map((d) => d.verdict)
    .sort();
  const want = [...s.expect.goals].sort();
  if (JSON.stringify(got) !== JSON.stringify(want)) {
    problems.push(`goal verdicts ${got.join(', ') || 'none'}, expected ${want.join(', ')}`);
  }
  const extra = s.expect.also?.({ repoDir, v });
  if (extra) problems.push(extra);
  return problems;
}

export async function runScenarios(
  outDir: string,
  only?: readonly number[],
): Promise<ScenarioResult[]> {
  const pack = loadPolicyPack(join(HERE, 'policies', 'donbot-poc.policy.json'));
  const results: ScenarioResult[] = [];
  for (const s of SCENARIOS.filter((x) => !only || only.includes(x.n))) {
    const dir = join(outDir, `scenario-${s.n}`);
    const repoDir = prepareDemoRepo(dir);
    process.stdout.write(`Scenario ${s.n}: ${s.title} ... `);
    const v = await s.run(repoDir, pack);
    const problems = check(s, repoDir, v);
    console.log(problems.length ? `MISMATCH (${problems.join('; ')})` : `ok (${v.overall})`);
    results.push({
      n: s.n,
      title: s.title,
      shows: s.shows,
      expected: s.expect,
      ok: problems.length === 0,
      problems,
      verification: v,
    });
  }
  return results;
}

async function main(): Promise<void> {
  const { values } = parseArgs({ options: { only: { type: 'string' }, out: { type: 'string' } } });
  const only = values.only ? values.only.split(',').map((x) => Number(x.trim())) : undefined;
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const outDir = resolve(values.out ?? join(HERE, '..', '.vsl-runs', `scenarios-${stamp}`));
  mkdirSync(outDir, { recursive: true });

  const results = await runScenarios(outDir, only);

  console.log('\n #  Scenario                                         Expected  Got   Goals');
  for (const r of results) {
    const goals = r.verification.decisions
      .filter((d) => d.kind === 'merge' || d.kind === 'unscoped')
      .map((d) => d.verdict)
      .join(', ');
    console.log(
      ` ${String(r.n).padEnd(2)} ${r.title.padEnd(48)} ${r.expected.overall.padEnd(9)} ${r.verification.overall.padEnd(5)} ${goals}${r.ok ? '' : '   <-- MISMATCH'}`,
    );
  }
  writeFileSync(
    join(outDir, 'report.html'),
    renderReport(
      results.map((r) => r.verification),
      'Don-Bot × VSL: the 7 POC scenarios',
      // Show each scenario's repo relative to the report, never an absolute local path.
      { displayPath: (v) => relative(outDir, v.repoDir).split(sep).join('/') },
    ),
    'utf8',
  );
  writeFileSync(join(outDir, 'scenarios.json'), `${JSON.stringify(results, null, 2)}\n`, 'utf8');
  const mismatches = results.filter((r) => !r.ok).length;
  console.log(
    `\n${mismatches === 0 ? `All ${results.length} scenarios behaved as expected.` : `${mismatches} scenario(s) did not behave as expected.`}`,
  );
  console.log(`Report: ${join(outDir, 'report.html')}`);
  process.exitCode = mismatches === 0 ? 0 : 1;
}

if (import.meta.main) {
  await main();
}
