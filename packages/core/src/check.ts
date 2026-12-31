import fs from 'node:fs';
import path from 'node:path';
import { ImportCache } from './cache.ts';
import { Disk, MAX_SOURCE_BYTES, inNodeModules, packageRoot } from './disk.ts';
import { findEntries } from './entries.ts';
import { explain } from './explain.ts';
import type { Edge, Graded, Level, Walk } from './graph.ts';
import { Graph } from './graph.ts';
import { describeNative, fit, installedFor, missingPlatformPackage, missingPreGypFile, platformOf } from './native.ts';
import { isJavaScript } from './reader.ts';
import { Resolver } from './resolver.ts';
import { completeTarget, targetName, thisMachine } from './target.ts';
import type { CheckOptions, ErrorCode, Finding, Note, Report, Target, Verdict } from './types.ts';
import { UsageError } from './types.ts';

/** Failures about the content of a file. When the app changes how Node loads files, these are only likely. */
const FORMAT_CODES = new Set<ErrorCode>([
  'ERR_UNKNOWN_FILE_EXTENSION', 'ERR_IMPORT_ATTRIBUTE_MISSING', 'ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING',
  'EXPORT_NOT_FOUND', 'INVALID_JSON', 'NOT_JAVASCRIPT', 'ESM_IN_COMMONJS', 'COMMONJS_IN_ESM',
]);

const ORDER: Record<Verdict, number> = { boot: 0, path: 1, advice: 2, feature: 3 };

export interface CheckResult {
  report: Report;
  /** Shortest path from an entry to a package, for `--why`. null when it is never reached. */
  why: (name: string) => { path: string[]; file: string } | null;
}

/** Checks a project. Reads files only: it never runs, changes or downloads anything. */
export async function check(options: CheckOptions): Promise<Report> {
  return inspect(options).report;
}

export function inspect(options: CheckOptions): CheckResult {
  const cwd = realFolder(options.cwd);
  const target = completeTarget(options.target);
  const disk = new Disk(cwd);
  const resolver = new Resolver(disk, target);
  const entries = findEntries(disk, resolver, cwd, options.entries);
  const cache = new ImportCache(options.cacheDir || null);
  const graph = new Graph({ disk, resolver, target, cache, onFile: options.onFile, skipFiles: options.skipFiles });
  for (const e of entries) {
    if (graph.facts(e).status === 'esm-in-cjs') throw new UsageError(`${show(e, cwd)} uses import or export, but Node ${target.node} reads it as CommonJS. Set "type": "module" in package.json, or name the file .mjs.`);
    if (graph.facts(e).status !== 'ok' || !isJavaScript(disk.read(e, MAX_SOURCE_BYTES)?.toString('utf8') ?? '')) throw new UsageError(`willboot can't read ${show(e, cwd)}. It must be plain JavaScript under 5 MB. If it contains JSX or TypeScript, build it first and check the result.`);
  }
  const walk = graph.walk(entries);
  cache.save();
  return {
    report: new Reporter(options, cwd, target, disk, entries, walk).report(),
    why: (name) => {
      for (const file of walk.reached.keys()) {
        const root = packageRoot(file);
        if (root && disk.owner(file).json.name === name) {
          return { path: chain(file, walk).map((e) => `${show(e.from, cwd)}:${e.fact.line}`), file: show(file, cwd) };
        }
      }
      return null;
    },
  };
}

function realFolder(dir: string): string {
  try {
    const real = fs.realpathSync(path.resolve(dir));
    if (fs.statSync(real).isDirectory()) return real;
  } catch {
    // reported below
  }
  throw new UsageError('The project folder does not exist.');
}

/** The imports that lead from an entry to a file. */
function chain(file: string, walk: Walk): Edge[] {
  const edges: Edge[] = [];
  for (let e = walk.parents.get(file); e; e = walk.parents.get(e.from)) edges.unshift(e);
  return edges;
}

/**
 * Short path for reports. Files in packages start at the package name, so reports don't contain user names or
 * folder names from the machine.
 */
export function show(file: string, cwd: string): string {
  const slashed = file.replaceAll('\\', '/');
  const at = slashed.lastIndexOf('/node_modules/');
  if (at !== -1) return slashed.slice(at + '/node_modules/'.length);
  const relative = path.relative(cwd, file).replaceAll('\\', '/');
  if (relative !== '' && !path.isAbsolute(relative) && !relative.startsWith('../')) return relative;
  const inWorkspace = !path.isAbsolute(relative) && file.startsWith(workspaceRoot(cwd) + path.sep);
  return inWorkspace ? relative : `<outside>/${path.basename(file)}`;
}

function workspaceRoot(cwd: string): string {
  let best = cwd;
  for (let dir = cwd; ; dir = path.dirname(dir)) {
    const marks = ['package-lock.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', 'yarn.lock'];
    if (dir !== cwd && marks.some((m) => fs.existsSync(path.join(dir, m)))) best = dir;
    if (path.dirname(dir) === dir) return best;
  }
}

class Reporter {
  readonly #options: CheckOptions;
  readonly #cwd: string;
  readonly #target: Target;
  readonly #disk: Disk;
  readonly #entries: string[];
  readonly #walk: Walk;
  readonly #findings = new Map<string, Finding>();
  readonly #notes: Note[] = [];

  constructor(options: CheckOptions, cwd: string, target: Target, disk: Disk, entries: string[], walk: Walk) {
    this.#options = options;
    this.#cwd = cwd;
    this.#target = target;
    this.#disk = disk;
    this.#entries = entries;
    this.#walk = walk;
  }

  report(): Report {
    const { native, note } = this.#nativeTrust();
    let setAside = 0;
    for (const g of this.#walk.graded) {
      if (!native && isAboutNative(g)) setAside++;
      else this.#add(this.#finding(g));
    }
    if (note && (setAside > 0 || this.#walk.natives.length > 0 || this.#hasPlatformPackages())) this.#notes.push(note);
    if (native) this.#nativeGuesses();

    const { kept, ignored } = this.#applyIgnores([...this.#findings.values()]);
    kept.sort((a, b) => ORDER[a.verdict] - ORDER[b.verdict] || b.count - a.count || compareText(a.id, b.id));
    const unknown = this.#walk.unknown
      .map((u) => ({ file: show(u.file, this.#cwd), line: u.line, reason: u.reason }))
      .sort((a, b) => compareText(a.file, b.file) || a.line - b.line || compareText(a.reason, b.reason));
    for (const l of this.#walk.lucky) this.#notes.push({ kind: 'works-by-luck', text: `${l.from} uses ${l.name} without declaring it` });
    this.#notes.sort((a, b) => compareText(a.kind, b.kind) || compareText(a.text, b.text));
    const count = (v: Verdict) => kept.filter((f) => f.verdict === v).length;
    const failOn = this.#options.failOn ?? ['boot', 'path'];
    const { os, cpu, libc, node } = this.#target;
    return {
      schema: 1,
      target: { os, cpu, libc, node },
      entries: this.#entries.map((e) => show(e, this.#cwd)),
      ready: !kept.some((f) => failOn.includes(f.verdict)),
      summary: { files: this.#walk.reached.size, boot: count('boot'), path: count('path'), advice: count('advice'), feature: count('feature'), unknown: unknown.length, ignored },
      findings: kept,
      unknown,
      notes: this.#notes,
    };
  }

  // --- findings ---------------------------------------------------------------------------------------------------

  #finding(g: Graded): Finding {
    const { edge, level, owed } = g;
    const { fact, from } = edge;
    const owner = this.#disk.owner(from);
    const own = !inNodeModules(from);
    const asker = own ? show(from, this.#cwd) : (owner.json.name ?? path.basename(owner.dir));
    const code = edge.failure!.code;
    const guess = code === 'INVALID_JAVASCRIPT' || (this.#walk.hooks && FORMAT_CODES.has(code));
    const { title, cause, fix } = explain(this.#disk, this.#target, g, asker);
    const name = own ? (owner.json.name ?? '(app)') : asker;
    return {
      id: `${name}|${this.#missingThing(edge, owner.dir)}|${code}`,
      verdict: level === 1 ? 'feature' : guess || (level !== 4 && !owed) ? 'advice' : level === 4 ? 'boot' : 'path',
      likely: guess,
      package: { name, version: owner.json.version ?? null, own },
      import: fact.text,
      code,
      title,
      proofs: { missing: true, reached: reachedAs(level), owed: guess ? false : owed },
      ...this.#where(edge),
      cause,
      fix,
      count: 1,
    };
  }

  /** The same file can be written "./a" or "../lib/a", so files are named from the package folder. */
  #missingThing(edge: Edge, dir: string): string {
    const { fact, failure } = edge;
    const name = failure?.name === undefined ? '' : `#${failure.name}`;
    if (!fact.text.startsWith('.') || !failure?.where) return fact.text + name;
    return `./${path.relative(dir, failure.where).replaceAll('\\', '/')}${name}`;
  }

  #where(edge: Edge): Pick<Finding, 'path' | 'start'> {
    const edges = [...chain(edge.from, this.#walk), edge];
    const first = edges.find((e) => !inNodeModules(e.from));
    return {
      path: edges.map((e) => `${show(e.from, this.#cwd)}:${e.fact.line}`),
      start: first ? { file: show(first.from, this.#cwd), line: first.fact.line } : null,
    };
  }

  #add(f: Finding): void {
    const old = this.#findings.get(f.id);
    if (!old) {
      this.#findings.set(f.id, f);
      return;
    }
    const count = old.count + f.count;
    const better = ORDER[f.verdict] < ORDER[old.verdict] || (f.verdict === old.verdict && f.path.length < old.path.length);
    this.#findings.set(f.id, { ...(better ? f : old), count });
  }

  // --- native files -----------------------------------------------------------------------------------------------

  /** A laptop's node_modules can't answer questions about another system's native files. */
  #nativeTrust(): { native: boolean; note: Note | null } {
    const here = thisMachine();
    const t = this.#target;
    if (t.os === here.os && t.cpu === here.cpu && t.libc === here.libc) return { native: true, note: null };
    const installed = installedFor(this.#disk, path.dirname(this.#entries[0]!), t);
    if (installed.fits) return { native: true, note: null };
    const from = installed.found ? `was installed for ${installed.found}` : 'was probably installed for this machine';
    const text = `Target is ${targetName(t)}, but node_modules ${from}. JavaScript imports were checked. Native files were not. For a full check, run willboot inside your Docker build.`;
    return { native: false, note: { kind: 'platform-mismatch', text } };
  }

  #hasPlatformPackages(): boolean {
    for (const file of this.#walk.reached.keys()) {
      if (Object.keys(this.#disk.owner(file).json.optionalDependencies ?? {}).some((n) => platformOf(n))) return true;
    }
    return false;
  }

  /** Rules that rest on a guess. They never fail a build. */
  #nativeGuesses(): void {
    let present = 0;
    for (const n of this.#walk.natives) {
      if (fit(n.info, this.#target) !== 'wrong-libc') {
        present++;
        continue;
      }
      const owner = this.#disk.owner(n.file);
      const name = owner.json.name ?? '(app)';
      this.#guess(n.edge, n.level, name, owner.json.version, path.basename(n.file), 'WRONG_NATIVE_BINARY', {
        title: `${name} has a native file for ${describeNative(n.info)} built with ${n.info.libc}, but the target uses ${this.#target.libc}`,
        cause: 'The file was built for another C library',
        fix: 'Install on the target system',
      });
    }
    if (present) {
      this.#notes.push({ kind: 'native-present', text: `${present} native ${present === 1 ? 'file is' : 'files are'} present and built for ${targetName(this.#target)}. willboot did not load ${present === 1 ? 'it' : 'them'}.` });
    }

    const seen = new Set<string>();
    for (const [file, level] of this.#walk.reached) {
      const root = packageRoot(file);
      if (!root || seen.has(root)) continue;
      seen.add(root);
      const pkg = this.#disk.owner(file);
      const name = pkg.json.name ?? path.basename(root);
      const edge = this.#walk.parents.get(file);
      if (!edge) continue;
      const platform = missingPlatformPackage(pkg, this.#target, (n) => this.#installed(root, n));
      if (platform) {
        this.#guess(edge, level, name, pkg.json.version, platform.wanted ?? '(native package)', 'NATIVE_FILE_MISSING', {
          title: `${name} has no native package for ${targetName(this.#target)}`,
          cause: platform.wanted ? `${platform.wanted} is not in node_modules` : `${name} doesn't list a package for this system`,
          fix: platform.wanted ? "Install on the target, or pass npm's --os, --cpu and --libc" : `Use a version of ${name} that supports this system`,
        });
      }
      const usesPreGyp = Object.keys(pkg.json.dependencies ?? {}).some((d) => /(?:^|\/)node-pre-gyp$/.test(d));
      const preGyp = usesPreGyp ? missingPreGypFile(this.#disk, pkg) : null;
      if (preGyp) {
        this.#guess(edge, level, name, pkg.json.version, preGyp, 'NATIVE_FILE_MISSING', {
          title: `${name} has no native file for ${targetName(this.#target)}`,
          cause: `${preGyp} isn't in the package, and an install script normally creates it`,
          fix: `Approve the install script of ${name}, then reinstall. It runs code on your machine, so do this only if you trust the package`,
        });
      }
    }
  }

  #installed(fromDir: string, name: string): boolean {
    for (let dir = fromDir; ; dir = path.dirname(dir)) {
      if (this.#disk.isDir(path.join(dir, 'node_modules', name))) return true;
      if (path.dirname(dir) === dir) return false;
    }
  }

  #guess(edge: Edge, level: Level, name: string, version: string | undefined, wanted: string, code: Finding['code'], t: { title: string; cause: string; fix: string }): void {
    this.#add({
      id: `${name}|${wanted}|${code}`,
      verdict: level === 1 ? 'feature' : 'advice',
      likely: true,
      package: { name, version: version ?? null, own: false },
      import: wanted,
      code,
      title: t.title,
      proofs: { missing: true, reached: reachedAs(level), owed: false },
      ...this.#where(edge),
      cause: { kind: code === 'WRONG_NATIVE_BINARY' ? 'wrong-binary' : 'platform-package', sure: false, text: t.cause },
      fix: { command: null, text: t.fix, actor: 'you', alternatives: [] },
      count: 1,
    });
  }

  // --- ignores ----------------------------------------------------------------------------------------------------

  #applyIgnores(all: Finding[]): { kept: Finding[]; ignored: number } {
    const rules = this.#options.ignore ?? [];
    const { today } = this.#options;
    const used = new Set<number>();
    const kept = all.filter((f) => {
      const i = rules.findIndex((r) => r.package === f.package.name && (r.import === f.import || f.id.split('|')[1] === r.import));
      if (i === -1) return true;
      used.add(i);
      return today !== undefined && rules[i]!.until !== undefined && rules[i]!.until! < today;
    });
    rules.forEach((r, i) => {
      const label = `${r.package} -> ${r.import}`;
      if (!used.has(i)) this.#notes.push({ kind: 'unused-ignore', text: `The ignore for ${label} matches nothing. Remove it` });
      else if (today !== undefined && r.until !== undefined && r.until < today) {
        this.#notes.push({ kind: 'expired-ignore', text: `The ignore for ${label} ended on ${r.until}` });
      }
    });
    return { kept, ignored: all.length - kept.length };
  }
}

function reachedAs(level: Level): Finding['proofs']['reached'] {
  return level === 4 ? 'startup' : level === 1 ? 'protected' : 'lazy';
}

function isAboutNative({ edge }: Graded): boolean {
  const { fact, failure } = edge;
  if (failure!.code === 'WRONG_NATIVE_BINARY' || failure!.code === 'NATIVE_FILE_MISSING') return true;
  if (/\.node$/.test(failure!.where ?? fact.text)) return true;
  return !/^[./#]/.test(fact.text) && platformOf(fact.text) !== null;
}

/** Plain code-unit order, so that every machine and language setting sorts the same way. */
function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
