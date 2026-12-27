import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll } from 'vitest';
import type { CheckOptions, Report } from '../src/index.ts';
import { check } from '../src/index.ts';

export type Files = Record<string, string | Buffer | object>;

const made: string[] = [];
afterAll(() => {
  for (const dir of made.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

/** Writes a throw-away project. Objects become JSON. */
export function project(files: Files): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'willboot-test-')));
  made.push(dir);
  for (const [name, content] of Object.entries(files)) {
    const file = path.join(dir, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, typeof content === 'string' || Buffer.isBuffer(content) ? content : JSON.stringify(content));
  }
  return dir;
}

export function checkFiles(files: Files, options: Partial<CheckOptions> = {}): Promise<Report> {
  return check({ cwd: project(files), entries: ['main' in files ? 'main' : Object.keys(files)[0]!], ...options });
}

/** Runs a file from our own fixtures in real Node, to learn who is right. */
export function realNode(cwd: string, args: string[]): Promise<{ code: number; output: string }> {
  return new Promise((resolve) => {
    execFile(process.execPath, args, { cwd, timeout: 30_000, env: { ...process.env, NODE_OPTIONS: '', NODE_ENV: '' } }, (e, stdout, stderr) => {
      resolve({ code: e ? (typeof e.code === 'number' ? e.code : 99) : 0, output: stdout + stderr });
    });
  });
}
