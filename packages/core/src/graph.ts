import path from 'node:path';
import { ImportCache } from './cache.ts';
import type { Disk, Package } from './disk.ts';
import { MAX_SOURCE_BYTES, has, inNodeModules, packageName } from './disk.ts';
import type { NativeInfo } from './native.ts';
import { findWithBindings, findWithNodeGypBuild, fit, readNative } from './native.ts';
import { catches, isJavaScript, readImports } from './reader.ts';
import type { Resolver } from './resolver.ts';
import { canDetectModules, canRequireEsm, canStripTypes } from './target.ts';
import type { FileFacts, FunctionFact, ImportFact, OutsideFunction, Owed, Resolution, Target } from './types.ts';

/**
 * How sure it is that a file gets loaded. The blueprint's "lazy" level is split in two, because a late import that
 * you wrote yourself is owed to you, while one deep inside a package may be a feature you never use.
 *
 * 4 startup, 3 late through your own code only, 2 late somewhere inside a package, 1 protected.
 */
export type Level = 4 | 3 | 2 | 1;

export interface Failure {
  code: Extract<Resolution, { ok: false }>['code'];
  where?: string;
  pkgDir?: string;
  native?: NativeInfo;
  /** The name that the loaded file doesn't export. */
  name?: string;
}

export interface Edge {
  from: string;
  fact: ImportFact;
  /** null means that this import never runs, so it can be left out. */
  level: Level | null;
  file: string | null;
  failure: Failure | null;
}

export interface Graded {
  edge: Edge;
  level: Level;
  owed: Owed;
}

export interface NativeSeen {
  edge: Edge;
  file: string;
  info: NativeInfo;
  level: Level;
}

export interface Walk {
  reached: Map<string, Level>;
  parents: Map<string, Edge>;
  graded: Graded[];
  natives: NativeSeen[];
  unknown: { file: string; line: number; reason: string }[];
  /** Imports that are found, although the package asking for them never declares them. */
  lucky: { from: string; name: string }[];
  /** Some reached file changes how Node loads files, so answers about file types are less certain. */
  hooks: boolean;
}

const SOURCE = /\.(?:js|cjs|mjs)$/i;
const NO_SOURCE = /\.(?:json|node|wasm|css|scss|less|html|svg|png|jpe?g|gif|txt|md|map|ya?ml|toml|sql|graphql|proto)$/i;
const TYPESCRIPT = /\.(?:ts|mts|cts|tsx|jsx)$/i;
/** File types that Node's ES module loader knows, some only with a flag. */
const ESM_LOADS = /^(?:|\.(?:js|mjs|cjs|json|node|wasm|ts|mts|cts))$/i;

const EMPTY: FileFacts = { status: 'ok', format: 'cjs', topLevelAwait: false, imports: [], unknown: [], functions: [], reExports: [], stars: [], exports: [] };

export class Graph {
  readonly #disk: Disk;
  readonly #resolver: Resolver;
  readonly #target: Target;
  readonly #cache: ImportCache;
  readonly #onFile: (file: string) => void;
  readonly #skip: Set<string>;
  readonly #facts = new Map<string, FileFacts>();
  readonly #edges = new Map<string, Edge[]>();
  readonly #waits = new Set<string>();
  readonly #neverWaits = new Set<string>();
  readonly #exports = new Map<string, Set<string> | null>();
  readonly #unknown = new Map<string, { file: string; line: number; reason: string }>();

  constructor(o: { disk: Disk; resolver: Resolver; target: Target; cache: ImportCache; onFile?: ((file: string) => void) | undefined; skipFiles?: string[] | undefined }) {
    this.#disk = o.disk;
    this.#resolver = o.resolver;
    this.#target = o.target;
    this.#cache = o.cache;
    this.#onFile = o.onFile ?? (() => {});
    this.#skip = new Set(o.skipFiles);
  }

  // --- files ------------------------------------------------------------------------------------------------------

  facts(file: string): FileFacts {
    let f = this.#facts.get(file);
    if (!f) this.#facts.set(file, (f = this.#read(file)));
    return f;
  }

  #read(file: string): FileFacts {
    if (TYPESCRIPT.test(file)) return { ...EMPTY, status: 'typescript' };
    if (NO_SOURCE.test(file)) return EMPTY;
    if (this.#skip.has(file)) return { ...EMPTY, status: 'not-readable' };
    this.#onFile(file);
    const source = this.#disk.read(file, MAX_SOURCE_BYTES);
    if (!source) return { ...EMPTY, status: this.#disk.size(file) > MAX_SOURCE_BYTES ? 'too-large' : 'not-readable' };
    const format = this.#format(file);
    const key = ImportCache.key(source, format, this.#target);
    let facts = this.#cache.get(key);
    if (!facts) {
      facts = readImports(source.toString('utf8'), format, this.#target);
      this.#cache.set(key, facts);
    }
    return facts;
  }

  #format(file: string): 'esm' | 'cjs' | 'detect' {
    if (/\.mjs$/i.test(file)) return 'esm';
    if (/\.cjs$/i.test(file)) return 'cjs';
    if (!SOURCE.test(file) && path.extname(file) !== '') return 'cjs';
    const type = this.#disk.scope(file)?.json.type;
    return type === 'module' ? 'esm' : type === 'commonjs' || !canDetectModules(this.#target.node) ? 'cjs' : 'detect';
  }

  // --- edges ------------------------------------------------------------------------------------------------------

  #edgesOf(file: string): Edge[] {
    let edges = this.#edges.get(file);
    if (edges) return edges;
    this.#edges.set(file, (edges = [])); // set first, so that files importing each other can't loop
    const facts = this.facts(file);
    const own = !inNodeModules(file);
    const all = facts.imports.map((fact) => this.#edge(file, fact, own));
    all.forEach((edge, i) => {
      if (!edge) return;
      // A fallback runs only when everything it replaces has failed.
      const live = facts.imports[i]!.fallbackOf?.every((group) => group.some((x) => all[x]?.failure)) ?? true;
      if (!live) edge.level = null;
      edges.push(edge);
    });
    return edges;
  }

  #edge(from: string, fact: ImportFact, own: boolean): Edge | null {
    if (fact.kind === 'commonjs-global') {
      // Certain at startup. Later it may be code for another system that a bundler left in, so packages get no finding.
      if (fact.strength !== 3 && !own) {
        this.#note(from, fact.line, 'commonjs-only');
        return null;
      }
      return { from, fact, level: this.#level(fact, from, own, false), file: null, failure: { code: 'COMMONJS_IN_ESM', where: from } };
    }
    let base = from;
    let mode = fact.mode;
    let caught = false;
    if (fact.via) {
      const helper = this.#outside(fact.via, from);
      if (!helper) {
        this.#note(from, fact.line, 'helper-not-found');
        return null;
      }
      const load = helper.fact.loads.find(([param]) => param === fact.via!.arg);
      if (!load) return null; // it was only a string
      base = helper.file;
      mode = load[2];
      caught = load[1] >= (mode === 'import' ? 2 : 1);
    }
    const edge: Edge = { from, fact, level: this.#level(fact, from, own, caught), file: null, failure: null };
    const r = this.#lookUp(fact, base, mode);
    if (r.ok === 'unknown') this.#note(from, fact.line, r.reason);
    else if (!r.ok) {
      edge.failure = { code: r.code };
      if (r.where !== undefined) edge.failure.where = r.where;
      if (r.pkgDir !== undefined) edge.failure.pkgDir = r.pkgDir;
    } else if (!r.builtin && fact.kind !== 'resolve-only') {
      edge.file = r.file;
      const unloadable = fact.kind === 'worker' ? null : this.#cannotLoad(r.file, fact, mode);
      if (unloadable) edge.failure = { where: r.file, ...unloadable };
      else if (r.file.endsWith('.node')) {
        const native = readNative(r.file);
        const verdict = fit(native, this.#target);
        if (verdict === 'wrong-system' || verdict === 'not-native') edge.failure = { code: 'WRONG_NATIVE_BINARY', where: r.file, native };
      } else if (mode === 'require' && fact.kind !== 'worker') {
        const code = this.#cannotRequire(r.file);
        if (code) edge.failure = { code, where: r.file };
      }
      // With a missing name, Node still looks up everything behind the file first, so the walk goes on.
      if (edge.failure && edge.failure.code !== 'EXPORT_NOT_FOUND') edge.file = null;
    }
    return edge;
  }

  #lookUp(fact: ImportFact, base: string, mode: 'require' | 'import'): Resolution {
    if (fact.loader === 'bindings') return findWithBindings(this.#disk, base, fact.text, this.#target);
    if (fact.loader === 'node-gyp-build') return findWithNodeGypBuild(this.#disk, base, fact.text, this.#target);
    const r = this.#resolver.resolve(fact.text, base, mode);
    // import.meta.resolve() finds the package but doesn't check the file
    if (fact.kind === 'resolve-only' && mode === 'import' && r.ok === false && r.where !== undefined) return { ok: 'unknown', reason: 'computed' };
    return r;
  }

  #level(fact: ImportFact, from: string, own: boolean, caught: boolean): Level {
    if (caught) return 1;
    if (fact.strength === 1) {
      // `main().catch(console.error)` prints the crash. It doesn't survive it.
      const survives = !(own && fact.logOnly && (fact.net === 'caller' || fact.text.startsWith('.')));
      if (survives) return 1;
    } else if (fact.strength === 3) return 4;
    if (fact.helper) {
      const helper = this.#outside(fact.helper, from);
      if (helper && catches(helper.fact, fact.helper.arg, fact.kind === 'dynamic-import')) return 1;
    }
    return own && !this.#markedOptional(from, fact) ? 3 : 2;
  }

  /** Your own package.json says that you can live without it. */
  #markedOptional(from: string, fact: ImportFact): boolean {
    if (/^[./#]/.test(fact.text)) return false;
    const { json } = this.#disk.owner(from);
    const name = packageName(fact.text);
    if (has(json.optionalDependencies, name) || json.peerDependenciesMeta?.[name]?.optional === true) return true;
    // `if (process.env.NODE_ENV !== "production") require("vite")`, with vite left out of the production install
    return fact.envGated === true && has(json.devDependencies, name) && !has(json.dependencies, name);
  }

  /** Finds a helper function in another file, following re-exports for a few steps. */
  #outside(ref: Omit<OutsideFunction, 'arg'>, from: string, depth = 0): { file: string; fact: FunctionFact } | null {
    if (depth > 4) return null;
    const r = this.#resolver.resolve(ref.text, from, ref.mode);
    if (r.ok !== true || r.builtin) return null;
    const facts = this.facts(r.file);
    const name = ref.name === '*' ? 'default' : ref.name;
    const direct = facts.functions.find(([n]) => n === name);
    if (direct) return { file: r.file, fact: direct[1] };
    const again = facts.reExports.find(([n]) => n === name);
    if (again) return this.#outside(again[1], r.file, depth + 1);
    for (const star of facts.stars) {
      const hit = this.#outside({ ...star, name }, r.file, depth + 1);
      if (hit) return hit;
    }
    return null;
  }

  /** The file is there. Will Node accept it? */
  #cannotLoad(file: string, fact: ImportFact, mode: 'require' | 'import'): Pick<Failure, 'code' | 'name'> | null {
    const { node } = this.#target;
    const type = path.extname(file);
    if (type === '.json') {
      if (mode === 'import' && !fact.attribute) return { code: 'ERR_IMPORT_ATTRIBUTE_MISSING' };
      if (!this.#disk.validJson(file)) return { code: 'INVALID_JSON' };
      const name = mode === 'import' ? fact.names?.find((n) => n !== 'default') : undefined;
      return name === undefined ? null : { code: 'EXPORT_NOT_FOUND', name };
    }
    if (mode === 'import' && !ESM_LOADS.test(type)) return { code: 'ERR_UNKNOWN_FILE_EXTENSION' };
    if (/^\.[mc]?ts$/.test(type)) {
      if (canStripTypes(node)) return inNodeModules(file) ? { code: 'ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING' } : null;
      return mode === 'import' ? { code: 'ERR_UNKNOWN_FILE_EXTENSION' } : null;
    }
    if (NO_SOURCE.test(file)) {
      // require() reads every unknown type as JavaScript, so a stylesheet is a syntax error
      if (mode === 'import' || /^\.(?:node|json)$/i.test(type)) return null;
      const source = this.#disk.read(file, MAX_SOURCE_BYTES);
      return source && !isJavaScript(source.toString('utf8'), 'cjs') ? { code: 'NOT_JAVASCRIPT' } : null;
    }
    const { status, format } = this.facts(file);
    if (status === 'esm-in-cjs') return { code: 'ESM_IN_COMMONJS' };
    // Node 18 and 20 accept `assert { type: "json" }`, which the parser doesn't know
    if (status === 'invalid' && Number(node.split('.')[0]) >= 22) return { code: 'INVALID_JAVASCRIPT' };
    if (mode === 'import' && fact.names && status === 'ok' && format === 'esm') {
      const offered = this.#exportsOf(file);
      const name = offered && fact.names.find((n) => !offered.has(n));
      if (name) return { code: 'EXPORT_NOT_FOUND', name };
    }
    return null;
  }

  /** Every name an ES module exports, or null when `export *` leads to something that can't be read exactly. */
  #exportsOf(file: string): Set<string> | null {
    let names = this.#exports.get(file);
    if (names !== undefined) return names;
    names = new Set(this.facts(file).exports);
    const seen = new Set([file]);
    for (const f of seen) {
      for (const star of this.facts(f).stars) {
        const r = this.#resolver.resolve(star.text, f, star.mode);
        const facts = r.ok === true && !r.builtin && !NO_SOURCE.test(r.file) ? this.facts(r.file) : null;
        if (facts?.status !== 'ok' || facts.format !== 'esm') {
          this.#exports.set(file, null);
          return null;
        }
        const next = (r as { file: string }).file;
        if (seen.has(next)) continue;
        seen.add(next);
        for (const n of facts.exports) if (n !== 'default') names.add(n);
      }
    }
    this.#exports.set(file, names);
    return names;
  }

  /** ES modules that `require` can't load: always on older Node, and anywhere with a top-level `await`. */
  #cannotRequire(file: string): 'ERR_REQUIRE_ESM' | 'ERR_REQUIRE_ASYNC_MODULE' | null {
    if (NO_SOURCE.test(file) || this.facts(file).format !== 'esm') return null;
    if (!canRequireEsm(this.#target.node)) return 'ERR_REQUIRE_ESM';
    if (this.#neverWaits.has(file)) return null;
    if (this.#waits.has(file)) return 'ERR_REQUIRE_ASYNC_MODULE';
    const seen = new Set([file]);
    for (const f of seen) {
      const facts = this.facts(f);
      if (facts.topLevelAwait || this.#waits.has(f)) {
        this.#waits.add(file);
        return 'ERR_REQUIRE_ASYNC_MODULE';
      }
      for (const i of facts.imports) {
        if (i.kind !== 'import' && i.kind !== 'export-from') continue;
        const r = this.#resolver.resolve(i.text, f, 'import');
        if (r.ok !== true || r.builtin || NO_SOURCE.test(r.file) || this.#neverWaits.has(r.file)) continue;
        if (this.facts(r.file).format === 'esm') seen.add(r.file);
      }
    }
    for (const f of seen) this.#neverWaits.add(f);
    return null;
  }

  // --- the walk ---------------------------------------------------------------------------------------------------

  /**
   * Widest path by breadth-first search. Each file gets the level of its best path, where a path is only as strong
   * as its weakest import. One search per level is enough, so the cost stays linear.
   */
  walk(entries: string[]): Walk {
    const reached = new Map<string, Level>();
    const parents = new Map<string, Edge>();
    const graded = new Map<Edge, Graded>();
    const natives: NativeSeen[] = [];
    for (const e of entries) reached.set(e, 4);

    for (const level of [4, 3, 2, 1] as const) {
      const queue = [...reached.keys()];
      for (const file of queue) {
        for (const edge of this.#edgesOf(file)) {
          if (edge.level === null || edge.level < level) continue;
          if (edge.failure) {
            if (!graded.has(edge)) graded.set(edge, { edge, level, owed: this.#owed(edge, level) });
          }
          if (edge.file !== null && !reached.has(edge.file)) {
            reached.set(edge.file, level);
            parents.set(edge.file, edge);
            queue.push(edge.file);
            if (edge.file.endsWith('.node')) natives.push({ edge, file: edge.file, info: readNative(edge.file), level });
          }
        }
      }
    }
    const hooks = [...reached].some(([file, level]) => level > 1 && this.facts(file).hooks === true);
    return { hooks, reached, parents, graded: [...graded.values()], natives, unknown: this.#collectUnknown(reached), lucky: this.#collectLucky(reached) };
  }

  /** The third question of the evidence gate: did somebody promise that this would be there? */
  #owed(edge: Edge, level: Level): Owed {
    if (level === 4) return 'startup';
    if (level === 1) return false;
    const { fact, from } = edge;
    if (fact.kind === 'commonjs-global') return false;
    const own = !inNodeModules(from);
    if (own) return this.#markedOptional(from, fact) ? false : 'own-code';
    if (fact.loader || /^[./#]/.test(fact.text) || path.isAbsolute(fact.text)) return 'same-package';
    const { json } = this.#disk.owner(from);
    const name = packageName(fact.text);
    if (json.name === name) return 'same-package';
    if (has(json.dependencies, name) && !has(json.optionalDependencies, name)) return 'declared-dependency';
    // Nobody declared it, but your own code asks for this package, and without it the package can't load at all.
    return level === 3 ? 'your-import' : false;
  }

  #note(file: string, line: number, reason: string): void {
    this.#unknown.set(`${file}\0${line}\0${reason}`, { file, line, reason });
  }

  #collectUnknown(reached: Map<string, Level>): Walk['unknown'] {
    for (const file of reached.keys()) {
      const facts = this.facts(file);
      if (facts.status !== 'ok') this.#note(file, 1, facts.status === 'invalid' ? 'not-readable' : facts.status);
      for (const u of facts.unknown) this.#note(file, u.line, u.reason);
    }
    return [...this.#unknown.values()].filter((u) => reached.has(u.file));
  }

  #collectLucky(reached: Map<string, Level>): Walk['lucky'] {
    const lucky = new Map<string, { from: string; name: string }>();
    for (const file of reached.keys()) {
      const pkg: Package = this.#disk.owner(file);
      const { json } = pkg;
      for (const { fact, level, failure, file: found } of this.#edgesOf(file)) {
        if (!level || level === 1 || failure || !found || fact.loader || fact.via || /^[./#]|^file:/i.test(fact.text)) continue;
        const name = packageName(fact.text);
        const declared =
          name === json.name || has(json.dependencies, name) || has(json.optionalDependencies, name) ||
          has(json.peerDependencies, name) || has(json.peerDependenciesMeta, name) ||
          (!inNodeModules(file) && has(json.devDependencies, name));
        if (!declared) lucky.set(`${json.name}\0${name}`, { from: json.name ?? 'your app', name });
      }
    }
    return [...lucky.values()];
  }
}
