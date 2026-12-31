import path from 'node:path';
import { parse } from 'acorn';
import type {
  FileFacts,
  FunctionFact,
  ImportFact,
  ImportKind,
  Mode,
  ReExport,
  SafetyNet,
  Target,
} from './types.ts';

/*
 * Turns one source file into a list of imports, each with enough context to judge it later. It parses text and
 * never runs it. A small evaluator understands things like `process.platform === "win32"` and `__dirname + "/x"`,
 * because a branch that can't run on the target must not raise an alarm.
 */

// acorn's node types are a wide union; the walker is generic over all of them.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Node = any;

type Guard = 0 | 1 | 2;

type Binding =
  | { t: 'other' }
  | { t: 'import'; ref: ReExport }
  | { t: 'function'; node: Node }
  | { t: 'param'; fn: Node; index: number }
  /** `const x = init`, or one property of it when destructured. */
  | { t: 'value'; init: Node; scope: Scope; prop: string | null; fixed: boolean; memo?: Known | null | 'busy' };

class Scope {
  readonly parent: Scope | null;
  readonly names = new Map<string, Binding>();
  constructor(parent: Scope | null) {
    this.parent = parent;
  }
  find(name: string): Binding | null {
    for (let s: Scope | null = this; s; s = s.parent) {
      const b = s.names.get(name);
      if (b) return b;
    }
    return null;
  }
}

interface Known {
  v: string | number | boolean | null | undefined;
}

/** A condition around the current code. Whether it is about the environment is worked out only for imports. */
interface Gate {
  test: Node;
  scope: Scope;
  up: Gate | null;
  about?: boolean;
}

interface Context {
  scope: Scope;
  /** Nearest enclosing function, or null while the file itself is loading. */
  fn: Node | null;
  lazy: boolean;
  conditional: boolean;
  /** Inside `try` with a `catch` that recovers, in the same function. */
  tryNet: boolean;
  /** A rejected promise here is caught. */
  promiseNet: boolean;
  /** The caught promise net only logs, at the top level of the file. */
  logOnly: boolean;
  /** The value is dropped or returned, so a `try` around a promise does not help. */
  loose: boolean;
  /** Inside a top-level `await`, so the promise is certainly waited for. */
  awaited: boolean;
  gate: Gate | null;
  fallbackOf: number[][] | null;
  /** The current function was passed to this helper. */
  helper: { callee: Node; arg: number; scope: Scope } | null;
}

interface PendingImport {
  fact: ImportFact;
  fn: Node | null;
  /** Needs an awaited net: a rejected promise escapes a plain `try`. */
  promise: boolean;
  caughtHere: boolean;
  helper: Context['helper'];
}

interface PendingName {
  callee: Node;
  scope: Scope;
  args: [number, string][];
  ctx: Context;
  line: number;
}

const DIR = '\u0001dir'; // stands for the folder of the current file inside evaluated strings
const MAX_STRING = 4096;

const FUNCTIONS = new Set(['FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression']);
const SYNC_CALLBACKS = new Set(['forEach', 'map', 'filter', 'some', 'every', 'find', 'findIndex', 'flatMap', 'reduce']);
const CHAIN = new Set(['then', 'catch', 'finally']);
const NOT_FOUND_CODES = new Set(['MODULE_NOT_FOUND', 'ERR_MODULE_NOT_FOUND']);
const INTEROP = /interop|import_?(?:star|default)|to_?esm/i;
const LOADER_NAME = /require|import|load|resolve/i;
const STRICT_LOADER_NAME =
  /^_*(?:try|optional|lazy|safe|maybe|dynamic|soft)?_*(?:require|import|load)_*(?:optional|peer)?_*(?:module|package|dep|dependency|plugin|optional|peer)?s?$/i;
const PLAIN_LOAD = /^_*load$/i;
const SPECIFIER = /^(?:\.{1,2}\/[\w@.~/-]+|(?:@[a-z\d~-][\w.~-]*\/)?[a-z\d~-][\w.~-]*(?:\/[\w.~-]+)*)$/i;
/** Names that exist in CommonJS files only. */
const COMMONJS_ONLY = new Set(['require', 'module', 'exports', '__dirname', '__filename']);
const MODULE_SYNTAX = /^(?:Import|ExportNamed|ExportDefault|ExportAll)Declaration$/;
const ENV_NAME = /^_*(?:is_?)?(?:dev|prod|test)/i;

const UNDEFINED_IN_NODE = new Set([
  'window', 'document', 'define', 'importScripts', 'WorkerGlobalScope', 'Deno', 'Bun', 'EdgeRuntime',
  '__webpack_require__', '__non_webpack_require__', '__webpack_modules__', '__turbopack_require__',
]);

export function readImports(source: string, format: 'esm' | 'cjs' | 'detect', target: Pick<Target, 'os' | 'cpu'>): FileFacts {
  const facts: FileFacts = {
    status: 'ok',
    format: format === 'esm' ? 'esm' : 'cjs',
    topLevelAwait: false,
    imports: [],
    unknown: [],
    functions: [],
    reExports: [],
    stars: [],
    exports: [],
  };
  // Nothing to load and nothing to offer to other files.
  if (!/require|import|export|await/.test(source) && !(format === 'esm' && /\bmodule\b|__(?:dir|file)name/.test(source))) return facts;

  source = source.replace(/^\uFEFF/, '');
  let parsed: ReturnType<typeof parseEither>;
  try {
    parsed = parseEither(source, format);
  } catch {
    return { ...facts, status: 'not-readable' }; // too deep for the parser, which says nothing about the file
  }
  if (!parsed) return { ...facts, status: format === 'cjs' && usesModuleSyntax(parseAs(source, 'esm')) ? 'esm-in-cjs' : 'invalid' };
  facts.format = parsed.format;
  try {
    return new Reader(parsed.ast, source, facts, target).run();
  } catch (e) {
    // Extremely deep nesting. The file is reported as unread rather than half read.
    if (e instanceof RangeError) return { ...facts, status: 'not-readable', imports: [], unknown: [] };
    throw e;
  }
}

/** Files without any import are not parsed at all, so a start file is checked on its own. */
export function isJavaScript(source: string, format: 'cjs' | 'detect' = 'detect'): boolean {
  try {
    return parseEither(source, format) !== null;
  } catch {
    return true; // too deep to tell
  }
}

function parseEither(source: string, format: 'esm' | 'cjs' | 'detect'): { ast: Node; format: 'esm' | 'cjs' } | null {
  let esm: Node | null | undefined;
  if (format === 'detect' && /^[ \t]*(?:import|export)\b/m.test(source)) {
    // Node tries CommonJS first. A file with import or export statements always fails that, so the attempt is skipped.
    esm = parseAs(source, 'esm');
    if (usesModuleSyntax(esm)) return { ast: esm, format: 'esm' };
  }
  if (format !== 'esm') {
    const ast = parseAs(source, 'cjs');
    if (ast) return { ast, format: 'cjs' };
    if (format === 'cjs') return null;
  }
  esm ??= esm === undefined ? parseAs(source, 'esm') : null;
  return esm ? { ast: esm, format: 'esm' } : null;
}

function parseAs(source: string, format: 'esm' | 'cjs'): Node | null {
  try {
    return parse(source.replace(/^\uFEFF/, ''), {
      ecmaVersion: 'latest',
      sourceType: format === 'esm' ? 'module' : 'script',
      allowReturnOutsideFunction: format === 'cjs',
      allowHashBang: true,
    });
  } catch (e) {
    // acorn turns a stack overflow into a SyntaxError with this text
    if (e instanceof SyntaxError && !e.message.startsWith('Not enough stack')) return null;
    throw e;
  }
}

function usesModuleSyntax(ast: Node | null): boolean {
  return ast !== null && ast.body.some((s: Node) => MODULE_SYNTAX.test(s.type));
}

class Reader {
  readonly #ast: Node;
  readonly #source: string;
  #lineStarts: number[] | null = null;
  readonly #facts: FileFacts;
  readonly #cjs: boolean;
  readonly #target: Pick<Target, 'os' | 'cpu'>;
  readonly #assigned = new Set<string>();
  /** Names that this file puts on globalThis itself. */
  readonly #madeGlobal = new Set<string>();
  readonly #commonjs = new Map<string, ImportFact>();
  readonly #pending: PendingImport[] = [];
  readonly #names: PendingName[] = [];
  readonly #calls = new Map<Node, { guard: Guard; logOnly: boolean }[]>();
  readonly #methodCalls = new Map<string, { guard: Guard; logOnly: boolean }[]>();
  readonly #methods = new Map<string, Node[]>();
  readonly #fnFacts = new Map<Node, FunctionFact>();
  readonly #exported: { name: string; value: Node; scope: Scope }[] = [];
  #depth = 0;

  constructor(ast: Node, source: string, facts: FileFacts, target: Pick<Target, 'os' | 'cpu'>) {
    this.#ast = ast;
    this.#source = source;
    this.#facts = facts;
    this.#cjs = facts.format === 'cjs';
    this.#target = target;
  }

  run(): FileFacts {
    this.#collectAssigned(this.#ast);
    const scope = new Scope(null);
    this.#hoist(this.#ast.body, scope, true);
    const ctx: Context = {
      scope,
      fn: null,
      lazy: false,
      conditional: false,
      tryNet: false,
      promiseNet: false,
      logOnly: false,
      loose: false,
      awaited: false,
      gate: null,
      fallbackOf: null,
      helper: null,
    };
    this.#statements(this.#ast.body, ctx);
    this.#settle();
    return this.#facts;
  }

  /** Line of a node. Asking the parser for every position would make it a lot slower. */
  #line(n: Node): number {
    if (!this.#lineStarts) {
      this.#lineStarts = [0];
      for (const m of this.#source.matchAll(/\r\n?|[\n\u2028\u2029]/g)) this.#lineStarts.push(m.index + m[0].length);
    }
    let low = 0;
    let high = this.#lineStarts.length;
    while (high - low > 1) {
      const middle = (low + high) >> 1;
      if (this.#lineStarts[middle]! <= n.start) low = middle;
      else high = middle;
    }
    return low + 1;
  }

  // --- names ------------------------------------------------------------------------------------------------------

  #collectAssigned(root: Node): void {
    const stack: Node[] = [root];
    while (stack.length) {
      const n = stack.pop();
      if (n.type === 'AssignmentExpression' && n.left.type === 'Identifier') this.#assigned.add(n.left.name);
      if (n.type === 'AssignmentExpression' && n.left.type === 'MemberExpression' && /^(?:globalThis|global)$/.test(n.left.object.name)) {
        this.#madeGlobal.add(memberName(n.left) ?? '');
      }
      if (n.type === 'UpdateExpression' && n.argument.type === 'Identifier') this.#assigned.add(n.argument.name);
      for (const c of children(n)) stack.push(c);
    }
  }

  /** Declares names before the walk, because functions and `var` can be used above the line that defines them. */
  #hoist(body: Node[], scope: Scope, functionTop: boolean): void {
    for (const s of body) this.#declare(s, scope);
    if (functionTop) for (const s of body) this.#hoistVars(s, scope);
  }

  #declare(s: Node, scope: Scope): void {
    if (!s) return;
    if (s.type === 'ExportNamedDeclaration' || s.type === 'ExportDefaultDeclaration') s = s.declaration;
    if (!s) return;
    if (s.type === 'FunctionDeclaration' && s.id) scope.names.set(s.id.name, { t: 'function', node: s });
    else if (s.type === 'ClassDeclaration' && s.id) scope.names.set(s.id.name, { t: 'other' });
    else if (s.type === 'VariableDeclaration') for (const d of s.declarations) this.#declareVariable(d, scope);
    else if (s.type === 'ImportDeclaration') {
      const text = String(s.source.value);
      for (const x of s.specifiers) {
        const name =
          x.type === 'ImportNamespaceSpecifier' ? '*'
          : x.type === 'ImportDefaultSpecifier' ? 'default'
          : (x.imported.name ?? String(x.imported.value));
        scope.names.set(x.local.name, { t: 'import', ref: { text, mode: 'import', name } });
      }
    }
  }

  #hoistVars(n: Node, scope: Scope): void {
    if (!n || FUNCTIONS.has(n.type) || n.type === 'ClassBody' || n.type.endsWith('Expression')) return;
    if (n.type === 'VariableDeclaration' && n.kind === 'var') {
      for (const d of n.declarations) if (!allDeclared(d.id, scope)) this.#declareVariable(d, scope);
      return;
    }
    for (const c of children(n)) this.#hoistVars(c, scope);
  }

  #declareVariable(d: Node, scope: Scope): void {
    if (d.id.type === 'Identifier') {
      const fixed = !this.#assigned.has(d.id.name);
      scope.names.set(d.id.name, d.init ? { t: 'value', init: d.init, scope, prop: null, fixed } : { t: 'other' });
      return;
    }
    if (d.id.type === 'ObjectPattern' && d.init) {
      for (const p of d.id.properties) {
        const local = p.type === 'Property' ? (p.value.type === 'AssignmentPattern' ? p.value.left : p.value) : null;
        if (local?.type === 'Identifier' && !p.computed) {
          const prop = p.key.name ?? String(p.key.value);
          scope.names.set(local.name, { t: 'value', init: d.init, scope, prop, fixed: !this.#assigned.has(local.name) });
        } else for (const name of patternNames(p)) scope.names.set(name, { t: 'other' });
      }
      return;
    }
    for (const name of patternNames(d.id)) scope.names.set(name, { t: 'other' });
  }

  // --- a tiny evaluator -------------------------------------------------------------------------------------------

  /** The value of an expression when it is certain on the target, otherwise null. */
  #known(n: Node, scope: Scope): Known | null {
    if (!n || this.#depth > 40) return null;
    this.#depth++;
    try {
      const k = this.#evaluate(n, scope);
      return k && typeof k.v === 'string' && k.v.length > MAX_STRING ? null : k;
    } finally {
      this.#depth--;
    }
  }

  #evaluate(n: Node, scope: Scope): Known | null {
    switch (n.type) {
      case 'Literal':
        return n.regex || n.bigint ? null : { v: n.value };
      case 'TemplateLiteral': {
        let s = '';
        for (let i = 0; i < n.quasis.length; i++) {
          s += n.quasis[i].value.cooked ?? '';
          if (i < n.expressions.length) {
            const k = this.#known(n.expressions[i], scope);
            if (!k || s.length > MAX_STRING) return null;
            s += String(k.v);
          }
        }
        return { v: s };
      }
      case 'Identifier':
        return this.#knownName(n.name, scope);
      case 'UnaryExpression': {
        if (n.operator === 'typeof') return this.#knownTypeof(n.argument, scope);
        const k = this.#known(n.argument, scope);
        if (n.operator === 'void') return { v: undefined };
        return k && n.operator === '!' ? { v: !k.v } : null;
      }
      case 'BinaryExpression': {
        const a = this.#known(n.left, scope);
        const b = a && this.#known(n.right, scope);
        if (!a || !b) return null;
        switch (n.operator) {
          case '+':
            return typeof a.v === 'string' || typeof b.v === 'string' ? { v: String(a.v) + String(b.v) } : null;
          case '===':
            return { v: a.v === b.v };
          case '!==':
            return { v: a.v !== b.v };
          case '==':
            return { v: a.v == b.v }; // eslint-disable-line eqeqeq
          case '!=':
            return { v: a.v != b.v }; // eslint-disable-line eqeqeq
          default:
            return null;
        }
      }
      case 'LogicalExpression': {
        const a = this.#known(n.left, scope);
        if (a) {
          const stop = n.operator === '&&' ? !a.v : n.operator === '||' ? !!a.v : a.v !== null && a.v !== undefined;
          return stop ? a : this.#known(n.right, scope);
        }
        const b = this.#known(n.right, scope);
        // `unknown && false` is falsy and `unknown || true` is truthy, whatever the left side is.
        if (b && n.operator === '&&' && !b.v) return { v: false };
        if (b && n.operator === '||' && b.v === true) return { v: true };
        return null;
      }
      case 'ConditionalExpression': {
        const t = this.#known(n.test, scope);
        return t ? this.#known(t.v ? n.consequent : n.alternate, scope) : null;
      }
      case 'SequenceExpression':
        return this.#known(n.expressions.at(-1), scope);
      case 'ChainExpression':
        return this.#known(n.expression, scope);
      case 'MemberExpression':
        return this.#knownMember(n, scope);
      case 'CallExpression':
        return this.#knownCall(n, scope);
      case 'NewExpression': {
        // new URL("./x.js", import.meta.url)
        if (n.callee.type !== 'Identifier' || n.callee.name !== 'URL' || n.arguments.length !== 2) return null;
        if (!this.#isThisFile(n.arguments[1], scope)) return null;
        const k = this.#known(n.arguments[0], scope);
        return typeof k?.v === 'string' && /^\.{1,2}\//.test(k.v) ? { v: `${DIR}/${k.v}` } : null;
      }
      default:
        return null;
    }
  }

  #knownName(name: string, scope: Scope): Known | null {
    const b = scope.find(name);
    if (!b) {
      if (name === 'undefined') return { v: undefined };
      if (name === '__dirname' && this.#cjs) return { v: DIR };
      return null;
    }
    if (b.t !== 'value' || !b.fixed) return null;
    if (b.memo === 'busy') return null;
    if (b.memo === undefined) {
      b.memo = 'busy';
      b.memo = b.prop === null ? this.#known(b.init, b.scope) : this.#knownProperty(b.init, b.prop, b.scope);
    }
    return b.memo as Known | null;
  }

  #knownMember(n: Node, scope: Scope): Known | null {
    const prop = memberName(n);
    if (prop === null) return null;
    if (n.object.type === 'MetaProperty') return prop === 'dirname' ? { v: DIR } : null;
    return this.#knownProperty(n.object, prop, scope);
  }

  #knownProperty(object: Node, prop: string, scope: Scope): Known | null {
    if (this.#isGlobalObject(object, 'process', scope)) {
      if (prop === 'platform') return { v: this.#target.os };
      if (prop === 'arch') return { v: this.#target.cpu };
      if (prop === 'browser') return { v: undefined };
      return null;
    }
    if (object.type === 'MemberExpression' && memberName(object) === 'versions') {
      if (this.#isGlobalObject(object.object, 'process', scope) && /^(?:electron|bun|deno|nw)$/.test(prop)) return { v: undefined };
    }
    if (prop === 'href') {
      const k = this.#known(object, scope);
      if (typeof k?.v === 'string' && k.v.startsWith(DIR)) return k;
    }
    return null;
  }

  #knownCall(n: Node, scope: Scope): Known | null {
    const ref = this.#importRef(n.callee, scope);
    const module = ref?.text.replace(/^node:/, '');
    if (module === 'os' && n.arguments.length === 0) {
      if (ref!.name === 'platform') return { v: this.#target.os };
      if (ref!.name === 'arch') return { v: this.#target.cpu };
    }
    if (module === 'path' && (ref!.name === 'join' || ref!.name === 'resolve')) {
      const parts: string[] = [];
      for (const a of n.arguments) {
        const k = this.#known(a, scope);
        if (typeof k?.v !== 'string') return null;
        parts.push(k.v);
      }
      if (parts[0]?.startsWith(DIR) && !parts.slice(1).some((p) => p.startsWith('/') || p.includes(DIR))) {
        return { v: parts.join('/') };
      }
    }
    if (module === 'url' && ref!.name === 'pathToFileURL') {
      const k = this.#known(n.arguments[0], scope);
      return typeof k?.v === 'string' && k.v.startsWith(DIR) ? k : null;
    }
    // ["linux", "darwin"].includes(process.platform)
    if (n.callee.type === 'MemberExpression' && memberName(n.callee) === 'includes' && n.callee.object.type === 'ArrayExpression') {
      const wanted = this.#known(n.arguments[0], scope);
      if (!wanted) return null;
      const items = n.callee.object.elements.map((e: Node) => (e ? this.#known(e, scope) : null));
      return items.every(Boolean) ? { v: items.some((k: Known) => k.v === wanted.v) } : null;
    }
    return null;
  }

  #knownTypeof(n: Node, scope: Scope): Known | null {
    if (n.type === 'Identifier' && !scope.find(n.name)) {
      if (n.name === 'require') return { v: this.#cjs ? 'function' : 'undefined' };
      if (n.name === 'module' || n.name === 'exports') return { v: this.#cjs ? 'object' : 'undefined' };
      if (n.name === '__dirname' || n.name === '__filename') return { v: this.#cjs ? 'string' : 'undefined' };
      if (n.name === 'process' || n.name === 'global' || n.name === 'globalThis') return { v: 'object' };
      if (UNDEFINED_IN_NODE.has(n.name)) return { v: 'undefined' };
      return null;
    }
    if (n.type === 'MemberExpression' && this.#cjs) {
      if (n.object.type === 'Identifier' && n.object.name === 'module' && !scope.find('module')) {
        if (memberName(n) === 'exports') return { v: 'object' };
      }
    }
    const k = this.#known(n, scope);
    return k ? { v: k.v === null ? 'object' : typeof k.v } : null;
  }

  #isGlobalObject(n: Node, name: string, scope: Scope): boolean {
    if (n.type === 'Identifier' && n.name === name && !scope.find(name)) return true;
    if (n.type === 'MemberExpression' && memberName(n) === name && n.object.type === 'Identifier') {
      return /^(?:globalThis|global)$/.test(n.object.name) && !scope.find(n.object.name);
    }
    const ref = this.#importRef(n, scope);
    return ref !== null && ref.text.replace(/^node:/, '') === name && (ref.name === '*' || ref.name === 'default');
  }

  /** An expression that means "this file", as given to createRequire. */
  #isThisFile(n: Node, scope: Scope, depth = 0): boolean {
    if (!n || depth > 8) return false;
    if (n.type === 'Identifier') {
      const b = scope.find(n.name);
      if (!b) return n.name === '__filename' && this.#cjs;
      return b.t === 'value' && b.fixed && b.prop === null && this.#isThisFile(b.init, b.scope, depth + 1);
    }
    if (n.type === 'MemberExpression') {
      const prop = memberName(n);
      if (n.object.type === 'MetaProperty') return prop === 'url' || prop === 'filename';
      return prop === 'href' && this.#isThisFile(n.object, scope, depth + 1);
    }
    if (n.type === 'CallExpression') {
      const ref = this.#importRef(n.callee, scope);
      if (ref?.name === 'pathToFileURL' || ref?.name === 'fileURLToPath') return this.#isThisFile(n.arguments[0], scope, depth + 1);
      return false;
    }
    if (n.type === 'ConditionalExpression') {
      const t = this.#known(n.test, scope);
      if (t) return this.#isThisFile(t.v ? n.consequent : n.alternate, scope, depth + 1);
      return this.#isThisFile(n.consequent, scope, depth + 1) || this.#isThisFile(n.alternate, scope, depth + 1);
    }
    if (n.type === 'LogicalExpression') {
      return this.#isThisFile(n.left, scope, depth + 1) || this.#isThisFile(n.right, scope, depth + 1);
    }
    const k = this.#known(n, scope); // __dirname + "/"
    return typeof k?.v === 'string' && /^\u0001dir\/+[^/]*$/.test(k.v);
  }

  // --- what does this expression refer to? ------------------------------------------------------------------------

  /** Is this expression Node's `require`? 'other' means a require with a base folder willboot can't tell. */
  #requireKind(n: Node, scope: Scope, depth = 0): 'here' | 'other' | null {
    if (!n || depth > 8) return null;
    switch (n.type) {
      case 'Identifier': {
        const b = scope.find(n.name);
        if (!b) return n.name === 'require' && this.#cjs ? 'here' : null;
        if (b.t !== 'value' || b.prop !== null) return null;
        const direct = this.#requireKind(b.init, b.scope, depth + 1);
        if (direct) return direct;
        // The shim that esbuild puts at the top of a bundle.
        return /^__require\d*$/.test(n.name) ? this.#requireKind({ type: 'Identifier', name: 'require' }, b.scope, depth + 1) : null;
      }
      case 'MemberExpression':
        return this.#cjs && memberName(n) === 'require' && n.object.type === 'Identifier' && n.object.name === 'module' && !scope.find('module')
          ? 'here'
          : null;
      case 'CallExpression': {
        if (this.#isCreateRequire(n.callee, scope)) return this.#isThisFile(n.arguments[0], scope) ? 'here' : 'other';
        const evals = n.callee.type === 'Identifier' && n.callee.name === 'eval' && n.arguments[0]?.value === 'require';
        return evals && this.#cjs ? 'here' : null;
      }
      case 'ConditionalExpression': {
        const t = this.#known(n.test, scope);
        if (t) return this.#requireKind(t.v ? n.consequent : n.alternate, scope, depth + 1);
        return this.#requireKind(n.consequent, scope, depth + 1) ?? this.#requireKind(n.alternate, scope, depth + 1);
      }
      case 'LogicalExpression':
        return this.#requireKind(n.left, scope, depth + 1) ?? this.#requireKind(n.right, scope, depth + 1);
      case 'SequenceExpression':
        return this.#requireKind(n.expressions.at(-1), scope, depth + 1);
      default:
        return null;
    }
  }

  #isCreateRequire(callee: Node, scope: Scope): boolean {
    const ref = this.#importRef(callee, scope);
    return ref !== null && /^(?:node:)?module$/.test(ref.text) && /^createRequire(?:FromPath)?$/.test(ref.name);
  }

  /** Follows an expression back to the import it came from: `lib_1.helper` is `helper` of "./lib". */
  #importRef(n: Node, scope: Scope, depth = 0): ReExport | null {
    if (!n || depth > 8) return null;
    switch (n.type) {
      case 'Identifier': {
        const b = scope.find(n.name);
        if (!b) return null;
        if (b.t === 'import') return b.ref;
        if (b.t !== 'value') return null;
        const ref = this.#importRef(b.init, b.scope, depth + 1);
        return b.prop === null ? ref : property(ref, b.prop);
      }
      case 'MemberExpression': {
        const prop = memberName(n);
        return prop === null ? null : property(this.#importRef(n.object, scope, depth + 1), prop);
      }
      case 'SequenceExpression':
        return this.#importRef(n.expressions.at(-1), scope, depth + 1);
      case 'ChainExpression':
        return this.#importRef(n.expression, scope, depth + 1);
      case 'AwaitExpression':
        return this.#importRef(n.argument, scope, depth + 1);
      case 'ImportExpression': {
        const k = this.#known(n.source, scope);
        return typeof k?.v === 'string' ? { text: toText(k.v), mode: 'import', name: '*' } : null;
      }
      case 'CallExpression': {
        const first = n.arguments[0];
        if (!first) return null;
        if (this.#requireKind(n.callee, scope, depth + 1) === 'here') {
          const k = this.#known(first, scope);
          return typeof k?.v === 'string' ? { text: toText(k.v), mode: 'require', name: '*' } : null;
        }
        const callee = lastName(n.callee);
        return callee !== null && INTEROP.test(callee) ? this.#importRef(first, scope, depth + 1) : null;
      }
      default:
        return null;
    }
  }

  /** The function in this file that an expression names, if any. */
  #localFunction(n: Node, scope: Scope, depth = 0): Node | null {
    if (!n || depth > 5) return null;
    if (FUNCTIONS.has(n.type)) return n;
    if (n.type === 'SequenceExpression') return this.#localFunction(n.expressions.at(-1), scope, depth + 1);
    if (n.type !== 'Identifier') return null;
    const b = scope.find(n.name);
    if (b?.t === 'function') return b.node;
    return b?.t === 'value' && b.prop === null ? this.#localFunction(b.init, b.scope, depth + 1) : null;
  }

  // --- does this code always fail? --------------------------------------------------------------------------------

  /** How a list of statements ends: it always fails, it may finish normally early, or it carries on. */
  #flow(body: Node[], scope: Scope, error: string | null, depth = 0): 'fails' | 'leaves' | 'goes-on' {
    if (depth > 12) return 'goes-on';
    for (const s of body) {
      const r = this.#flowOne(s, scope, error, depth);
      if (r !== 'goes-on') return r;
    }
    return 'goes-on';
  }

  #flowOne(s: Node, scope: Scope, error: string | null, depth: number): 'fails' | 'leaves' | 'goes-on' {
    if (!s) return 'goes-on';
    switch (s.type) {
      case 'ThrowStatement':
        return 'fails';
      case 'ReturnStatement':
        return s.argument && this.#alwaysFails(s.argument, scope, depth) ? 'fails' : 'leaves';
      case 'BreakStatement':
      case 'ContinueStatement':
        return 'leaves';
      case 'ExpressionStatement':
        return this.#alwaysFails(s.expression, scope, depth) ? 'fails' : 'goes-on';
      case 'BlockStatement':
        return this.#flow(s.body, scope, error, depth + 1);
      case 'LabeledStatement':
        return this.#flowOne(s.body, scope, error, depth + 1);
      case 'IfStatement': {
        const t = this.#errorTest(s.test, scope, error);
        if (t !== null) return this.#flowOne(t ? s.consequent : s.alternate, scope, error, depth + 1);
        const a = this.#flowOne(s.consequent, scope, error, depth + 1);
        const b = this.#flowOne(s.alternate, scope, error, depth + 1);
        if (a === 'fails' && b === 'fails') return 'fails';
        return a === 'leaves' || b === 'leaves' ? 'leaves' : 'goes-on';
      }
      case 'TryStatement': {
        if (s.finalizer && this.#flow(s.finalizer.body, scope, error, depth + 1) === 'fails') return 'fails';
        const a = this.#flow(s.block.body, scope, error, depth + 1);
        return a === 'fails' && s.handler ? this.#flow(s.handler.body.body, scope, error, depth + 1) : a;
      }
      default:
        return 'goes-on';
    }
  }

  #alwaysFails(n: Node, scope: Scope, depth: number): boolean {
    if (n.type === 'AssignmentExpression') {
      // process.exitCode = 1 means the program reports failure, even if it ends politely
      const left = n.left;
      return left.type === 'MemberExpression' && memberName(left) === 'exitCode' && this.#isGlobalObject(left.object, 'process', scope) && this.#known(n.right, scope)?.v !== 0;
    }
    if (n.type !== 'CallExpression') return false;
    if (n.callee.type === 'MemberExpression') {
      const prop = memberName(n.callee);
      if ((prop === 'exit' || prop === 'abort') && this.#isGlobalObject(n.callee.object, 'process', scope)) return true;
      return prop === 'reject' && n.callee.object.type === 'Identifier' && n.callee.object.name === 'Promise';
    }
    const fn = depth < 3 ? this.#localFunction(n.callee, scope) : null;
    return fn !== null && !fn.async && fn.body.type === 'BlockStatement' && this.#flow(fn.body.body, scope, null, depth + 3) === 'fails';
  }

  /** Decides `error.code === "MODULE_NOT_FOUND"` and friends, assuming that the import was not found. */
  #errorTest(n: Node, scope: Scope, error: string | null): boolean | null {
    if (n.type === 'UnaryExpression' && n.operator === '!') {
      const t = this.#errorTest(n.argument, scope, error);
      return t === null ? null : !t;
    }
    if (n.type === 'LogicalExpression' && n.operator !== '??') {
      const a = this.#errorTest(n.left, scope, error);
      const b = this.#errorTest(n.right, scope, error);
      const decisive = n.operator === '||';
      if (a === decisive || b === decisive) return decisive;
      return a === null || b === null ? null : !decisive;
    }
    if (n.type === 'BinaryExpression' && /^[!=]==?$/.test(n.operator)) {
      const pair: [Node, Node][] = [[n.left, n.right], [n.right, n.left]];
      for (const [a, b] of pair) {
        const side = a.type === 'ChainExpression' ? a.expression : a;
        if (side.type !== 'MemberExpression' || memberName(side) !== 'code' || typeof b.value !== 'string') continue;
        if (error === null || side.object.type !== 'Identifier' || side.object.name !== error) continue;
        return NOT_FOUND_CODES.has(b.value) === n.operator.startsWith('=');
      }
    }
    if (n.type === 'Identifier' && n.name === error) return true;
    const k = this.#known(n, scope);
    return k ? !!k.v : null;
  }

  #recovers(handler: Node, scope: Scope): boolean {
    const error = handler.param?.type === 'Identifier' ? handler.param.name : null;
    return this.#flow(handler.body.body, scope, error) !== 'fails';
  }

  /** Judges the function given to `.catch(...)`. */
  #promiseHandler(n: Node | undefined, scope: Scope): { net: boolean; logOnly: boolean } {
    if (!n || (n.type === 'Literal' && n.value === null) || (n.type === 'Identifier' && n.name === 'undefined')) return { net: false, logOnly: false };
    if (n.type === 'MemberExpression' && n.object.type === 'Identifier') {
      return { net: true, logOnly: n.object.name === 'console' };
    }
    const fn = this.#localFunction(n, scope);
    if (!fn) return { net: true, logOnly: false };
    if (fn.body.type !== 'BlockStatement') {
      return { net: !this.#alwaysFails(fn.body, scope, 0), logOnly: isLogCall(fn.body) };
    }
    const error = fn.params[0]?.type === 'Identifier' ? fn.params[0].name : null;
    const body: Node[] = fn.body.body;
    const logOnly = body.length > 0 && body.every((s) => s.type === 'ExpressionStatement' && isLogCall(s.expression));
    return { net: this.#flow(body, scope, error) !== 'fails', logOnly };
  }

  // --- the walk ---------------------------------------------------------------------------------------------------

  #statements(body: Node[], ctx: Context): void {
    for (const s of body) {
      const before = this.#pending.length;
      this.#visit(s, ctx);
      // `try { return require("a") } catch {}` makes everything after it a fallback for "a"
      if (s.type === 'TryStatement' && s.handler && this.#pending.length > before && ctx.fn) {
        if (this.#flow(s.block.body, ctx.scope, null) === 'leaves' && this.#recovers(s.handler, ctx.scope)) {
          const group = range(before, this.#pending.length).filter((i) => this.#pending[i]!.fn === ctx.fn);
          if (group.length) ctx = { ...ctx, fallbackOf: [...(ctx.fallbackOf ?? []), group] };
        }
      }
    }
  }

  #visit(n: Node, ctx: Context): void {
    if (!n) return;
    if (FUNCTIONS.has(n.type)) return this.#function(n, ctx, null);
    switch (n.type) {
      case 'BlockStatement':
      case 'StaticBlock': {
        const scope = new Scope(ctx.scope);
        this.#hoist(n.body, scope, n.type === 'StaticBlock');
        return this.#statements(n.body, { ...ctx, scope });
      }
      case 'ImportDeclaration': {
        const fact = this.#add(n, String(n.source.value), 'import', 'import', ctx);
        const names = n.specifiers
          .filter((x: Node) => x.type !== 'ImportNamespaceSpecifier')
          .map((x: Node) => (x.type === 'ImportDefaultSpecifier' ? 'default' : nameOf(x.imported)));
        return asks(fact, names, n.attributes);
      }
      case 'ExportAllDeclaration': {
        const text = String(n.source.value);
        asks(this.#add(n, text, 'export-from', 'import', ctx), [], n.attributes);
        if (n.exported) this.#facts.exports.push(nameOf(n.exported));
        else this.#facts.stars.push({ text, mode: 'import' });
        return;
      }
      case 'ExportNamedDeclaration':
        return this.#exportNamed(n, ctx);
      case 'ExportDefaultDeclaration':
        this.#exported.push({ name: 'default', value: n.declaration, scope: ctx.scope });
        this.#facts.exports.push('default');
        return this.#visit(n.declaration, ctx);
      case 'ImportExpression':
        this.#load(n, n.source, 'dynamic-import', 'import', ctx, dynamicAttribute(n.options));
        this.#visit(n.options, { ...ctx, loose: false });
        return this.#visit(n.source, { ...ctx, loose: false });
      case 'AwaitExpression':
        if (!ctx.fn) this.#facts.topLevelAwait ||= !this.#cjs;
        return this.#visit(n.argument, { ...ctx, loose: false, awaited: !ctx.fn, promiseNet: ctx.promiseNet || ctx.tryNet });
      case 'ForOfStatement':
      case 'ForInStatement':
      case 'ForStatement':
      case 'WhileStatement':
      case 'DoWhileStatement':
        return this.#loop(n, ctx);
      case 'ReturnStatement':
      case 'ExpressionStatement':
        return this.#visit(n.argument ?? n.expression, { ...ctx, loose: true });
      case 'TryStatement':
        return this.#try(n, ctx);
      case 'IfStatement':
      case 'ConditionalExpression':
        return this.#branch(n, ctx);
      case 'LogicalExpression': {
        this.#visit(n.left, { ...ctx, loose: false });
        const k = this.#known(n.left, ctx.scope);
        if (!k) return this.#visit(n.right, this.#under(n.left, ctx));
        const stop = n.operator === '&&' ? !k.v : n.operator === '||' ? !!k.v : k.v !== null && k.v !== undefined;
        return stop ? undefined : this.#visit(n.right, ctx);
      }
      case 'SwitchStatement':
        return this.#switch(n, ctx);
      case 'AssignmentExpression':
        this.#assignment(n, ctx);
        if (n.left.type !== 'Identifier') this.#visit(n.left, ctx);
        if (FUNCTIONS.has(n.right.type)) {
          const name = n.left.type === 'MemberExpression' ? memberName(n.left) : null;
          return this.#function(n.right, ctx, name);
        }
        return this.#visit(n.right, { ...ctx, loose: false, conditional: ctx.conditional || /^(?:&&|\|\||\?\?)=$/.test(n.operator) });
      case 'VariableDeclaration':
        if (n.kind === 'await using' && !ctx.fn) this.#facts.topLevelAwait ||= !this.#cjs;
        for (const d of n.declarations) this.#visit(d, ctx);
        return;
      case 'VariableDeclarator':
        if (n.id.type !== 'Identifier') this.#visit(n.id, { ...ctx, loose: false }); // const { a = require("x") } = y
        return this.#visit(n.init, { ...ctx, loose: false });
      case 'AssignmentPattern':
        this.#visit(n.left, ctx);
        return this.#visit(n.right, { ...ctx, loose: false, conditional: true });
      case 'Identifier':
        return this.#commonjsGlobal(n, ctx);
      case 'UnaryExpression':
        // `typeof require` is safe even where require doesn't exist
        return n.operator === 'typeof' && n.argument.type === 'Identifier' ? undefined : this.#visit(n.argument, ctx);
      case 'MemberExpression':
        this.#visit(n.object, ctx);
        return n.computed ? this.#visit(n.property, ctx) : undefined;
      case 'MetaProperty':
      case 'BreakStatement':
      case 'ContinueStatement':
        return;
      case 'LabeledStatement':
        return this.#visit(n.body, ctx);
      case 'ClassDeclaration':
      case 'ClassExpression':
        this.#visit(n.superClass, ctx);
        return this.#visit(n.body, ctx);
      case 'Property':
      case 'MethodDefinition':
        if (n.computed) this.#visit(n.key, ctx);
        if (n.value && FUNCTIONS.has(n.value.type)) return this.#function(n.value, ctx, n.key.name ?? String(n.key.value));
        return this.#visit(n.value, { ...ctx, loose: false });
      case 'PropertyDefinition':
        if (n.computed) this.#visit(n.key, ctx);
        if (n.value && FUNCTIONS.has(n.value.type)) return this.#function(n.value, ctx, n.key.name ?? null);
        return this.#visit(n.value, n.static ? { ...ctx, loose: false } : { ...ctx, loose: false, lazy: true, fn: n, tryNet: false, promiseNet: false, helper: null });
      case 'NewExpression':
        return this.#new(n, ctx);
      case 'CallExpression':
        return this.#call(n, ctx);
      default:
        for (const c of children(n)) this.#visit(c, ctx);
    }
  }

  /** `require` in an ES module is a ReferenceError. Kept once per file, at the place where it is most certain. */
  #commonjsGlobal(n: Node, ctx: Context): void {
    if (this.#cjs || !COMMONJS_ONLY.has(n.name) || this.#madeGlobal.has(n.name) || ctx.scope.find(n.name)) return;
    if (ctx.tryNet || ctx.promiseNet) return;
    const strength = ctx.lazy || ctx.conditional ? 2 : 3;
    const old = this.#commonjs.get(n.name);
    if (!old) this.#commonjs.set(n.name, this.#add(n, n.name, 'commonjs-global', 'require', ctx));
    else if (strength > old.strength) Object.assign(old, { strength, line: this.#line(n) });
  }

  #loop(n: Node, ctx: Context): void {
    if (n.type === 'ForOfStatement' && n.await && !ctx.fn) this.#facts.topLevelAwait = true;
    const scope = new Scope(ctx.scope);
    for (const head of [n.init, n.left]) if (head?.type === 'VariableDeclaration') for (const d of head.declarations) for (const x of patternNames(d.id)) scope.names.set(x, { t: 'other' });
    const inner = { ...ctx, scope };
    for (const c of children(n)) this.#visit(c, c === n.body ? { ...inner, conditional: true } : inner);
  }

  /** Code that runs only if `test` allows it. */
  #under(test: Node, ctx: Context): Context {
    return { ...ctx, conditional: true, gate: { test, scope: ctx.scope, up: ctx.gate } };
  }

  #envGated(gate: Gate | null): boolean {
    for (let g = gate; g; g = g.up) if ((g.about ??= this.#aboutEnvironment(g.test, g.scope))) return true;
    return false;
  }

  #aboutEnvironment(test: Node, scope: Scope, depth = 0): boolean {
    const stack: Node[] = [test];
    for (let steps = 0; stack.length && steps < 60; steps++) {
      const n = stack.pop();
      if (n.type === 'MemberExpression' && memberName(n) === 'env' && this.#isGlobalObject(n.object, 'process', scope)) return true;
      if (n.type === 'Identifier') {
        if (ENV_NAME.test(n.name)) return true;
        const b = depth < 3 ? scope.find(n.name) : null;
        if (b?.t === 'value' && this.#aboutEnvironment(b.init, b.scope, depth + 1)) return true;
      }
      for (const c of children(n)) stack.push(c);
    }
    return false;
  }

  #branch(n: Node, ctx: Context): void {
    this.#visit(n.test, { ...ctx, loose: false });
    const k = this.#known(n.test, ctx.scope);
    if (k) return this.#visit(k.v ? n.consequent : n.alternate, ctx);
    const inner = this.#under(n.test, ctx);
    this.#visit(n.consequent, inner);
    this.#visit(n.alternate, inner);
  }

  #switch(n: Node, ctx: Context): void {
    this.#visit(n.discriminant, ctx);
    const scope = new Scope(ctx.scope);
    this.#hoist(n.cases.flatMap((c: Node) => c.consequent), scope, false);
    const value = this.#known(n.discriminant, ctx.scope);
    const tests = n.cases.map((c: Node) => (c.test ? this.#known(c.test, ctx.scope) : 'default'));
    if (value && tests.every(Boolean)) {
      let i = tests.findIndex((t: Known | 'default') => t !== 'default' && t.v === value.v);
      if (i === -1) i = tests.indexOf('default');
      for (; i !== -1 && i < n.cases.length; i++) {
        this.#statements(n.cases[i].consequent, { ...ctx, scope });
        if (this.#flow(n.cases[i].consequent, scope, null) !== 'goes-on') return;
      }
      return;
    }
    const inner = { ...this.#under(n.discriminant, ctx), scope };
    for (const c of n.cases) {
      if (c.test) this.#visit(c.test, inner);
      this.#statements(c.consequent, inner);
    }
  }

  #try(n: Node, ctx: Context): void {
    const recovers = n.handler !== null && this.#recovers(n.handler, ctx.scope);
    const start = this.#pending.length;
    this.#visit(n.block, recovers ? { ...ctx, tryNet: true, logOnly: false } : ctx);
    const group = range(start, this.#pending.length).filter((i) => this.#pending[i]!.fn === ctx.fn);
    if (n.handler) {
      const scope = new Scope(ctx.scope);
      for (const x of patternNames(n.handler.param)) scope.names.set(x, { t: 'other' });
      this.#visit(n.handler.body, {
        ...ctx,
        scope,
        conditional: true,
        fallbackOf: group.length ? [...(ctx.fallbackOf ?? []), group] : ctx.fallbackOf,
      });
    }
    this.#visit(n.finalizer, ctx);
  }

  /** `name` is set for methods and properties, so `this.name()` can be connected to them. */
  #function(n: Node, ctx: Context, name: string | null, how: Partial<Context> = {}): void {
    if (name !== null) push(this.#methods, name, n);
    const scope = new Scope(ctx.scope);
    if (n.id && n.type === 'FunctionExpression') scope.names.set(n.id.name, { t: 'function', node: n });
    if (n.type !== 'ArrowFunctionExpression') scope.names.set('arguments', { t: 'other' });
    n.params.forEach((p: Node, index: number) => {
      const plain = p.type === 'AssignmentPattern' ? p.left : p;
      if (plain.type === 'Identifier') scope.names.set(plain.name, { t: 'param', fn: n, index });
      else for (const x of patternNames(p)) scope.names.set(x, { t: 'other' });
    });
    const inner: Context = {
      ...ctx,
      scope,
      fn: n,
      lazy: true,
      conditional: false,
      tryNet: false,
      promiseNet: false,
      logOnly: false,
      loose: false,
      awaited: false,
      helper: null,
      ...how,
    };
    for (const p of n.params) this.#visit(p, inner);
    if (n.body.type === 'BlockStatement') {
      this.#hoist(n.body.body, scope, true);
      this.#statements(n.body.body, inner);
    } else this.#visit(n.body, { ...inner, loose: true });
  }

  #new(n: Node, ctx: Context): void {
    const ref = this.#importRef(n.callee, ctx.scope);
    if (ref?.name === 'Worker' && /^(?:node:)?worker_threads$/.test(ref.text)) this.#startsFile(n, n.arguments[0], ctx);
    this.#visit(n.callee, ctx);
    const promise = n.callee.type === 'Identifier' && n.callee.name === 'Promise';
    for (const a of n.arguments) {
      if (promise && FUNCTIONS.has(a.type)) {
        // The executor runs at once, and a throw inside it rejects the promise.
        this.#function(a, ctx, null, { fn: ctx.fn, lazy: ctx.lazy, conditional: ctx.conditional, tryNet: ctx.promiseNet, promiseNet: ctx.promiseNet, logOnly: ctx.logOnly });
      } else this.#visit(a, { ...ctx, loose: false });
    }
  }

  /** Worker threads and child processes start a new file. Only paths built from this file's folder are certain. */
  #startsFile(at: Node, arg: Node | undefined, ctx: Context): void {
    const k = arg ? this.#known(arg, ctx.scope) : null;
    if (typeof k?.v === 'string' && k.v.startsWith(DIR)) {
      this.#add(at, toText(k.v), 'worker', 'require', { ...ctx, conditional: true });
    }
  }

  #call(n: Node, ctx: Context): void {
    const { scope } = ctx;
    const callee = n.callee;
    const args: Node[] = n.arguments;

    const kind = this.#requireKind(callee, scope);
    if (kind && args.length) {
      if (kind === 'here') this.#load(n, args[0], 'require', 'require', ctx);
      else this.#facts.unknown.push({ line: this.#line(n), reason: 'computed' });
      for (const a of args) this.#visit(a, { ...ctx, loose: false });
      return;
    }

    const method = callee.type === 'MemberExpression' ? memberName(callee) : null;
    if (method === 'resolve' && args.length) {
      if (callee.object.type === 'MetaProperty') {
        const k = this.#known(args[0], scope);
        if (typeof k?.v === 'string' && !/^[./]|^\u0001/.test(k.v)) this.#add(n, k.v, 'resolve-only', 'import', ctx);
      } else {
        const base = this.#requireKind(callee.object, scope);
        if (base === 'here' && args.length === 1) this.#load(n, args[0], 'resolve-only', 'require', ctx);
        else if (base) this.#facts.unknown.push({ line: this.#line(n), reason: 'computed' });
      }
    }

    if (method !== null && CHAIN.has(method)) return this.#promiseChain(n, method, ctx);

    // Functions that run on the spot: (function () {})(), (() => {})(), (function () {}).call(this)
    const direct = FUNCTIONS.has(callee.type) ? callee : (method === 'call' || method === 'apply') && FUNCTIONS.has(callee.object.type) ? callee.object : null;
    if (direct) {
      for (const a of args) this.#visit(a, { ...ctx, loose: false });
      this.#function(direct, ctx, null, direct.async
        ? { promiseNet: ctx.promiseNet, tryNet: ctx.promiseNet, logOnly: ctx.logOnly, fallbackOf: ctx.fallbackOf }
        : { fn: ctx.fn, lazy: ctx.lazy, conditional: ctx.conditional, tryNet: ctx.tryNet, promiseNet: ctx.promiseNet, logOnly: ctx.logOnly, helper: ctx.helper });
      return;
    }

    const ref = this.#importRef(callee, scope);
    if (ref) this.#knownPackages(n, ref, ctx);
    this.#recordCall(n, ctx, ref);

    this.#visit(callee, { ...ctx, loose: false });
    args.forEach((a, index) => {
      if (!FUNCTIONS.has(a.type)) return this.#visit(a, { ...ctx, loose: false });
      if (method !== null && SYNC_CALLBACKS.has(method)) {
        return this.#function(a, ctx, null, { fn: ctx.fn, lazy: ctx.lazy, conditional: true, tryNet: ctx.tryNet, promiseNet: ctx.promiseNet, helper: ctx.helper });
      }
      this.#function(a, ctx, null, { helper: { callee, arg: index, scope } });
    });
  }

  #promiseChain(n: Node, method: string, ctx: Context): void {
    const args: Node[] = n.arguments;
    const handler = method === 'catch' ? args[0] : method === 'then' ? args[1] : undefined;
    const judged = this.#promiseHandler(handler, ctx.scope);
    const start = this.#pending.length;
    this.#visit(n.callee.object, {
      ...ctx,
      loose: judged.net ? false : ctx.loose,
      promiseNet: ctx.promiseNet || judged.net,
      logOnly: ctx.promiseNet ? ctx.logOnly : judged.net && judged.logOnly && !ctx.fn,
    });
    const group = range(start, this.#pending.length);
    args.forEach((a, index) => {
      if (!FUNCTIONS.has(a.type)) return this.#visit(a, { ...ctx, loose: false });
      const isHandler = method === 'catch' ? index === 0 : method === 'then' && index === 1;
      const net = ctx.promiseNet;
      this.#function(a, ctx, null, {
        promiseNet: net,
        tryNet: net,
        logOnly: ctx.logOnly,
        ...(isHandler && group.length ? { conditional: true, fallbackOf: [...(ctx.fallbackOf ?? []), group] } : {}),
      });
    });
  }

  /** Loaders of native files, child processes and barrel files built by TypeScript. */
  #knownPackages(n: Node, ref: ReExport, ctx: Context): void {
    if (/^(?:node:)?module$/.test(ref.text) && /^register(?:Hooks)?$/.test(ref.name)) this.#facts.hooks = true;
    const whole = ref.name === '*' || ref.name === 'default';
    if (ref.text === 'bindings' && whole) {
      const a = n.arguments[0];
      const object = a?.type === 'ObjectExpression' ? a.properties : null;
      const named = object?.find((p: Node) => p.type === 'Property' && (p.key.name ?? p.key.value) === 'bindings');
      const simple = !object || object.length === (named ? 1 : 0);
      const k = object ? (named ? this.#known(named.value, ctx.scope) : { v: 'bindings.node' }) : a ? this.#known(a, ctx.scope) : { v: 'bindings.node' };
      if (simple && typeof k?.v === 'string') this.#add(n, k.v, 'native-loader', 'require', ctx).loader = 'bindings';
      else this.#facts.unknown.push({ line: this.#line(n), reason: 'computed' });
    } else if (ref.text === 'node-gyp-build' && whole) {
      const k = this.#known(n.arguments[0], ctx.scope);
      if (typeof k?.v === 'string' && k.v.startsWith(DIR)) this.#add(n, toText(k.v), 'native-loader', 'require', ctx).loader = 'node-gyp-build';
      else this.#facts.unknown.push({ line: this.#line(n), reason: 'computed' });
    } else if (ref.name === 'fork' && /^(?:node:)?child_process$/.test(ref.text)) {
      this.#startsFile(n, n.arguments[0], ctx);
    }
  }

  /** Remembers who calls what, and with which net, for the "protected caller" and "helper" rules. */
  #recordCall(n: Node, ctx: Context, ref: ReExport | null): void {
    const { scope } = ctx;
    const guard: Guard = ctx.promiseNet ? 2 : ctx.tryNet ? 1 : 0;
    const call = { guard, logOnly: ctx.logOnly };
    const callee = n.callee.type === 'ChainExpression' ? n.callee.expression : n.callee;
    if (callee.type === 'Identifier') {
      const b = scope.find(callee.name);
      if (b?.t === 'param') return void this.#fnFact(b.fn).calls.push([b.index, guard]);
    }
    const local = this.#localFunction(callee, scope);
    if (local) push(this.#calls, local, call);
    else if (callee.type === 'MemberExpression' && callee.object.type === 'ThisExpression') {
      const name = memberName(callee);
      if (name !== null) push(this.#methodCalls, name, call);
    }
    // __exportStar(require("./x"), exports)
    if (/^_*export_?star$/i.test(lastName(callee) ?? '')) {
      const star = this.#importRef(n.arguments[0], scope);
      if (star) this.#facts.stars.push({ text: star.text, mode: star.mode });
      return;
    }
    if (local || (ref && LOADER_NAME.test(ref.name)) || (!ref && this.#looksLikeLoader(callee))) {
      const args: [number, string][] = [];
      n.arguments.forEach((a: Node, i: number) => {
        const k = a.type === 'Literal' || a.type === 'TemplateLiteral' || a.type === 'Identifier' ? this.#known(a, scope) : null;
        if (typeof k?.v === 'string' && SPECIFIER.test(k.v)) args.push([i, k.v]);
      });
      if (args.length) this.#names.push({ callee, scope, args, ctx, line: this.#line(n) });
    }
  }

  #looksLikeLoader(callee: Node): boolean {
    const name = lastName(callee);
    if (!this.#cjs && callee.type === 'Identifier' && name === 'require') return false; // recorded as a CommonJS global
    return name !== null && STRICT_LOADER_NAME.test(name) && !PLAIN_LOAD.test(name);
  }

  // --- recording --------------------------------------------------------------------------------------------------

  #fnFact(fn: Node): FunctionFact {
    let f = this.#fnFacts.get(fn);
    if (!f) this.#fnFacts.set(fn, (f = { calls: [], loads: [] }));
    return f;
  }

  /** An import whose text still has to be worked out. */
  #load(n: Node, source: Node, kind: ImportKind, mode: Mode, ctx: Context, attribute?: ImportFact['attribute']): void {
    const plain = source?.type === 'Identifier' ? ctx.scope.find(source.name) : null;
    if (plain?.t === 'param') {
      // A helper such as `name => require(name)`. Whoever calls it decides what is loaded.
      const guard: Guard = ctx.promiseNet ? 2 : ctx.tryNet && !(kind === 'dynamic-import' && ctx.loose) ? 1 : 0;
      this.#fnFact(plain.fn).loads.push([plain.index, guard, mode]);
    }
    const k = this.#known(source, ctx.scope);
    if (typeof k?.v === 'string' && !k.v.slice(1).includes('\u0001')) {
      const fact = this.#add(n, toText(k.v), kind, mode, ctx);
      if (attribute) fact.attribute = attribute;
    } else this.#facts.unknown.push({ line: this.#line(n), reason: 'computed' });
  }

  #add(n: Node, text: string, kind: ImportKind, mode: Mode, ctx: Context): ImportFact {
    const promise = kind === 'dynamic-import';
    const net: SafetyNet | null = ctx.promiseNet ? 'promise' : ctx.tryNet && !(promise && ctx.loose) ? 'try' : null;
    const always = !ctx.lazy && !ctx.conditional && !(promise && !ctx.awaited);
    const fact: ImportFact = { text, kind, mode, line: this.#line(n), strength: net ? 1 : always ? 3 : 2 };
    if (net) fact.net = net;
    if (this.#envGated(ctx.gate)) fact.envGated = true;
    if (net === 'promise' && ctx.logOnly) fact.logOnly = true;
    if (ctx.fallbackOf) fact.fallbackOf = ctx.fallbackOf;
    this.#facts.imports.push(fact);
    this.#pending.push({ fact, fn: ctx.fn, promise: promise || !!ctx.fn?.async, caughtHere: net !== null, helper: ctx.helper });
    return fact;
  }

  // --- exports ----------------------------------------------------------------------------------------------------

  #exportNamed(n: Node, ctx: Context): void {
    if (n.source) {
      const text = String(n.source.value);
      asks(this.#add(n, text, 'export-from', 'import', ctx), n.specifiers.map((s: Node) => nameOf(s.local)), n.attributes);
      for (const s of n.specifiers) {
        this.#facts.exports.push(nameOf(s.exported));
        this.#facts.reExports.push([nameOf(s.exported), { text, mode: 'import', name: nameOf(s.local) }]);
      }
      return;
    }
    for (const s of n.specifiers) {
      this.#exported.push({ name: nameOf(s.exported), value: s.local, scope: ctx.scope });
      this.#facts.exports.push(nameOf(s.exported));
    }
    const d = n.declaration;
    if (d?.type === 'VariableDeclaration') for (const v of d.declarations) this.#facts.exports.push(...patternNames(v.id));
    else if (d?.id) this.#facts.exports.push(d.id.name);
    if (d?.type === 'FunctionDeclaration') this.#exported.push({ name: d.id.name, value: d, scope: ctx.scope });
    if (d?.type === 'VariableDeclaration') {
      for (const v of d.declarations) if (v.id.type === 'Identifier') this.#exported.push({ name: v.id.name, value: v.id, scope: ctx.scope });
    }
    this.#visit(d, ctx);
  }

  #assignment(n: Node, ctx: Context): void {
    // require.extensions[".css"] = ... and Module._extensions[".css"] = ...
    if (n.left.type === 'MemberExpression' && n.left.object.type === 'MemberExpression' && /^_?extensions$/.test(memberName(n.left.object) ?? '')) {
      if (memberName(n.left.object) === '_extensions' || this.#requireKind(n.left.object.object, ctx.scope)) this.#facts.hooks = true;
    }
    if (!this.#cjs || n.left.type !== 'MemberExpression') return;
    const prop = memberName(n.left);
    const object = n.left.object;
    if (prop === null) return;
    const isExports = object.type === 'Identifier' && object.name === 'exports' && !ctx.scope.find('exports');
    const isModule = (x: Node) => x.type === 'Identifier' && x.name === 'module' && !ctx.scope.find('module');
    let value = n.right;
    while (value.type === 'AssignmentExpression') value = value.right;
    if (isExports || (object.type === 'MemberExpression' && memberName(object) === 'exports' && isModule(object.object))) {
      this.#exported.push({ name: prop, value, scope: ctx.scope });
    } else if (prop === 'exports' && isModule(object)) {
      if (value.type === 'ObjectExpression') {
        for (const p of value.properties) if (p.type === 'Property' && !p.computed) this.#exported.push({ name: nameOf(p.key), value: p.value, scope: ctx.scope });
      } else this.#exported.push({ name: 'default', value, scope: ctx.scope });
    }
  }

  // --- after the walk ----------------------------------------------------------------------------------------------

  #settle(): void {
    for (const p of this.#pending) {
      if (p.caughtHere) continue;
      if (this.#helperNet(p) || this.#callerNet(p)) p.fact.strength = 1;
    }
    for (const call of this.#names) this.#nameHandedOver(call);
    const seen = new Set<string>();
    for (const { name, value, scope } of this.#exported) {
      const fn = this.#localFunction(value, scope);
      if (fn) {
        if (!seen.has(name)) this.#facts.functions.push([name, this.#fnFacts.get(fn) ?? { calls: [], loads: [] }]);
        seen.add(name);
      } else {
        const ref = this.#importRef(value, scope);
        if (ref) this.#facts.reExports.push([name, ref]);
      }
    }
  }

  /** The import sits in a callback, and the function that receives the callback catches the failure. */
  #helperNet(p: PendingImport): boolean {
    if (!p.helper) return false;
    const { callee, arg, scope } = p.helper;
    const fn = this.#localFunction(callee, scope) ?? this.#ownMethod(callee);
    if (fn) {
      if (!catches(this.#fnFacts.get(fn), arg, p.promise)) return false;
      p.fact.net = 'helper';
      return true;
    }
    const ref = this.#importRef(callee, scope);
    if (ref) p.fact.helper = { ...ref, arg };
    return false;
  }

  #ownMethod(callee: Node): Node | null {
    if (callee.type !== 'MemberExpression' || callee.object.type !== 'ThisExpression') return null;
    const all = this.#methods.get(memberName(callee) ?? '');
    return all?.length === 1 ? all[0]! : null;
  }

  /** `function load() { return require("x") }`, where every call of `load` in this file is protected. */
  #callerNet(p: PendingImport): boolean {
    if (!p.fn) return false;
    let calls = this.#calls.get(p.fn);
    if (!calls) {
      for (const [name, fns] of this.#methods) if (fns.length === 1 && fns[0] === p.fn) calls = this.#methodCalls.get(name);
    }
    if (!calls?.length || !calls.every((c) => c.guard >= (p.promise ? 2 : 1))) return false;
    p.fact.net = 'caller';
    if (calls.every((c) => c.logOnly)) p.fact.logOnly = true;
    return true;
  }

  /** `tryLoad("x")`: the name is written here, but the loading happens in the helper. */
  #nameHandedOver({ callee, scope, args, ctx, line }: PendingName): void {
    const fn = this.#localFunction(callee, scope) ?? this.#ownMethod(callee);
    if (fn) {
      const loads = this.#fnFacts.get(fn)?.loads ?? [];
      for (const [index, text] of args) {
        for (const [param, guard, mode] of loads) {
          if (param !== index) continue;
          this.#handed(text, mode, line, ctx, guard >= (mode === 'import' ? 2 : 1));
          break;
        }
      }
      return;
    }
    const ref = this.#importRef(callee, scope);
    if (ref) {
      for (const [index, text] of args) this.#handed(text, 'require', line, ctx, false).via = { ...ref, arg: index };
    } else {
      this.#facts.unknown.push({ line, reason: 'helper-not-found' });
    }
  }

  #handed(text: string, mode: Mode, line: number, ctx: Context, caught: boolean): ImportFact {
    const outer: SafetyNet | null = ctx.promiseNet ? 'promise' : ctx.tryNet && mode === 'require' ? 'try' : null;
    const net = caught ? 'helper' : outer;
    const fact: ImportFact = {
      text,
      kind: mode === 'require' ? 'require' : 'dynamic-import',
      mode,
      line,
      strength: net ? 1 : ctx.lazy || ctx.conditional ? 2 : 3,
    };
    if (net) fact.net = net;
    if (this.#envGated(ctx.gate)) fact.envGated = true;
    if (ctx.fallbackOf) fact.fallbackOf = ctx.fallbackOf;
    this.#facts.imports.push(fact);
    return fact;
  }
}

/** Does this function call its parameter `arg`, and catch the failure every time? */
export function catches(fact: FunctionFact | undefined, arg: number, promise: boolean): boolean {
  const calls = fact?.calls.filter(([param]) => param === arg) ?? [];
  return calls.length > 0 && calls.every(([, guard]) => guard >= (promise ? 2 : 1));
}

function property(ref: ReExport | null, prop: string): ReExport | null {
  if (!ref) return null;
  if (ref.name === '*' || ref.name === 'default') return { ...ref, name: prop };
  // `import url from "node:url"; url.promises.x` and deeper is not something a helper lookup needs
  return null;
}

/** What a static import needs from the file it loads. */
function asks(fact: ImportFact, names: string[], attributes: Node[] | undefined): void {
  if (names.length) fact.names = [...new Set(names)];
  if (isJsonType(attributes)) fact.attribute = 'json';
}

function isJsonType(attributes: Node[] | undefined): boolean {
  return attributes?.some((a) => a.key && nameOf(a.key) === 'type' && a.value?.value === 'json') ?? false;
}

/** import("./x.json", { with: { type: "json" } }) */
function dynamicAttribute(options: Node | null | undefined): ImportFact['attribute'] {
  if (!options) return undefined;
  const inner = options.type === 'ObjectExpression' ? options.properties.find((p: Node) => p.key && nameOf(p.key) === 'with')?.value : null;
  return inner?.type === 'ObjectExpression' && isJsonType(inner.properties) ? 'json' : 'unsure';
}

function toText(v: string): string {
  if (!v.startsWith(DIR)) return v;
  const rest = path.posix.normalize(`./${v.slice(DIR.length)}`);
  return /^\.{1,2}(?:\/|$)/.test(rest) ? rest : `./${rest.replace(/^\/+/, '')}`;
}

function memberName(n: Node): string | null {
  if (!n.computed) return n.property.type === 'Identifier' ? n.property.name : null;
  return typeof n.property.value === 'string' ? n.property.value : null;
}

function lastName(n: Node): string | null {
  if (n.type === 'SequenceExpression') return lastName(n.expressions.at(-1));
  if (n.type === 'Identifier') return n.name;
  return n.type === 'MemberExpression' ? memberName(n) : null;
}

function nameOf(n: Node): string {
  return n.name ?? String(n.value);
}

function isLogCall(n: Node): boolean {
  return n.type === 'CallExpression' && n.callee.type === 'MemberExpression' && n.callee.object.type === 'Identifier' && /^(?:console|log|logger)$/.test(n.callee.object.name);
}

function children(n: Node): Node[] {
  const found: Node[] = [];
  for (const key in n) {
    if (key === 'type' || key === 'start' || key === 'end') continue;
    const v = n[key];
    if (Array.isArray(v)) {
      for (const x of v) if (x && typeof x.type === 'string') found.push(x);
    } else if (v && typeof v.type === 'string') found.push(v);
  }
  return found;
}

function* patternNames(p: Node): Generator<string> {
  if (!p) return;
  switch (p.type) {
    case 'Identifier':
      yield p.name;
      break;
    case 'ObjectPattern':
      for (const x of p.properties) yield* patternNames(x);
      break;
    case 'Property':
      yield* patternNames(p.value);
      break;
    case 'ArrayPattern':
      for (const x of p.elements) yield* patternNames(x);
      break;
    case 'AssignmentPattern':
      yield* patternNames(p.left);
      break;
    case 'RestElement':
      yield* patternNames(p.argument);
  }
}

function allDeclared(id: Node, scope: Scope): boolean {
  for (const x of patternNames(id)) if (!scope.names.has(x)) return false;
  return true;
}

function range(from: number, to: number): number[] {
  return Array.from({ length: to - from }, (_, i) => from + i);
}

function push<K, V>(map: Map<K, V[]>, key: K, value: V): void {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
}
