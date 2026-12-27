import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import * as fc from 'fast-check';
import { expect, test } from 'vitest';
import { Disk } from '../src/disk.ts';
import { Resolver } from '../src/resolver.ts';
import { completeTarget } from '../src/target.ts';
import type { Mode, Resolution } from '../src/types.ts';
import type { Files } from './project.ts';
import { project } from './project.ts';

type Question = [Mode, string, string];

function askNode(dir: string, questions: Question[]): { file?: string; builtin?: true; code?: string }[] {
  const input = path.join(dir, 'questions.json');
  const output = path.join(dir, 'answers.json');
  fs.writeFileSync(input, JSON.stringify(questions));
  execFileSync(process.execPath, ['--experimental-import-meta-resolve', '--no-warnings', path.join(import.meta.dirname, 'ask-node.mjs'), input, output]);
  return JSON.parse(fs.readFileSync(output, 'utf8'));
}

function flat(r: Resolution): { file?: string; builtin?: true; code?: string } {
  if (r.ok === 'unknown') return { builtin: true };
  if (!r.ok) return { code: r.code };
  return r.builtin ? { builtin: true } : { file: r.file };
}

const target = fc.letrec((tie) => ({
  value: fc.oneof(
    { weight: 6, arbitrary: fc.constantFrom('./a.js', './lib/*.js', './lib/*', './missing.js', './lib/b.js', './lib/deep/c.js', './dir', './dir/', './a', './data.json') },
    { weight: 2, arbitrary: fc.constantFrom('../out.js', 'a.js', './node_modules/x.js', './lib/../a.js', './lib/%2e%2e/a.js', './a%20b.js', './lib/%2fb.js', '', '.', './', 'q', 'q/sub.js', 'fs', 'node:fs', '/a.js', './lib//b.js', './*/*.js', 'q/*') },
    { weight: 1, arbitrary: fc.constantFrom<unknown>(null, false, 1, {}) },
    { weight: 2, arbitrary: fc.array(tie('value'), { maxLength: 3 }) },
    { weight: 3, arbitrary: tie('conditions') },
  ),
  conditions: fc
    .uniqueArray(fc.tuple(fc.constantFrom('node', 'import', 'require', 'default', 'module-sync', 'browser', 'types', 'node-addons', 'custom', '1'), tie('value')), { selector: ([k]) => k, minLength: 1, maxLength: 3 })
    .map((pairs) => Object.fromEntries(pairs)),
})).value;

const exportsMap = fc.oneof(
  target,
  fc.uniqueArray(fc.tuple(fc.constantFrom('.', './a', './a.js', './lib/*', './lib/*.js', './*', './lib/b*', './dir/', './lib/deep/*', './x*y', './lib/deep/c.js', './*/c.js'), target), { selector: ([k]) => k, maxLength: 5 }).map((p) => Object.fromEntries(p)),
  fc.constant({ '.': './a.js', import: './a.js' }),
);
const importsMap = fc.uniqueArray(fc.tuple(fc.constantFrom('#a', '#lib/*', '#lib/*.js', '#ext', '#*', '#lib/deep/*'), target), { selector: ([k]) => k, maxLength: 4 }).map((p) => Object.fromEntries(p));
const manifest = fc.record(
  { exports: fc.option(exportsMap, { nil: undefined, freq: 4 }), imports: importsMap, main: fc.constantFrom<unknown>(undefined, 'a.js', './a', 'lib', 'missing', 'dir', '', './dir/', 3) },
);

const outside = ['p', 'p/', 'p/a', 'p/a.js', 'p/lib/b', 'p/lib/b.js', 'p/lib/deep/c.js', 'p/lib/deep/c', 'p/xzy', 'p/../q', 'p/lib/../a.js', 'p/lib//b.js', 'p/dir', 'p/dir/', 'p/data', 'p/data.json', 'p/a%20b.js', 'p/package.json'];
const inside = ['#a', '#lib/b', '#lib/b.js', '#lib/deep/c.js', '#ext', '#zzz', '#', 'p', 'p/a', './lib/b', './lib/b.js', './lib', './', '.', '..', './lib/', '../q', './a.js/', 'q', 'q/sub', 'q/sub.js', '@s/r', '@s/r/x.js', '@s', 'fs', 'node:fs', 'node:test', 'test', 'nope', './data', './native'];

/** Every seed is a separate set of random packages. Seeds are fixed, so a failure can be repeated. */
export function fuzzResolver(seeds: number[]): void {
  test.each(seeds)('random packages resolve like Node, seed %i', async (seed) => {
    const all = await fc.sample(manifest, { seed, numRuns: 100 });
    const files: Files = {
      'node_modules/q/package.json': { name: 'q', main: 'sub' },
      'node_modules/q/sub.js': '',
      'node_modules/@s/r/index.js': '',
      'node_modules/@s/r/x.js': '',
    };
    const questions: Question[] = [];
    const at = (i: number, file: string) => `${i}/node_modules/p/${file}`;
    all.forEach((m, i) => {
      files[at(i, 'package.json')] = { name: 'p', ...m };
      for (const f of ['a.js', 'lib/b.js', 'lib/deep/c.js', 'dir/index.js', 'data.json', 'a b.js', 'native.node', 'node_modules/x.js']) files[at(i, f)] = '';
    });
    const dir = project(files);
    all.forEach((_, i) => {
      for (const mode of ['require', 'import'] as const) {
        for (const t of outside) questions.push([mode, t, path.join(dir, `${i}/main.js`)]);
        for (const t of inside) questions.push([mode, t, path.join(dir, at(i, 'a.js'))]);
      }
    });
    const answers = askNode(dir, questions);
    const resolver = new Resolver(new Disk(dir), completeTarget());
    const wrong = new Map<string, { times: number; manifest: string }>();
    questions.forEach(([mode, text, from], i) => {
      const mine = JSON.stringify(flat(resolver.resolve(text, from, mode)));
      // willboot says "unknown" here on purpose
      const node = JSON.stringify(answers[i]!.code === 'ERR_INVALID_URL_SCHEME' ? { builtin: true } : answers[i]);
      if (mine === node) return;
      const short = (s: string) => s.replaceAll(JSON.stringify(dir).slice(1, -1), '').replace(/\\\\\d+\\\\/, '');
      const key = `${mode} ${text}: willboot ${short(mine)}, Node ${short(node)}`;
      const project = Number(from.slice(dir.length).split(/[\\/]/)[1]);
      wrong.set(key, { times: (wrong.get(key)?.times ?? 0) + 1, manifest: JSON.stringify(all[project]) });
    });
    expect(questions.length).toBeGreaterThan(9_000);
    expect([...wrong].slice(0, 25)).toEqual([]);
  });
}
