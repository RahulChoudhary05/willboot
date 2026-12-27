import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

/**
 * Reads a file from another branch. git is looked up in PATH by hand, because Windows would otherwise prefer a
 * `git.exe` lying in the project that is being checked.
 */
export function fileFromBranch(cwd: string, branch: string, file: string): string | null {
  if (!/^[\w][\w./-]*$/.test(branch) || branch.includes('..')) return null;
  const git = findGit(cwd);
  if (!git) return null;
  try {
    return execFileSync(git, ['--no-pager', 'show', `${branch}:./${file}`], {
      cwd,
      encoding: 'utf8',
      maxBuffer: 32 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
    });
  } catch {
    return null;
  }
}

function findGit(cwd: string): string | null {
  const name = process.platform === 'win32' ? 'git.exe' : 'git';
  for (const dir of (process.env.PATH ?? '').split(path.delimiter)) {
    if (!path.isAbsolute(dir)) continue;
    const inside = path.relative(cwd, dir);
    if (inside === '' || (!inside.startsWith('..') && !path.isAbsolute(inside))) continue;
    const file = path.join(dir, name);
    if (fs.statSync(file, { throwIfNoEntry: false })?.isFile()) return file;
  }
  return null;
}
