// Do the tests notice when the engine is broken? Works on a copy, never on the real source.
// Usage: node scripts/mutate.mjs [part/parts], for example 0/3
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const changes = [
  ['reader.ts', "return this.#flow(handler.body.body, scope, error) !== 'fails';", 'return true;'],
  ['reader.ts', 'const net: SafetyNet | null = ctx.promiseNet', 'const net: SafetyNet | null = false'],
  ['reader.ts', "p.fact.net = 'caller';", 'return false;'],
  ['reader.ts', "p.fact.net = 'helper';", 'return false;'],
  ['reader.ts', 'if (ctx.fallbackOf) fact.fallbackOf = ctx.fallbackOf;\n    this.#facts.imports.push(fact);\n    this.#pending', 'this.#facts.imports.push(fact);\n    this.#pending'],
  ['reader.ts', "if (prop === 'platform') return { v: this.#target.os };", ''],
  ['graph.ts', 'if (helper && catches(', 'if (false && catches('],
  ['graph.ts', 'if (level === 1) return false;', ''],
  ['graph.ts', "return own && !this.#markedOptional(from, fact) ? 3 : 2;", 'return 2;'],
  ['graph.ts', 'const code = this.#cannotRequire(r.file);', 'const code = null;'],
  ['graph.ts', 'if (unloadable) edge.failure', 'if (false) edge.failure'],
  ['graph.ts', 'const name = offered && fact.names.find((n) => !offered.has(n));', 'const name = null;'],
  ['graph.ts', "for (const n of facts.exports) if (n !== 'default') names.add(n);", ''],
  ['graph.ts', 'if (canStripTypes(node)) return', 'if (true) return'],
  ['reader.ts', 'if (ctx.tryNet || ctx.promiseNet) return;', ''],
  ['check.ts', '(this.#walk.hooks && FORMAT_CODES.has(code))', 'false'],
  ['resolver.ts', 'if (best && compareKeys(best.key, key) !== 1) continue;', 'if (best) continue;'],
  ['check.ts', 'guess || (level !== 4 && !owed)', 'guess'],
  ['native.ts', "return 'wrong-libc';", "return 'fits';"],
  ['native.ts', "if (t.runtime && t.runtime !== 'node') return false;", ''],
  ['check.ts', 'if (!native && isAboutNative(g)) setAside++;', 'if (false) setAside++;'],
  ['check.ts', 'rules[i]!.until! < today', 'false'],
  ['cache.ts', "if (data.version !== VERSION || !Array.isArray(data.files)) return;", ''],
  ['explain.ts', 'return names.every(isSafeName) ? text : null;', 'return text;'],
  ['compare.ts', '|| RANK[f.verdict] > RANK[was]', ''],
];
const [part, parts] = (process.argv[2] ?? '0/1').split('/').map(Number);
const run = ([file, from, to], i) =>
  new Promise((done) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), `willboot-mutant-${i}-`));
    for (const p of ['packages/core/src', 'packages/core/test', 'packages/core/package.json', 'package.json', 'vitest.config.ts']) {
      fs.cpSync(path.join(root, p), path.join(dir, p), { recursive: true });
    }
    fs.symlinkSync(path.join(root, 'node_modules'), path.join(dir, 'node_modules'), 'junction');
    const target = path.join(dir, 'packages/core/src', file);
    const text = fs.readFileSync(target, 'utf8');
    if (text.split(from).length !== 2) throw new Error(`Change ${i} no longer fits ${file}`);
    fs.writeFileSync(target, text.replace(from, () => to));
    execFile(process.execPath, [path.join(root, 'node_modules/vitest/vitest.mjs'), 'run', '--root', dir, '--maxWorkers=1', '--bail=1', '--exclude', '**/fuzz-*'], { cwd: dir, maxBuffer: 1e8 }, (e, out) => {
      const summary = /Tests\s+(.*)/.exec(out.replace(/\u001b\[\d+m/g, ''))?.[1] ?? '';
      fs.rmSync(path.join(dir, 'node_modules')); // the link only
      fs.rmSync(dir, { recursive: true, force: true });
      const noticed = e !== null && /\d+ failed/.test(summary);
      const name = noticed ? /(?:FAIL|×)\s+(.*)/.exec(out)?.[1] ?? '' : e ? `BROKEN RUN ${out.slice(-300)}` : 'all tests passed';
      console.log(`${noticed ? 'noticed' : 'MISSED '} ${file}: ${from.slice(0, 60).replace(/\s+/g, ' ')}  <- ${name.slice(0, 90)}`);
      done(noticed);
    });
  });
// A second argument picks changes by text, for example: mutate.mjs 0/1 compareKeys
const queue = changes.map((c, i) => [c, i]).filter(([c, i]) => i % parts === part && c[1].includes(process.argv[3] ?? ''));
const results = [];
await Promise.all([1].map(async () => { for (let x; (x = queue.shift()); ) results.push(await run(...x)); }));
process.exitCode = results.every(Boolean) ? 0 : 1;
