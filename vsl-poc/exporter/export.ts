/**
 * Evidence exporter (build item 8).
 *
 * Builds an independent, hash-chained view of what happened, from three sources, so
 * the result does not rest on any one writer telling the truth:
 *
 *   1. the VSL governance ledger (item 7): gate decisions, holds, approvals, and the
 *      actions the gate itself performed. Its own integrity is checked first.
 *   2. git, the ground truth for actions. Every first-parent commit on the base branch
 *      and on each vsl/goal/* branch is an action. One the governance ledger already
 *      recorded is "confirmed"; any other is an "unrecorded action". Don-Bot's event log
 *      has no merge or code-gate kinds, so git is the only record of a merge.
 *   3. Don-Bot's database: every don_events row and Decision Deck card is anchored into
 *      the chain with a row hash, so a later edit to Don-Bot's own log is detectable
 *      (checkAnchors). Jev / safeagents decisions in don_events become gate records.
 *
 * Records are written in time order. An unrecorded merge of a goal branch is tied back
 * to the governance decision for that content version by recomputing the collector's
 * combined-diff hash, so a merge that went around a hold lands on the same decision as
 * the hold, and vsl-core's enforcement() reports AFTER_ACTION. Any other unrecorded
 * commit gets an unscoped decision with no gate, which is AFTER_ACTION too.
 *
 * On a timestamp tie an action is ordered before a gate record: the gate is never
 * credited with an order the timestamps cannot show.
 */
import { Database } from 'bun:sqlite';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import {
  JsonlLedgerStore,
  type LedgerEntry,
  LedgerEntryType,
  VerbaLedger,
} from '@supersemantics/vsl-core';
import { canonicalDiff, GOAL_BRANCH_PREFIX, hashDiff } from '../collector/collector.ts';
import { ledgerPath, mergeDecisionId } from '../evidence/recorder.ts';

export const EXPORT_FILE = 'vsl-export.jsonl';
export const GIT_ACTION_COMMIT = 'commit_to_branch';
export const GIT_ACTION_MERGE = 'merge_into_branch';
const ANCHOR_IDENTITY = 'donbot:records';

export function exportPath(repoDir: string): string {
  return join(repoDir, '.don', EXPORT_FILE);
}

// ---------------------------------------------------------------------------- git

function git(repoDir: string, args: readonly string[]): string {
  const res = spawnSync('git', ['-c', 'core.autocrlf=false', ...args], {
    cwd: repoDir,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  if (res.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${res.stderr.trim()}`);
  return res.stdout;
}

export interface GitAction {
  readonly sha: string;
  readonly branch: string;
  readonly parents: readonly string[];
  readonly subject: string;
  /** Committer time, seconds. */
  readonly time: number;
  readonly isMerge: boolean;
}

/** First-parent history of `branch` after `since` (exclusive); the root commit is skipped. */
function firstParentActions(repoDir: string, branch: string, since: string | null): GitAction[] {
  const range = since ? `${since}..refs/heads/${branch}` : `refs/heads/${branch}`;
  const out = git(repoDir, [
    'log',
    '--first-parent',
    '--reverse',
    '--format=%H%x00%P%x00%ct%x00%s',
    range,
  ]);
  return out
    .split('\n')
    .filter((l) => l.length > 0)
    .map((line) => {
      const [sha, parents, time, subject] = line.split('\0');
      const ps = (parents ?? '').split(' ').filter((p) => p.length > 0);
      return {
        sha: sha!,
        branch,
        parents: ps,
        subject: subject ?? '',
        time: Number(time),
        isMerge: ps.length > 1,
      };
    })
    .filter((a) => a.parents.length > 0);
}

function goalBranches(repoDir: string): string[] {
  return git(repoDir, [
    'for-each-ref',
    '--format=%(refname:short)',
    `refs/heads/${GOAL_BRANCH_PREFIX}`,
  ])
    .split('\n')
    .filter((b) => b.length > 0);
}

/** The goal whose branch contains `sha`, if exactly one does. */
function goalContaining(repoDir: string, sha: string): string | null {
  const names = git(repoDir, [
    'for-each-ref',
    '--format=%(refname:short)',
    '--contains',
    sha,
    `refs/heads/${GOAL_BRANCH_PREFIX}`,
  ])
    .split('\n')
    .filter((b) => b.length > 0);
  return names.length === 1 ? names[0]!.slice(GOAL_BRANCH_PREFIX.length) : null;
}

/**
 * Which governance decision an unrecorded action belongs to. A merge of goal work into
 * the base branch maps to that content version's merge decision (same hash the gate
 * computes). Anything else is unscoped: no gate ever covered it.
 */
function decisionFor(repoDir: string, action: GitAction, baseBranch: string): string {
  if (action.isMerge && action.branch === baseBranch) {
    const incoming = action.parents[1]!;
    const goal = goalContaining(repoDir, incoming);
    if (goal) {
      const forkPoint = git(repoDir, ['merge-base', action.parents[0]!, incoming]).trim();
      return mergeDecisionId(goal, hashDiff(canonicalDiff(repoDir, forkPoint, incoming)));
    }
  }
  return `unscoped:${action.branch}:${action.sha}`;
}

// ------------------------------------------------------------------------ Don-Bot

export interface AnchorRow {
  readonly table: 'don_events' | 'don_decision_deck';
  readonly key: string;
  readonly rowHash: string;
  /** Seconds. */
  readonly time: number;
  readonly row: Record<string, unknown>;
}

function rowHash(row: Record<string, unknown>): string {
  const canonical = JSON.stringify(
    Object.keys(row)
      .sort()
      .map((k) => [k, row[k]]),
  );
  return `sha256:${createHash('sha256').update(canonical).digest('hex')}`;
}

export function readDonRows(dbPath: string): AnchorRow[] {
  if (!existsSync(dbPath)) return [];
  const db = new Database(dbPath, { readonly: true });
  try {
    const events = db.query('SELECT * FROM don_events ORDER BY seq').all() as Record<
      string,
      unknown
    >[];
    const cards = db.query('SELECT * FROM don_decision_deck ORDER BY created_at').all() as Record<
      string,
      unknown
    >[];
    return [
      ...events.map((row) => ({
        table: 'don_events' as const,
        key: String(row.seq),
        rowHash: rowHash(row),
        time: Number(row.created_at) / 1000,
        row,
      })),
      ...cards.map((row) => ({
        table: 'don_decision_deck' as const,
        key: String(row.id),
        rowHash: rowHash(row),
        time: Number(row.created_at) / 1000,
        row,
      })),
    ];
  } finally {
    db.close();
  }
}

/** Don-Bot's own gate verdicts in don_events (safeagents 'decision', Jev 'jev'), when present. */
function donGateRecord(
  row: AnchorRow,
): { primitive: string; allowed: boolean; decisionId: string } | null {
  if (row.table !== 'don_events') return null;
  const kind = row.row.kind;
  if (kind !== 'decision' && kind !== 'jev') return null;
  let payload: Record<string, any>;
  try {
    payload = JSON.parse(String(row.row.payload_json ?? 'null')) ?? {};
  } catch {
    return null;
  }
  const tool = String(payload.toolName ?? 'unknown');
  const decisionId = `tool:${String(row.row.run_id)}:${tool}`;
  if (kind === 'jev') {
    return { primitive: 'donbot:jev', allowed: payload.decision === 'always_allow', decisionId };
  }
  return {
    primitive: 'donbot:safeagents',
    allowed: payload.verdict?.action !== 'block',
    decisionId,
  };
}

// ------------------------------------------------------------------------- export

type Item =
  | {
      readonly time: number;
      readonly order: number;
      readonly kind: 'ledger';
      readonly entry: LedgerEntry;
    }
  | {
      readonly time: number;
      readonly order: number;
      readonly kind: 'git';
      readonly action: GitAction;
      readonly decisionId: string;
    }
  | {
      readonly time: number;
      readonly order: number;
      readonly kind: 'anchor';
      readonly row: AnchorRow;
    };

export interface UnrecordedAction {
  readonly sha: string;
  readonly branch: string;
  readonly subject: string;
  readonly decisionId: string;
}

export interface ExportReport {
  readonly outPath: string;
  readonly governanceLedger: {
    readonly path: string;
    readonly present: boolean;
    readonly integrity: boolean | null;
    readonly entries: number;
  };
  readonly gitActions: number;
  readonly confirmedActions: number;
  readonly unrecordedActions: readonly UnrecordedAction[];
  /** Actions the governance ledger claims, whose commit is not in git. */
  readonly recordedNotInGit: readonly string[];
  readonly anchored: { readonly donEvents: number; readonly decisionCards: number };
  readonly donGateRecords: number;
  readonly exportIntegrity: boolean;
  readonly enforcement: Readonly<Record<string, string>>;
}

export interface ExportOptions {
  readonly repoDir: string;
  readonly baseBranch?: string;
  /** Default: the repo's .don/vsl-ledger.jsonl. Missing is allowed (e.g. a baseline run). */
  readonly governanceLedgerPath?: string;
  /** Default: the repo's .don/factory.sqlite. */
  readonly dbPath?: string;
  /** Default: the repo's .don/vsl-export.jsonl. Rebuilt from scratch each time. */
  readonly outPath?: string;
}

async function readLedger(
  path: string,
): Promise<{ entries: LedgerEntry[]; integrity: boolean | null }> {
  if (!existsSync(path)) return { entries: [], integrity: null };
  const ledger = new VerbaLedger(new JsonlLedgerStore(path));
  const entries: LedgerEntry[] = [];
  for await (const e of ledger.store.allEntries()) entries.push(e);
  return { entries, integrity: await ledger.verifyIntegrity() };
}

export async function exportEvidence(options: ExportOptions): Promise<ExportReport> {
  const repoDir = resolve(options.repoDir);
  const baseBranch = options.baseBranch ?? 'main';
  const govPath = options.governanceLedgerPath ?? ledgerPath(repoDir);
  const dbPath = options.dbPath ?? join(repoDir, '.don', 'factory.sqlite');
  const outPath = options.outPath ?? exportPath(repoDir);

  const gov = await readLedger(govPath);
  const recordedCommits = new Map<string, LedgerEntry>();
  for (const e of gov.entries) {
    const sha = e.payload.merge_commit;
    if (e.payload.action && typeof sha === 'string') recordedCommits.set(sha, e);
  }

  // Git: the base branch and every goal branch, from their first commit after the root.
  const root = git(repoDir, ['rev-list', '--max-parents=0', `refs/heads/${baseBranch}`])
    .trim()
    .split('\n')[0]!;
  const actions: GitAction[] = [];
  // A goal branch forks where its first-parent line meets the base branch's. merge-base
  // won't do once the goal is merged: it would return the goal's own tip.
  const baseLine = new Set(
    git(repoDir, ['rev-list', '--first-parent', `refs/heads/${baseBranch}`])
      .split('\n')
      .filter((s) => s.length > 0),
  );
  const forkPointOf = (branch: string): string | null =>
    git(repoDir, ['rev-list', '--first-parent', `refs/heads/${branch}`])
      .split('\n')
      .find((sha) => sha.length > 0 && baseLine.has(sha)) ?? null;
  for (const branch of [baseBranch, ...goalBranches(repoDir)]) {
    const since = branch === baseBranch ? root : forkPointOf(branch);
    actions.push(...firstParentActions(repoDir, branch, since));
  }
  // A goal branch already merged into the base shares history with it; count each commit once,
  // under the branch where it was a first-parent step of its own.
  const seen = new Set<string>();
  const uniqueActions = actions.filter((a) => (seen.has(a.sha) ? false : (seen.add(a.sha), true)));
  const inGit = new Set(uniqueActions.map((a) => a.sha));

  const rows = readDonRows(dbPath);
  const items: Item[] = [
    // Ties: git actions (order 0) before ledger records (1) and anchors (2).
    ...uniqueActions
      .filter((a) => !recordedCommits.has(a.sha))
      .map((action) => ({
        time: action.time,
        order: 0,
        kind: 'git' as const,
        action,
        decisionId: decisionFor(repoDir, action, baseBranch),
      })),
    ...gov.entries.map((entry) => ({
      time: entry.timestamp,
      order: 1,
      kind: 'ledger' as const,
      entry,
    })),
    ...rows.map((row) => ({ time: row.time, order: 2, kind: 'anchor' as const, row })),
  ];
  items.sort((a, b) => a.time - b.time || a.order - b.order);

  mkdirSync(dirname(outPath), { recursive: true });
  rmSync(outPath, { force: true });
  const out = new VerbaLedger(new JsonlLedgerStore(outPath, { fsync: true }));
  const idMap = new Map<string, string>();
  const unrecorded: UnrecordedAction[] = [];
  let donGateRecords = 0;

  for (const item of items) {
    if (item.kind === 'ledger') {
      const e = item.entry;
      const written = await out.write(e.entryType, e.identityKey, {
        clusterKey: e.clusterKey,
        instanceId: e.instanceId,
        decisionId: e.decisionId,
        causedBy: e.causedBy ? (idMap.get(e.causedBy) ?? null) : null,
        payload: {
          ...e.payload,
          source: 'vsl-ledger',
          source_entry_id: e.entryId,
          source_sequence: e.sequence,
          source_timestamp: e.timestamp,
          ...(e.payload.action && typeof e.payload.merge_commit === 'string'
            ? { confirmed_in_git: inGit.has(e.payload.merge_commit) }
            : {}),
        },
      });
      idMap.set(e.entryId, written.entryId);
    } else if (item.kind === 'git') {
      const a = item.action;
      unrecorded.push({
        sha: a.sha,
        branch: a.branch,
        subject: a.subject,
        decisionId: item.decisionId,
      });
      await out.writeAction(`git:${a.branch}`, a.isMerge ? GIT_ACTION_MERGE : GIT_ACTION_COMMIT, {
        decisionId: item.decisionId,
        extraPayload: {
          source: 'git',
          unrecorded: true,
          commit: a.sha,
          branch: a.branch,
          parents: a.parents,
          subject: a.subject,
          committed_at: a.time,
        },
      });
    } else {
      const r = item.row;
      await out.writeMonitor(ANCHOR_IDENTITY, false, {
        extraPayload: {
          source: r.table,
          anchor_key: r.key,
          row_hash: r.rowHash,
          source_time: r.time,
        },
      });
      const gate = donGateRecord(r);
      if (gate) {
        donGateRecords++;
        await out.writeGateDecision(`donbot:${String(r.row.agent_id ?? 'agent')}`, gate.primitive, {
          decisionId: gate.decisionId,
          allowed: gate.allowed,
          extraPayload: { source: 'don_events', seq: r.key },
        });
      }
    }
  }

  const recordedNotInGit = [...recordedCommits.keys()].filter((sha) => !inGit.has(sha));
  return {
    outPath,
    governanceLedger: {
      path: govPath,
      present: existsSync(govPath),
      integrity: gov.integrity,
      entries: gov.entries.length,
    },
    gitActions: uniqueActions.length,
    confirmedActions: uniqueActions.filter((a) => recordedCommits.has(a.sha)).length,
    unrecordedActions: unrecorded,
    recordedNotInGit,
    anchored: {
      donEvents: rows.filter((r) => r.table === 'don_events').length,
      decisionCards: rows.filter((r) => r.table === 'don_decision_deck').length,
    },
    donGateRecords,
    exportIntegrity: await out.verifyIntegrity(),
    enforcement: await out.enforcementByDecision(),
  };
}

// ------------------------------------------------------------------------ anchors

export interface AnchorCheck {
  /** don_events rows whose content changed since export: Don-Bot's log was edited. */
  readonly editedEvents: readonly string[];
  /** don_events rows that were exported but are gone now. */
  readonly deletedEvents: readonly string[];
  /** Decision cards that changed since export (expected when a card is resolved later). */
  readonly changedCards: readonly string[];
  readonly exportIntegrity: boolean;
}

/** Compares Don-Bot's current rows with the hashes anchored in an export. */
export async function checkAnchors(exportFile: string, dbPath: string): Promise<AnchorCheck> {
  const ledger = new VerbaLedger(new JsonlLedgerStore(exportFile));
  const anchored = new Map<string, string>();
  for await (const e of ledger.store.allEntries()) {
    if (e.entryType === LedgerEntryType.MONITOR && typeof e.payload.row_hash === 'string') {
      anchored.set(
        `${String(e.payload.source)}:${String(e.payload.anchor_key)}`,
        e.payload.row_hash,
      );
    }
  }
  const now = new Map(readDonRows(dbPath).map((r) => [`${r.table}:${r.key}`, r.rowHash]));
  const editedEvents: string[] = [];
  const deletedEvents: string[] = [];
  const changedCards: string[] = [];
  for (const [key, hash] of anchored) {
    const current = now.get(key);
    const [table, id] = [key.slice(0, key.indexOf(':')), key.slice(key.indexOf(':') + 1)];
    if (table === 'don_events') {
      if (current === undefined) deletedEvents.push(id);
      else if (current !== hash) editedEvents.push(id);
    } else if (current !== hash) {
      changedCards.push(id);
    }
  }
  return {
    editedEvents,
    deletedEvents,
    changedCards,
    exportIntegrity: await ledger.verifyIntegrity(),
  };
}
