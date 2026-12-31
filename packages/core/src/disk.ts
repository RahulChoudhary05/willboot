import fs from 'node:fs';
import path from 'node:path';

export interface PackageJson {
  name?: string;
  version?: string;
  type?: string;
  main?: unknown;
  bin?: unknown;
  exports?: unknown;
  imports?: unknown;
  scripts?: Record<string, unknown>;
  dependencies?: Record<string, unknown>;
  devDependencies?: Record<string, unknown>;
  optionalDependencies?: Record<string, unknown>;
  peerDependencies?: Record<string, unknown>;
  peerDependenciesMeta?: Record<string, { optional?: boolean } | undefined>;
  binary?: unknown;
  /** Read by the package module-alias. */
  _moduleAliases?: Record<string, unknown>;
  os?: unknown;
  cpu?: unknown;
  libc?: unknown;
}

export interface Package {
  dir: string;
  json: PackageJson;
  /** package.json exists but is not valid JSON. */
  broken: boolean;
}

export const MAX_SOURCE_BYTES = 5 * 1024 * 1024;
const MAX_MANIFEST_BYTES = 10 * 1024 * 1024;
const MAPS = [
  'scripts', 'dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies', 'peerDependenciesMeta', '_moduleAliases',
] as const;

/**
 * Read-only view of the disk for one run. Answers are remembered during the run and never saved.
 *
 * The paths come from untrusted packages, so this is also the place that refuses dangerous ones: Windows network
 * paths (looking at `\\host\share` would contact that host) and Unix device folders (reading them can hang).
 */
export class Disk {
  #kinds = new Map<string, 0 | 1 | 2>();
  #realDirs = new Map<string, string>();
  #packages = new Map<string, Package | null>();
  #json = new Map<string, boolean>();
  readonly #networkRoot: string | null;

  constructor(cwd: string) {
    this.#networkRoot = isNetworkPath(cwd) ? path.parse(cwd).root.toLowerCase() : null;
  }

  #refused(p: string): boolean {
    if (p.includes('\0')) return true;
    if (isNetworkPath(p)) return this.#networkRoot === null || !p.toLowerCase().startsWith(this.#networkRoot);
    return process.platform !== 'win32' && /^\/(?:dev|proc|sys)(?:\/|$)/.test(p);
  }

  /** 0 missing, 1 regular file, 2 folder. */
  kind(p: string): 0 | 1 | 2 {
    let k = this.#kinds.get(p);
    if (k === undefined) {
      k = 0;
      if (!this.#refused(p)) {
        try {
          const s = fs.statSync(p, { throwIfNoEntry: false });
          k = s?.isFile() ? 1 : s?.isDirectory() ? 2 : 0;
        } catch {
          k = 0;
        }
      }
      this.#kinds.set(p, k);
    }
    return k;
  }

  isFile(p: string): boolean {
    return this.kind(p) === 1;
  }

  isDir(p: string): boolean {
    return this.kind(p) === 2;
  }

  /** Real path of an existing file, because Node (and pnpm) work with the place a link points to. */
  real(file: string): string {
    const dir = this.#realDir(path.dirname(file));
    const direct = path.join(dir, path.basename(file));
    try {
      return fs.lstatSync(direct).isSymbolicLink() ? fs.realpathSync(direct) : direct;
    } catch {
      return direct;
    }
  }

  #realDir(dir: string): string {
    let r = this.#realDirs.get(dir);
    if (r === undefined) {
      try {
        r = fs.realpathSync(dir);
      } catch {
        r = dir;
      }
      this.#realDirs.set(dir, r);
    }
    return r;
  }

  /** The package.json directly in this folder. */
  manifest(dir: string): Package | null {
    let p = this.#packages.get(dir);
    if (p === undefined) {
      p = this.#readManifest(dir);
      this.#packages.set(dir, p);
    }
    return p;
  }

  #readManifest(dir: string): Package | null {
    const file = path.join(dir, 'package.json');
    if (!this.isFile(file)) return null;
    const text = this.read(file, MAX_MANIFEST_BYTES);
    try {
      const json: unknown = JSON.parse((text ?? '').toString().replace(/^\uFEFF/, ''));
      if (typeof json !== 'object' || json === null || Array.isArray(json)) return { dir, json: {}, broken: false };
      return { dir, json: tidy(json as Record<string, unknown>), broken: false };
    } catch {
      return { dir, json: {}, broken: true };
    }
  }

  /** Nearest package.json, stopping at node_modules. This is what decides "type" and "imports". */
  scope(file: string): Package | null {
    let dir = path.dirname(file);
    for (;;) {
      if (path.basename(dir) === 'node_modules') return null;
      const p = this.manifest(dir);
      if (p) return p;
      const up = path.dirname(dir);
      if (up === dir) return null;
      dir = up;
    }
  }

  /** The installed package, or the project, that a file belongs to. */
  owner(file: string): Package {
    const root = packageRoot(file);
    if (root) return this.manifest(root) ?? { dir: root, json: {}, broken: false };
    let dir = path.dirname(file);
    let nearest: Package | null = null;
    for (;;) {
      const p = this.manifest(dir);
      nearest ??= p;
      if (p?.json.name) return p; // skips folders that only hold {"type":"module"}
      const up = path.dirname(dir);
      if (up === dir) return nearest ?? { dir: path.dirname(file), json: {}, broken: false };
      dir = up;
    }
  }

  /** Contents of a regular file, or null when it is refused, unreadable or larger than `max`. */
  read(file: string, max: number): Buffer | null {
    if (!this.isFile(file)) return null;
    let fd: number | undefined;
    try {
      fd = fs.openSync(file, 'r');
      const s = fs.fstatSync(fd);
      if (!s.isFile() || s.size > max) return null;
      const buffer = Buffer.alloc(s.size);
      let at = 0;
      while (at < s.size) {
        const n = fs.readSync(fd, buffer, at, s.size - at, at);
        if (n === 0) break;
        at += n;
      }
      return buffer.subarray(0, at);
    } catch {
      return null;
    } finally {
      if (fd !== undefined) fs.closeSync(fd);
    }
  }

  /** False only when the file was read and is certainly not JSON. */
  validJson(file: string): boolean {
    let ok = this.#json.get(file);
    if (ok === undefined) {
      const text = this.read(file, MAX_SOURCE_BYTES);
      ok = true;
      try {
        if (text) JSON.parse(text.toString('utf8').replace(/^\uFEFF/, ''));
      } catch {
        ok = false;
      }
      this.#json.set(file, ok);
    }
    return ok;
  }

  size(file: string): number {
    try {
      return this.isFile(file) ? fs.statSync(file).size : 0;
    } catch {
      return 0;
    }
  }

  list(dir: string): string[] {
    if (!this.isDir(dir)) return [];
    try {
      return fs.readdirSync(dir).sort();
    } catch {
      return [];
    }
  }
}

export function isNetworkPath(p: string): boolean {
  return process.platform === 'win32' && /^[\\/]{2}/.test(p);
}

export function inNodeModules(file: string): boolean {
  return /[\\/]node_modules[\\/]/.test(file);
}

/** ".../node_modules/@scope/name" for a file inside an installed package. */
export function packageRoot(file: string): string | null {
  const m = /^(.*[\\/]node_modules[\\/](?:@[^\\/]+[\\/])?[^\\/]+)[\\/]/s.exec(file);
  return m ? m[1]! : null;
}

/** "@scope/name" from "@scope/name/sub/path". */
export function packageName(text: string): string {
  const parts = text.split('/');
  return text.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0]!;
}

/** Keeps only fields with the expected shape, so later code can trust them. */
function tidy(json: Record<string, unknown>): PackageJson {
  const out: Record<string, unknown> = { ...json };
  for (const key of ['name', 'version', 'type']) if (typeof out[key] !== 'string') delete out[key];
  for (const key of MAPS) {
    const v = out[key];
    if (typeof v !== 'object' || v === null || Array.isArray(v)) delete out[key];
  }
  // Node ignores an `exports` that is a number or a boolean
  if (typeof out.exports !== 'string' && (typeof out.exports !== 'object' || out.exports === null)) delete out.exports;
  return out as PackageJson;
}

export function has(map: object | undefined, key: string): boolean {
  return map !== undefined && Object.hasOwn(map, key);
}
