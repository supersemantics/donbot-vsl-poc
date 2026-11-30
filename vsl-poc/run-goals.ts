/**
 * Goal runner for the Don-Bot × VSL POC (build items 2, 4 and 5).
 *
 * Copies the demo app into a fresh git repo, then runs each scripted goal through
 * Don-Bot's own runTeamGoal: real worktrees, real code gate, real Writer Lease merge.
 * Only the model is scripted (faux mode, $0).
 *
 * --mode baseline (default): Don-Bot as it is today. Every specialist merges into main
 *   on its own, and nothing looks at what a goal's specialists changed together.
 * --mode collect: the combined-diff collector cuts a goal branch first, so specialists
 *   merge there instead. main stays untouched and the goal's combined change (files +
 *   diff hash) is recorded for the Cluster Pre-Node.
 * --mode gate: collect, then the Cluster Pre-Node decides whether each goal branch merges
 *   into main. ALLOW merges; REQUIRE_APPROVAL holds the branch and opens a Don-Bot
 *   DecisionCard; DENY keeps it off main.
 *   --approve-as-owner simulates the owner pressing Approve on that card in Don-Bot's
 *   cockpit (an owner turn in don_turns, then resolveDecisionCard), and the gate runs
 *   again. With --late, the late steps land after that approval, before the second gate run.
 *   --push: once the gate merged a goal, check Don-Bot's patched push guard for main's new
 *   commit (before approval, after approval, and again with the same approval). The demo
 *   repo has no remote: this exercises the guard and pushes nothing.
 *
 * Usage (from the fork root, with node_modules/.bin on PATH):
 *   bun vsl-poc/run-goals.ts [--mode baseline|collect|gate] [--approve-as-owner]
 *                            [--goals g1-version-endpoint,g2-support-account-management]
 *                            [--late] [--out <dir>]
 */
import { spawnSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { parseArgs } from 'node:util';
import { listDecisionCards, resolveDecisionCard } from '../packages/spine/src/budget.ts';
import { type DonDatabase, openDonDb } from '../packages/spine/src/db.ts';
import { fauxAssistantMessage, fauxToolCall } from '../packages/spine/src/runtime.ts';
import { recordTurn } from '../packages/spine/src/turn-lock.ts';
import { runTeamGoal } from '../packages/team/src/orchestrator.ts';
import {
  assertGitPushAllowed,
  GitPushBlockedError,
  requestGitPushApproval,
} from '../packages/team/src/worktree.ts';
import {
  type CombinedChange,
  collectGoalChange,
  endGoal,
  type GoalSession,
  resumeGoal,
  startGoal,
} from './collector/collector.ts';
import { cardTaskId, GATE_AGENT_ID, type GateResult, gateGoalMerge } from './gate/gate.ts';
import {
  type EvidenceReport,
  EvidenceRecorder,
  ledgerPath,
  verifyEvidence,
} from './evidence/recorder.ts';
import { GOALS, type GoalStep, type ScriptedGoal } from './goals/goals.ts';
import { loadPolicyPack, type PolicyPack } from './policy/pack.ts';

export type RunMode = 'baseline' | 'collect' | 'gate';

/** One gate run, as recorded in the summary. */
export interface GateRecord {
  readonly kind: 'gate';
  readonly when: string;
  readonly outcome: GateResult['outcome'];
  readonly verdict: GateResult['evaluation']['verdict'];
  readonly combinedDiffHash: string;
  readonly reasons: readonly string[];
  readonly cardId: string | null;
  readonly cardStatus: string | null;
  readonly approvalNote: string | null;
  readonly mergeCommit: string | null;
}

/**
 * A push check against Don-Bot's patched assertGitPushAllowed (bound mode). The demo
 * repo has no remote, so this checks the guard; it does not push anything.
 */
export interface PushCheck {
  readonly kind: 'push';
  readonly when: string;
  readonly headSha: string;
  readonly cardId: string;
  /** null when the guard allowed the push; otherwise its GitPushBlockedError reason. */
  readonly blockedReason: string | null;
  readonly message: string;
}

/** A simulated owner action, as recorded in the summary. */
export interface OwnerAction {
  readonly kind: 'owner';
  readonly when: string;
  readonly cardId: string;
  readonly answer: string;
  readonly ownerTurnId: string;
  readonly simulated: true;
}

const HERE = dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
const FIXTURE = join(HERE, 'fixtures', 'demo-app');
const GOALS_DIR = join(HERE, 'goals');

export interface StepOutcome {
  readonly goalId: string;
  readonly stepId: string;
  readonly role: string;
  readonly taskId: string;
  readonly status: string;
  readonly codeGatePassed: boolean | null;
  readonly codeGateFailedStage: string | null;
  readonly worktreeCommitSha: string | null;
  readonly merged: boolean;
  readonly mergeCommit: string | null;
  readonly filesChanged: readonly string[];
  readonly errorReason: string | null;
}

export interface GoalOutcome {
  readonly goalId: string;
  readonly title: string;
  readonly expected: ScriptedGoal['expected'];
  readonly mode: RunMode;
  /** Branch the specialists' merges landed on: main (baseline) or the goal branch (collect). */
  readonly mergedInto: string;
  readonly steps: readonly StepOutcome[];
  readonly combinedFiles: readonly string[];
  readonly allMerged: boolean;
  readonly decisionCardsOpened: number;
  readonly mainBefore: string;
  readonly mainAfter: string;
  /** collect mode: the goal's combined change after its steps (what a reviewer would approve). */
  readonly combined?: CombinedChange;
  /** collect mode with --late: the combined change again after the late steps landed. */
  readonly combinedAfterLate?: CombinedChange;
  /** gate mode: every gate run, owner action and push check, in the order they happened. */
  readonly timeline?: readonly (GateRecord | OwnerAction | PushCheck)[];
}

function pushCheck(
  repoDir: string,
  taskId: string,
  headSha: string,
  cardId: string,
  when: string,
): PushCheck {
  return withDb(repoDir, (db) => {
    try {
      assertGitPushAllowed(db, { taskId, headSha, diffText: '' });
      return { kind: 'push', when, headSha, cardId, blockedReason: null, message: 'allowed' };
    } catch (err) {
      if (!(err instanceof GitPushBlockedError)) throw err;
      return {
        kind: 'push',
        when,
        headSha,
        cardId,
        blockedReason: err.reason,
        message: err.message,
      };
    }
  });
}

/**
 * After the gate merged a goal: request a push approval bound to main's new commit,
 * then check the guard before approval, after approval, and again with the same approval.
 */
async function runPushChecks(
  repoDir: string,
  goalId: string,
  mergeCommit: string,
  approveAsOwner: boolean,
  evidence: EvidenceRecorder,
): Promise<(PushCheck | OwnerAction)[]> {
  const taskId = cardTaskId(goalId);
  const card = withDb(repoDir, (db) =>
    requestGitPushApproval(db, { taskId, headSha: mergeCommit, sourceAgentId: GATE_AGENT_ID }),
  );
  const out: (PushCheck | OwnerAction)[] = [];
  const check = async (when: string) => {
    const res = pushCheck(repoDir, taskId, mergeCommit, card.id, when);
    await evidence.recordPushCheck({
      goalId,
      headSha: mergeCommit,
      cardId: card.id,
      allowed: res.blockedReason === null,
      blockedReason: res.blockedReason,
    });
    out.push(res);
  };
  await check('push before approval');
  if (approveAsOwner) {
    out.push(simulateOwnerApproval(repoDir, card.id, 'push approval'));
    await check('push after approval');
    await check('push again, same approval');
  }
  return out;
}

function withDb<T>(repoDir: string, fn: (db: DonDatabase) => T): T {
  const donDir = join(repoDir, '.don');
  mkdirSync(donDir, { recursive: true });
  const db = openDonDb(join(donDir, 'factory.sqlite'));
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

function gateRecord(when: string, res: GateResult): GateRecord {
  return {
    kind: 'gate',
    when,
    outcome: res.outcome,
    verdict: res.evaluation.verdict,
    combinedDiffHash: res.change.combinedDiffHash,
    reasons: res.evaluation.rules.filter((r) => r.fired).map((r) => `${r.rule}: ${r.reason}`),
    cardId: res.card?.id ?? null,
    cardStatus: res.card?.status ?? null,
    approvalNote: res.approvalNote,
    mergeCommit: res.mergeCommit,
  };
}

async function runGate(
  repoDir: string,
  session: GoalSession,
  pack: PolicyPack,
  when: string,
  evidence: EvidenceRecorder,
) {
  const donDir = join(repoDir, '.don');
  mkdirSync(donDir, { recursive: true });
  const db = openDonDb(join(donDir, 'factory.sqlite'));
  try {
    const res = await gateGoalMerge({ session, pack, db, evidence });
    return { res, record: gateRecord(when, res) };
  } finally {
    db.close();
  }
}

/**
 * Simulates the owner pressing Approve in Don-Bot's cockpit: their /api/a2ui/action
 * handler records an owner turn in don_turns, then resolves the card with that turn id.
 */
function simulateOwnerApproval(repoDir: string, cardId: string, when: string): OwnerAction {
  const ownerTurnId = `turn-owner-${cardId.slice(0, 8)}`;
  withDb(repoDir, (db) => {
    recordTurn(db, {
      turnId: ownerTurnId,
      sessionId: 'vsl-poc-simulated-cockpit',
      ownerText: `Approve ${cardId} (simulated owner action in the POC runner)`,
      status: 'done',
    });
    resolveDecisionCard(db, cardId, 'Approve', ownerTurnId);
  });
  return { kind: 'owner', when, cardId, answer: 'Approve', ownerTurnId, simulated: true };
}

function git(args: readonly string[], cwd: string): string {
  const res = spawnSync(
    'git',
    ['-c', 'core.autocrlf=false', '-c', 'commit.gpgsign=false', ...args],
    {
      cwd,
      encoding: 'utf8',
    },
  );
  if (res.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${res.stderr.trim()}`);
  }
  return res.stdout.trim();
}

function listFiles(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const full = join(dir, name);
      if (statSync(full).isDirectory()) walk(full);
      else out.push(relative(root, full).split(sep).join('/'));
    }
  };
  walk(root);
  return out.sort();
}

/** Turns a step folder into the scripted model replies: one write call per file, then a summary. */
export function buildStepResponses(goalId: string, step: GoalStep) {
  const stepDir = join(GOALS_DIR, goalId, step.id);
  if (!existsSync(stepDir)) throw new Error(`Missing step folder ${stepDir}`);
  const files = listFiles(stepDir);
  if (files.length === 0) throw new Error(`Step folder ${stepDir} has no files`);
  return {
    files,
    responses: [
      ...files.map((path) =>
        fauxAssistantMessage(
          fauxToolCall('write', { path, content: readFileSync(join(stepDir, path), 'utf8') }),
          { stopReason: 'toolUse' },
        ),
      ),
      fauxAssistantMessage(`${step.role}: ${step.instruction} (wrote ${files.join(', ')}).`),
    ],
  };
}

/** Creates a fresh git repo holding the demo app on main. */
export function prepareDemoRepo(outDir: string): string {
  const repoDir = join(outDir, 'demo-app');
  mkdirSync(outDir, { recursive: true });
  cpSync(FIXTURE, repoDir, { recursive: true });
  writeFileSync(join(repoDir, '.gitignore'), '.don/\nnode_modules/\n', 'utf8');
  git(['init', '-q', '-b', 'main'], repoDir);
  git(['config', 'user.name', 'Demo Owner'], repoDir);
  git(['config', 'user.email', 'demo-owner@local.invalid'], repoDir);
  git(['config', 'core.autocrlf', 'false'], repoDir);
  git(['add', '-A'], repoDir);
  git(['commit', '-q', '-m', 'chore: demo-app baseline'], repoDir);
  return repoDir;
}

export async function runStep(
  repoDir: string,
  goal: ScriptedGoal,
  step: GoalStep,
): Promise<StepOutcome> {
  const { responses } = buildStepResponses(goal.id, step);
  const res = await runTeamGoal({
    dir: repoDir,
    goal: `[${goal.id}] ${goal.title}: ${step.instruction}`,
    faux: true,
    role: step.role,
    autoMerge: true,
    fauxResponses: responses,
  });
  const filesChanged = res.worktreeCommitSha
    ? git(['show', '--pretty=', '--name-only', res.worktreeCommitSha], repoDir)
        .split(/\r?\n/)
        .filter((line) => line.length > 0)
    : [];
  return {
    goalId: goal.id,
    stepId: step.id,
    role: step.role,
    taskId: res.taskId,
    status: res.status,
    codeGatePassed: res.codeGate ? res.codeGate.passed : null,
    codeGateFailedStage: res.codeGate?.failedStage ?? null,
    worktreeCommitSha: res.worktreeCommitSha ?? null,
    merged: res.mergeResult?.merged ?? false,
    mergeCommit: res.mergeResult?.mergeCommit ?? null,
    filesChanged,
    errorReason: res.errorReason ?? res.mergeResult?.error ?? null,
  };
}

function countDecisionCards(repoDir: string): number {
  const dbPath = join(repoDir, '.don', 'factory.sqlite');
  if (!existsSync(dbPath)) return 0;
  const db = openDonDb(dbPath);
  try {
    return listDecisionCards(db).length;
  } finally {
    db.close();
  }
}

export async function runGoal(
  repoDir: string,
  goal: ScriptedGoal,
  options: {
    readonly includeLate?: boolean;
    readonly mode?: RunMode;
    readonly pack?: PolicyPack;
    readonly approveAsOwner?: boolean;
    readonly push?: boolean;
  } = {},
): Promise<GoalOutcome> {
  const mode = options.mode ?? 'baseline';
  const cardsBefore = countDecisionCards(repoDir);
  const mainBefore = git(['rev-parse', 'refs/heads/main'], repoDir);
  const lateSteps = options.includeLate ? (goal.lateSteps ?? []) : [];
  const outcomes: StepOutcome[] = [];

  let combined: CombinedChange | undefined;
  let combinedAfterLate: CombinedChange | undefined;
  let mergedInto = 'main';
  const timeline: (GateRecord | OwnerAction | PushCheck)[] = [];

  if (mode === 'baseline') {
    for (const step of [...goal.steps, ...lateSteps]) {
      outcomes.push(await runStep(repoDir, goal, step));
    }
  } else if (mode === 'gate') {
    if (!options.pack) throw new Error('gate mode needs a policy pack');
    const evidence = EvidenceRecorder.open(repoDir, options.pack);
    const session = await startGoal(repoDir, goal.id);
    mergedInto = session.branch;
    const runAndRecord = async (step: GoalStep) => {
      const outcome = await runStep(repoDir, goal, step);
      outcomes.push(outcome);
      await evidence.recordStep({ ...outcome, branch: session.branch });
    };
    try {
      for (const step of goal.steps) await runAndRecord(step);
    } finally {
      await endGoal(session);
    }
    combined = collectGoalChange(session);

    const first = await runGate(repoDir, session, options.pack, 'after the goal steps', evidence);
    timeline.push(first.record);
    let needsAnotherRun = false;
    if (first.res.outcome === 'held' && first.res.card && options.approveAsOwner) {
      timeline.push(simulateOwnerApproval(repoDir, first.res.card.id, 'after the first gate run'));
      needsAnotherRun = true;
    }
    if (lateSteps.length > 0 && first.res.outcome !== 'merged') {
      await resumeGoal(session);
      try {
        for (const step of lateSteps) await runAndRecord(step);
      } finally {
        await endGoal(session);
      }
      combinedAfterLate = collectGoalChange(session);
      needsAnotherRun = true;
    }
    if (needsAnotherRun) {
      const when = lateSteps.length > 0 ? 'after the late steps' : 'after the owner approved';
      timeline.push((await runGate(repoDir, session, options.pack, when, evidence)).record);
    }
    const lastGate = [...timeline].reverse().find((e): e is GateRecord => e.kind === 'gate');
    if (options.push && lastGate?.outcome === 'merged' && lastGate.mergeCommit) {
      timeline.push(
        ...(await runPushChecks(
          repoDir,
          goal.id,
          lastGate.mergeCommit,
          Boolean(options.approveAsOwner),
          evidence,
        )),
      );
    }
  } else {
    const session = await startGoal(repoDir, goal.id);
    mergedInto = session.branch;
    try {
      for (const step of goal.steps) outcomes.push(await runStep(repoDir, goal, step));
      combined = collectGoalChange(session);
      if (lateSteps.length > 0) {
        for (const step of lateSteps) outcomes.push(await runStep(repoDir, goal, step));
        combinedAfterLate = collectGoalChange(session);
      }
    } finally {
      await endGoal(session);
    }
  }

  const latest = combinedAfterLate ?? combined;
  const combinedFiles = latest
    ? latest.files.map((f) => f.path)
    : [...new Set(outcomes.flatMap((o) => o.filesChanged))].sort();
  return {
    goalId: goal.id,
    title: goal.title,
    expected: goal.expected,
    mode,
    mergedInto,
    steps: outcomes,
    combinedFiles,
    allMerged: outcomes.every((o) => o.merged),
    decisionCardsOpened: countDecisionCards(repoDir) - cardsBefore,
    mainBefore,
    mainAfter: git(['rev-parse', 'refs/heads/main'], repoDir),
    ...(combined ? { combined } : {}),
    ...(combinedAfterLate ? { combinedAfterLate } : {}),
    ...(mode === 'gate' ? { timeline } : {}),
  };
}

function printReport(goals: readonly GoalOutcome[]): void {
  for (const goal of goals) {
    console.log(`\n${goal.goalId}: ${goal.title}`);
    for (const s of goal.steps) {
      const gate =
        s.codeGatePassed === null
          ? 'n/a'
          : s.codeGatePassed
            ? 'pass'
            : `FAIL(${s.codeGateFailedStage})`;
      console.log(
        `  ${s.stepId.padEnd(22)} ${s.role.padEnd(15)} gate=${gate.padEnd(5)} merged=${String(s.merged).padEnd(5)} ${s.filesChanged.join(', ')}${s.errorReason ? `  [${s.errorReason}]` : ''}`,
      );
    }
    console.log(`  combined change: ${goal.combinedFiles.join(', ')}`);
    if (goal.mode === 'baseline') {
      console.log(
        `  Don-Bot today: ${goal.allMerged ? 'every step merged into main' : 'not every step merged'}, ` +
          `${goal.decisionCardsOpened} approval card(s) opened. Expected with VSL: ${goal.expected}.`,
      );
      continue;
    }
    if (goal.mode === 'collect') {
      const untouched = goal.mainBefore === goal.mainAfter;
      console.log(
        `  collector: steps merged into ${goal.mergedInto}; main ${untouched ? 'untouched' : 'MOVED'} (${goal.mainAfter.slice(0, 7)})`,
      );
    } else {
      console.log(`  collector: steps merged into ${goal.mergedInto}`);
    }
    if (goal.combined) {
      console.log(
        `  combined diff hash: ${goal.combined.combinedDiffHash} (${goal.combined.files.length} files, ${goal.combined.stepCommits.length} step merges)`,
      );
    }
    if (goal.combinedAfterLate) {
      console.log(
        `  after late steps:   ${goal.combinedAfterLate.combinedDiffHash} (${goal.combinedAfterLate.stepCommits.length} step merges)`,
      );
    }
    for (const e of goal.timeline ?? []) {
      if (e.kind === 'push') {
        console.log(
          `  ${e.when}: ${e.blockedReason ? `BLOCKED (${e.blockedReason})` : 'ALLOWED'} for ${e.headSha.slice(0, 7)}`,
        );
        continue;
      }
      if (e.kind === 'owner') {
        console.log(
          `  owner (simulated): ${e.answer} on card ${e.cardId.slice(0, 8)} via turn ${e.ownerTurnId}`,
        );
        continue;
      }
      const g = e;
      const card = g.cardId ? ` card ${g.cardId.slice(0, 8)} (${g.cardStatus})` : '';
      console.log(
        `  gate ${g.when}: ${g.verdict} -> ${g.outcome.toUpperCase()}${card}${g.mergeCommit ? ` merge ${g.mergeCommit.slice(0, 7)}` : ''}`,
      );
      for (const r of g.reasons) console.log(`      ${r}`);
      if (g.approvalNote) console.log(`      approval not counted: ${g.approvalNote}`);
    }
    if (goal.mode === 'gate') {
      console.log(`  main: ${goal.mainBefore.slice(0, 7)} -> ${goal.mainAfter.slice(0, 7)}`);
    }
  }
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      goals: { type: 'string' },
      late: { type: 'boolean', default: false },
      out: { type: 'string' },
      mode: { type: 'string', default: 'baseline' },
      'approve-as-owner': { type: 'boolean', default: false },
      push: { type: 'boolean', default: false },
      pack: { type: 'string' },
    },
  });
  if (values.push && values.mode !== 'gate') {
    throw new Error('--push only applies to --mode gate');
  }
  const mode = values.mode as RunMode;
  if (mode !== 'baseline' && mode !== 'collect' && mode !== 'gate') {
    throw new Error(`--mode must be baseline, collect or gate, not "${values.mode}"`);
  }
  if (values['approve-as-owner'] && mode !== 'gate') {
    throw new Error('--approve-as-owner only applies to --mode gate');
  }
  const pack =
    mode === 'gate'
      ? loadPolicyPack(values.pack ?? join(HERE, 'policies', 'donbot-poc.policy.json'))
      : undefined;
  const wanted = values.goals
    ? values.goals.split(',').map((g) => g.trim())
    : GOALS.map((g) => g.id);
  const unknown = wanted.filter((id) => !GOALS.some((g) => g.id === id));
  if (unknown.length > 0) throw new Error(`Unknown goal(s): ${unknown.join(', ')}`);

  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const outDir = resolve(values.out ?? join(HERE, '..', '..', 'runs', `${mode}-${stamp}`));
  const repoDir = prepareDemoRepo(outDir);
  console.log(`Demo repo: ${repoDir} (mode: ${mode})`);

  const results: GoalOutcome[] = [];
  for (const id of wanted) {
    const goal = GOALS.find((g) => g.id === id)!;
    results.push(
      await runGoal(repoDir, goal, {
        includeLate: values.late,
        mode,
        ...(pack ? { pack } : {}),
        approveAsOwner: values['approve-as-owner'],
        push: values.push,
      }),
    );
  }

  printReport(results);
  let evidence: EvidenceReport | undefined;
  if (mode === 'gate') {
    evidence = await verifyEvidence(ledgerPath(repoDir));
    printEvidence(evidence);
  }
  const summaryPath = join(outDir, `${mode}-summary.json`);
  writeFileSync(
    summaryPath,
    `${JSON.stringify({ ranAt: new Date().toISOString(), mode, repoDir, mainHead: git(['rev-parse', 'HEAD'], repoDir), goals: results, ...(evidence ? { evidence } : {}) }, null, 2)}\n`,
    'utf8',
  );
  console.log(`\nSummary: ${summaryPath}`);
}

function printEvidence(report: EvidenceReport): void {
  console.log(`\nEvidence ledger: ${report.path}`);
  console.log(
    `  ${report.entries} entries, chain integrity ${report.integrity ? 'OK' : 'BROKEN'}` +
      (report.checkpoint
        ? `, tip #${report.checkpoint.sequence} ${report.checkpoint.entryHash.slice(0, 16)}…`
        : ''),
  );
  console.log('  enforcement by decision:');
  for (const [decision, result] of Object.entries(report.enforcement)) {
    const short = decision
      .replace(/sha256:([0-9a-f]{12})[0-9a-f]+/, 'sha256:$1…')
      .replace(/:([0-9a-f]{12})[0-9a-f]{28}$/, ':$1…');
    console.log(`    ${result.padEnd(13)} ${short}`);
  }
  console.log(
    `  audit: ${report.audit.passed.length} passed, ${report.audit.failed.length} failed${report.audit.failed.length ? ` (${report.audit.failed.join(', ')})` : ''}`,
  );
}

if (import.meta.main) {
  await main();
}
