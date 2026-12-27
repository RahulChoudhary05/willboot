import fs from 'node:fs';
import path from 'node:path';
import * as fc from 'fast-check';
import { describe, expect, test } from 'vitest';
import type { Target } from '../src/index.ts';
import { platformOf, readNative } from '../src/native.ts';
import { elf, fatMacho, macho, pe } from './binaries.ts';
import type { Files } from './project.ts';
import { checkFiles, project } from './project.ts';

const glibc: Partial<Target> = { os: 'linux', cpu: 'x64', libc: 'glibc' };
const musl: Partial<Target> = { os: 'linux', cpu: 'x64', libc: 'musl' };
/** Tells willboot that this node_modules was really installed for Linux. */
const forLinux: Files = { 'node_modules/@x/tool-linux-x64/package.json': { name: '@x/tool-linux-x64' } };

test('headers', () => {
  const dir = project({
    'a.node': elf(0x3e, ['libc.so.6']), 'b.node': elf(0xb7, ['libstdc++.so.6', 'libc.musl-aarch64.so.1']), 'c.node': elf(0x3e),
    'd.node': pe(0x8664), 'e.node': pe(0xaa64), 'f.node': macho(0x0100000c), 'g.node': fatMacho(0x01000007, 0x0100000c),
    'h.node': 'version https://git-lfs.github.com/spec/v1', 'i.node': '',
  });
  const read = (f: string) => readNative(path.join(dir, f));
  expect(read('a.node')).toEqual({ os: 'linux', cpus: ['x64'], libc: 'glibc' });
  expect(read('b.node')).toEqual({ os: 'linux', cpus: ['arm64'], libc: 'musl' });
  expect(read('c.node')).toEqual({ os: 'linux', cpus: ['x64'], libc: null });
  expect(read('d.node')).toEqual({ os: 'win32', cpus: ['x64'], libc: null });
  expect(read('e.node')).toEqual({ os: 'win32', cpus: ['arm64'], libc: null });
  expect(read('f.node')).toEqual({ os: 'darwin', cpus: ['arm64'], libc: null });
  expect(read('g.node')).toEqual({ os: 'darwin', cpus: ['x64', 'arm64'], libc: null });
  for (const f of ['h.node', 'i.node', 'missing.node']) expect(read(f).os).toBeNull();
});

test('a damaged header never crashes the reader', async () => {
  const dir = project({ 'x.node': '' });
  const file = path.join(dir, 'x.node');
  const good = [elf(0x3e, ['libc.so.6']), pe(0x8664), fatMacho(7, 7)];
  await fc.assert(
    fc.asyncProperty(fc.constantFrom(...good), fc.array(fc.tuple(fc.nat(255), fc.nat(255)), { maxLength: 30 }), async (base, edits) => {
      const b = Buffer.from(base);
      for (const [at, value] of edits) b[at % b.length] = value;
      fs.writeFileSync(file, b);
      expect(readNative(file)).toHaveProperty('cpus');
    }),
    { numRuns: 400, seed: 7 },
  );
});

test.each([
  ['@img/sharp-linuxmusl-arm64', { os: 'linux', cpu: 'arm64', libc: 'musl' }], ['@esbuild/win32-x64', { os: 'win32', cpu: 'x64', libc: null }],
  ['@rollup/rollup-linux-x64-gnu', { os: 'linux', cpu: 'x64', libc: 'glibc' }], ['@swc/core-darwin-arm64', { os: 'darwin', cpu: 'arm64', libc: null }],
  ['lightningcss-linux-arm-gnueabihf', { os: 'linux', cpu: 'arm', libc: 'glibc' }], ['@parcel/watcher-darwin-universal', { os: 'darwin', cpu: '*', libc: null }],
  ['turbo-windows-64', null], ['linux-tools', null], ['express', null],
])('platform of %s', (name, p) => expect(platformOf(name)).toEqual(p));

describe('native files in packages', () => {
  const direct = (binary: Buffer | string): Files => ({ 'main.js': 'require("p")', 'node_modules/p/package.json': { name: 'p' }, 'node_modules/p/index.js': 'require("./p.node")', 'node_modules/p/p.node': binary, ...forLinux });

  test('right system', async () => {
    const r = await checkFiles(direct(elf(0x3e, ['libc.so.6'])), { target: glibc });
    expect(r.ready).toBe(true);
    expect(r.notes[0]).toMatchObject({ kind: 'native-present', text: '1 native file is present and built for linux-x64. willboot did not load it.' });
  });
  test('wrong system, processor, or no native file at all', async () => {
    for (const [file, found] of [[macho(0x0100000c), 'darwin-arm64'], [elf(0xb7), 'linux-arm64'], ['lfs pointer', 'not a native file']] as const) {
      const r = await checkFiles(direct(file), { target: glibc });
      expect(r.findings[0]).toMatchObject({ verdict: 'boot', code: 'WRONG_NATIVE_BINARY', title: `p has a native file for ${found}, need linux-x64` });
    }
  });
  test('wrong C library is only advice, marked likely', async () => {
    const r = await checkFiles(direct(elf(0x3e, ['libc.so.6'])), { target: musl });
    expect(r.ready).toBe(true);
    expect(r.findings[0]).toMatchObject({ verdict: 'advice', likely: true, cause: { kind: 'wrong-binary', sure: false } });
  });

  const loader = (code: string, more: Files, json: object = {}): Files => ({
    'main.js': 'require("p")', 'node_modules/p/package.json': { name: 'p', scripts: { install: 'node-gyp rebuild' }, ...json }, 'node_modules/p/lib/index.js': '', 'node_modules/p/index.js': code,
    'node_modules/bindings/index.js': '', 'node_modules/node-gyp-build/index.js': '', ...forLinux, ...more,
  });
  test.each<[string, string, Files, string | null]>([
    ['bindings, nothing built', 'module.exports = require("bindings")("addon")', {}, 'boot'],
    ['bindings, built', 'module.exports = require("bindings")("addon")', { 'node_modules/p/build/Release/addon.node': elf(0x3e) }, null],
    ['bindings with an object', 'module.exports = require("bindings")({ bindings: "addon.node" })', { 'node_modules/p/lib/binding/node-v137-linux-x64/addon.node': elf(0x3e) }, null],
    ['bindings, late', 'exports.go = () => require("bindings")("addon")', {}, 'path'],
    ['bindings, protected', 'try { require("bindings")("addon") } catch {}', {}, 'feature'],
    ['node-gyp-build, nothing there', 'module.exports = require("node-gyp-build")(__dirname)', {}, 'boot'],
    ['node-gyp-build, prebuilt', 'module.exports = require("node-gyp-build")(__dirname)', { 'node_modules/p/prebuilds/linux-x64/p.node': elf(0x3e) }, null],
    ['node-gyp-build, only for Electron', 'module.exports = require("node-gyp-build")(__dirname)', { 'node_modules/p/prebuilds/linux-x64/electron.napi.node': elf(0x3e) }, 'boot'],
    ['node-gyp-build looks in one folder only', 'module.exports = require("node-gyp-build")(__dirname)', { 'node_modules/p/prebuilds/linux-x64/p.musl.node': elf(0x3e), 'node_modules/p/prebuilds/linux-arm64+x64/p.node': elf(0x3e) }, 'boot'],
    ['node-gyp-build, prebuilt for others', 'module.exports = require("node-gyp-build")(__dirname)', { 'node_modules/p/prebuilds/darwin-x64+arm64/p.node': macho(7), 'node_modules/p/prebuilds/linux-x64/p.musl.node': elf(0x3e) }, 'boot'],
  ])('%s', async (_, code, more, verdict) => {
    const r = await checkFiles(loader(code, more), { target: glibc });
    expect(r.findings[0]?.verdict ?? null, JSON.stringify(r.findings)).toBe(verdict);
    if (verdict) expect(r.findings[0]).toMatchObject({ code: 'NATIVE_FILE_MISSING', title: 'p has no native file for linux-x64', fix: { command: 'npm approve-scripts p' } });
  });

  const sharp = (installed: Files): Files => ({
    'main.js': 'require("sharp")', 'node_modules/sharp/index.js': 'try { require("./x.node") } catch {}',
    'node_modules/sharp/package.json': { name: 'sharp', optionalDependencies: { '@img/sharp-linux-x64': '1', '@img/sharp-linuxmusl-x64': '1', '@img/sharp-darwin-arm64': '1' } }, ...forLinux, ...installed,
  });
  test('no platform package for the target: advice, marked likely', async () => {
    const r = await checkFiles(sharp({}), { target: glibc });
    expect(r.ready).toBe(true);
    expect(r.findings[0]).toMatchObject({ verdict: 'advice', likely: true, title: 'sharp has no native package for linux-x64', import: '@img/sharp-linux-x64' });
  });
  test('platform package is there', async () => {
    const r = await checkFiles(sharp({ 'node_modules/@img/sharp-linux-x64/package.json': { name: '@img/sharp-linux-x64' } }), { target: glibc });
    expect(r.summary.advice).toBe(0);
  });
  test('node-pre-gyp', async () => {
    const files: Files = { 'main.js': 'require("b")', 'node_modules/b/index.js': 'const p = globalThis.x; require(p)', 'node_modules/b/package.json': { name: 'b', dependencies: { '@mapbox/node-pre-gyp': '1' }, binary: { module_name: 'b_lib', module_path: './lib/binding/' } }, ...forLinux };
    expect((await checkFiles(files, { target: glibc })).findings[0]).toMatchObject({ verdict: 'advice', likely: true, import: 'b_lib.node' });
    expect((await checkFiles({ ...files, 'node_modules/b/lib/binding/napi-v3/b_lib.node': elf(0x3e) }, { target: glibc })).findings).toEqual([]);
  });

  test("another system's node_modules: native files are noted, never failed", async () => {
    const other: Partial<Target> = process.platform === 'linux' ? { os: 'win32', cpu: 'x64' } : musl;
    const here = process.platform === 'linux' ? 'linux' : process.platform;
    const files: Files = {
      'main.js': 'require("p"); require("bindings")("x"); require("@x/tool-linux-x64-musl"); require("gone")',
      'node_modules/p/index.js': 'require("./build/Release/p.node")', 'node_modules/bindings/index.js': '',
      [`node_modules/@x/tool-${here}-x64/package.json`]: { name: 'x' },
    };
    const r = await checkFiles(files, { target: other });
    expect(r.findings.map((f) => f.import)).toEqual(['gone']);
    expect(r.notes[0]).toMatchObject({ kind: 'platform-mismatch' });
    expect(r.notes[0]!.text).toContain(`was installed for ${here}-x64`);
  });
});
