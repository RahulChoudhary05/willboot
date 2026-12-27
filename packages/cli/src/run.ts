import { Worker } from 'node:worker_threads';
import type { CheckOptions, Report } from '@willboot/core';
import { UsageError } from '@willboot/core';

export interface RunResult {
  report: Report;
  why: { path: string[]; file: string } | null;
}

type Answer = RunResult | { error: string; usage: boolean };

export interface RunOptions {
  why: string | null;
  /** The longest time one file may take, in milliseconds. */
  fileLimit: number;
  onProgress: (files: number) => void;
  /** Replaced in tests. */
  worker?: URL;
}

const MOST_RESTARTS = 5;

/** Runs the check in a worker. A file that takes too long is left out, reported as unread, and the check starts again. */
export async function run(options: CheckOptions, o: RunOptions): Promise<RunResult> {
  const skipFiles: string[] = [];
  for (;;) {
    const r = await once({ ...options, skipFiles }, o);
    if (!('stuck' in r)) return r;
    if (r.stuck === null || skipFiles.length >= MOST_RESTARTS) throw new Error('The check took too long and was stopped.');
    skipFiles.push(r.stuck);
  }
}

function once(options: CheckOptions, o: RunOptions): Promise<RunResult | { stuck: string | null }> {
  return new Promise((resolve, reject) => {
    const shared = new SharedArrayBuffer(8 + 32_768);
    const state = new Int32Array(shared, 0, 2);
    const worker = new Worker(o.worker ?? new URL('./worker.mjs', import.meta.url), { workerData: { options, why: o.why, shared }, env: {}, execArgv: [] });
    let last = -1;
    let since = performance.now();
    const timer = setInterval(() => {
      const now = Atomics.load(state, 0);
      if (now !== last) {
        last = now;
        since = performance.now();
        o.onProgress(now);
        return;
      }
      if (performance.now() - since < o.fileLimit) return;
      const length = Atomics.load(state, 1);
      const file = length ? Buffer.from(new Uint8Array(shared, 8, length)).toString('utf8') : null;
      finish(() => resolve({ stuck: now === 0 ? null : file }));
    }, Math.min(250, o.fileLimit / 2));
    let done = false;
    const finish = (then: () => void) => {
      if (done) return;
      done = true;
      clearInterval(timer);
      void worker.terminate().then(then, then);
    };
    worker.once('message', (m: Answer) => {
      finish(() => ('error' in m ? reject(m.usage ? new UsageError(m.error) : new Error(m.error)) : resolve(m)));
    });
    worker.once('error', (e) => finish(() => reject(e)));
    worker.once('exit', () => finish(() => reject(new Error('The check stopped without an answer.'))));
  });
}
