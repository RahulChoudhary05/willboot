// For installed packages: does willboot's BOOT verdict match what happens when real Node loads the package?
// Usage: node scripts/compare-boot.mjs [--seconds 45] [--most 150] <project folder>...
// This one does run package code. Each load gets its own process with Node's permission model: it may read that
// node_modules folder only, may not write, start programs or load native files, and gets no environment.
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { inspect } from '../packages/core/src/check.ts';
import { Disk } from '../packages/core/src/disk.ts';
import { Resolver } from '../packages/core/src/resolver.ts';
import { completeTarget } from '../packages/core/src/target.ts';

const { values, positionals } = parseArgs({ allowPositionals: true, options: { seconds: { type: 'string', default: '45' }, most: { type: 'string', default: '150' } } });
const LOAD = /^(?:MODULE_NOT_FOUND|ERR_MODULE_NOT_FOUND|ERR_PACKAGE_PATH_NOT_EXPORTED|ERR_PACKAGE_IMPORT_NOT_DEFINED|ERR_INVALID_PACKAGE_TARGET|ERR_INVALID_PACKAGE_CONFIG|ERR_UNSUPPORTED_DIR_IMPORT|ERR_UNKNOWN_BUILTIN_MODULE|ERR_REQUIRE_ESM|ERR_REQUIRE_ASYNC_MODULE|ERR_UNKNOWN_FILE_EXTENSION|ERR_IMPORT_ATTRIBUTE_MISSING|ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING)$/;
// Failures that Node reports without a code
const LOAD_TEXT = /does not provide an export named|Named export .* not found|in ES module scope|Cannot use import statement|Unexpected token 'export'/;
const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'willboot-boot-')));
const probe = path.join(dir, 'probe.cjs');
fs.writeFileSync(probe, 'const say=(e)=>{require("fs").writeSync(1,"\\n@@"+JSON.stringify({code:e&&e.code||null,text:String(e&&e.message||e).split("\\n")[0].slice(0,140)})+"\\n");process.reallyExit(0)};process.on("uncaughtException",say);process.on("unhandledRejection",say);try{require(process.argv[2]);setTimeout(()=>say({code:"OK",message:""}),20)}catch(e){say(e)}');
const load = (root, file) => new Promise((done) => {
  execFile(process.execPath, ['--permission', `--allow-fs-read=${path.join(root, 'node_modules')}`, `--allow-fs-read=${dir}`, '--no-warnings', probe, file], { cwd: root, env: { SystemRoot: process.env.SystemRoot ?? '' }, timeout: 15_000, maxBuffer: 1e7 }, (e, out) => {
    const m = /@@(\{.*\})/.exec(out);
    done(m ? JSON.parse(m[1]) : { code: 'NO_ANSWER', text: String(e?.message ?? '').slice(0, 80) });
  });
});

const end = performance.now() + Number(values.seconds) * 1000;
const jobs = [];
const seen = new Set();
for (const folder of positionals) {
  const root = fs.realpathSync(folder);
  const disk = new Disk(root);
  const resolver = new Resolver(disk, completeTarget());
  const modules = path.join(root, 'node_modules');
  const names = disk.list(modules).flatMap((n) => (n.startsWith('@') ? disk.list(path.join(modules, n)).map((x) => `${n}/${x}`) : n.startsWith('.') ? [] : [n]));
  const step = Math.ceil(names.length / Number(values.most));
  for (const name of names.filter((_, i) => i % step === 0)) {
    const r = resolver.resolve(name, path.join(root, 'package.json'), 'require');
    if (r.ok !== true || r.builtin || !/\.[cm]?js$/.test(r.file)) continue;
    const key = `${name}@${disk.owner(r.file).json.version}`;
    if (!seen.has(key)) seen.add(key), jobs.push({ root, name, key, file: r.file });
  }
}
const count = { packages: 0, bothOk: 0, bothFail: 0, falseAlarm: 0, missed: 0, otherError: 0 };
const lines = [];
await Promise.all([1, 2, 3, 4].map(async () => {
  for (let j; performance.now() < end && (j = jobs.shift()); ) {
    let mine;
    try { mine = inspect({ cwd: j.root, entries: [j.file] }).report; } catch (e) { lines.push(`cannot check ${j.key}: ${e.message}`); continue; }
    const real = await load(j.root, j.file);
    const boot = mine.findings.filter((f) => f.verdict === 'boot');
    const failed = LOAD.test(real.code ?? '') || LOAD_TEXT.test(real.text ?? '');
    count.packages++;
    if (!failed && real.code !== 'OK' && !/^ERR_(?:ACCESS|DLOPEN)/.test(real.code)) count.otherError++;
    if (real.code === 'ERR_ACCESS_DENIED' || real.code === 'ERR_DLOPEN_DISABLED') count.otherError++;
    if (boot.length && real.code === 'OK') { count.falseAlarm++; lines.push(`FALSE ALARM ${j.key}: ${boot[0].title} | ${boot[0].path.join(' > ')}`); }
    else if (failed && !boot.length) { count.missed++; lines.push(`MISSED ${j.key}: ${real.code} ${real.text} | unknown ${mine.summary.unknown}`); }
    else if (failed) count.bothFail++;
    else if (!boot.length && real.code === 'OK') count.bothOk++;
    else if (boot.length) lines.push(`unclear ${j.key}: willboot ${boot[0].title} | node ${real.code} ${real.text}`);
  }
}));
fs.rmSync(dir, { recursive: true, force: true });
console.log(lines.sort().join('\n'));
console.log(JSON.stringify({ ...count, notDone: jobs.length }));
