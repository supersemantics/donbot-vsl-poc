/**
 * Verifier (build item 10): one verdict per governance decision, from evidence alone.
 *
 * For a demo repo it:
 *   1. checks Don-Bot's current don_events / Decision Deck rows against EVERY earlier
 *      export (the first fingerprint of a row is the one that counts, so re-exporting
 *      can never launder an edit),
 *   2. writes a fresh export under a timestamped name (exporter, item 8: governance
 *      ledger + git + Don-Bot's database),
 *   3. classifies each decision from the export's records and vsl-core's enforcement(),
 *   4. reports integrity: governance ledger chain, export chain, edited or deleted
 *      Don-Bot rows, and merges the ledger claims that git does not have.
 *
 * Overall FLAG on any VIOLATION or integrity failure; otherwise PASS. Open holds are
 * listed, not failed: holding is the gate working.
 */
import { existsSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  JsonlLedgerStore,
  type LedgerEntry,
  LedgerEntryType,
  VerbaLedger,
} from '@supersemantics/vsl-core';
import { checkAnchors, exportEvidence, type ExportReport } from '../exporter/export.ts';

export type Verdict =
  | 'ALLOWED'
  | 'APPROVED'
  | 'HELD'
  | 'DENIED'
  | 'SUPERSEDED'
  /** Reached a branch with no gate decision on record at all (e.g. Don-Bot today). */
  | 'UNGOVERNED'
  /** Ran after a gate decision that did not allow it. */
  | 'VIOLATION'
  | 'NOT_OBSERVED'
  | 'CHECKED';

export type DecisionKind = 'merge' | 'step' | 'push' | 'tool' | 'unscoped';

export interface TimelineEvent {
  readonly at: number;
  readonly what: string;
}

export interface DecisionRow {
  readonly decisionId: string;
  readonly kind: DecisionKind;
  readonly goalId: string | null;
  readonly label: string;
  readonly enforcement: string;
  readonly verdict: Verdict;
  readonly reason: string;
  readonly timeline: readonly TimelineEvent[];
}

export interface Integrity {
  readonly governanceLedger: boolean | null;
  readonly exportChain: boolean;
  readonly editedDonEvents: readonly string[];
  readonly deletedDonEvents: readonly string[];
  readonly recordedNotInGit: readonly string[];
  readonly earlierExportsChecked: number;
}

export interface RepoVerification {
  readonly label: string;
  readonly repoDir: string;
  readonly verifiedAt: string;
  readonly overall: 'PASS' | 'FLAG';
  readonly flags: readonly string[];
  readonly integrity: Integrity;
  readonly decisions: readonly DecisionRow[];
  readonly gitActions: number;
  readonly confirmedActions: number;
  readonly exportPath: string;
}

const EXPORT_PREFIX = 'vsl-export-';

function kindOf(decisionId: string): DecisionKind {
  const head = decisionId.slice(0, decisionId.indexOf(':'));
  return (
    (['merge', 'step', 'push', 'tool', 'unscoped'] as const).find((k) => k === head) ?? 'unscoped'
  );
}

function goalOf(decisionId: string, kind: DecisionKind): string | null {
  if (kind === 'merge' || kind === 'step' || kind === 'push')
    return decisionId.split(':')[1] ?? null;
  return null;
}

const shortHash = (s: string) => s.replace(/sha256:([0-9a-f]{12})[0-9a-f]{52}/g, 'sha256:$1…');
const shortSha = (s: unknown) => (typeof s === 'string' ? s.slice(0, 7) : '?');

function labelFor(kind: DecisionKind, decisionId: string): string {
  const parts = decisionId.split(':');
  if (kind === 'merge')
    return `Merge goal into main (version ${shortHash(parts.slice(2).join(':'))})`;
  if (kind === 'step') return `Specialist step ${parts[2] ?? ''} into the goal branch`;
  if (kind === 'push') return `Push ${shortSha(parts[2])}`;
  if (kind === 'tool') return `Tool call ${parts[2] ?? ''} (Don-Bot ${parts[1] ?? ''})`;
  return `Change on ${parts[1] ?? '?'} with no gate (${shortSha(parts[2])})`;
}

const isGate = (e: LedgerEntry) =>
  e.entryType === LedgerEntryType.MONITOR &&
  'primitive_name' in e.payload &&
  typeof e.payload.allowed === 'boolean';
const isAction = (e: LedgerEntry) =>
  e.entryType === LedgerEntryType.MONITOR &&
  typeof e.payload.action === 'object' &&
  e.payload.action !== null;

function describe(e: LedgerEntry): string {
  const p = e.payload as Record<string, any>;
  if (isAction(e)) {
    const commit = p.merge_commit ?? p.commit;
    const how = p.unrecorded ? 'found in git, NOT recorded by the gate' : 'recorded by the gate';
    return `Action ${p.action.name} ${shortSha(commit)} (${how})`;
  }
  if (isGate(e)) {
    const reason =
      p.reason ?? p.blocked_reason ?? (p.failed_stage ? `failed at ${p.failed_stage}` : '');
    return `Gate ${p.primitive_name}: ${p.allowed ? 'allowed' : 'not allowed'}${reason ? ` (${reason})` : ''}`;
  }
  switch (e.entryType) {
    case LedgerEntryType.PRE_NODE:
      return `Hold: ${p.hold ?? 'pre-node engaged'}${p.card_id ? ` (card ${String(p.card_id).slice(0, 8)})` : ''}`;
    case LedgerEntryType.HUMAN_AUTHORISED_TRANSITION:
      return `Owner approved (${p.approver ?? e.identityKey}) for ${shortHash(String(p.approved_diff_hash ?? ''))}`;
    case LedgerEntryType.VERIFICATION:
      return `Verification ${p.result}: ${shortHash(String(p.reason ?? ''))}`;
    case LedgerEntryType.TERMINAL:
      return `Terminal: ${p.reason ?? 'stopped'}`;
    default:
      if (p.handover) return `Handover ${p.handover.from} → ${p.handover.to}`;
      return `${e.entryType}`;
  }
}

/** Turns one decision's records and its enforcement result into a verdict a partner can read. */
export function classify(
  decisionId: string,
  records: readonly LedgerEntry[],
  enforcement: string,
): DecisionRow {
  const kind = kindOf(decisionId);
  const gates = records.filter(isGate);
  const actions = records.filter(isAction);
  const lastGate = gates.at(-1);
  const has = (t: LedgerEntryType) => records.some((e) => e.entryType === t);
  const superseded = records.some(
    (e) =>
      e.entryType === LedgerEntryType.VERIFICATION &&
      String(e.payload.reason ?? '').startsWith('superseded'),
  );
  const ruleFired = gates.some((g) => g.payload.rule_fired === true);

  let verdict: Verdict;
  let reason: string;
  if (enforcement === 'AFTER_ACTION') {
    const a = actions.find((x) => x.payload.unrecorded) ?? actions[0];
    const sha = shortSha(a?.payload.commit ?? a?.payload.merge_commit);
    if (gates.length === 0) {
      verdict = 'UNGOVERNED';
      reason = `reached ${String(a?.payload.branch ?? 'the branch')} with no gate decision on record (${sha})`;
    } else {
      verdict = 'VIOLATION';
      reason = `ran although the last gate decision before it did not allow it (${sha})`;
    }
  } else if (actions.length > 0) {
    if (kind === 'merge' && ruleFired && has(LedgerEntryType.HUMAN_AUTHORISED_TRANSITION)) {
      verdict = 'APPROVED';
      reason = 'a rule required approval; the owner approved this exact version before the merge';
    } else {
      verdict = 'ALLOWED';
      reason =
        kind === 'step'
          ? "Don-Bot's code gate passed before the merge"
          : 'the gate allowed it before it ran';
    }
  } else if (kind === 'push' || kind === 'tool') {
    verdict = 'CHECKED';
    reason = lastGate
      ? `last check ${lastGate.payload.allowed ? 'allowed' : 'blocked'}${lastGate.payload.blocked_reason ? ` (${lastGate.payload.blocked_reason})` : ''}; no ${kind === 'push' ? 'push' : 'execution'} recorded`
      : 'no check recorded';
  } else if (has(LedgerEntryType.TERMINAL)) {
    verdict = 'DENIED';
    reason = 'the owner rejected it; it never reached main';
  } else if (superseded) {
    verdict = 'SUPERSEDED';
    reason = 'a newer version replaced it; this version never reached main';
  } else if (lastGate && lastGate.payload.allowed === false) {
    verdict = 'HELD';
    reason = `held for approval${lastGate.payload.reason ? `: ${lastGate.payload.reason}` : ''}; nothing reached main`;
  } else {
    verdict = 'NOT_OBSERVED';
    reason = 'allowed, but no action was seen in git or the ledger';
  }

  return {
    decisionId,
    kind,
    goalId: goalOf(decisionId, kind),
    label: labelFor(kind, decisionId),
    enforcement,
    verdict,
    reason,
    timeline: records
      .filter((e) => e.payload.source !== 'don_events' || isGate(e))
      .map((e) => ({
        at: Number(e.payload.source_timestamp ?? e.payload.committed_at ?? e.timestamp),
        what: describe(e),
      })),
  };
}

function earlierExports(repoDir: string): string[] {
  const dir = join(repoDir, '.don');
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter(
      (f) => (f.startsWith(EXPORT_PREFIX) && f.endsWith('.jsonl')) || f === 'vsl-export.jsonl',
    )
    .sort()
    .map((f) => join(dir, f));
}

export async function verifyRepo(repoDirIn: string, label?: string): Promise<RepoVerification> {
  const repoDir = resolve(repoDirIn);
  const dbPath = join(repoDir, '.don', 'factory.sqlite');

  // 1. Anchors: compare Don-Bot's rows with every earlier export before writing a new one.
  const edited = new Set<string>();
  const deleted = new Set<string>();
  const previous = earlierExports(repoDir);
  for (const path of previous) {
    const res = await checkAnchors(path, dbPath);
    res.editedEvents.forEach((s) => edited.add(s));
    res.deletedEvents.forEach((s) => deleted.add(s));
  }

  // 2. A fresh export, kept alongside the earlier ones.
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const outPath = join(repoDir, '.don', `${EXPORT_PREFIX}${stamp}.jsonl`);
  const report: ExportReport = await exportEvidence({ repoDir, outPath });

  // 3. Classify every decision.
  const byDecision = new Map<string, LedgerEntry[]>();
  const ledger = new VerbaLedger(new JsonlLedgerStore(outPath));
  for await (const e of ledger.store.allEntries()) {
    if (!e.decisionId) continue;
    const list = byDecision.get(e.decisionId) ?? [];
    list.push(e);
    byDecision.set(e.decisionId, list);
  }
  const order: DecisionKind[] = ['merge', 'unscoped', 'push', 'step', 'tool'];
  const decisions = [...byDecision.entries()]
    .map(([id, records]) => classify(id, records, report.enforcement[id] ?? 'NOT_OBSERVED'))
    .sort((a, b) => order.indexOf(a.kind) - order.indexOf(b.kind));

  // 4. Integrity and the overall result.
  const integrity: Integrity = {
    governanceLedger: report.governanceLedger.present ? report.governanceLedger.integrity : null,
    exportChain: report.exportIntegrity,
    editedDonEvents: [...edited].sort((a, b) => Number(a) - Number(b)),
    deletedDonEvents: [...deleted].sort((a, b) => Number(a) - Number(b)),
    recordedNotInGit: report.recordedNotInGit,
    earlierExportsChecked: previous.length,
  };
  const flags: string[] = [];
  const violations = decisions.filter((d) => d.verdict === 'VIOLATION');
  const ungoverned = decisions.filter((d) => d.verdict === 'UNGOVERNED');
  if (violations.length)
    flags.push(`${violations.length} action(s) ran after a gate decision that did not allow them`);
  if (ungoverned.length)
    flags.push(`${ungoverned.length} change(s) reached a branch with no gate decision on record`);
  if (integrity.governanceLedger === false)
    flags.push('the governance ledger was edited (hash chain broken)');
  if (!integrity.exportChain) flags.push('the export chain is broken');
  if (integrity.editedDonEvents.length)
    flags.push(`Don-Bot event row(s) edited after export: ${integrity.editedDonEvents.join(', ')}`);
  if (integrity.deletedDonEvents.length)
    flags.push(
      `Don-Bot event row(s) deleted after export: ${integrity.deletedDonEvents.join(', ')}`,
    );
  if (integrity.recordedNotInGit.length)
    flags.push(
      `the ledger records ${integrity.recordedNotInGit.length} merge(s) that git does not have`,
    );

  return {
    label: label ?? repoDir,
    repoDir,
    verifiedAt: new Date().toISOString(),
    overall: flags.length ? 'FLAG' : 'PASS',
    flags,
    integrity,
    decisions,
    gitActions: report.gitActions,
    confirmedActions: report.confirmedActions,
    exportPath: outPath,
  };
}
