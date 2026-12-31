// Asks willboot and real Node the same questions about real imports, and prints every difference.
// Usage: node scripts/compare-with-node.mjs [--seconds 40] [--part 0/4] <project folder>...
//        node scripts/compare-with-node.mjs --list folders.json
// It reads files and resolves names. It never loads a package.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { ImportCache } from '../packages/core/src/cache.ts';
import { Disk } from '../packages/core/src/disk.ts';
import { Graph } from '../packages/core/src/graph.ts';
import { Resolver } from '../packages/core/src/resolver.ts';
import { completeTarget } from '../packages/core/src/target.ts';

const { values, positionals } = parseArgs({ allowPositionals: true, options: { seconds: { type: 'string', default: '40' }, part: { type: 'string', default: '0/1' }, list: { type: 'string' } } });
const [part, parts] = values.part.split('/').map(Number);
const folders = (values.list ? JSON.parse(fs.readFileSync(values.list, 'utf8')) : positionals.length ? positionals : [path.resolve(import.meta.dirname, '..')]).filter((_, i) => i % parts === part);
const end = performance.now() + Number(values.seconds) * 1000;
const target = completeTarget();
const questions = [];
const mine = [];
const asked = new Set();
let projects = 0;
let files = 0;
// Every project gets a fair share of the time, and a spread-out sample of its packages.
const share = (Number(values.seconds) * 1000) / Math.max(folders.length, 1);
const sample = (list, most) => list.filter((_, i) => i % Math.ceil(list.length / most) === 0);

for (const folder of folders) {
  if (performance.now() > end) break;
  const stop = Math.min(end, performance.now() + Math.max(share, 1500));
  let root;
  try { root = fs.realpathSync(folder); } catch { continue; }
  const disk = new Disk(root);
  const resolver = new Resolver(disk, target);
  const graph = new Graph({ disk, resolver, target, cache: new ImportCache(null) });
  const from = path.join(root, 'package.json');
  const ask = (mode, text, file) => {
    const key = `${mode}|${text}|${path.dirname(file)}`;
    if (asked.has(key)) return;
    asked.add(key);
    const r = resolver.resolve(text, file, mode);
    if (r.ok === 'unknown') return;
    questions.push([mode, text, file]);
    mine.push(r.ok ? (r.builtin ? { builtin: true } : { file: r.file }) : { code: r.code });
  };
  // Start from every installed package, so rarely used ones are covered too.
  const names = disk.list(path.join(root, 'node_modules')).flatMap((n) => (n.startsWith('@') ? disk.list(path.join(root, 'node_modules', n)).map((x) => `${n}/${x}`) : n.startsWith('.') ? [] : [n]));
  const entries = new Set();
  for (const name of sample(names, 60)) for (const mode of ['require', 'import']) {
    ask(mode, name, from);
    const r = resolver.resolve(name, from, mode);
    if (r.ok === true && !r.builtin) entries.add(r.file);
  }
  projects++;
  const seen = new Set(entries);
  for (const file of seen) {
    if (performance.now() > stop) break;
    files++;
    for (const i of graph.facts(file).imports) {
      if (i.loader || i.via || i.kind === 'worker' || i.kind === 'commonjs-global') continue;
      ask(i.mode, i.text, file);
      const r = resolver.resolve(i.text, file, i.mode);
      if (r.ok === true && !r.builtin) seen.add(r.file);
    }
  }
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'willboot-compare-'));
fs.writeFileSync(path.join(dir, 'q.json'), JSON.stringify(questions));
execFileSync(process.execPath, ['--experimental-import-meta-resolve', '--no-warnings', path.resolve(import.meta.dirname, '../packages/core/test/ask-node.mjs'), path.join(dir, 'q.json'), path.join(dir, 'a.json')], { cwd: dir });
const node = JSON.parse(fs.readFileSync(path.join(dir, 'a.json'), 'utf8'));
fs.rmSync(dir, { recursive: true, force: true });
const differ = questions.map((q, i) => ({ q, mine: mine[i], node: node[i] })).filter((x) => JSON.stringify(x.mine) !== JSON.stringify(x.node));
const outcome = differ.filter((x) => !!x.mine.code !== !!x.node.code || x.mine.file !== x.node.file);
const short = (s) => JSON.stringify(s).replace(/"[A-Z]:[^"]*?node_modules/g, '"...node_modules').slice(0, 260);
for (const d of differ.slice(0, 15)) console.log(short(d));
const agreed = questions.length ? (100 * (questions.length - outcome.length)) / questions.length : 0;
console.log(JSON.stringify({ projects, files, imports: questions.length, notFoundByNode: node.filter((n) => n.code).length, differentAnswer: outcome.length, onlyDifferentCode: differ.length - outcome.length, same: `${agreed.toFixed(3)}%` }));
process.exitCode = outcome.length ? 1 : 0;
