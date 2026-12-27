import { describe, expect, test } from 'vitest';
import type { Verdict } from '../src/index.ts';
import type { Files } from './project.ts';
import { checkFiles } from './project.ts';

const pkg = (json: object, index: string, more: Files = {}): Files => ({
  'node_modules/p/package.json': { name: 'p', version: '1.0.0', ...json },
  'node_modules/p/index.js': index,
  ...Object.fromEntries(Object.entries(more).map(([k, v]) => [`node_modules/p/${k}`, v])),
});
const late = 'exports.go = () => require("q")';

/* Section 22 of the blueprint, row by row, plus what follows from it. */
const rows: [name: string, files: Files, verdict: Verdict | null, owed: unknown, cause: string | null][] = [
  ['startup import is missing', { 'main.js': 'require("p")', ...pkg({}, 'require("q")') }, 'boot', 'startup', 'undeclared'],
  ['startup import, marked as an optional peer (PostHog)', { 'main.js': 'require("p")', ...pkg({ peerDependencies: { q: '1' }, peerDependenciesMeta: { q: { optional: true } } }, 'require("q")') }, 'boot', 'startup', 'not-really-optional'],
  ['late import in your own code', { 'main.js': 'exports.go = () => require("q")', 'package.json': { name: 'app' } }, 'path', 'own-code', 'undeclared'],
  ['late import in your own code, declared', { 'main.js': 'exports.go = () => require("q")', 'package.json': { name: 'app', dependencies: { q: '1' } } }, 'path', 'own-code', 'not-installed'],
  ['late import of a file in the same package', { 'main.js': 'require("p")', ...pkg({}, 'exports.go = () => require("./x")') }, 'path', 'same-package', 'incomplete-package'],
  ['the same, in a folder that an install script fills', { 'main.js': 'require("p")', ...pkg({ scripts: { install: 'node build.js' } }, 'exports.go = () => require("./build/x")') }, 'path', 'same-package', 'install-script'],
  ['the same, compiled by node-gyp without a script', { 'main.js': 'require("p")', ...pkg({}, 'exports.go = () => require("./build/Release/x.node")', { 'binding.gyp': '{}' }) }, 'path', 'same-package', 'install-script'],
  ['late import of a declared dependency', { 'main.js': 'require("p")', ...pkg({ dependencies: { q: '1' } }, late) }, 'path', 'declared-dependency', 'not-installed'],
  ['late import of an optional dependency', { 'main.js': 'require("p")', ...pkg({ optionalDependencies: { q: '1' } }, late) }, 'advice', false, 'optional'],
  ['npm lists optional dependencies twice', { 'main.js': 'require("p")', ...pkg({ dependencies: { q: '1' }, optionalDependencies: { q: '1' } }, late) }, 'advice', false, 'optional'],
  ['late import of a peer', { 'main.js': 'require("p")', ...pkg({ peerDependencies: { q: '1' } }, late) }, 'advice', false, 'not-installed'],
  ['late import of something undeclared', { 'main.js': 'require("p")', ...pkg({}, late) }, 'advice', false, 'undeclared'],
  ['late import of a dev dependency (bcrypt)', { 'main.js': 'require("p")', ...pkg({ devDependencies: { q: '1' } }, late) }, 'advice', false, 'dev-dependency'],
  ['protected import', { 'main.js': 'require("p")', ...pkg({}, 'try { require("q") } catch {}') }, 'feature', false, 'undeclared'],
  ['protected import in your own code', { 'main.js': 'try { require("q") } catch {}', 'package.json': { name: 'app', dependencies: { q: '1' } } }, 'feature', false, 'not-installed'],
  ['unreached file', { 'main.js': 'require("p")', ...pkg({}, '', { 'other.js': 'require("q")' }) }, null, null, null],
  ['your late import of a package that can never load', { 'main.js': 'exports.go = () => require("p")', ...pkg({}, 'require("q")') }, 'path', 'your-import', 'undeclared'],
  ['an adapter file inside a package', { 'main.js': 'require("p")', ...pkg({ peerDependencies: { q: '1' } }, 'exports.go = () => require("./adapter")', { 'adapter.js': 'require("q")' }) }, 'advice', false, 'not-installed'],
  ['optional in your own package.json', { 'main.js': 'exports.go = () => require("q")', 'package.json': { name: 'app', optionalDependencies: { q: '1' } } }, 'advice', false, 'not-installed'],
  ['dev server behind NODE_ENV', { 'main.js': 'exports.go = async () => { if (process.env.NODE_ENV !== "production") { await import("vite") } }', 'package.json': { name: 'app', devDependencies: { vite: '1' } } }, 'advice', false, 'dev-dependency'],
  ['dev dependency without a condition', { 'main.js': 'exports.go = () => import("vite")', 'package.json': { name: 'app', devDependencies: { vite: '1' } } }, 'path', 'own-code', 'dev-dependency'],
  ['main().catch(console.error) does not save the app', { 'main.js': 'async function main() { require("q") } main().catch(console.error)' }, 'path', 'own-code', 'undeclared'],
  ['a worker thread', { 'main.js': 'const { Worker } = require("worker_threads"); const path = require("path"); new Worker(path.join(__dirname, "w.js"))', 'w.js': 'require("q")' }, 'path', 'own-code', 'undeclared'],
  ['a worker by URL', { 'main.mjs': 'import { Worker } from "node:worker_threads"; new Worker(new URL("./w.mjs", import.meta.url))', 'w.mjs': 'import "q"' }, 'path', 'own-code', 'undeclared'],
  ['a missing worker file', { 'main.js': 'const { Worker } = require("worker_threads"); new Worker(__dirname + "/w.js")' }, 'path', 'own-code', 'own-file'],
  ['a child process', { 'main.js': 'const { fork } = require("child_process"); fork(require("path").join(__dirname, "w.js"))', 'w.js': 'require("q")' }, 'path', 'own-code', 'undeclared'],
];

describe('the evidence gate', () => {
  test.each(rows)('%s', async (_, files, verdict, owed, cause) => {
    const r = await checkFiles(files);
    const f = r.findings[0];
    expect(f?.verdict ?? null, JSON.stringify(r.findings, null, 1)).toBe(verdict);
    expect(r.findings.length).toBe(verdict ? 1 : 0);
    if (f) {
      expect(f.proofs.owed).toBe(owed);
      expect(f.cause.kind).toBe(cause);
    }
    expect(r.ready).toBe(verdict !== 'boot' && verdict !== 'path');
  });

  test('best path wins, and the shown path belongs to the graded level', async () => {
    // Figure 9 of the blueprint. The protected path is shorter, but it is not the one that crashes.
    const r = await checkFiles({
      'server.js': 'try { require("db") } catch {} exports.order = () => require("orders")',
      'node_modules/orders/index.js': 'require("./deep")',
      'node_modules/orders/deep.js': 'require("db")',
      'node_modules/db/index.js': 'require("./addon.node")',
    });
    expect(r.findings).toHaveLength(1);
    expect(r.findings[0]).toMatchObject({ verdict: 'path', path: ['server.js:1', 'orders/index.js:1', 'orders/deep.js:1', 'db/index.js:1'] });
  });

  test('twenty imports of one missing thing are one finding', async () => {
    const files: Files = { 'main.js': Array.from({ length: 20 }, (_, i) => `require("p/${i}")`).join(';'), 'node_modules/p/package.json': { name: 'p' } };
    for (let i = 0; i < 20; i++) files[`node_modules/p/${i}.js`] = 'require("tslib")';
    const r = await checkFiles(files);
    expect(r.findings).toHaveLength(1);
    expect(r.findings[0]!.count).toBe(20);
  });

  test('unknown imports are counted and never fail', async () => {
    const r = await checkFiles({ 'main.js': 'const x = process.argv[2];\nrequire("./lang/" + x);\nimport(x);\ntryRequire("q")' });
    expect(r.ready).toBe(true);
    expect(r.findings).toEqual([]);
    expect(r.unknown).toEqual([
      { file: 'main.js', line: 2, reason: 'computed' },
      { file: 'main.js', line: 3, reason: 'computed' },
      { file: 'main.js', line: 4, reason: 'helper-not-found' },
    ]);
  });

  test('a helper from a package that is not installed gives UNKNOWN', async () => {
    const r = await checkFiles({ 'main.js': 'let h; try { h = require("helpers") } catch {} const { tryLoad } = require("./h"); tryLoad("q")', 'h.js': 'exports.other = 1' });
    expect(r.unknown.map((u) => u.reason)).toContain('helper-not-found');
    expect(r.summary.boot + r.summary.path).toBe(0);
  });

  test.each([['./a/*', './a/b/*'], ['./a/b/*', './a/*']])('the most specific export pattern wins, whatever the order: %s first', async (one, two) => {
    const to = (key: string) => (key === './a/*' ? './short/*.js' : './long/*.js');
    const r = await checkFiles({ 'main.js': 'require("p/a/b/c")', ...pkg({ exports: { [one]: to(one), [two]: to(two) } }, '', { 'long/c.js': '' }) });
    expect(r.ready).toBe(true);
  });

  test('works by luck is a note, not an error', async () => {
    const r = await checkFiles({ 'main.js': 'require("p")', ...pkg({}, 'require("q")'), 'node_modules/q/index.js': '', 'package.json': { name: 'app', dependencies: { p: '1' } } });
    expect(r.ready).toBe(true);
    expect(r.notes).toEqual([{ kind: 'works-by-luck', text: 'p uses q without declaring it' }]);
  });

  test('require() of an ES module depends on the target', async () => {
    const files: Files = { 'main.js': 'require("p")', ...pkg({ type: 'module' }, 'export default 1') };
    expect((await checkFiles(files, { target: { node: '20.18.0' } })).findings[0]).toMatchObject({ verdict: 'boot', code: 'ERR_REQUIRE_ESM' });
    expect((await checkFiles(files, { target: { node: '22.12.0' } })).ready).toBe(true);
  });
});
