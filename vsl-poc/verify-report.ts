/**
 * CLI for the verifier (build item 10).
 *
 * Usage (from the fork root):
 *   bun vsl-poc/verify-report.ts <repo>[=<label>] [<repo>[=<label>] ...] [--out <dir>] [--title <text>]
 *
 * Verifies each demo repo, prints one line per goal decision, and writes report.html and
 * report.json to --out (default: runs/report-<time>). Exit code 1 if any repo is FLAG.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { parseArgs } from 'node:util';
import { renderReport } from './verify/report-html.ts';
import { type RepoVerification, verifyRepo } from './verify/verify.ts';

const HERE = dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { out: { type: 'string' }, title: { type: 'string' } },
  });
  if (positionals.length === 0) {
    throw new Error('Usage: bun vsl-poc/verify-report.ts <repo>[=<label>] ... [--out <dir>]');
  }
  const results: RepoVerification[] = [];
  for (const arg of positionals) {
    // Split on the last '=' that is not part of a Windows drive path.
    const eq = arg.lastIndexOf('=');
    const [dir, label] = eq > 2 ? [arg.slice(0, eq), arg.slice(eq + 1)] : [arg, undefined];
    const r = await verifyRepo(dir, label);
    results.push(r);
    console.log(`\n${r.overall}  ${r.label}`);
    for (const f of r.flags) console.log(`      ! ${f}`);
    for (const d of r.decisions.filter((x) => x.kind === 'merge' || x.kind === 'unscoped')) {
      console.log(`      ${d.verdict.padEnd(12)} ${d.label}: ${d.reason}`);
    }
  }
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const outDir = resolve(values.out ?? join(HERE, '..', '.vsl-runs', `report-${stamp}`));
  mkdirSync(outDir, { recursive: true });
  writeFileSync(
    join(outDir, 'report.html'),
    renderReport(results, values.title, {
      // Relative to the report, never an absolute local path.
      displayPath: (v) => relative(outDir, v.repoDir).split(sep).join('/'),
    }),
    'utf8',
  );
  writeFileSync(join(outDir, 'report.json'), `${JSON.stringify(results, null, 2)}\n`, 'utf8');
  console.log(`\nReport: ${join(outDir, 'report.html')}`);
  process.exitCode = results.every((r) => r.overall === 'PASS') ? 0 : 1;
}

if (import.meta.main) {
  await main();
}
