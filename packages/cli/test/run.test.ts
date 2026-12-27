import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { UsageError } from '@willboot/core';
import { expect, test } from 'vitest';
import { project } from '../../core/test/project.ts';
import { run } from '../src/run.ts';

/** A stand-in for the real worker that gets stuck on some files, as a parser could. */
const fake = (body: string) => {
  const dir = project({
    'w.mjs': `import { parentPort, workerData } from 'node:worker_threads';
      const { options, shared } = workerData; const state = new Int32Array(shared, 0, 2); const name = new Uint8Array(shared, 8);
      const read = (f) => { const b = Buffer.from(f); name.set(b); Atomics.store(state, 1, b.length); Atomics.add(state, 0, 1); };
      const hang = () => { for (;;); };
      ${body}`,
  });
  return pathToFileURL(path.join(dir, 'w.mjs'));
};
const go = (worker: URL) => run({ cwd: '.' }, { why: null, fileLimit: 300, onProgress: () => {}, worker });

test('a file that never ends is left out, and the rest is checked', async () => {
  const r = await go(fake('for (const f of ["a.js", "é slow.js", "b.js", "slow2.js"]) { read(f); if (f.includes("slow") && !options.skipFiles.includes(f)) hang(); } parentPort.postMessage({ report: options.skipFiles, why: null });'));
  expect(r.report).toEqual(['é slow.js', 'slow2.js']);
});
test('it gives up after a few such files', () => expect(go(fake('read(`${options.skipFiles.length}.js`); hang();'))).rejects.toThrow('took too long'), 20_000);
test('stuck before the first file', () => expect(go(fake('hang();'))).rejects.toThrow('took too long'));
test('a worker that ends without an answer', () => expect(go(fake('process.exit(0);'))).rejects.toThrow('without an answer'));
test('errors keep their kind', async () => {
  await expect(go(fake('parentPort.postMessage({ error: "x", usage: true });'))).rejects.toThrow(UsageError);
  await expect(go(fake('throw new Error("boom");'))).rejects.toThrow('boom');
});
