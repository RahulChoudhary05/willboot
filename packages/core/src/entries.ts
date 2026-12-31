import path from 'node:path';
import type { Disk } from './disk.ts';
import type { Resolver } from './resolver.ts';
import { UsageError } from './types.ts';

/** Finds the files where Node starts: what the user said, otherwise package.json: `bin` and `main`, then a simple start script. */
export function findEntries(disk: Disk, resolver: Resolver, cwd: string, given: string[] | undefined): string[] {
  if (!disk.isDir(path.join(cwd, 'node_modules')) && (disk.isFile(path.join(cwd, '.pnp.cjs')) || disk.isFile(path.join(cwd, '.pnp.js')))) {
    throw new UsageError("This project uses Yarn Plug'n'Play, which willboot can't read yet. It needs a node_modules folder.");
  }
  if (given?.length) {
    return unique(given.map((text) => {
      const file = entry(disk, resolver, cwd, text);
      if (!file) throw new UsageError(`Can't find ${text}. Build your project first, or check the path.`);
      return runnable(file, text);
    }));
  }

  const pkg = disk.manifest(cwd);
  if (!pkg) throw new UsageError('No package.json here. Tell willboot which file starts your app, for example: willboot server.js');
  if (pkg.broken) throw new UsageError('package.json is not valid JSON.');
  const { bin, main } = pkg.json;
  const wanted: string[] = [];
  if (typeof bin === 'string') wanted.push(bin);
  else if (typeof bin === 'object' && bin !== null) wanted.push(...Object.values(bin).filter((b) => typeof b === 'string'));
  if (typeof main === 'string') wanted.push(main);
  // npm init writes "main": "index.js" whether or not it exists, while the start script is what people really run.
  if (wanted.length === 0 || (typeof bin !== 'string' && typeof bin !== 'object' && !entry(disk, resolver, cwd, wanted[0]!))) {
    const started = startScript(pkg.json.scripts?.start);
    if (started.length && started.every((text) => entry(disk, resolver, cwd, text))) wanted.splice(0, wanted.length, ...started);
  }
  const guess = wanted.length === 0;
  if (guess) wanted.push('index.js');
  const found = wanted.map((text) => {
    const file = entry(disk, resolver, cwd, text);
    if (!file) {
      throw new UsageError(
        guess
          ? 'package.json names no start file. Tell willboot which file starts your app, for example: willboot server.js'
          : `package.json points to ${text}, which doesn't exist. Build your project first, or name the file: willboot server.js`,
      );
    }
    return runnable(file, text);
  });
  return unique(found);
}

/** Node options that are followed by a value. The files given to the first three are loaded before the app. */
const PRELOADS = new Set(['--import', '--require', '-r']);
const WITH_VALUE = new Set([...PRELOADS, '--conditions', '-C', '--env-file', '--env-file-if-exists', '--loader', '--experimental-loader']);

/** The files in "node --import ./trace.js server.js". Anything less simple gives nothing, because a wrong guess is worse. */
export function startScript(script: unknown): string[] {
  if (typeof script !== 'string' || /[|&;<>()$`"'\\]/.test(script)) return [];
  const words = script.trim().split(/\s+/);
  if (words[0] === 'cross-env') words.shift();
  while (/^\w+=/.test(words[0] ?? '')) words.shift();
  if (words.shift() !== 'node') return [];
  const files: string[] = [];
  while (words[0]?.startsWith('-')) {
    const [, option, joined] = /^(-[^=]*)(?:=(.*))?$/.exec(words.shift()!)!;
    const value = joined ?? (WITH_VALUE.has(option!) ? words.shift() : undefined);
    if (PRELOADS.has(option!) && value?.startsWith('.')) files.push(value);
    if (/^(?:-e|-p|--eval|--print|--test|--run)$/.test(option!)) return [];
  }
  return words[0] ? [...files, words[0]] : [];
}

function entry(disk: Disk, resolver: Resolver, cwd: string, text: string): string | null {
  // `node dist/server` finds dist/server.js, so the same rules apply here.
  const r = resolver.resolve(path.resolve(cwd, text), path.join(cwd, 'package.json'), 'require');
  return r.ok === true && !r.builtin ? disk.real(r.file) : null;
}

function runnable(file: string, text: string): string {
  if (/\.[mc]?tsx?$/i.test(file)) throw new UsageError(`${text} is TypeScript. Build it first, then point willboot at the JavaScript file.`);
  if (/\.(?:json|node)$/i.test(file)) throw new UsageError(`${text} is not a JavaScript file.`);
  return file;
}

function unique(files: string[]): string[] {
  return [...new Set(files)];
}
