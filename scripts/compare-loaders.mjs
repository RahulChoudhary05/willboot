// Compares willboot's rules for `bindings` and `node-gyp-build` with the real packages, on random folders.
// Usage: node scripts/compare-loaders.mjs <folder of bindings> <folder of node-gyp-build>
// Both packages are only asked for a path. No native file is loaded: the made-up ones are empty.
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { Disk } from '../packages/core/src/disk.ts';
import { findWithBindings, findWithNodeGypBuild } from '../packages/core/src/native.ts';
import { completeTarget } from '../packages/core/src/target.ts';

const require = createRequire(import.meta.url);
const [bindings, gyp] = process.argv.slice(2).map((d) => require(path.resolve(d)));
const target = completeTarget();
const { os: o, cpu: c } = target;
const abi = process.versions.modules;
let seed = 1;
const random = (n) => ((seed = (seed * 48271) % 2147483647) % n);
const other = o === 'linux' ? 'darwin' : 'linux';
const forBindings = ['build', 'build/Debug', 'build/Release', 'out/Debug', 'Debug', 'out/Release', 'Release', 'build/default', `compiled/${process.versions.node}/${o}/${c}`,
  `compiled/${process.versions.node}/${other}/${c}`, 'addon-build/release/install-root', 'addon-build/debug/install-root', 'addon-build/default/install-root',
  `lib/binding/node-v${abi}-${o}-${c}`, `lib/binding/node-v${abi}-${other}-${c}`, 'lib/binding/other', 'lib', '.'].map((d) => `${d}/addon.node`);
const forGyp = ['build/Release/a.node', 'build/Debug/a.node', 'build/Release/a.txt', 'build/a.node',
  ...[`${o}-${c}`, `${other}-${c}`, `${o}-${c}+mips`, `${o}-mips`, `${o}-mips+${c}`, `${o}-${c}-x`].flatMap((t) =>
    ['a.node', 'node.napi.node', 'electron.napi.node', 'electron.abi99.node', 'a.musl.node', 'a.glibc.node', 'node.napi.musl.node', 'a.txt', 'node-webkit.abi3.node', `node.abi${abi}.node`].map((f) => `prebuilds/${t}/${f}`))];

const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'willboot-loaders-')));
const wrong = [];
const total = { bindings: 0, gyp: 0, found: 0 };
const attempt = (f) => { try { return fs.realpathSync(f()); } catch { return null; } };
for (let i = 0; i < 1500; i++) {
  const useGyp = i % 2 === 1;
  const pool = useGyp ? forGyp : forBindings;
  const files = Array.from({ length: random(4) }, () => pool[random(pool.length)]);
  const dir = path.join(base, `p${i}`);
  for (const f of ['package.json', 'lib/deep/index.js', ...files]) {
    fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
    fs.writeFileSync(path.join(dir, f), f === 'package.json' ? '{}' : '');
  }
  const from = path.join(dir, 'lib/deep/index.js');
  const disk = new Disk(dir);
  const real = attempt(() => (useGyp ? gyp.path(dir) : bindings({ bindings: 'addon', path: true, module_root: bindings.getRoot(from) })));
  const r = useGyp ? findWithNodeGypBuild(disk, from, '../..', target) : findWithBindings(disk, from, 'addon', target);
  const mine = r.ok === true ? r.file : null;
  total[useGyp ? 'gyp' : 'bindings']++;
  if (real) total.found++;
  // What matters is found or not found. The exact choice between two valid files is counted apart.
  if (!real !== !mine) wrong.push({ kind: useGyp ? 'gyp' : 'bindings', files, real: real && path.relative(dir, real), mine: mine && path.relative(dir, mine) });
  else if (real !== mine) total.otherFile = (total.otherFile ?? 0) + 1;
}
fs.rmSync(base, { recursive: true, force: true });
for (const w of wrong.slice(0, 8)) console.log(JSON.stringify(w));
console.log(JSON.stringify({ ...total, wrong: wrong.length }));
process.exitCode = wrong.length ? 1 : 0;
