import fs from 'node:fs';
import path from 'node:path';
import { Disk } from './disk.ts';
import { readImports as readSource } from './reader.ts';
import { Resolver } from './resolver.ts';
import { completeTarget } from './target.ts';
import type { FileFacts, Mode, Resolution, Target } from './types.ts';

export { check, inspect } from './check.ts';
export type { CheckResult } from './check.ts';
export { compare } from './compare.ts';
export type { Comparison } from './compare.ts';
export { parseBaseline, parseConfig, toBaseline } from './config.ts';
export type { Baseline, Config } from './config.ts';
export { parseTarget, targetName, thisMachine } from './target.ts';
export { UsageError } from './types.ts';
export { VERSION } from './version.ts';
export type * from './types.ts';

/** What would Node load for this text, written in this file, on this target? */
export function resolve(text: string, fromFile: string, target?: Partial<Target>, mode: Mode = 'require'): Resolution {
  const from = path.resolve(fromFile);
  return new Resolver(new Disk(path.dirname(from)), completeTarget(target)).resolve(text, from, mode);
}

/** The imports in one file, with how strongly each one is needed. */
export function readImports(file: string, target?: Partial<Target>): FileFacts {
  const full = path.resolve(file);
  const type = new Disk(path.dirname(full)).scope(full)?.json.type;
  const format = /\.mjs$/i.test(full) || (type === 'module' && !/\.cjs$/i.test(full)) ? 'esm' : /\.cjs$/i.test(full) || type === 'commonjs' ? 'cjs' : 'detect';
  return readSource(fs.readFileSync(full, 'utf8'), format, completeTarget(target));
}
