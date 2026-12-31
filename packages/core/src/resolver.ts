import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { Disk, Package } from './disk.ts';
import { builtinStatus, conditionsFor } from './target.ts';
import type { ErrorCode, Mode, Resolution, Target } from './types.ts';

const EXTENSIONS = ['.js', '.json', '.node'];

class Refusal extends Error {
  readonly code: ErrorCode;
  readonly where: string | undefined;
  readonly pkgDir: string | undefined;
  constructor(code: ErrorCode, where?: string, pkgDir?: string) {
    super(code);
    this.code = code;
    this.where = where;
    this.pkgDir = pkgDir;
  }
}

/** Marks an answer that is a built-in instead of a file. */
class Builtin {
  readonly name: string;
  constructor(name: string) {
    this.name = name;
  }
}

class CannotTell extends Error {}

/**
 * Answers "what would Node load?" for the target machine, following the algorithms in Node's documentation for
 * CommonJS (modules.html) and ES modules (esm.html). It never asks the Node that is running willboot.
 */
export class Resolver {
  readonly #disk: Disk;
  readonly #target: Target;
  readonly #conditions: Record<Mode, Set<string>>;
  readonly #memo = new Map<string, Resolution>();

  constructor(disk: Disk, target: Target) {
    this.#disk = disk;
    this.#target = target;
    this.#conditions = { require: conditionsFor('require', target), import: conditionsFor('import', target) };
  }

  resolve(text: string, fromFile: string, mode: Mode): Resolution {
    const key = `${mode}\0${text}\0${path.dirname(fromFile)}`;
    let r = this.#memo.get(key);
    if (!r) {
      r = this.#run(text, fromFile, mode);
      this.#memo.set(key, r);
    }
    return r;
  }

  #run(text: string, from: string, mode: Mode): Resolution {
    try {
      const status = builtinStatus(text, this.#target.node);
      if (status === true) return { ok: true, builtin: true, name: text.replace(/^node:/, '') };
      if (status === 'unknown') return { ok: 'unknown', reason: `built-in "${text}" is newer than willboot` };
      if (text.startsWith('node:')) return { ok: false, code: 'ERR_UNKNOWN_BUILTIN_MODULE' };
      const found = mode === 'require' ? this.#require(text, from) : this.#import(text, from);
      if (found instanceof Builtin) return { ok: true, builtin: true, name: found.name };
      return { ok: true, builtin: false, file: this.#disk.real(found) };
    } catch (e) {
      if (e instanceof Refusal) {
        const r: Resolution = { ok: false, code: e.code };
        if (e.where !== undefined) r.where = e.where;
        if (e.pkgDir !== undefined) r.pkgDir = e.pkgDir;
        return r;
      }
      if (e instanceof CannotTell) return { ok: 'unknown', reason: e.message };
      throw e;
    }
  }

  // --- CommonJS -------------------------------------------------------------------------------------------------

  #require(text: string, from: string): string | Builtin {
    if (text === '') throw new Refusal('MODULE_NOT_FOUND');
    if (text.startsWith('#')) return this.#packageImport(text, from, 'require');
    const dir = path.dirname(from);
    if (/^\.{1,2}(?:\/|$)/.test(text) || (process.platform === 'win32' && /^\.{1,2}\\/.test(text))) {
      return this.#asPath(path.resolve(dir, text), /(?:^|\/)\.{0,2}$/.test(text)) ?? this.#lost(path.resolve(dir, text));
    }
    if (path.isAbsolute(text)) {
      return this.#asPath(path.resolve(text), /\/\.{0,2}$/.test(text)) ?? this.#lost(path.resolve(text));
    }

    const self = this.#self(text, from, 'require');
    if (self) return self;

    const parts = splitName(text);
    let nearest: string | null = null; // the package, when it is installed but lacks the file
    for (let d = dir; ; d = path.dirname(d)) {
      if (path.basename(d) !== 'node_modules') {
        const modules = path.join(d, 'node_modules');
        if (this.#disk.isDir(modules)) {
          if (parts) {
            const pkg = this.#disk.manifest(path.join(modules, parts.name));
            if (pkg?.broken) throw new Refusal('ERR_INVALID_PACKAGE_CONFIG', undefined, pkg.dir);
            if (pkg && pkg.json.exports !== undefined && pkg.json.exports !== null) {
              return this.#existing(this.#packageExports(pkg, parts.subpath, 'require'), 'require', pkg);
            }
            if (pkg) nearest ??= pkg.dir;
          }
          const hit = this.#asPath(path.resolve(modules, text), /\/\.{0,2}$/.test(text));
          if (hit) return hit;
        }
      }
      if (path.dirname(d) !== d) continue;
      if (nearest === null) {
        const aliases = this.#disk.scope(from)?.json._moduleAliases;
        if (Object.keys(aliases ?? {}).some((a) => text === a || text.startsWith(`${a}/`))) throw new CannotTell('loaded through module-alias');
        throw new Refusal('MODULE_NOT_FOUND');
      }
      throw new Refusal('MODULE_NOT_FOUND', path.join(nearest, parts!.subpath === '.' ? 'index.js' : parts!.subpath), nearest);
    }
  }

  /** LOAD_AS_FILE, then LOAD_AS_DIRECTORY. */
  #asPath(base: string, folderOnly: boolean): string | null {
    const kind = this.#disk.kind(base);
    if (!folderOnly) {
      if (kind === 1) return base;
      const f = this.#withExtension(base);
      if (f) return f;
    }
    return kind === 2 ? this.#asFolder(base) : null;
  }

  #withExtension(base: string): string | null {
    for (const ext of EXTENSIONS) if (this.#disk.isFile(base + ext)) return base + ext;
    return null;
  }

  #asFolder(dir: string): string | null {
    const pkg = this.#disk.manifest(dir);
    if (pkg?.broken) throw new Refusal('ERR_INVALID_PACKAGE_CONFIG', undefined, dir);
    const main = pkg?.json.main;
    const index = path.join(dir, 'index');
    if (typeof main !== 'string' || main === '') return this.#withExtension(index);
    const base = path.resolve(dir, main);
    const hit =
      (this.#disk.isFile(base) ? base : null) ??
      this.#withExtension(base) ??
      this.#withExtension(path.join(base, 'index')) ??
      this.#withExtension(index);
    if (!hit) throw new Refusal('MODULE_NOT_FOUND', base, dir); // Node stops here and does not look further up
    return hit;
  }

  #lost(where: string): never {
    throw new Refusal('MODULE_NOT_FOUND', where);
  }

  // --- ES modules -----------------------------------------------------------------------------------------------

  #import(text: string, from: string): string | Builtin {
    if (/^\.{1,2}(?:\/|$)/.test(text) || text.startsWith('/')) return this.#fromUrl(text, from);
    if (text.startsWith('#')) return this.#packageImport(text, from, 'import');
    if (/^[a-z][a-z0-9+.-]*:/i.test(text)) {
      if (/^file:/i.test(text)) return this.#fromUrl(text, from);
      throw new CannotTell('loaded from a URL');
    }
    return this.#existing(this.#package(text, from, 'import'), 'import');
  }

  #fromUrl(text: string, from: string): string {
    if (/%2f|%5c/i.test(text)) throw new Refusal('ERR_INVALID_MODULE_SPECIFIER');
    let file: string;
    try {
      file = fileURLToPath(new URL(text, pathToFileURL(from)));
    } catch {
      throw new Refusal('ERR_INVALID_MODULE_SPECIFIER');
    }
    return this.#existing(file, 'import') as string;
  }

  /** ES modules and `exports` targets must name a file exactly. */
  #existing(found: string | Builtin, mode: Mode, pkg?: Package): string | Builtin {
    if (found instanceof Builtin) return found;
    const kind = this.#disk.kind(found);
    if (kind === 1 && !/[\\/]$/.test(found)) return found;
    if (mode === 'require') throw new Refusal('MODULE_NOT_FOUND', found, pkg?.dir);
    throw new Refusal(kind === 2 ? 'ERR_UNSUPPORTED_DIR_IMPORT' : 'ERR_MODULE_NOT_FOUND', found, pkg?.dir);
  }

  /** PACKAGE_RESOLVE: the result may not exist yet. */
  #package(text: string, from: string, mode: Mode): string | Builtin {
    if (builtinStatus(text, this.#target.node) === true) return new Builtin(text.replace(/^node:/, ''));
    const parts = splitName(text);
    if (!parts) throw new Refusal(text === '' ? notFound(mode) : 'ERR_INVALID_MODULE_SPECIFIER');
    const self = this.#self(text, from, mode);
    if (self) return self;
    for (let d = path.dirname(from); ; d = path.dirname(d)) {
      const dir = path.join(d, 'node_modules', parts.name);
      if (this.#disk.isDir(dir)) {
        const pkg = this.#disk.manifest(dir);
        if (pkg?.broken) throw new Refusal('ERR_INVALID_PACKAGE_CONFIG', undefined, dir);
        if (pkg && pkg.json.exports !== undefined && pkg.json.exports !== null) {
          return this.#packageExports(pkg, parts.subpath, mode);
        }
        if (parts.subpath === '.') return this.#legacyMain(dir, pkg, mode);
        return this.#urlJoin(dir, parts.subpath);
      }
      if (path.dirname(d) === d) throw new Refusal(notFound(mode));
    }
  }

  #legacyMain(dir: string, pkg: Package | null, mode: Mode): string {
    const main = pkg?.json.main;
    if (typeof main === 'string') {
      for (const tail of ['', '.js', '.json', '.node', '/index.js', '/index.json', '/index.node']) {
        const f = path.resolve(dir, `./${main}${tail}`);
        if (this.#disk.isFile(f)) return f;
      }
    }
    const f = this.#withExtension(path.join(dir, 'index'));
    if (f) return f;
    throw new Refusal(notFound(mode), path.resolve(dir, typeof main === 'string' ? main : 'index.js'), dir);
  }

  #urlJoin(dir: string, relative: string): string {
    if (/%2f|%5c/i.test(relative)) throw new Refusal('ERR_INVALID_MODULE_SPECIFIER');
    try {
      return fileURLToPath(new URL(relative, pathToFileURL(dir + path.sep)));
    } catch {
      throw new Refusal('ERR_INVALID_MODULE_SPECIFIER');
    }
  }

  // --- package.json "exports" and "imports" ------------------------------------------------------------------------

  /** A package may import itself by name, but only through its own `exports`. */
  #self(text: string, from: string, mode: Mode): string | Builtin | null {
    const scope = this.#disk.scope(from);
    const exports = scope?.json.exports;
    if (!scope || exports === undefined || exports === null || scope.json.name === undefined) return null;
    if (text !== scope.json.name && !text.startsWith(`${scope.json.name}/`)) return null;
    const found = this.#packageExports(scope, `.${text.slice(scope.json.name.length)}`, mode);
    return mode === 'require' ? this.#existing(found, mode, scope) : found;
  }

  #packageExports(pkg: Package, subpath: string, mode: Mode): string | Builtin {
    let exports = pkg.json.exports;
    if (isSugar(exports, pkg)) exports = { '.': exports };
    const map = exports as Record<string, unknown>;
    const refuse = () => new Refusal('ERR_PACKAGE_PATH_NOT_EXPORTED', undefined, pkg.dir);
    if (Object.hasOwn(map, subpath) && !subpath.includes('*') && !subpath.endsWith('/')) {
      const r = this.#pick(pkg, map[subpath], '', subpath, false, false, mode);
      if (r === null || r === undefined) throw refuse();
      return r;
    }
    const best = bestPattern(map, subpath);
    if (!best) throw refuse();
    const r = this.#pick(pkg, map[best.key], best.middle, best.key, true, false, mode);
    if (r === null || r === undefined) throw refuse();
    return r;
  }

  #packageImport(text: string, from: string, mode: Mode): string | Builtin {
    const scope = this.#disk.scope(from);
    const imports = scope?.json.imports;
    const notDefined = () => new Refusal('ERR_PACKAGE_IMPORT_NOT_DEFINED', undefined, scope?.dir);
    if (text === '#') throw new Refusal('ERR_INVALID_MODULE_SPECIFIER');
    if (!scope || typeof imports !== 'object' || imports === null || Array.isArray(imports)) throw notDefined();
    const map = imports as Record<string, unknown>;
    let found: string | Builtin | null | undefined;
    if (Object.hasOwn(map, text) && !text.includes('*')) {
      found = this.#pick(scope, map[text], '', text, false, true, mode);
    } else {
      const best = bestPattern(map, text);
      if (best) found = this.#pick(scope, map[best.key], best.middle, best.key, true, true, mode);
    }
    if (found === null || found === undefined) throw notDefined();
    // Node 24.16 refuses this in require(), although its documentation allows it. Other versions may differ.
    if (found instanceof Builtin && mode === 'require') throw new CannotTell('"imports" points to a built-in');
    return this.#existing(found, mode, scope);
  }

  /** PACKAGE_TARGET_RESOLVE. undefined means "no condition matched", null means "blocked on purpose". */
  #pick(
    pkg: Package,
    target: unknown,
    middle: string,
    key: string,
    pattern: boolean,
    internal: boolean,
    mode: Mode,
  ): string | Builtin | null | undefined {
    if (typeof target === 'string') return this.#pickString(pkg, target, middle, pattern, internal, mode);
    if (Array.isArray(target)) {
      if (target.length === 0) return null;
      let last: Refusal | null | undefined;
      for (const item of target) {
        let r: string | Builtin | null | undefined;
        try {
          r = this.#pick(pkg, item, middle, key, pattern, internal, mode);
        } catch (e) {
          if (!(e instanceof Refusal) || e.code !== 'ERR_INVALID_PACKAGE_TARGET') throw e;
          last = e;
          continue;
        }
        if (r === undefined) continue;
        if (r === null) {
          last = null;
          continue;
        }
        return r;
      }
      if (last === undefined || last === null) return last;
      throw last;
    }
    if (typeof target === 'object' && target !== null) {
      const keys = Object.keys(target);
      if (keys.some(isArrayIndex)) throw new Refusal('ERR_INVALID_PACKAGE_CONFIG', undefined, pkg.dir);
      for (const k of keys) {
        if (k !== 'default' && !this.#conditions[mode].has(k)) continue;
        const r = this.#pick(pkg, (target as Record<string, unknown>)[k], middle, key, pattern, internal, mode);
        if (r !== undefined) return r;
      }
      return undefined;
    }
    if (target === null) return null;
    throw new Refusal('ERR_INVALID_PACKAGE_TARGET', undefined, pkg.dir);
  }

  #pickString(
    pkg: Package,
    target: string,
    middle: string,
    pattern: boolean,
    internal: boolean,
    mode: Mode,
  ): string | Builtin {
    const invalid = () => new Refusal('ERR_INVALID_PACKAGE_TARGET', undefined, pkg.dir);
    if (!pattern && middle !== '' && !target.endsWith('/')) throw invalid();
    if (!target.startsWith('./')) {
      if (internal && !target.startsWith('../') && !target.startsWith('/') && !URL.canParse(target)) {
        return this.#package(pattern ? target.replaceAll('*', () => middle) : target, path.join(pkg.dir, 'x'), mode);
      }
      throw invalid(); // even "node:fs", which counts as a URL here
    }
    if (BAD_SEGMENT.test(target.slice(2))) throw invalid();
    if (middle !== '' && BAD_SEGMENT.test(middle)) throw new Refusal('ERR_INVALID_MODULE_SPECIFIER');
    return this.#urlJoin(pkg.dir, pattern ? target.replaceAll('*', () => middle) : target);
  }
}

function notFound(mode: Mode): ErrorCode {
  return mode === 'require' ? 'MODULE_NOT_FOUND' : 'ERR_MODULE_NOT_FOUND';
}

/** ".", ".." or "node_modules" as a path segment, plain or percent-encoded. */
const BAD_SEGMENT =
  /(^|\\|\/)((\.|%2e)(\.|%2e)?|(n|%6e|%4e)(o|%6f|%4f)(d|%64|%44)(e|%65|%45)(_|%5f)(m|%6d|%4d)(o|%6f|%4f)(d|%64|%44)(u|%75|%55)(l|%6c|%4c)(e|%65|%45)(s|%73|%53))(\\|\/|$)/i;

/** True when `exports` is a single target instead of a map of paths. */
function isSugar(exports: unknown, pkg: Package): boolean {
  if (typeof exports === 'string' || Array.isArray(exports)) return true;
  if (typeof exports !== 'object' || exports === null) return false;
  let sugar: boolean | undefined;
  for (const key of Object.keys(exports)) {
    const is = key === '' || key[0] !== '.';
    if (sugar !== undefined && sugar !== is) throw new Refusal('ERR_INVALID_PACKAGE_CONFIG', undefined, pkg.dir);
    sugar = is;
  }
  return sugar ?? false;
}

/** Longest matching "./features/*" key, using Node's PATTERN_KEY_COMPARE order. */
function bestPattern(map: Record<string, unknown>, text: string): { key: string; middle: string } | null {
  let best: { key: string; middle: string } | null = null;
  for (const key of Object.keys(map)) {
    const star = key.indexOf('*');
    if (star === -1 || key.lastIndexOf('*') !== star) continue;
    const head = key.slice(0, star);
    const tail = key.slice(star + 1);
    if (!text.startsWith(head) || text.length < key.length || !text.endsWith(tail)) continue;
    if (best && compareKeys(best.key, key) !== 1) continue;
    best = { key, middle: text.slice(star, text.length - tail.length) };
  }
  return best;
}

function compareKeys(a: string, b: string): number {
  const baseA = a.indexOf('*') === -1 ? a.length : a.indexOf('*') + 1;
  const baseB = b.indexOf('*') === -1 ? b.length : b.indexOf('*') + 1;
  if (baseA !== baseB) return baseA > baseB ? -1 : 1;
  if (a.length !== b.length) return a.length > b.length ? -1 : 1;
  return 0;
}

function isArrayIndex(key: string): boolean {
  return `${+key}` === key && +key >= 0 && +key < 0xffff_ffff;
}

/** Splits "@scope/name/sub" and refuses what Node refuses. */
export function splitName(text: string): { name: string; subpath: string } | null {
  let slash = text.indexOf('/');
  if (text.startsWith('@')) {
    if (slash === -1) return null;
    slash = text.indexOf('/', slash + 1);
  }
  const name = slash === -1 ? text : text.slice(0, slash);
  if (name === '' || name.startsWith('.') || /[%\\]/.test(name)) return null;
  return { name, subpath: slash === -1 ? '.' : `.${text.slice(slash)}` };
}
