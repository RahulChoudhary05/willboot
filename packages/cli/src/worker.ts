import { parentPort, workerData } from 'node:worker_threads';
import type { CheckOptions } from '@willboot/core';
import { UsageError, inspect } from '@willboot/core';

/*
 * The check runs in a worker thread, so the main thread can stop it when one file takes too long. The worker writes
 * the file it is reading, and a counter, into shared memory. A busy worker can't be trusted to answer messages.
 */
const { options, why, shared } = workerData as { options: CheckOptions; why: string | null; shared: SharedArrayBuffer };
const state = new Int32Array(shared, 0, 2);
const name = new Uint8Array(shared, 8);

function onFile(file: string): void {
  const bytes = Buffer.from(file, 'utf8');
  if (bytes.length <= name.length) name.set(bytes);
  Atomics.store(state, 1, bytes.length <= name.length ? bytes.length : 0);
  Atomics.add(state, 0, 1);
}

try {
  const result = inspect({ ...options, onFile });
  parentPort!.postMessage({ report: result.report, why: why === null ? null : result.why(why) });
} catch (e) {
  const usage = e instanceof UsageError;
  parentPort!.postMessage({ error: usage ? e.message : String((e as Error)?.stack ?? e), usage });
}
