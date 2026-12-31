import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, test } from 'vitest';
import type { Report } from '../src/index.ts';
import { UsageError, check, compare, inspect, parseBaseline, parseConfig, parseTarget, readImports, resolve, toBaseline } from '../src/index.ts';
import { startScript } from '../src/entries.ts';
import type { Files } from './project.ts';
import { checkFiles, project } from './project.ts';

const app = (more: Files, json: object = { name: 'app' }): Files => ({ 'main.js': 'require("p")', 'package.json': json, 'node_modules/p/package.json': { name: 'p', version: '2.0.0' }, ...more });

describe('advice that people can act on', () => {
  const rows: [string, Files, string | null, RegExp, 'you' | 'maintainer' | 'both'][] = [
    ['undeclared in a package', app({ 'node_modules/p/index.js': 'require("tslib")' }), 'npm install tslib', /tell the p maintainers/, 'both'],
    ['undeclared in your app', { 'main.js': 'require("q/sub")', 'package.json': { name: 'app' } }, 'npm install q', /Add it to your dependencies/, 'you'],
    ['declared, not installed', { 'main.js': 'require("q")', 'package.json': { dependencies: { q: '1' } } }, 'npm ci', /Docker/, 'you'],
    ['only a dev dependency', { 'main.js': 'require("q")', 'package.json': { devDependencies: { q: '1' } } }, 'npm install --save-prod q', /dependencies/, 'you'],
    ['blocked install script', app({ 'node_modules/p/package.json': { name: 'p', scripts: { postinstall: 'x' } }, 'node_modules/p/index.js': 'require("./build/x.js")' }), 'npm approve-scripts p', /runs code on your machine/, 'you'],
    ['package without the file', app({ 'node_modules/p/index.js': 'require("./gone")' }), 'npm ci', /pin the last version of p/, 'both'],
    ['file removed by an update', app({ 'main.js': 'require("p/old")' }), null, /Pin the last version of p/, 'you'],
    ['path not exported', app({ 'main.js': 'require("p/old")', 'node_modules/p/package.json': { name: 'p', exports: './index.js' } }), null, /Import a path that p exports/, 'you'],
    ['own build output', { 'main.js': 'require("./dist/server.js")' }, null, /Build your project first/, 'you'],
    ['own typo', { 'main.js': 'require("./servr")' }, null, /Correct the path/, 'you'],
  ];
  test.each(rows)('%s', async (_, files, command, text, actor) => {
    const f = (await checkFiles(files)).findings[0]!;
    expect(f.fix.command).toBe(command);
    expect(f.fix.text).toMatch(text);
    expect(f.fix.actor).toBe(actor);
  });

  test('a built-in that Node 26 removed is not something to install', async () => {
    const files = app({ 'node_modules/p/index.js': 'require("_stream_transform")' });
    expect((await checkFiles(files, { target: { node: '24' } })).ready).toBe(true);
    const f = (await checkFiles(files, { target: { node: '26' } })).findings[0]!;
    expect(f).toMatchObject({ verdict: 'boot', cause: { kind: 'node-too-new' }, fix: { command: null, text: 'Update p, or use Node 24' } });
  });

  test('a hostile name never gets into a command', async () => {
    for (const name of ['x; rm -rf ~', '--registry=http://evil', '$(id)', '`id`', 'a b', '@x/--y', 'a&calc', '../../etc']) {
      const r = await checkFiles({ 'main.js': `require(${JSON.stringify(name)})` });
      for (const f of r.findings) expect(f.fix.command, name).toBeNull();
    }
    const scripted = await checkFiles(app({ 'node_modules/p/package.json': { name: 'p; calc', scripts: { install: 'x' } }, 'node_modules/p/index.js': 'require("./build/x")' }));
    expect(scripted.findings[0]!.fix.command).toBeNull();
    expect(JSON.stringify(scripted.findings[0]!.fix)).not.toContain('calc');
  });
});

describe('files that Node refuses', () => {
  const rows: [string, Files, object][] = [
    ['a missing name', app({ 'main.js': 'import { x } from "p"', 'node_modules/p/package.json': { name: 'p', type: 'module', exports: './i.js' }, 'node_modules/p/i.js': '' }, { name: 'app', type: 'module' }), { verdict: 'boot', id: 'app|p#x|EXPORT_NOT_FOUND', cause: { kind: 'missing-export' } }],
    ['late, in a package', app({ 'node_modules/p/index.js': 'exports.a = () => require("./x.css")', 'node_modules/p/x.css': 'a {}' }), { verdict: 'path', code: 'NOT_JAVASCRIPT' }],
    ['a syntax error is only likely', app({ 'node_modules/p/index.js': 'require("./x")', 'node_modules/p/x.js': 'return <a/>; require("fs")' }), { verdict: 'advice', likely: true, code: 'INVALID_JAVASCRIPT' }],
    ['with a loader hook it is only likely', app({ 'main.js': 'require("p"); require("./x.css")', 'x.css': 'a {}', 'node_modules/p/index.js': 'require("module").registerHooks({})' }), { verdict: 'advice', likely: true }],
    ['late CommonJS in an ES module of your own', { 'main.mjs': 'export const f = () => require("fs")' }, { verdict: 'advice', import: 'require' }],
  ];
  test.each(rows)('%s', async (_, files, want) => expect((await checkFiles(files)).findings[0]).toMatchObject(want));

  test('a caught require in an ES module is not worth a word', async () => {
    const r = await checkFiles({ 'main.mjs': 'try { require("fs") } catch {}' });
    expect(r).toMatchObject({ ready: true, findings: [], unknown: [] });
  });
  test('a missing name does not hide what is behind the file', async () => {
    const r = await checkFiles({ 'main.mjs': 'import { x } from "./a.mjs"', 'a.mjs': 'import "nope"' });
    expect(r.findings.map((f) => f.code).sort()).toEqual(['ERR_MODULE_NOT_FOUND', 'EXPORT_NOT_FOUND']);
  });
  test('the Node version decides', async () => {
    const files = app({ 'node_modules/p/index.js': 'export default 1' });
    expect((await checkFiles(files, { target: { node: '22.6.0' } })).findings[0]).toMatchObject({ code: 'ESM_IN_COMMONJS', verdict: 'boot' });
    expect((await checkFiles(files, { target: { node: '22' } })).ready).toBe(true);
    const ts: Files = { 'main.mjs': 'import "./a.ts"', 'a.ts': '' };
    expect((await checkFiles(ts, { target: { node: '22.17.0' } })).findings[0]!.code).toBe('ERR_UNKNOWN_FILE_EXTENSION');
    expect((await checkFiles(ts, { target: { node: '22.18.0' } })).ready).toBe(true);
  });
  test('a start file in the wrong format says what to do', async () => {
    await expect(checkFiles({ 'main.js': 'import "fs"', 'package.json': { type: 'commonjs' } })).rejects.toThrow(/"type": "module"/);
  });
  test('line numbers with every kind of line end', async () => {
    const r = await checkFiles({ 'main.js': '/* \u2028 */\r\n\r\n// x\rrequire("nope")' });
    expect(r.findings[0]!.path).toEqual(['main.js:5']);
  });
});

describe('the start script', () => {
  test.each<[string, string[]]>([
    ['node server.js', ['server.js']], ['NODE_ENV=production node --env-file .env server.js --port 3', ['server.js']], ['cross-env A=1 node --import ./trace.mjs server.js', ['./trace.mjs', 'server.js']],
    ['node --import=./trace.mjs -r dotenv/config server.js', ['./trace.mjs', 'server.js']], ['node --max-old-space-size=99 .', ['.']], ['node -e 1', []], ['node a.js && node b.js', []], ['pm2 start x.js', []], ['node', []], ['node $FILE', []], ['', []],
  ])('%s', (script, files) => expect(startScript(script)).toEqual(files));
  test('is used when main does not exist, and not otherwise', async () => {
    const files: Files = { 'package.json': { main: 'index.js', scripts: { start: 'node server.js' } }, 'server.js': '' };
    expect((await check({ cwd: project(files) })).entries).toEqual(['server.js']);
    expect((await check({ cwd: project({ ...files, 'index.js': '' }) })).entries).toEqual(['index.js']);
    expect((await check({ cwd: project({ 'package.json': { scripts: { start: 'node server.js' } }, 'server.js': '' }) })).entries).toEqual(['server.js']);
  });
});

describe('start files', () => {
  const usage = (files: Files, entries?: string[]) => expect(check({ cwd: project(files), ...(entries ? { entries } : {}) })).rejects.toThrow(UsageError);
  test('bin and main are both used, once each', async () => {
    const r = await check({ cwd: project({ 'package.json': { name: 'a', bin: { a: './cli.js', b: './cli.js' }, main: 'lib' }, 'cli.js': '', 'lib/index.js': '' }) });
    expect(r.entries).toEqual(['cli.js', 'lib/index.js']);
  });
  test('without an extension, like node itself', async () => expect((await checkFiles({ main: '', 'x.js': '' }, { entries: ['x'] })).entries).toEqual(['x.js']));
  test('index.js when nothing is named', async () => expect((await check({ cwd: project({ 'package.json': {}, 'index.js': '' }) })).entries).toEqual(['index.js']));
  test.each<[string, Files, string[]?]>([
    ['missing file', { 'a.js': '' }, ['b.js']], ['no package.json', { 'a.js': '' }], ['broken package.json', { 'package.json': '{' }],
    ['main that does not exist', { 'package.json': { main: 'dist/x.js' } }], ['nothing to start', { 'package.json': {} }],
    ['TypeScript', { 'a.ts': '' }, ['a.ts']], ['JSON', { 'a.json': '{}' }, ['a.json']], ['not JavaScript', { 'a.js': '<<<' }, ['a.js']],
    ["Plug'n'Play", { '.pnp.cjs': '', 'a.js': '' }, ['a.js']],
  ])('%s is a usage error, not a finding', (_, files, entries) => usage(files, entries));
  test('a folder that does not exist', () => expect(check({ cwd: path.resolve('/no/such/folder') })).rejects.toThrow(UsageError));
});

describe('same input, same output', () => {
  const files = app({ 'main.js': 'require("p"); exports.a = () => require("q"); exports.b = () => require("r"); try { require("s") } catch {} require(x)', 'node_modules/p/index.js': 'require("t"); require("./u")' });
  test('ten runs give the same bytes', async () => {
    const cwd = project(files);
    const all = await Promise.all(Array.from({ length: 10 }, () => check({ cwd, entries: ['main.js'] })));
    expect(new Set(all.map((r) => JSON.stringify(r))).size).toBe(1);
  });
  test('another folder gives the same bytes, so no path of the machine is in there', async () => {
    const [a, b] = [project(files), project(files)];
    const [ra, rb] = [await check({ cwd: a, entries: ['main.js'] }), await check({ cwd: b, entries: ['main.js'] })];
    expect(JSON.stringify(ra)).toBe(JSON.stringify(rb));
    expect(JSON.stringify(ra)).not.toContain(path.basename(a));
  });
});

describe('cache', () => {
  const setup = () => {
    const cwd = project(app({ 'node_modules/p/index.js': 'require("./x")', 'node_modules/p/x.js': '' }));
    const cacheDir = path.join(cwd, 'node_modules/.cache/willboot');
    return { cwd, cacheDir, file: path.join(cacheDir, 'imports.json'), run: () => check({ cwd, entries: ['main.js'], cacheDir }) };
  };
  test('a deleted file is noticed although the cache is warm', async () => {
    const s = setup();
    expect((await s.run()).ready).toBe(true);
    expect(fs.existsSync(s.file)).toBe(true);
    fs.rmSync(path.join(s.cwd, 'node_modules/p/x.js'));
    expect((await s.run()).summary.boot).toBe(1);
  });
  test('a changed file is read again', async () => {
    const s = setup();
    await s.run();
    fs.writeFileSync(path.join(s.cwd, 'node_modules/p/x.js'), 'require("gone")');
    expect((await s.run()).summary.boot).toBe(1);
  });
  test('cold and warm runs agree, and no source code is stored', async () => {
    const s = setup();
    fs.writeFileSync(path.join(s.cwd, 'node_modules/p/x.js'), 'const password = "hunter2"; require("fs")');
    const cold = JSON.stringify(await s.run());
    expect(JSON.stringify(await s.run())).toBe(cold);
    expect(fs.readFileSync(s.file, 'utf8')).not.toContain('hunter2');
    expect(fs.readdirSync(s.cacheDir)).toEqual(['imports.json']);
  });
  test.each(['', '{', 'null', '[]', '{"version":"0.2.0","files":[["a",null],["b",{}],7]}', '{"version":"0.0.1","files":[]}', '{"version":"0.2.0","files":{}}'])('damaged cache: %s', async (text) => {
    const s = setup();
    const right = JSON.stringify(await s.run());
    fs.writeFileSync(s.file, text);
    expect(JSON.stringify(await s.run())).toBe(right);
  });
  test('facts written by another version are not used', async () => {
    const s = setup();
    await s.run();
    const data = JSON.parse(fs.readFileSync(s.file, 'utf8'));
    data.version = '0.0.1';
    for (const [, facts] of data.files) facts.imports = [];
    fs.writeFileSync(s.file, JSON.stringify(data));
    fs.rmSync(path.join(s.cwd, 'node_modules/p/x.js'));
    expect((await s.run()).summary.boot).toBe(1);
  });
  test('a linked cache folder is not written to', async () => {
    const s = setup();
    const elsewhere = project({ 'keep.txt': '' });
    fs.mkdirSync(path.dirname(s.cacheDir), { recursive: true });
    fs.symlinkSync(elsewhere, s.cacheDir, 'junction');
    await s.run();
    expect(fs.readdirSync(elsewhere)).toEqual(['keep.txt']);
  });
});

describe('ignores', () => {
  const files = app({ 'node_modules/p/index.js': 'require("q")' }, { name: 'app', dependencies: { p: '2' } });
  const rule = { package: 'p', import: 'q', reason: 'known' };
  test('sets a finding aside', async () => expect(await checkFiles(files, { ignore: [rule] })).toMatchObject({ ready: true, summary: { boot: 0, ignored: 1 } }));
  test('an expired one fails again and says so', async () => {
    const r = await checkFiles(files, { ignore: [{ ...rule, until: '2027-01-31' }], today: '2027-02-01' });
    expect(r).toMatchObject({ ready: false, notes: [{ kind: 'expired-ignore' }] });
    expect((await checkFiles(files, { ignore: [{ ...rule, until: '2027-01-31' }], today: '2027-01-31' })).ready).toBe(true);
  });
  test('an unused one is reported', async () => {
    const r = await checkFiles(files, { ignore: [rule, { ...rule, import: 'other' }] });
    expect(r.notes).toEqual([{ kind: 'unused-ignore', text: 'The ignore for p -> other matches nothing. Remove it' }]);
  });
});

describe('config', () => {
  test('a full one', () => {
    const c = { entries: ['a.js'], target: 'linux-x64', node: '24', conditions: ['x'], failOn: ['boot'], ignore: [{ package: 'p', import: 'q', reason: 'r', until: '2027-06-30' }] };
    expect(parseConfig(`\uFEFF${JSON.stringify({ $schema: 'x', ...c })}`)).toEqual(c);
  });
  test.each([
    'x', '[]', 'null', '{"entry":"a"}', '{"entries":"a"}', '{"entries":[1]}', '{"failOn":["crash"]}', '{"target":1}', '{"ignore":{}}', '{"ignore":[1]}', '{"ignore":[{"package":"p","import":"q"}]}',
    '{"ignore":[{"package":"p","import":"q","reason":" "}]}', '{"ignore":[{"package":"p","import":"q","reason":"r","until":"2027-02-30"}]}', '{"ignore":[{"package":"p","import":"q","reason":"r","x":1}]}',
  ])('refuses %s', (text) => expect(() => parseConfig(text)).toThrow(UsageError));
});

describe('baseline', () => {
  const at = (json: object, code = 'exports.go = () => require("q")') => checkFiles(app({ 'node_modules/p/package.json': { name: 'p', ...json }, 'node_modules/p/index.js': code }));
  test('new, fixed, unchanged', async () => {
    const before = await at({ dependencies: { q: '1' } }, 'exports.a = () => require("q"); require("r")');
    const after = await at({ dependencies: { q: '1' } }, 'exports.a = () => require("q"); require("s")');
    const c = compare(parseBaseline(JSON.stringify(toBaseline(before))), after);
    expect(c.added.map((f) => f.import)).toEqual(['s']);
    expect(c.unchanged.map((f) => f.import)).toEqual(['q']);
    expect(c.fixed).toEqual(['p|r|MODULE_NOT_FOUND']);
    expect(compare(before, after)).toEqual(c);
  });
  test('advice that became a crash is new, a crash that became advice is not', async () => {
    const [advice, boot] = [await at({}), await at({}, 'require("q")')];
    expect(advice.findings[0]!.verdict).toBe('advice');
    expect(compare(toBaseline(advice), boot).added).toHaveLength(1);
    expect(compare(toBaseline(boot), advice).added).toHaveLength(0);
  });
  test.each(['', '{}', '[]', 'null', '{"schema":2,"findings":[]}', '{"schema":1,"findings":[{"id":1}]}', '{"schema":1,"findings":[null]}', '{"schema":1,"findings":[{"id":"a","verdict":"x"}]}'])('refuses %s', (t) =>
    expect(() => parseBaseline(t)).toThrow(UsageError));
});

describe('small public functions', () => {
  test('parseTarget', () => {
    expect(parseTarget('linux-x64-musl')).toMatchObject({ os: 'linux', cpu: 'x64', libc: 'musl' });
    for (const bad of ['', 'linux', 'linux-x64-foo', 'plan9-x64', 'win32-x64-musl', 'linux-x64-musl-y']) expect(() => parseTarget(bad), bad).toThrow(UsageError);
  });
  test('resolve and readImports', () => {
    const cwd = project({ 'a.mjs': 'import "./b.mjs"', 'b.mjs': '' });
    expect(resolve('./b.mjs', path.join(cwd, 'a.mjs'), {}, 'import')).toEqual({ ok: true, builtin: false, file: path.join(cwd, 'b.mjs') });
    expect(readImports(path.join(cwd, 'a.mjs'))).toMatchObject({ format: 'esm', imports: [{ text: './b.mjs', strength: 3 }] });
  });
  test('why', () => {
    const cwd = project(app({ 'node_modules/p/index.js': 'require("q")', 'node_modules/q/package.json': { name: 'q' }, 'node_modules/q/index.js': '' }));
    const { why } = inspect({ cwd, entries: ['main.js'] });
    expect(why('q')).toEqual({ path: ['main.js:1', 'p/index.js:1'], file: 'q/index.js' });
    expect(why('nothing')).toBeNull();
  });
});

test('real framework pattern: optional peers behind a helper (NestJS)', async () => {
  const load = 'exports.loadPackage = (name, ctx, loader) => { try { return loader ? loader() : require(name) } catch (e) { console.error(name); process.exit(1) } }; exports.optionalRequire = (n, l) => { try { return l ? l() : require(n) } catch { return {} } }';
  const files = (body: string): Files => ({ 'main.js': 'require("core")', 'node_modules/core/package.json': { name: 'core' }, 'node_modules/core/index.js': body, 'node_modules/core/load.js': load });
  const safe: Report = await checkFiles(files('const { optionalRequire } = require("./load"); optionalRequire("ws", () => require("ws"))'));
  expect(safe).toMatchObject({ ready: true, summary: { feature: 1, advice: 0 } });
  const exits = await checkFiles(files('const { loadPackage } = require("./load"); loadPackage("ws", "x", () => require("ws"))'));
  expect(exits.summary.feature).toBe(0); // the helper ends the process, so it is no safety net
});
