import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { FileFacts, Target } from './types.ts';
import { VERSION } from './version.ts';

const MAX_ENTRIES = 20_000;
const MAX_BYTES = 128 * 1024 * 1024;

/**
 * Remembers what a file says, keyed by a hash of its contents. It never remembers whether a file exists: that is
 * checked on every run, or willboot could say "ready" about a file deleted a minute ago.
 */
export class ImportCache {
  readonly #file: string | null;
  readonly #old = new Map<string, FileFacts>();
  readonly #used = new Map<string, FileFacts>();
  #changed = false;

  constructor(dir: string | null) {
    this.#file = dir && !isLink(dir) && !isLink(path.dirname(dir)) ? path.join(dir, 'imports.json') : null;
    if (!this.#file) return;
    try {
      if (fs.statSync(this.#file).size > MAX_BYTES) return;
      const data = JSON.parse(fs.readFileSync(this.#file, 'utf8')) as { version?: unknown; files?: unknown };
      if (data.version !== VERSION || !Array.isArray(data.files)) return;
      for (const item of data.files as unknown[]) {
        if (Array.isArray(item) && typeof item[0] === 'string' && isFacts(item[1])) this.#old.set(item[0], item[1]);
      }
    } catch {
      // no cache yet, or a damaged one: start fresh
    }
  }

  static key(source: Buffer, format: string, target: Target): string {
    return createHash('sha256').update(`${format}|${target.os}|${target.cpu}|`).update(source).digest('base64url');
  }

  get(key: string): FileFacts | undefined {
    const hit = this.#used.get(key) ?? this.#old.get(key);
    if (hit) this.#used.set(key, hit);
    return hit;
  }

  set(key: string, facts: FileFacts): void {
    this.#used.set(key, facts);
    this.#changed = true;
  }

  /** Written to a temporary name first, so two runs at the same time can't leave half a file. */
  save(): void {
    if (!this.#file || !this.#changed) return;
    const all = this.#old.size + this.#used.size > MAX_ENTRIES ? this.#used : new Map([...this.#old, ...this.#used]);
    const temporary = `${this.#file}.${randomBytes(6).toString('hex')}.tmp`;
    try {
      fs.mkdirSync(path.dirname(this.#file), { recursive: true });
      fs.writeFileSync(temporary, JSON.stringify({ version: VERSION, files: [...all] }), { flag: 'wx' });
      fs.renameSync(temporary, this.#file);
    } catch {
      fs.rmSync(temporary, { force: true }); // a read-only folder is fine, the next run is just slower
    }
  }
}

function isLink(p: string): boolean {
  try {
    return fs.lstatSync(p).isSymbolicLink();
  } catch {
    return false;
  }
}

/** A cache file could be damaged, so its shape is checked before it is trusted. */
function isFacts(x: unknown): x is FileFacts {
  if (typeof x !== 'object' || x === null) return false;
  const f = x as FileFacts;
  const text = (v: unknown) => typeof v === 'string';
  return (
    text(f.status) &&
    (f.format === 'esm' || f.format === 'cjs') &&
    typeof f.topLevelAwait === 'boolean' &&
    Array.isArray(f.imports) &&
    f.imports.every((i) => i && text(i.text) && text(i.kind) && (i.mode === 'require' || i.mode === 'import') && typeof i.line === 'number' && [1, 2, 3].includes(i.strength) && (i.names === undefined || (Array.isArray(i.names) && i.names.every(text)))) &&
    Array.isArray(f.unknown) &&
    f.unknown.every((u) => u && typeof u.line === 'number' && text(u.reason)) &&
    Array.isArray(f.functions) &&
    f.functions.every((e) => Array.isArray(e) && text(e[0]) && Array.isArray(e[1]?.calls) && Array.isArray(e[1]?.loads)) &&
    Array.isArray(f.reExports) &&
    f.reExports.every((e) => Array.isArray(e) && text(e[0]) && text(e[1]?.text) && text(e[1]?.name)) &&
    Array.isArray(f.stars) &&
    f.stars.every((s) => s && text(s.text)) &&
    Array.isArray(f.exports) &&
    f.exports.every(text)
  );
}
