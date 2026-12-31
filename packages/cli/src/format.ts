import type { Comparison, Finding, Report } from '@willboot/core';
import { targetName } from '@willboot/core';
import { annotationProperty, annotationText, clean, code, plain } from './clean.ts';

export interface View {
  report: Report;
  comparison: Comparison | null;
  /** The findings that fail this run. */
  failing: Finding[];
  /** Everything this view talks about: all findings, or only new ones with --diff. */
  shown: Finding[];
}

export interface TextOptions {
  color: boolean;
  quiet: boolean;
  verbose: boolean;
  /** Terminal width, or 0 for no wrapping. */
  width: number;
}

const MOST = 5;
const PAD = '         ';

export function formatText(view: View, o: TextOptions): string {
  const { report, comparison, shown } = view;
  const paint = (n: number) => (s: string) => (o.color ? `\u001b[${n}m${s}\u001b[0m` : s);
  const [red, green, amber, dim, bold] = [paint(31), paint(32), paint(33), paint(2), paint(1)] as const;
  const out: string[] = [];

  if (comparison) {
    const failures = view.failing.length;
    out.push(`willboot: ${plural(failures, 'new failure')}, ${comparison.fixed.length} fixed, ${comparison.unchanged.length} unchanged`, '');
  }

  const crashes = shown.filter((f) => f.verdict === 'boot' || f.verdict === 'path');
  const advice = shown.filter((f) => f.verdict === 'advice');
  const listed = o.verbose ? crashes : crashes.slice(0, MOST);
  for (const f of listed) out.push(...block(f, red(`✗ ${f.verdict.toUpperCase().padEnd(6)}`), o, bold), '');
  if (crashes.length > listed.length) out.push(`  and ${crashes.length - listed.length} more (--verbose to list)`, '');

  if (!o.quiet) {
    // A likely native failure is worth seeing at once. Other advice is counted, and listed on request.
    const visible = o.verbose || view.failing.some((f) => f.verdict === 'advice') ? advice : advice.filter((f) => f.likely).slice(0, MOST);
    for (const f of visible) out.push(...block(f, amber('! ADVICE'), o, bold), '');
    if (o.verbose) {
      const features = shown.filter((f) => f.verdict === 'feature');
      if (features.length) out.push('Optional features that are off:', ...features.map((f) => `  ${clean(f.package.name)}: ${clean(f.import)}`), '');
      if (report.unknown.length) out.push('Imports willboot could not read:', ...report.unknown.map((u) => `  ${clean(u.file)}:${u.line}  ${reason(u.reason)}`), '');
    }
    for (const n of report.notes) {
      if (o.verbose || n.kind === 'platform-mismatch' || n.kind === 'expired-ignore' || n.kind === 'unused-ignore') out.push(dim(`note: ${clean(n.text)}`));
    }
    if (out.length && out.at(-1) !== '') out.push('');
  }

  const s = report.summary;
  const from = report.entries.map(clean).join(', ');
  const node = `${targetName(report.target)}, Node ${report.target.node}`;
  const extras = [
    s.advice && `${s.advice} advice`,
    s.feature && `${plural(s.feature, 'optional feature')} off`,
    s.unknown && `${s.unknown} unknown`,
    s.ignored && `${s.ignored} ignored`,
  ].filter(Boolean);
  const more = !o.verbose && (s.unknown > 0 || advice.some((f) => !f.likely)) ? ' (--verbose to list)' : '';
  if (crashes.length || view.failing.length) {
    const boots = crashes.length;
    out.push(`  ${bold(view.failing.length ? 'Not ready' : 'Allowed')}: ${[plural(boots, 'failure'), ...extras].join(', ')}${more}`);
    if (!o.quiet) out.push(dim(`  Checked ${plural(s.files, 'file')} from ${from} for ${node}`));
  } else if (!o.quiet) {
    const claim = comparison
      ? 'this change adds no load failure'
      : s.advice > 0 ? `nothing reached from ${from} is certain to fail`
      : `everything reachable from ${from} can be loaded`;
    out.push(green(`✓ Ready: ${claim}`));
    out.push(dim(`  ${[plural(s.files, 'file'), ...extras].join(', ')}${more}, for ${node}`));
  }
  return out.length ? `${out.join('\n')}\n` : '';
}

function block(f: Finding, tag: string, o: TextOptions, bold: (s: string) => string): string[] {
  const lines = [`${tag} ${bold(clean(f.title))}${f.likely ? ' (likely)' : ''}${f.count > 1 ? `, asked for in ${f.count} places` : ''}`];
  const steps = f.path.map(clean);
  const short = !o.verbose && steps.length > 7 ? [...steps.slice(0, 3), `... ${steps.length - 6} more ...`, ...steps.slice(-3)] : steps;
  lines.push(...wrap([...short, `${clean(f.import)}  ${outcome(f)}`], o.width));
  lines.push(`  Why    ${f.cause.sure ? '' : 'Likely: '}${clean(f.cause.text)}`);
  const shownCommand = f.fix.command ? clean(f.fix.command) : null;
  lines.push(`  Fix    ${shownCommand ?? clean(f.fix.text)}`);
  if (shownCommand) lines.push(`${PAD}${clean(f.fix.text)}`);
  if (o.verbose) for (const a of f.fix.alternatives) lines.push(`  Or     ${clean(a)}`);
  return lines;
}

function wrap(steps: string[], width: number): string[] {
  const lines: string[] = [];
  let line = PAD + steps[0]!;
  for (const s of steps.slice(1)) {
    if (width > 0 && line.length + s.length + 3 > width) {
      lines.push(line);
      line = `${PAD}→ ${s}`;
    } else line += ` → ${s}`;
  }
  return [...lines, line];
}

/** What to write behind the import that fails. */
function outcome(f: Finding): string {
  if (f.code === 'WRONG_NATIVE_BINARY') return '(wrong system)';
  if (f.code === 'EXPORT_NOT_FOUND') return '(name not exported)';
  return /^(?:ERR_REQUIRE|ERR_UNKNOWN_FILE|ERR_IMPORT_ATTRIBUTE|ERR_UNSUPPORTED_NODE|INVALID_J|NOT_JAVASCRIPT|ESM_IN|COMMONJS_IN)/.test(f.code) ? "(can't be loaded)" : '(missing)';
}

function reason(r: string): string {
  switch (r) {
    case 'computed':
      return 'the name is worked out while running';
    case 'helper-not-found':
      return 'given to a helper that could not be found';
    case 'too-large':
      return 'file over 5 MB, not read';
    case 'typescript':
      return 'TypeScript file, not read';
    case 'commonjs-only':
      return 'uses require in an ES module, perhaps for another system';
    case 'esm-in-cjs':
      return 'uses import or export where Node expects CommonJS';
    case 'not-readable':
      return 'not readable as JavaScript';
    default:
      return clean(r);
  }
}

function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? '' : 's'}`;
}

/** Notes on the pull request, at the line of your code where the path starts. */
export function formatGithub(view: View): string {
  const failing = new Set(view.failing);
  const lines: string[] = [];
  for (const f of view.shown) {
    if (f.verdict === 'feature') continue;
    const level = failing.has(f) ? 'error' : 'warning';
    const where = f.start && !f.start.file.startsWith('<') && !f.start.file.startsWith('..') ? `file=${annotationProperty(f.start.file)},line=${f.start.line},` : '';
    const text = [f.title, `Path: ${[...f.path, f.import].join(' → ')}`, `Why: ${f.cause.sure ? '' : 'Likely: '}${f.cause.text}`, `Fix: ${f.fix.command ? `${f.fix.command}. ` : ''}${f.fix.text}`];
    lines.push(`::${level} ${where}title=willboot ${f.verdict.toUpperCase()}::${text.map(annotationText).join('%0A')}`);
  }
  const s = view.report.summary;
  lines.push(`willboot: ${view.failing.length ? 'not ready' : 'ready'}. ${plural(view.failing.length, 'failure')}, ${s.advice} advice, ${plural(s.feature, 'optional feature')} off, ${s.unknown} unknown, ${plural(s.files, 'file')} checked`);
  return `${lines.join('\n')}\n`;
}

/** A short Markdown report to paste into an issue for a maintainer. */
export function formatIssue(view: View): string {
  const { report } = view;
  const findings = view.shown.filter((f) => f.verdict !== 'feature');
  const out = [`**Target:** ${targetName(report.target)}, Node ${report.target.node}`, ''];
  if (!findings.length) out.push('willboot found nothing to report.');
  for (const f of findings) {
    const version = f.package.version ? ` ${code(f.package.version)}` : '';
    out.push(
      `### ${plain(f.title)}`,
      '',
      `- **Package:** ${code(f.package.name)}${version}`,
      `- **Import:** ${code(f.import)}`,
      `- **Error:** ${code(f.code)}${f.likely ? ' (likely)' : ''}`,
      `- **Reached:** ${f.proofs.reached === 'startup' ? 'when the app starts' : 'when this code runs'}`,
      `- **Cause:** ${f.cause.sure ? '' : 'likely: '}${plain(f.cause.text)}`,
      '- **Import path:**',
      ...f.path.map((p, i) => `  ${i + 1}. ${code(p)}`),
      '',
    );
  }
  out.push('Found by reading the installed files with willboot. No code was run.');
  return `${out.join('\n')}\n`;
}
