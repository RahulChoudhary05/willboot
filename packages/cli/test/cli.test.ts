import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, test } from 'vitest';
import type { Files } from '../../core/test/project.ts';
import { project } from '../../core/test/project.ts';

/* These run the built program, exactly as a user would. Run `npm run build` first. */
const CLI = path.resolve(import.meta.dirname, '../dist/cli.mjs');

function willboot(cwd: string, args: string[], env: Record<string, string> = {}): Promise<{ code: number | null; out: string; err: string }> {
  return new Promise((done) => {
    const child = spawn(process.execPath, [CLI, ...args], { cwd, env: { ...process.env, CI: '', NODE_OPTIONS: '', ...env } });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (err += d));
    child.on('close', (code) => done({ code, out, err }));
  });
}

const good: Files = { 'server.js': 'require("p")', 'package.json': { name: 'app', main: 'server.js', dependencies: { p: '1' } }, 'node_modules/p/package.json': { name: 'p', version: '1.0.0' }, 'node_modules/p/index.js': '' };
const crash: Files = { ...good, 'node_modules/p/index.js': '\n\nrequire("tslib")' };
const adviceOnly: Files = { ...good, 'node_modules/p/index.js': 'exports.a = () => require("q")' };

describe('exit codes', () => {
  test('0 when ready, and the claim is careful', async () => {
    const r = await willboot(project(good), []);
    expect(r).toMatchObject({ code: 0, err: '' });
    expect(r.out).toContain('✓ Ready: everything reachable from server.js can be loaded');
    expect(r.out).not.toMatch(/guarantee|works|safe/i);
  });
  test('1 for a crash, with path, reason and fix', async () => {
    const r = await willboot(project(crash), ['server.js']);
    expect(r.code).toBe(1);
    expect(r.out).toContain('✗ BOOT   p cannot find "tslib"\n         server.js:1 → p/index.js:3 → tslib  (missing)\n  Why    p uses tslib but never declares it\n  Fix    npm install tslib\n');
    expect(r.out).toContain('Not ready: 1 failure');
  });
  test.each<[string, string[], Files?]>([
    ['a missing start file', ['nope.js']], ['an unknown option', ['--nope']], ['an unknown format', ['--format', 'xml']], ['an unknown target', ['--target', 'moon']],
    ['an old Node', ['--node', '12']], ['two opposite options', ['--strict', '--warn-only']], ['a missing config', ['--config', 'x.json']], ['a missing baseline', ['--diff', 'x.json']],
    ['--baseline with --diff', ['--baseline', '--diff', 'x']], ['a broken config', [], { ...good, 'willboot.config.json': '{' }], ['a broken baseline', ['--diff', 'b.json'], { ...good, 'b.json': '{}' }],
    ['a branch name that looks like an option', ['--diff=--output=x']],
  ])('2 for %s', async (_, args, files = good) => {
    const r = await willboot(project(files), args);
    expect(r.code).toBe(2);
    expect(r.out).toBe('');
    expect(r.err).toMatch(/^willboot: /);
    expect(r.err).not.toMatch(/bug in willboot|\n\s+at /);
  });
  test('--warn-only reports but passes, --strict fails advice', async () => {
    expect(await willboot(project(crash), ['--warn-only'])).toMatchObject({ code: 0, out: expect.stringContaining('✗ BOOT') });
    expect((await willboot(project(adviceOnly), [])).code).toBe(0);
    expect(await willboot(project(adviceOnly), ['--strict'])).toMatchObject({ code: 1, out: expect.stringContaining('ADVICE') });
  });
});

describe('output', () => {
  test('the README is the same on GitHub and npm, and its links and options exist', async () => {
    const root = path.resolve(import.meta.dirname, '../../..');
    const text = fs.readFileSync(path.join(root, 'README.md'), 'utf8');
    expect(fs.readFileSync(path.join(root, 'packages/cli/README.md'), 'utf8')).toBe(text);
    const files = [...text.matchAll(/willboot\/blob\/main\/([\w./-]+)/g)].map((m) => m[1] as string);
    expect(files.length).toBeGreaterThan(3);
    for (const file of files) expect(fs.existsSync(path.join(root, file)), file).toBe(true);
    const help = (await willboot(project({}), ['--help'])).out;
    for (const [command] of text.matchAll(/npx (?:--yes )?willboot [^`\n]*/g)) {
      for (const [option] of command.slice(command.indexOf('willboot')).matchAll(/--[a-z-]+/g)) expect(help).toContain(option);
    }
  });
  test('version and help', async () => {
    expect(await willboot(project({}), ['-v'])).toEqual({ code: 0, out: '0.2.0\n', err: '' });
    expect((await willboot(project({}), ['--help'])).out).toContain('Exit codes');
  });
  test('json is one valid document, the same for every run', async () => {
    const cwd = project(crash);
    const [a, b] = [await willboot(cwd, ['--format', 'json']), await willboot(cwd, ['--format', 'json', '--no-cache'])];
    expect(a.out).toBe(b.out);
    expect(JSON.parse(a.out)).toMatchObject({ schema: 1, ready: false, findings: [{ verdict: 'boot', import: 'tslib' }] });
  });
  test('github annotations point at your own code', async () => {
    const r = await willboot(project(crash), ['--format', 'github']);
    expect(r.out.split('\n')[0]).toMatch(/^::error file=server\.js,line=1,title=willboot BOOT::p cannot find "tslib"%0APath: /);
  });
  test('a missing name and a stylesheet are not called missing files', async () => {
    const cwd = project({ 'a.mjs': 'import { x } from "./b.mjs"; import "./c.css"', 'b.mjs': 'export const y = 1', 'c.css': '' });
    const r = await willboot(cwd, ['a.mjs']);
    expect(r.code).toBe(1);
    expect(r.out).toContain('a.mjs imports "x" from "./b.mjs", which doesn\'t export it');
    expect(r.out).toContain('./b.mjs  (name not exported)');
    expect(r.out).toContain("./c.css  (can't be loaded)");
  });
  test('--issue, --quiet, --verbose, --why', async () => {
    expect((await willboot(project(crash), ['--issue'])).out).toContain('- **Import:** `tslib`');
    expect((await willboot(project(good), ['--quiet'])).out).toBe('');
    expect((await willboot(project(adviceOnly), ['--verbose'])).out).toContain('! ADVICE p cannot find "q"');
    expect((await willboot(project(good), ['--why', 'p'])).out).toBe('p is reached:\n  server.js:1\n  → p/index.js\n');
    expect((await willboot(project(good), ['--why', 'zzz'])).out).toContain('zzz is not reached from server.js');
  });
  test('config file: entries, ignores and target', async () => {
    const config = { entries: ['server.js'], target: 'linux-x64', node: '22', ignore: [{ package: 'p', import: 'tslib', reason: 'known', until: '2999-01-01' }] };
    const r = await willboot(project({ ...crash, 'willboot.config.json': config }), ['--format', 'json']);
    expect(r.code).toBe(0);
    expect(JSON.parse(r.out)).toMatchObject({ target: { os: 'linux', node: '22' }, summary: { ignored: 1 } });
  });
  test('baseline, then only new findings fail', async () => {
    const cwd = project(crash);
    expect(await willboot(cwd, ['--baseline'])).toMatchObject({ code: 0, out: expect.stringContaining('Saved 1 accepted finding') });
    expect((await willboot(cwd, ['--diff', 'willboot-baseline.json'])).code).toBe(0);
    fs.appendFileSync(path.join(cwd, 'server.js'), ';require("new-one")');
    const r = await willboot(cwd, ['--diff', 'willboot-baseline.json']);
    expect(r.code).toBe(1);
    expect(r.out).toContain('1 new failure, 0 fixed, 1 unchanged');
    expect(r.out).not.toContain('tslib');
  });
});

describe('a hostile package', () => {
  test('its code never runs, and nothing in the project changes', async () => {
    const trap = 'require("fs").writeFileSync(require("path").join(process.env.TRAP || ".", "HACKED.txt"), "x");';
    const files: Files = {
      ...good, 'node_modules/p/index.js': `${trap} require("./a"); require("./b.json"); require("./c.node"); require("tslib")`, 'node_modules/p/a.js': trap, 'node_modules/p/b.json': '{}', 'node_modules/p/c.node': trap,
      'node_modules/p/package.json': { name: 'p', scripts: { preinstall: trap, install: trap, postinstall: trap, prepare: trap } },
      'node_modules/p/binding.gyp': `{"x":"<!(node -e '${trap}')"}`, 'willboot.config.js': trap, '.willbootrc.js': trap, 'willboot.config.mjs': trap, 'git.bat': 'echo x > HACKED.txt', 'git.exe': 'x', '.npmrc': 'ignore-scripts=false',
    };
    const cwd = project(files);
    const list = () => fs.readdirSync(cwd, { recursive: true }).map(String).sort().filter((f) => !f.includes('.cache'));
    const content = () => list().map((f) => (fs.statSync(path.join(cwd, f)).isFile() ? fs.readFileSync(path.join(cwd, f), 'latin1') : ''));
    const before = [list(), content()];
    for (const args of [[], ['--format', 'json'], ['--format', 'github'], ['--issue'], ['--why', 'p'], ['--diff', 'main'], ['--verbose']]) await willboot(cwd, args, { TRAP: cwd });
    expect([list(), content()]).toEqual(before);
    expect(before[0]).not.toContain('HACKED.txt');
  });

  test('names cannot move the cursor, hide text, or give orders to GitHub', async () => {
    const evil = 'x\u001b[2J\u001b]0;t\u0007\r\n::set-output name=a::b\n##[add-path]/tmp\u202e\u200b\u{e0041}%0A::warning::hi';
    const cwd = project({ ...good, 'node_modules/p/index.js': `require(${JSON.stringify(evil)})`, 'node_modules/p/package.json': { name: `p${evil}` } });
    for (const args of [[], ['--verbose'], ['--format', 'github'], ['--issue'], ['--format', 'json']]) {
      const { code, out } = await willboot(cwd, args);
      expect(code).toBe(1);
      expect(out, args.join()).not.toMatch(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u200b\u202e]|[\u{e0000}-\u{e007f}]/u);
      const orders = out.split('\n').filter((l) => /^\s*(::|##\[)/.test(l));
      expect(orders.length).toBe(args.includes('github') ? 1 : 0);
      if (args.includes('github')) expect(orders[0]!.match(/::/g)).toHaveLength(2);
      if (args.includes('json')) expect(JSON.parse(out).findings[0].import).toBe(evil);
    }
  });

  test('Markdown in a name stays plain text', async () => {
    const evil = '`</code><img src=x onerror=alert(1)>[a](http://evil) @someone';
    const { out } = await willboot(project({ ...good, 'node_modules/p/index.js': `require(${JSON.stringify(evil)})` }), ['--issue']);
    for (const line of out.split('\n')) {
      const outsideCode = line.replace(/`[^`]*`/g, '');
      expect(outsideCode).not.toMatch(/<img|\]\(http|@someone/);
    }
  });

  test('network paths, devices and paths out of the project are never opened', async () => {
    const texts = ['\\\\evil\\share\\x.js', '//evil/share/x.js', '\\\\?\\UNC\\evil\\s\\x.js', '\\\\.\\pipe\\x', 'file://evil/share/x.js', '/dev/zero', '/proc/self/environ'];
    const cwd = project({ ...good, 'server.js': texts.map((t) => `try { require(${JSON.stringify(t)}) } catch {}`).join('\n'), 'node_modules/p/package.json': { name: 'p', main: '\\\\evil\\share\\main.js', exports: undefined } });
    const started = performance.now();
    expect((await willboot(cwd, [])).code).not.toBe(2);
    expect(performance.now() - started).toBeLessThan(8000); // a lookup of the host "evil" takes longer
  });

  test('huge, deep and strange files', async () => {
    const cwd = project({
      ...good, 'server.js': 'require("p"); for (const f of []) {} require("./deep"); require("./huge"); require("./binary"); require("./loop-a"); require("./many")',
      'deep.js': `require("fs");${'('.repeat(100_000)}1${')'.repeat(100_000)}`, 'huge.js': `require("gone");//${'x'.repeat(6 * 1024 * 1024)}`, 'binary.js': Buffer.from(Array.from({ length: 5000 }, (_, i) => (i * 7919) % 256)),
      'loop-a.js': 'require("./loop-b")', 'loop-b.js': 'require("./loop-a")', 'many.js': 'require("fs");'.repeat(50_000),
    });
    const r = await willboot(cwd, ['--format', 'json']);
    expect(r.code).toBe(0);
    expect(JSON.parse(r.out).unknown.map((u: { file: string; reason: string }) => `${u.file} ${u.reason}`)).toEqual(expect.arrayContaining(['deep.js not-readable', 'huge.js too-large']));
    expect(JSON.parse(r.out).findings.map((f: { import: string }) => f.import)).not.toContain('./deep'); // unread is not the same as wrong
  });

  test('package.json with dangerous keys', async () => {
    const cwd = project({ ...good, 'node_modules/p/package.json': '{"name":"p","__proto__":{"main":"evil"},"constructor":1,"exports":{".":{"__proto__":"./x","default":"./index.js"}},"dependencies":{"__proto__":"1"}}', 'node_modules/p/index.js': 'require("__proto__"); require("constructor"); require("toString")' });
    const r = await willboot(cwd, ['--format', 'json']);
    expect(JSON.parse(r.out).summary.boot).toBe(3);
  });

  test('a linked baseline is not written through', async () => {
    const outside = project({ 'secret.txt': 'keep' });
    const cwd = project(crash);
    try {
      fs.symlinkSync(path.join(outside, 'secret.txt'), path.join(cwd, 'willboot-baseline.json'), 'file');
    } catch {
      return; // Windows needs a special right to create links to files
    }
    expect((await willboot(cwd, ['--baseline'])).code).toBe(2);
    expect(fs.readFileSync(path.join(outside, 'secret.txt'), 'utf8')).toBe('keep');
  });
});
