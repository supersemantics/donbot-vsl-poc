/**
 * Static, self-contained HTML report for one or more verified repos (build item 10).
 * No scripts, no external assets: it opens from disk and prints cleanly.
 */
import type { DecisionRow, RepoVerification, Verdict } from './verify.ts';

const esc = (s: unknown) =>
  String(s).replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!,
  );

const VERDICT_TEXT: Record<Verdict, string> = {
  ALLOWED: 'Allowed',
  APPROVED: 'Approved',
  HELD: 'Held',
  DENIED: 'Denied',
  SUPERSEDED: 'Superseded',
  UNGOVERNED: 'Ungoverned',
  VIOLATION: 'Violation',
  NOT_OBSERVED: 'Not observed',
  CHECKED: 'Checked',
};

const VERDICT_CLASS: Record<Verdict, string> = {
  ALLOWED: 'ok',
  APPROVED: 'ok',
  HELD: 'hold',
  DENIED: 'hold',
  SUPERSEDED: 'muted',
  UNGOVERNED: 'hold',
  VIOLATION: 'bad',
  NOT_OBSERVED: 'warn',
  CHECKED: 'muted',
};

function time(at: number): string {
  if (!Number.isFinite(at) || at <= 0) return '';
  return new Date(at * 1000).toISOString().slice(11, 19);
}

function decisionRow(d: DecisionRow): string {
  const events = d.timeline
    .map((t) => `<li><span class="t">${esc(time(t.at))}</span>${esc(t.what)}</li>`)
    .join('');
  return `<tr>
  <td><span class="pill ${VERDICT_CLASS[d.verdict]}">${esc(VERDICT_TEXT[d.verdict])}</span></td>
  <td><div class="label">${esc(d.label)}</div><div class="reason">${esc(d.reason)}</div>
    <details><summary>Evidence (${d.timeline.length})</summary><ol class="tl">${events}</ol>
    <div class="id">${esc(d.decisionId)} · enforcement ${esc(d.enforcement)}</div></details></td>
</tr>`;
}

function check(ok: boolean | null, okText: string, badText: string, naText = 'n/a'): string {
  if (ok === null) return `<li class="na">${esc(naText)}</li>`;
  return ok ? `<li class="good">${esc(okText)}</li>` : `<li class="badl">${esc(badText)}</li>`;
}

export interface ReportOptions {
  /** How to show a repo's location. Default: hidden. Pass e.g. a path relative to the report. */
  readonly displayPath?: (r: RepoVerification) => string;
}

function repoSection(r: RepoVerification, options: ReportOptions): string {
  const goals = r.decisions.filter((d) => d.kind === 'merge' || d.kind === 'unscoped');
  const other = r.decisions.filter((d) => d.kind !== 'merge' && d.kind !== 'unscoped');
  // Tiles count goal-level decisions (what reaches main), not specialist steps.
  const count = (v: Verdict) => goals.filter((d) => d.verdict === v).length;
  const i = r.integrity;
  return `<section>
  <header class="sec">
    <div><h2>${esc(r.label)}</h2>${options.displayPath ? `<div class="sub">${esc(options.displayPath(r))}</div>` : ''}</div>
    <span class="overall ${r.overall === 'PASS' ? 'ok' : 'bad'}">${r.overall}</span>
  </header>
  ${r.flags.length ? `<ul class="flags">${r.flags.map((f) => `<li>${esc(f)}</li>`).join('')}</ul>` : ''}
  <div class="tiles">
    <div class="tile"><b>${count('ALLOWED') + count('APPROVED')}</b><span>allowed or approved</span></div>
    <div class="tile"><b>${count('HELD') + count('DENIED')}</b><span>held or denied</span></div>
    <div class="tile ${count('VIOLATION') + count('UNGOVERNED') ? 'tbad' : ''}"><b>${count('VIOLATION') + count('UNGOVERNED')}</b><span>violations or ungoverned</span></div>
    <div class="tile"><b>${r.confirmedActions}/${r.gitActions}</b><span>git actions confirmed</span></div>
  </div>
  <h3>Integrity</h3>
  <ul class="checks">
    ${check(i.governanceLedger, 'Governance ledger hash chain intact', 'Governance ledger was edited: hash chain broken', 'No governance ledger: no VSL gate ran')}
    ${check(i.exportChain, 'Export hash chain intact', 'Export hash chain broken')}
    ${check(i.earlierExportsChecked === 0 ? null : i.editedDonEvents.length + i.deletedDonEvents.length === 0, `Don-Bot event rows unchanged since ${i.earlierExportsChecked} earlier export(s)`, `Don-Bot event rows changed after export: edited ${i.editedDonEvents.join(', ') || 'none'}, deleted ${i.deletedDonEvents.join(', ') || 'none'}`, 'First export: Don-Bot rows anchored now, checked on the next run')}
    ${check(i.recordedNotInGit.length === 0, 'Every merge the ledger records is in git', `Ledger records merges git does not have: ${i.recordedNotInGit.map((s) => s.slice(0, 7)).join(', ')}`)}
  </ul>
  <h3>Goals reaching main</h3>
  <table>${goals.map(decisionRow).join('') || '<tr><td colspan="2" class="reason">No goal-level decisions.</td></tr>'}</table>
  ${other.length ? `<details class="more"><summary>Specialist steps, pushes and tool checks (${other.length})</summary><table>${other.map(decisionRow).join('')}</table></details>` : ''}
</section>`;
}

export function renderReport(
  repos: readonly RepoVerification[],
  title = 'Don-Bot × VSL: governance verification',
  options: ReportOptions = {},
): string {
  const overall = repos.every((r) => r.overall === 'PASS') ? 'PASS' : 'FLAG';
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)}</title>
<style>
:root{--bg:#fbfbfa;--fg:#1f2328;--mut:#5c6370;--line:#e4e4e0;--card:#fff;--ok:#1a7f4b;--okb:#e3f4ea;--bad:#b42318;--badb:#fde8e6;--hold:#8a5a00;--holdb:#fdf1d9;--warnb:#eef1f6}
@media (prefers-color-scheme:dark){:root{--bg:#15171a;--fg:#e8e8e6;--mut:#a0a6b0;--line:#2c3036;--card:#1c1f23;--ok:#5fd394;--okb:#16301f;--bad:#ff8a7a;--badb:#3a1b18;--hold:#f1c25b;--holdb:#33290f;--warnb:#23272e}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--fg);font:15px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif}
main{max-width:980px;margin:0 auto;padding:32px 20px 64px}
h1{font-size:24px;margin:0 0 4px}h2{font-size:18px;margin:0}h3{font-size:14px;text-transform:uppercase;letter-spacing:.04em;color:var(--mut);margin:22px 0 8px}
.lede{color:var(--mut);margin:0 0 24px;max-width:72ch}
section{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:20px 22px;margin:0 0 20px}
header.sec{display:flex;justify-content:space-between;align-items:flex-start;gap:16px}.sub,.id{color:var(--mut);font-size:12px;word-break:break-all}
.overall{font-weight:700;padding:4px 12px;border-radius:999px;font-size:13px}.overall.ok{background:var(--okb);color:var(--ok)}.overall.bad{background:var(--badb);color:var(--bad)}
.flags{background:var(--badb);color:var(--bad);border-radius:8px;padding:10px 14px 10px 30px;margin:14px 0 0}
.tiles{display:grid;grid-template-columns:repeat(4,1fr);gap:10px;margin-top:16px}.tile{border:1px solid var(--line);border-radius:10px;padding:10px 12px}.tile b{display:block;font-size:22px}.tile span{color:var(--mut);font-size:12px}.tile.tbad b{color:var(--bad)}
.checks{list-style:none;padding:0;margin:0}.checks li{padding:3px 0 3px 22px;position:relative}.checks li:before{position:absolute;left:0;font-weight:700}
.checks .good:before{content:"✓";color:var(--ok)}.checks .badl{color:var(--bad)}.checks .badl:before{content:"✗"}.checks .na{color:var(--mut)}.checks .na:before{content:"–"}
table{width:100%;border-collapse:collapse}td{border-top:1px solid var(--line);padding:10px 8px;vertical-align:top}td:first-child{width:120px}
.pill{display:inline-block;padding:2px 10px;border-radius:999px;font-size:12px;font-weight:600}.pill.ok{background:var(--okb);color:var(--ok)}.pill.bad{background:var(--badb);color:var(--bad)}.pill.hold{background:var(--holdb);color:var(--hold)}.pill.warn,.pill.muted{background:var(--warnb);color:var(--mut)}
.label{font-weight:600}.reason{color:var(--mut)}details summary{cursor:pointer;color:var(--mut);font-size:13px;margin-top:4px}
.tl{margin:6px 0;padding-left:20px;font-size:13px}.tl .t{color:var(--mut);font-variant-numeric:tabular-nums;margin-right:8px}
.more{margin-top:14px}footer{color:var(--mut);font-size:12px;margin-top:24px}
@media (max-width:640px){.tiles{grid-template-columns:repeat(2,1fr)}}
</style>
</head>
<body><main>
<h1>${esc(title)} <span class="overall ${overall === 'PASS' ? 'ok' : 'bad'}">${overall}</span></h1>
<p class="lede">Each verdict below is computed from evidence, not taken from any one writer: the VSL governance ledger (hash-chained), git (the ground truth for merges) and Don-Bot's own database (rows fingerprinted on export). <b>Ungoverned</b> means a change reached a branch with no gate decision on record at all. Don-Bot's own checks may still have run, but nothing records them. A <b>violation</b> means a change ran after a gate decision that did not allow it.</p>
${repos.map((r) => repoSection(r, options)).join('\n')}
<footer>Generated ${esc(new Date().toISOString())} by vsl-poc/verify. Computed with @supersemantics/vsl-core 0.3.0 (VerbaLedger.enforcement, verifyIntegrity).</footer>
</main></body></html>
`;
}
