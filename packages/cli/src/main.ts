import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import type { CheckOptions, Config, Report } from '@willboot/core';
import { UsageError, VERSION, compare, parseBaseline, parseConfig, parseTarget, toBaseline } from '@willboot/core';
import { clean, cleanJson } from './clean.ts';
import type { View } from './format.ts';
import { formatGithub, formatIssue, formatText } from './format.ts';
import { fileFromBranch } from './git.ts';
import { run } from './run.ts';

const BASELINE = 'willboot-baseline.json';
const CONFIG = 'willboot.config.json';

const HELP = `willboot ${VERSION}
Finds packages that installed fine but will crash your Node.js app. It reads files and never runs them.

Usage: willboot [entry...] [options]

  willboot server.js                 Check everything that server.js loads
  willboot                           Use "bin" and "main" from package.json

Options
  --target <os-cpu[-libc]>   Check for another system, for example linux-x64-musl
  --node <version>           Check for another Node version, for example 24
  -C, --conditions <name>    Extra condition, as in node --conditions
  --format <name>            text (default), json or github
  --baseline                 Accept the current findings and save them to ${BASELINE}
  --diff <file or branch>    Fail only on findings that are not in that baseline
  --why <package>            Show how the app reaches a package
  --issue                    Print a report for a maintainer
  --strict                   Advice fails too
  --warn-only                Report, but never fail
  --quiet                    Print only failures
  --verbose                  Also list advice, unknown imports and alternatives
  --config <file>            Default: ${CONFIG}
  --no-cache                 Don't read or write node_modules/.cache/willboot
  --no-color                 Plain text. NO_COLOR works too
  -v, --version              Print the version
  -h, --help                 Print this help

Exit codes
  0  no failure        1  at least one failure        2  willboot could not do its job
`;

export interface Io {
  cwd: string;
  env: Record<string, string | undefined>;
  stdout: { write(s: string): unknown; isTTY?: boolean; columns?: number };
  stderr: { write(s: string): unknown; isTTY?: boolean };
}

/** Returns the exit code. 1 always means a finding, and never a problem in willboot itself. */
export async function main(argv: string[], io: Io): Promise<0 | 1 | 2> {
  try {
    return await start(argv, io);
  } catch (e) {
    if (e instanceof UsageError) {
      io.stderr.write(`willboot: ${clean(e.message)}\n`);
    } else {
      const detail = e instanceof Error ? (e.stack ?? e.message) : String(e);
      io.stderr.write(`willboot stopped because of a bug in willboot, not in your app.\nPlease report it: https://github.com/RahulChoudhary05/willboot/issues\n\n${detail.split('\n').slice(0, 8).map(clean).join('\n')}\n`);
    }
    return 2;
  }
}

function readArgs(argv: string[]) {
  try {
    return parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        target: { type: 'string' },
        node: { type: 'string' },
        conditions: { type: 'string', short: 'C', multiple: true },
        format: { type: 'string', default: 'text' },
        baseline: { type: 'boolean', default: false },
        diff: { type: 'string' },
        why: { type: 'string' },
        issue: { type: 'boolean', default: false },
        strict: { type: 'boolean', default: false },
        'warn-only': { type: 'boolean', default: false },
        quiet: { type: 'boolean', default: false },
        verbose: { type: 'boolean', default: false },
        config: { type: 'string' },
        'no-cache': { type: 'boolean', default: false },
        'no-color': { type: 'boolean', default: false },
        version: { type: 'boolean', short: 'v', default: false },
        help: { type: 'boolean', short: 'h', default: false },
      },
    });
  } catch (e) {
    throw new UsageError(`${(e as Error).message} Try willboot --help.`);
  }
}

async function start(argv: string[], io: Io): Promise<0 | 1 | 2> {
  const { values: a, positionals } = readArgs(argv);
  if (a.help) return io.stdout.write(HELP), 0;
  if (a.version) return io.stdout.write(`${VERSION}\n`), 0;
  if (!['text', 'json', 'github'].includes(a.format)) throw new UsageError(`Unknown format "${a.format}". Use text, json or github.`);
  if (a.strict && a['warn-only']) throw new UsageError('--strict and --warn-only contradict each other.');
  if (a.quiet && a.verbose) throw new UsageError('--quiet and --verbose contradict each other.');
  if (a.baseline && a.diff !== undefined) throw new UsageError('Use --baseline to save the current state, or --diff to compare with it, not both.');

  const config = readConfig(io.cwd, a.config);
  const entries = positionals.length ? positionals : config.entries;
  const failOn = [...(config.failOn ?? (['boot', 'path'] as const))];
  if (a.strict && !failOn.includes('advice')) failOn.push('advice');
  const target = a.target ?? config.target;
  const node = a.node ?? config.node;
  const modules = path.join(io.cwd, 'node_modules');
  const options: CheckOptions = {
    cwd: io.cwd,
    ...(entries ? { entries } : {}),
    target: {
      ...(target === undefined ? {} : parseTarget(target)),
      ...(node === undefined ? {} : { node }),
      conditions: a.conditions ?? config.conditions ?? [],
    },
    failOn,
    ignore: config.ignore ?? [],
    today: new Date().toISOString().slice(0, 10),
    cacheDir: a['no-cache'] || !fs.existsSync(modules) ? false : path.join(modules, '.cache', 'willboot'),
  };
  // Read before the check, so that a wrong name fails at once.
  const before = a.diff === undefined ? null : parseBaseline(readBaseline(io.cwd, a.diff));

  const started = performance.now();
  const tty = io.stderr.isTTY === true && !io.env.CI;
  let progress = false;
  const { report, why } = await run(options, {
    why: a.why ?? null,
    fileLimit: 20_000,
    onProgress: (files) => {
      if (!tty || performance.now() - started < 1000) return;
      progress = true;
      io.stderr.write(`\r\u001b[2KChecking ${files} files`);
    },
  });
  if (progress) io.stderr.write('\r\u001b[2K');

  if (a.why !== undefined) return showWhy(io, a.why, why, report);

  if (a.baseline) {
    const saved = toBaseline(report);
    const file = path.join(io.cwd, BASELINE);
    // A link placed in a project could make willboot overwrite a file somewhere else.
    if (fs.lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink()) throw new UsageError(`${BASELINE} is a link. Remove it first.`);
    fs.writeFileSync(file, cleanJson(`${JSON.stringify(saved, null, 2)}\n`));
    io.stdout.write(`Saved ${saved.findings.length} accepted ${saved.findings.length === 1 ? 'finding' : 'findings'} to ${BASELINE}\nNow run: willboot --diff ${BASELINE}\n`);
    return 0;
  }

  const comparison = before ? compare(before, report) : null;
  const shown = comparison ? comparison.added : report.findings;
  const failing = shown.filter((f) => failOn.includes(f.verdict));
  const view: View = { report, comparison, shown, failing };
  if (a.issue) io.stdout.write(formatIssue(view));
  else if (a.format === 'json') {
    const diff = comparison && { added: comparison.added.map((f) => f.id), fixed: comparison.fixed, unchanged: comparison.unchanged.map((f) => f.id) };
    io.stdout.write(cleanJson(`${JSON.stringify(diff ? { ...report, ready: failing.length === 0, diff } : report, null, 2)}\n`));
  } else if (a.format === 'github') io.stdout.write(formatGithub(view));
  else {
    const color = !a['no-color'] && !io.env.NO_COLOR && io.stdout.isTTY === true && io.env.TERM !== 'dumb';
    io.stdout.write(formatText(view, { color, quiet: a.quiet, verbose: a.verbose, width: io.stdout.isTTY ? (io.stdout.columns ?? 80) : 0 }));
  }
  return failing.length && !a['warn-only'] ? 1 : 0;
}

function readConfig(cwd: string, name: string | undefined): Config {
  const file = path.resolve(cwd, name ?? CONFIG);
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (e) {
    if (name === undefined && (e as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw new UsageError(`Can't read ${name ?? CONFIG}.`);
  }
  return parseConfig(text);
}

function readBaseline(cwd: string, where: string): string {
  const file = path.resolve(cwd, where);
  if (fs.statSync(file, { throwIfNoEntry: false })?.isFile()) return fs.readFileSync(file, 'utf8');
  const text = fileFromBranch(cwd, where, BASELINE);
  if (text === null) throw new UsageError(`Found no baseline file called ${where}, and no ${BASELINE} on a branch with that name.`);
  return text;
}

function showWhy(io: Io, name: string, why: { path: string[]; file: string } | null, report: Report): 0 {
  if (why) io.stdout.write(`${clean(name)} is reached:\n  ${[...why.path, why.file].map(clean).join('\n  → ')}\n`);
  else io.stdout.write(`${clean(name)} is not reached from ${report.entries.map(clean).join(', ')}\n`);
  return 0;
}
