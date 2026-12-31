#!/usr/bin/env node
import { main } from './main.ts';

process.stdout.on('error', (e: NodeJS.ErrnoException) => {
  if (e.code !== 'EPIPE') throw e; // `willboot | head` closes the pipe early
});
process.exitCode = await main(process.argv.slice(2), {
  cwd: process.cwd(),
  // Only what is used, so that nobody has to wonder what happens to the rest
  env: { CI: process.env.CI, NO_COLOR: process.env.NO_COLOR, TERM: process.env.TERM },
  stdout: process.stdout,
  stderr: process.stderr,
});
