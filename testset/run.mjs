import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { check } from '../packages/core/src/index.ts';

let bad = 0;
for (const name of fs.readdirSync(import.meta.dirname)) {
  const from = path.join(import.meta.dirname, name);
  if (!fs.existsSync(path.join(from, 'expected.json'))) continue;
  if (!fs.existsSync(path.join(from, 'packages'))) {
    console.log(`skipped  ${name}: needs an install in a container`);
    continue;
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'willboot-case-'));
  fs.cpSync(from, dir, { recursive: true });
  fs.renameSync(path.join(dir, 'packages'), path.join(dir, 'node_modules'));
  const want = JSON.parse(fs.readFileSync(path.join(from, 'expected.json'), 'utf8'));
  const report = await check({ cwd: dir, entries: [want.entry] });
  const hit = report.findings.some((f) => f.verdict === want.verdict && f.import === want.import && f.cause.kind === want.cause);
  const node = spawnSync(process.execPath, [want.entry], { cwd: dir, encoding: 'utf8', timeout: 30_000 });
  const crashed = node.status !== 0 && /MODULE_NOT_FOUND/.test(node.stderr);
  fs.rmSync(dir, { recursive: true, force: true });
  const ok = hit && report.ready === want.ready && crashed === !want.ready;
  if (!ok) bad++;
  console.log(`${ok ? 'ok     ' : 'WRONG  '}  ${name}: willboot ${report.ready ? 'ready' : 'not ready'}, Node ${crashed ? 'crashed' : 'did not crash'}`);
}
process.exitCode = bad ? 1 : 0;
