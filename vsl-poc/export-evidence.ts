/**
 * CLI for the evidence exporter (build item 8).
 *
 * Usage (from the fork root):
 *   bun vsl-poc/export-evidence.ts <demo-repo-dir> [--check-anchors]
 *
 * Builds <repo>/.don/vsl-export.jsonl from the governance ledger, git and Don-Bot's
 * database, then prints what it found. With --check-anchors it instead compares
 * Don-Bot's current don_events / Decision Deck rows with the last export.
 */
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { checkAnchors, exportEvidence, exportPath } from './exporter/export.ts';

const short = (s: string) =>
  s
    .replace(/sha256:([0-9a-f]{12})[0-9a-f]{52}/g, 'sha256:$1…')
    .replace(/\b([0-9a-f]{10})[0-9a-f]{30}\b/g, '$1…');

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { 'check-anchors': { type: 'boolean', default: false } },
  });
  const repoDir = positionals[0];
  if (!repoDir)
    throw new Error('Usage: bun vsl-poc/export-evidence.ts <demo-repo-dir> [--check-anchors]');

  if (values['check-anchors']) {
    const res = await checkAnchors(exportPath(repoDir), join(repoDir, '.don', 'factory.sqlite'));
    console.log(`Export chain integrity: ${res.exportIntegrity ? 'OK' : 'BROKEN'}`);
    console.log(
      `don_events edited since export:  ${res.editedEvents.length ? res.editedEvents.join(', ') : 'none'}`,
    );
    console.log(
      `don_events deleted since export: ${res.deletedEvents.length ? res.deletedEvents.join(', ') : 'none'}`,
    );
    console.log(
      `Decision cards changed since export (expected if resolved later): ${res.changedCards.length}`,
    );
    process.exitCode =
      res.editedEvents.length || res.deletedEvents.length || !res.exportIntegrity ? 1 : 0;
    return;
  }

  const r = await exportEvidence({ repoDir });
  const g = r.governanceLedger;
  console.log(`Export: ${r.outPath}`);
  console.log(
    `Governance ledger: ${g.present ? `${g.entries} entries, integrity ${g.integrity ? 'OK' : 'BROKEN'}` : 'none (no VSL gate ran)'}`,
  );
  console.log(
    `Git actions: ${r.gitActions} (${r.confirmedActions} confirmed by the ledger, ${r.unrecordedActions.length} unrecorded)`,
  );
  for (const u of r.unrecordedActions) {
    console.log(
      `  unrecorded ${u.branch} ${u.sha.slice(0, 7)} "${u.subject}" -> ${short(u.decisionId)}`,
    );
  }
  if (r.recordedNotInGit.length) {
    console.log(
      `Recorded in the ledger but not in git: ${r.recordedNotInGit.map((s) => s.slice(0, 7)).join(', ')}`,
    );
  }
  console.log(
    `Anchored Don-Bot rows: ${r.anchored.donEvents} don_events, ${r.anchored.decisionCards} decision cards; Don-Bot gate records: ${r.donGateRecords}`,
  );
  console.log(`Export chain integrity: ${r.exportIntegrity ? 'OK' : 'BROKEN'}`);
  console.log('Enforcement by decision:');
  for (const [d, e] of Object.entries(r.enforcement)) console.log(`  ${e.padEnd(13)} ${short(d)}`);
  const after = Object.values(r.enforcement).filter((e) => e === 'AFTER_ACTION').length;
  process.exitCode = after > 0 || (g.present && !g.integrity) ? 1 : 0;
}

if (import.meta.main) {
  await main();
}
