import { describe, expect, test } from 'vitest';
import type { Files } from './project.ts';
import { project, realNode } from './project.ts';
import { check } from '../src/index.ts';

/*
 * Real Node is the judge. Every case is run in Node and checked by willboot.
 *   crash: Node dies at start          -> willboot must fail (BOOT or PATH)
 *   ok:    Node ends with code 0       -> willboot must not report BOOT
 *   safe:  as ok, and the import can never crash the app -> no BOOT and no PATH
 *   late:  Node starts, and `node -e "require('./main.js')()"` crashes -> PATH
 */
type Kind = 'crash' | 'ok' | 'safe' | 'late';

const lib = `
exports.optionalRequire = (n, f) => { try { return f ? f() : require(n) } catch { return {} } };
exports.plain = (f) => f();
exports.justLoad = (n) => require(n);
exports.asyncTry = async (f) => { try { return await f() } catch { return null } };
exports.badAsync = async (f) => { try { return f() } catch { return null } };
exports.rethrow = (f) => { try { return f() } catch (e) { throw new Error('install it: ' + e.message) } };
exports.exits = (f) => { try { return f() } catch (e) { console.error('missing'); process.exit(1) } };
exports.sometimes = (f, safe) => { if (safe) { try { return f() } catch { return null } } return f() };
exports.label = (n) => 'x' + n;`;

const cases: [name: string, kind: Kind, main: string, more?: Files][] = [
  // plain
  ['top-level require', 'crash', 'require("nope")'],
  ['relative require', 'crash', 'require("./nope")'],
  ['require of a folder without index', 'crash', 'require("./empty")', { 'empty/readme.txt': '' }],
  ['in an exported function', 'late', 'module.exports = () => require("nope")'],
  ['in a method', 'late', 'const o = { go() { return require("nope") } }; module.exports = () => o.go()'],
  ['in a class', 'late', 'class A { go() { return require("nope") } } module.exports = () => new A().go()'],
  ['in an instance field', 'late', 'class A { x = require("nope") } module.exports = () => new A()'],
  ['in a static field', 'crash', 'class A { static x = require("nope") }'],
  ['in a static block', 'crash', 'class A { static { require("nope") } }'],
  ['in a function run on the spot', 'crash', '(function () { require("nope") })()'],
  ['in an arrow run on the spot', 'crash', '(() => { require("nope") })()'],
  ['with .call(this)', 'crash', '(function () { require("nope") }).call(this)'],
  ['negated IIFE', 'crash', '!function () { require("nope") }()'],
  ['new Promise executor', 'crash', 'new Promise(() => { require("nope") })'],
  ['template text', 'crash', 'require(`nope`)'],
  ['joined text', 'crash', 'require("no" + "pe")'],
  ['constant name', 'crash', 'const n = "nope"; require(n)'],
  ['__dirname plus text', 'crash', 'require(__dirname + "/nope.js")'],
  ['path.join with __dirname', 'crash', 'const path = require("path"); require(path.join(__dirname, "lib", "nope.js"))'],
  ['path.resolve destructured', 'crash', 'const { resolve } = require("node:path"); require(resolve(__dirname, "./nope.js"))'],
  ['found through __dirname', 'safe', 'require(__dirname + "/lib"); require(require("path").join(__dirname, "lib.js"))'],
  ['module.require', 'crash', 'module.require("nope")'],
  ['alias of require', 'crash', 'const r = require; r("nope")'],
  ['eval("require")', 'crash', 'eval("require")("nope")'],
  ['createRequire', 'crash', 'const { createRequire } = require("module"); createRequire(__filename)("nope")'],
  ['createRequire renamed', 'crash', 'const { createRequire: cr } = require("node:module"); const r = cr(__filename); r("nope")'],
  ['require.resolve', 'crash', 'require.resolve("nope")'],
  ['require.resolve in try', 'safe', 'try { require.resolve("nope") } catch {}'],
  // On Node versions newer than its list, willboot says "unknown" on purpose. resolver.test.ts covers that.
  ...(Number(process.versions.node.split('.')[0]) <= 24 ? ([['a missing built-in', 'crash', 'require("node:nope")']] as [string, Kind, string][]) : []),
  ['a normal built-in', 'safe', 'require("node:fs"); require("fs/promises"); require("node:test")'],
  ['node:sea', 'safe', 'require("node:sea")'],
  // shadowed
  ['require as a parameter', 'safe', '(function (require) { require("nope") })(() => 1)'],
  ['a local function called require', 'safe', 'function f() { function require() {} require("nope") } f()'],
  ['a local const called require', 'safe', '{ const require = () => 1; require("nope") }'],
  ['bundler style modules', 'safe', '({ 1: function (require, module, exports) { require("nope") } })[1](() => 1, {}, {})'],
  // try
  ['try and catch', 'safe', 'try { require("nope") } catch {}'],
  ['try, catch and log', 'safe', 'try { require("nope") } catch (e) { console.warn(e.message) }'],
  ['try without catch', 'crash', 'try { require("nope") } finally { }'],
  ['catch that throws', 'crash', 'try { require("nope") } catch (e) { throw e }'],
  ['catch that throws a new error', 'crash', 'try { require("nope") } catch (e) { throw new Error("install nope") }'],
  ['catch that logs and throws', 'crash', 'try { require("nope") } catch (e) { console.error("x"); throw e }'],
  ['catch that exits', 'crash', 'try { require("nope") } catch { console.error("install nope"); process.exit(1) }'],
  ['catch that sets exitCode', 'crash', 'try { require("nope") } catch { process.exitCode = 1 }'],
  ['rethrow of other errors', 'safe', 'try { require("nope") } catch (e) { if (e.code !== "MODULE_NOT_FOUND") throw e }'],
  ['rethrow of other errors, reversed', 'safe', 'try { require("nope") } catch (e) { if ("MODULE_NOT_FOUND" !== e.code) throw e }'],
  ['rethrow with ||', 'safe', 'try { require("nope") } catch (e) { if (!e || e.code !== "MODULE_NOT_FOUND") throw e }'],
  ['throws when not found', 'crash', 'try { require("nope") } catch (e) { if (e.code === "MODULE_NOT_FOUND") throw new Error("install nope") }'],
  ['throws in both branches', 'crash', 'try { require("nope") } catch (e) { if (process.env.X) { throw e } else { throw new Error("x") } }'],
  ['throws unless allowed', 'ok', 'try { require("nope") } catch (e) { if (process.env.NOPE_STRICT) throw e }'],
  ['throws through a local function', 'crash', 'function fail(m) { throw new Error(m) } try { require("nope") } catch { fail("install nope") }'],
  ['nested try', 'safe', 'try { try { require("nope") } catch (e) { throw e } } catch {}'],
  ['try around an IIFE', 'safe', 'try { (() => { require("nope") })() } catch {}'],
  ['try around forEach', 'safe', 'try { ["a"].forEach(() => { require("nope") }) } catch {}'],
  ['try does not cover a later callback', 'crash', 'try { setTimeout(() => require("nope"), 1) } catch {}'],
  ['after the try', 'crash', 'try { require("fs") } catch {} require("nope")'],
  ['in finally', 'crash', 'try { } catch { } finally { require("nope") }'],
  // fallbacks
  ['fallback not needed, without a net of its own', 'safe', 'let x; try { x = require("./lib") } catch { x = require("nope") } module.exports = x'],
  ['fallback runs because the first is missing', 'crash', 'let x; try { x = require("nope1") } catch { x = require("nope2") }'],
  ['fallback not needed', 'safe', 'try { require("./lib") } catch { require("nope") }'],
  ['fallback also missing', 'crash', 'try { require("nope1") } catch { require("nope2") }'],
  ['fallback exists', 'safe', 'try { require("nope1") } catch { require("./lib") }'],
  ['second fallback not needed', 'safe', 'try { require("nope1") } catch { try { require("./lib") } catch { require("nope2") } }'],
  ['three missing', 'crash', 'try { require("nope1") } catch { try { require("nope2") } catch { require("nope3") } }'],
  ['return in try, then a fallback', 'safe', 'function f() { try { return require("./lib") } catch {} return require("nope") } f()'],
  ['promise fallback not needed', 'safe', 'import("./lib.js").catch(() => import("nope"))'],
  ['promise fallback missing', 'crash', 'import("nope1").catch(() => import("nope2"))'],
  // conditions
  ['if on the environment', 'ok', 'if (process.env.NOPE_ON) require("nope")'],
  ['if for this platform', 'crash', `if (process.platform === ${JSON.stringify(process.platform)}) require("nope")`],
  ['if for another platform', 'safe', 'if (process.platform === "sunos") require("nope")'],
  ['constant about the platform', 'safe', 'const isSun = process.platform === "sunos"; if (isSun) require("nope")'],
  ['os.platform()', 'safe', 'const os = require("os"); if (os.platform() === "sunos") require("nope")'],
  ['destructured platform', 'safe', 'const { platform, arch } = process; if (platform === "sunos" && arch === "arm64") require("nope")'],
  ['platform in a list', 'safe', 'if (["sunos", "aix"].includes(process.platform)) require("nope")'],
  ['&& for another platform', 'safe', 'process.platform === "sunos" && require("nope")'],
  ['|| that stops', 'safe', 'const x = "set" || require("nope")'],
  ['|| that goes on', 'crash', 'const x = "" || require("nope")'],
  ['ternary by platform', 'safe', 'const x = process.platform === "sunos" ? require("nope") : require("./lib")'],
  ['switch by platform', 'safe', 'switch (process.platform) { case "sunos": require("nope"); break; default: require("./lib") }'],
  ['switch that falls through', 'crash', `switch (process.platform) { case "sunos": break; case ${JSON.stringify(process.platform)}: case "aix": require("nope") }`],
  ['if (false)', 'safe', 'if (false) require("nope")'],
  ['typeof window', 'safe', 'if (typeof window !== "undefined") require("nope")'],
  ['typeof module', 'crash', 'if (typeof module === "object" && module.exports) require("nope")'],
  ['UMD header', 'crash', '(function (root, factory) { if (typeof define === "function" && define.amd) define(["nope"], factory); else if (typeof exports === "object") factory(require("nope")); else factory(root.nope) })(this, function () {})'],
  // promises
  ['import() with catch', 'safe', 'import("nope").catch(() => {})'],
  ['import() without catch', 'crash', 'import("nope")'],
  ['import() with then and catch', 'safe', 'import("nope").then((m) => m.x).catch(() => null)'],
  ['import() with a second then argument', 'safe', 'import("nope").then((m) => m, () => null)'],
  ['import() with then only', 'crash', 'import("nope").then((m) => m)'],
  ['import() with finally only', 'crash', 'import("nope").finally(() => {})'],
  ['catch that throws again', 'crash', 'import("nope").catch((e) => { throw e })'],
  ['catch(null)', 'crash', 'import("nope").catch(null)'],
  ['catch that exits', 'crash', 'import("nope").catch(() => process.exit(1))'],
  ['try does not cover a dropped promise', 'crash', 'try { import("nope") } catch {}'],
  ['try and return without await', 'crash', 'async function f() { try { return import("nope") } catch {} } f()'],
  ['try and await', 'safe', 'async function f() { try { await import("nope") } catch {} } f()'],
  ['try and await Promise.all', 'safe', 'async function f() { try { await Promise.all([import("nope")]) } catch {} } f()'],
  ['compiled dynamic import in try', 'safe', 'async function f() { try { await Promise.resolve().then(() => require("nope")) } catch {} } f()'],
  ['compiled dynamic import', 'crash', 'Promise.resolve().then(() => require("nope"))'],
  ['compiled dynamic import with catch', 'safe', 'Promise.resolve().then(() => require("nope")).catch(() => {})'],
  ['async IIFE', 'crash', '(async () => { await import("nope") })()'],
  ['async IIFE with catch', 'safe', '(async () => { await import("nope") })().catch(() => {})'],
  ['async IIFE in try', 'crash', 'try { (async () => { require("nope") })() } catch {}'],
  // helpers
  ['helper with callback', 'safe', 'const { optionalRequire } = require("./lib"); optionalRequire("nope", () => require("nope"))'],
  ['helper with a name', 'safe', 'const { optionalRequire } = require("./lib"); optionalRequire("nope")'],
  ['helper as compiled by TypeScript', 'safe', 'const lib_1 = require("./lib"); (0, lib_1.optionalRequire)("nope", () => require("nope"))'],
  ['helper that does not catch', 'crash', 'const { plain } = require("./lib"); plain(() => require("nope"))'],
  ['helper that loads and does not catch', 'crash', 'const { justLoad } = require("./lib"); justLoad("nope")'],
  ['helper that throws again', 'crash', 'const { rethrow } = require("./lib"); rethrow(() => require("nope"))'],
  ['helper that exits', 'crash', 'const { exits } = require("./lib"); exits(() => require("nope"))'],
  ['helper that catches only sometimes', 'crash', 'const { sometimes } = require("./lib"); sometimes(() => require("nope"))'],
  ['helper that awaits', 'safe', 'const { asyncTry } = require("./lib"); asyncTry(() => import("nope"))'],
  ['helper that forgets to await', 'crash', 'const { badAsync } = require("./lib"); badAsync(() => import("nope"))'],
  ['a function that only takes a text', 'safe', 'const { label } = require("./lib"); label("nope")'],
  ['local tryLoad("x")', 'safe', 'function tryLoad(n) { try { return require(n) } catch { return null } } tryLoad("nope")'],
  ['local load("x") without a net', 'crash', 'const load = (n) => require(n); load("nope")'],
  ['local helper with callback', 'safe', 'const attempt = (f) => { try { return f() } catch {} }; attempt(() => require("nope"))'],
  ['helper behind a barrel file', 'safe', 'const { optionalRequire } = require("./barrel"); optionalRequire("nope", () => require("nope"))', { 'barrel.js': 'exports.optionalRequire = require("./lib").optionalRequire' }],
  ['helper as module.exports', 'safe', 'const h = require("./h"); h(() => require("nope"))', { 'h.js': 'module.exports = function (f) { try { return f() } catch {} }' }],
  ['helper method in a class', 'safe', 'class A { attempt(f) { try { return f() } catch {} } go() { this.attempt(() => require("nope")) } } new A().go()'],
  // protected callers
  ['protected caller', 'safe', 'function load() { return require("nope") } try { load() } catch {}'],
  ['protected caller, arrow', 'safe', 'const load = () => require("nope"); try { load() } catch {}'],
  ['one call without a net', 'crash', 'function load() { return require("nope") } try { load() } catch {} load()'],
  ['async caller without await', 'crash', 'async function load() { require("nope") } try { load() } catch {}'],
  ['async caller with catch', 'safe', 'async function load() { require("nope") } load().catch(() => {})'],
  ['main().catch that exits', 'crash', 'async function main() { require("nope") } main().catch((e) => { console.error(e); process.exit(1) })'],
];

const esm: typeof cases = [
  ['static import', 'crash', 'import x from "nope"'],
  ['side-effect import', 'crash', 'import "nope"'],
  ['re-export', 'crash', 'export * from "nope"'],
  ['named re-export', 'crash', 'export { a } from "nope"'],
  ['missing extension', 'crash', 'import "./dep"', { 'dep.js': '' }],
  ['with extension', 'safe', 'import "./dep.js"', { 'dep.js': '' }],
  ['folder import', 'crash', 'import "./dir"', { 'dir/index.js': '' }],
  ['query text', 'safe', 'import "./dep.js?v=1#x"', { 'dep.js': '' }],
  ['encoded name', 'safe', 'import "./a%20b.js"', { 'a b.js': '' }],
  ['data URL', 'safe', 'import "data:text/javascript,1"'],
  ['top-level await', 'crash', 'await import("nope")'],
  ['top-level await in try', 'safe', 'try { await import("nope") } catch {}'],
  ['top-level await with catch', 'safe', 'await import("nope").catch(() => {})'],
  ['Promise.allSettled', 'ok', 'await import("nope").then(() => {}, () => {})'],
  ['require is not defined, but guarded by typeof', 'safe', 'if (typeof require !== "undefined") require("nope")'],
  ['createRequire(import.meta.url)', 'crash', 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url); require("nope")'],
  ['createRequire of a namespace', 'crash', 'import * as m from "module"; m.createRequire(import.meta.url)("nope")'],
  ['createRequire(import.meta.filename)', 'crash', 'import m from "module"; m.createRequire(import.meta.filename)("nope")'],
  ['esbuild shim', 'crash', 'import { createRequire } from "module"; const require = createRequire(import.meta.url); var __require = ((x) => typeof require !== "undefined" ? require : x)(function (x) { return require(x) }); __require("nope")'],
  ['import.meta.resolve of a package', 'crash', 'import.meta.resolve("nope")'],
  ['import.meta.resolve of a file', 'safe', 'import.meta.resolve("./nope.js")'],
  ['import() of new URL().href', 'crash', 'await import(new URL("./nope.js", import.meta.url).href)'],
  ['ESM helper', 'safe', 'import { attempt } from "./h.js"; await attempt(() => import("nope"))', { 'h.js': 'export async function attempt(f) { try { return await f() } catch {} }' }],
  ['ESM helper behind export *', 'safe', 'import { attempt } from "./i.js"; await attempt(() => import("nope"))', { 'i.js': 'export * from "./h.js"', 'h.js': 'export const attempt = async (f) => { try { return await f() } catch {} }' }],
  ['ESM default helper', 'safe', 'import attempt from "./h.js"; await attempt(() => import("nope"))', { 'h.js': 'export default async (f) => { try { return await f() } catch {} }' }],
  ['circular files', 'safe', 'import "./a.js"', { 'a.js': 'import "./b.js"', 'b.js': 'import "./a.js"' }],
  ['circular files with a missing one', 'crash', 'import "./a.js"', { 'a.js': 'import "./b.js"', 'b.js': 'import "./a.js"; import "nope"' }],
];

const packages: typeof cases = [
  ['startup import in a package', 'crash', 'require("p")', { 'node_modules/p/index.js': 'require("nope")' }],
  ['protected package, crash deep inside', 'safe', 'try { require("p") } catch {}', { 'node_modules/p/index.js': 'require("./x")', 'node_modules/p/x.js': 'require("nope")' }],
  ['two paths, one unprotected', 'crash', 'try { require("m") } catch {} require("o")', { 'node_modules/m/index.js': 'require("d")', 'node_modules/o/index.js': 'require("d")', 'node_modules/d/index.js': 'require("./addon.node")' }],
  ['your late import, broken package', 'late', 'module.exports = () => require("p")', { 'node_modules/p/index.js': 'require("tslib")' }],
  ['optional peer loaded at start', 'crash', 'require("p")', { 'node_modules/p/package.json': { name: 'p', peerDependencies: { q: '1' }, peerDependenciesMeta: { q: { optional: true } } }, 'node_modules/p/index.js': 'require("q")' }],
  ['path not exported', 'crash', 'require("p/x.js")', { 'node_modules/p/package.json': { name: 'p', exports: './index.js' }, 'node_modules/p/index.js': '', 'node_modules/p/x.js': '' }],
  ['main points to a missing file', 'crash', 'require("p")', { 'node_modules/p/package.json': { name: 'p', main: 'dist/index.js' } }],
  ['main is missing but index exists', 'safe', 'require("p")', { 'node_modules/p/package.json': { name: 'p', main: 'dist/index.js' }, 'node_modules/p/index.js': '' }],
  ['invalid package.json', 'crash', 'require("p")', { 'node_modules/p/package.json': '{ "name": ', 'node_modules/p/index.js': '' }],
  ['require of an ES module', 'safe', 'require("p")', { 'node_modules/p/package.json': { name: 'p', type: 'module', exports: './i.js' }, 'node_modules/p/i.js': 'export default 1' }],
  ['require of an ES module with await', 'crash', 'require("p")', { 'node_modules/p/package.json': { name: 'p', type: 'module', exports: './i.js' }, 'node_modules/p/i.js': 'await 1; export default 1' }],
  ['await hidden one import deeper', 'crash', 'require("p")', { 'node_modules/p/package.json': { name: 'p', type: 'module', exports: './i.js' }, 'node_modules/p/i.js': 'export * from "./j.js"', 'node_modules/p/j.js': 'export const x = await 1' }],
  ['syntax detection of ES modules', 'safe', 'require("p")', { 'node_modules/p/index.js': 'export default 1' }],
  ['folder that only holds a type', 'crash', 'require("p")', { 'node_modules/p/package.json': { name: 'p', exports: './esm/i.js' }, 'node_modules/p/esm/package.json': { type: 'module' }, 'node_modules/p/esm/i.js': 'import "./missing.js"' }],
  ['self reference', 'safe', 'require("p")', { 'node_modules/p/package.json': { name: 'p', exports: { '.': './i.js', './x': './x.js' } }, 'node_modules/p/i.js': 'require("p/x")', 'node_modules/p/x.js': '' }],
  ['imports map', 'safe', 'require("p")', { 'node_modules/p/package.json': { name: 'p', imports: { '#x': './x.js' } }, 'node_modules/p/index.js': 'require("#x")', 'node_modules/p/x.js': '' }],
  ['imports map with a missing file', 'crash', 'require("p")', { 'node_modules/p/package.json': { name: 'p', imports: { '#x': './x.js' } }, 'node_modules/p/index.js': 'require("#x")' }],
  ['hoisted by luck', 'safe', 'require("p")', { 'node_modules/p/index.js': 'require("q")', 'node_modules/q/index.js': '' }],
  ['node_modules one folder up', 'safe', 'require("./sub/a")', { 'sub/a.js': 'require("p")', 'node_modules/p/index.js': '' }],
  ['a package named like a file', 'safe', 'require("p.js")', { 'node_modules/p.js/index.js': '' }],
  ['a file directly in node_modules', 'safe', 'require("single")', { 'node_modules/single.js': '' }],
];

async function judge(kind: Kind, entry: string, files: Files): Promise<void> {
  const dir = project(files);
  const [node, late, report] = await Promise.all([
    realNode(dir, [entry]),
    kind === 'late' ? realNode(dir, ['-e', `require("./${entry}")()`]) : null,
    check({ cwd: dir, entries: [entry] }),
  ]);
  const { boot, path } = report.summary;
  const seen = JSON.stringify(report.findings.map((f) => [f.verdict, f.import, f.code]));
  expect(node.code !== 0, `Node ended with ${node.code}: ${node.output}`).toBe(kind === 'crash');
  if (kind === 'crash') expect(boot + path, seen).toBeGreaterThan(0);
  else expect(boot, seen).toBe(0);
  if (kind === 'safe') expect(path, seen).toBe(0);
  if (kind === 'late') {
    expect(late!.code, late!.output).not.toBe(0);
    expect(path, seen).toBeGreaterThan(0);
  }
  expect(report.ready).toBe(boot + path === 0);
}

describe.concurrent('CommonJS', () => {
  for (const [name, kind, main, more] of cases) test(`${kind}: ${name}`, () => judge(kind, 'main.js', { 'main.js': main, 'lib.js': lib, ...more }));
});
describe.concurrent('ES modules', () => {
  for (const [name, kind, main, more] of esm) test(`${kind}: ${name}`, () => judge(kind, 'main.js', { 'main.js': main, 'package.json': { name: 'app', type: 'module' }, ...more }));
});
describe.concurrent('packages', () => {
  for (const [name, kind, main, more] of packages) test(`${kind}: ${name}`, () => judge(kind, 'main.js', { 'main.js': main, 'package.json': { name: 'app' }, ...more }));
});
