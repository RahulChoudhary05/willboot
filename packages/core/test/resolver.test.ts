import fs from 'node:fs';
import { builtinModules, isBuiltin } from 'node:module';
import path from 'node:path';
import { describe, expect, test } from 'vitest';
import { Disk } from '../src/disk.ts';
import { Resolver } from '../src/resolver.ts';
import { BUILTINS, builtinStatus, completeTarget } from '../src/target.ts';
import type { Mode, Target } from '../src/types.ts';
import type { Files } from './project.ts';
import { project } from './project.ts';

describe('rules that depend on the target, not on this Node', () => {
  const files: Files = {
    'main.js': '',
    'node_modules/s/package.json': { name: 's', exports: { 'module-sync': './sync.js', import: './import.js', require: './require.js' } },
    'node_modules/s/sync.js': '',
    'node_modules/s/import.js': '',
    'node_modules/s/require.js': '',
    'node_modules/c/package.json': { name: 'c', exports: { worker: './worker.js', default: './index.js' } },
    'node_modules/c/worker.js': '',
    'node_modules/c/index.js': '',
  };
  const on = (t: Partial<Target>, text: string, mode: Mode = 'require') => {
    const dir = project(files);
    const r = new Resolver(new Disk(dir), completeTarget(t)).resolve(text, path.join(dir, 'main.js'), mode);
    return r.ok === true ? (r.builtin ? 'built-in' : path.basename(r.file)) : r.ok === false ? r.code : r.ok;
  };
  test.each([
    ['18.20.0', 'require.js'], ['20.18.0', 'require.js'], ['20.19.0', 'sync.js'], ['21.7.0', 'require.js'], ['22.11.0', 'require.js'],
    ['22.12.0', 'sync.js'], ['22', 'sync.js'], ['23.0.0', 'sync.js'], ['24', 'sync.js'],
  ])('module-sync on Node %s gives %s', (node, file) => expect(on({ node }, 's')).toBe(file));
  test('a built-in name that willboot does not know', () => {
    expect(on({ node: '24.16.0' }, 'node:nope')).toBe('ERR_UNKNOWN_BUILTIN_MODULE');
    expect(on({ node: '26.15.0' }, 'node:nope')).toBe('unknown'); // a newer Node may have added it
  });
  test('built-ins that Node 26 removed', () => {
    for (const name of ['_stream_transform', '_stream_wrap', 'node:_stream_readable']) expect(on({ node: '24' }, name), name).toBe('built-in');
    expect(on({ node: '26' }, '_stream_transform')).toBe('MODULE_NOT_FOUND');
    expect(on({ node: '26' }, 'node:_stream_transform')).toBe('ERR_UNKNOWN_BUILTIN_MODULE');
    expect(on({ node: '26' }, 'node:stream')).toBe('built-in');
  });
  test('every built-in on the list exists in the Node that runs this test', () => {
    const missing = builtinModules.filter((m) => !/^node:/.test(m) && on({ node: process.versions.node }, m) !== 'built-in');
    expect(missing).toEqual([]);
    const { node } = process.versions;
    const gone = [...BUILTINS].filter((m) => builtinStatus(m, node) === true && !isBuiltin(m));
    expect(gone).toEqual([]);
  });
  test('extra conditions', () => {
    expect(on({}, 'c')).toBe('index.js');
    expect(on({ conditions: ['worker'] }, 'c')).toBe('worker.js');
  });
  test.each([
    ['node:sqlite', '20.19.0', 'ERR_UNKNOWN_BUILTIN_MODULE'], ['node:sqlite', '22.12.0', 'ERR_UNKNOWN_BUILTIN_MODULE'], ['node:sqlite', '22.13.0', 'built-in'],
    ['node:sqlite', '24', 'built-in'], ['node:sea', '18.20.0', 'ERR_UNKNOWN_BUILTIN_MODULE'], ['node:sea', '20.12.0', 'built-in'], ['node:nope', '24', 'ERR_UNKNOWN_BUILTIN_MODULE'],
    ['node:ffi', '26', 'unknown'], ['sqlite', '24', 'MODULE_NOT_FOUND'],
  ])('%s on Node %s: %s', (text, node, result) => expect(on({ node }, text)).toBe(result));
});

test('links are followed to the real file, as pnpm needs', () => {
  const dir = project({ 'main.js': '', 'store/p@1/node_modules/p/index.js': '', 'store/p@1/node_modules/q/index.js': '' });
  fs.mkdirSync(path.join(dir, 'node_modules'));
  fs.symlinkSync(path.join(dir, 'store/p@1/node_modules/p'), path.join(dir, 'node_modules/p'), 'junction');
  const r = new Resolver(new Disk(dir), completeTarget());
  const p = r.resolve('p', path.join(dir, 'main.js'), 'require');
  expect(p).toEqual({ ok: true, builtin: false, file: path.join(dir, 'store', 'p@1', 'node_modules', 'p', 'index.js') });
  expect(r.resolve('q', path.join(dir, 'main.js'), 'require').ok).toBe(false);
  expect(r.resolve('q', (p as { file: string }).file, 'require').ok).toBe(true);
});
