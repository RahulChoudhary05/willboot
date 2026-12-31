/** The machine that will run the app. */
export interface Target {
  os: string;
  cpu: string;
  /** Only meaningful on Linux. */
  libc: 'glibc' | 'musl' | null;
  /** Full version ("24.16.0") or a release line ("24"), which means its latest release. */
  node: string;
  /** Extra conditions, as passed to `node --conditions`. */
  conditions: string[];
}

export type Mode = 'require' | 'import';

export type ImportKind =
  | 'import'
  | 'export-from'
  | 'dynamic-import'
  | 'require'
  | 'resolve-only'
  | 'worker'
  | 'native-loader'
  /** `require`, `module` or `__dirname` in an ES module, where they don't exist. */
  | 'commonjs-global';

/** 3 always runs at load, 2 runs later or under a condition, 1 failure is caught. */
export type Strength = 3 | 2 | 1;

export type SafetyNet = 'try' | 'promise' | 'helper' | 'caller';

/** A function that lives in another file: `name` as exported by `text`. */
export interface OutsideFunction {
  text: string;
  mode: Mode;
  name: string;
  /** Which argument of the call this is about. */
  arg: number;
}

/** One import found in a file. Plain JSON, so it can be cached. */
export interface ImportFact {
  text: string;
  kind: ImportKind;
  mode: Mode;
  line: number;
  strength: Strength;
  net?: SafetyNet;
  /** The import sits in a callback given to a helper from another file. */
  helper?: OutsideFunction;
  /** The name was handed to a helper from another file, which does the loading. */
  via?: OutsideFunction;
  /** Under a condition about the environment, such as NODE_ENV. */
  envGated?: true;
  /** The only net is a top-level handler that just logs, as in `main().catch(console.error)`. */
  logOnly?: true;
  /** Runs only if at least one import in every group failed. Indexes into the same list. */
  fallbackOf?: number[][];
  loader?: 'bindings' | 'node-gyp-build';
  /** Names that a static import asks for. Node refuses to start when one doesn't exist. */
  names?: string[];
  /** `with { type: "json" }`. 'unsure' when the options are worked out while running. */
  attribute?: 'json' | 'unsure';
}

export interface UnknownFact {
  line: number;
  reason: 'computed' | 'helper-not-found';
}

/** What a function does with its parameters. Guard: 0 none, 1 sync try, 2 also covers promises. */
export interface FunctionFact {
  calls: [param: number, guard: 0 | 1 | 2][];
  loads: [param: number, guard: 0 | 1 | 2, mode: Mode][];
}

export interface ReExport {
  text: string;
  mode: Mode;
  name: string;
}

/** 'invalid' is not JavaScript as far as the parser knows. 'esm-in-cjs' uses import or export where Node expects CommonJS. */
export type ReadStatus = 'ok' | 'too-large' | 'not-readable' | 'typescript' | 'invalid' | 'esm-in-cjs';

/** Everything willboot remembers about one file. Never contains source code. */
export interface FileFacts {
  status: ReadStatus;
  format: 'esm' | 'cjs';
  topLevelAwait: boolean;
  imports: ImportFact[];
  unknown: UnknownFact[];
  functions: [exported: string, fact: FunctionFact][];
  reExports: [exported: string, from: ReExport][];
  stars: { text: string; mode: Mode }[];
  /** Names that an ES module exports itself, without those from `export *`. */
  exports: string[];
  /** Changes how Node loads files, for example so that require() accepts .css. */
  hooks?: true;
}

export type ErrorCode =
  | 'MODULE_NOT_FOUND'
  | 'ERR_MODULE_NOT_FOUND'
  | 'ERR_PACKAGE_PATH_NOT_EXPORTED'
  | 'ERR_PACKAGE_IMPORT_NOT_DEFINED'
  | 'ERR_INVALID_PACKAGE_TARGET'
  | 'ERR_INVALID_PACKAGE_CONFIG'
  | 'ERR_INVALID_MODULE_SPECIFIER'
  | 'ERR_UNSUPPORTED_DIR_IMPORT'
  | 'ERR_UNKNOWN_BUILTIN_MODULE'
  | 'ERR_REQUIRE_ESM'
  | 'ERR_REQUIRE_ASYNC_MODULE'
  | 'ERR_UNKNOWN_FILE_EXTENSION'
  | 'ERR_IMPORT_ATTRIBUTE_MISSING'
  | 'ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING'
  // Node reports these as a plain SyntaxError or ReferenceError, without a code
  | 'EXPORT_NOT_FOUND'
  | 'INVALID_JSON'
  | 'INVALID_JAVASCRIPT'
  | 'NOT_JAVASCRIPT'
  | 'ESM_IN_COMMONJS'
  | 'COMMONJS_IN_ESM'
  | 'WRONG_NATIVE_BINARY'
  | 'NATIVE_FILE_MISSING';

export type Resolution =
  | { ok: true; builtin: true; name: string }
  | { ok: true; builtin: false; file: string }
  /** `where` is the path that was expected; `pkgDir` the package that was found but refused. */
  | { ok: false; code: ErrorCode; where?: string; pkgDir?: string }
  /** willboot can't tell, for example a remote URL. */
  | { ok: 'unknown'; reason: string };

export type Verdict = 'boot' | 'path' | 'advice' | 'feature';

export type Owed =
  | 'startup'
  | 'own-code'
  | 'your-import'
  | 'same-package'
  | 'declared-dependency'
  | false;

export type CauseKind =
  | 'install-script'
  | 'platform-package'
  | 'wrong-binary'
  | 'undeclared'
  | 'not-really-optional'
  | 'optional'
  | 'dev-dependency'
  | 'not-installed'
  | 'incomplete-package'
  | 'not-exported'
  | 'own-file'
  | 'esm-only'
  | 'async-module'
  | 'node-too-old'
  | 'node-too-new'
  | 'invalid-package'
  | 'missing-export'
  | 'wrong-format';

export interface Cause {
  kind: CauseKind;
  /** False when the cause is an inference. The missing file itself is always a fact. */
  sure: boolean;
  text: string;
}

export interface Fix {
  /** Present only when a single, safely quotable command solves it. */
  command: string | null;
  text: string;
  actor: 'you' | 'maintainer' | 'both';
  alternatives: string[];
}

export interface Finding {
  id: string;
  verdict: Verdict;
  /** True when the finding rests on a guess. A guess is never BOOT or PATH. */
  likely: boolean;
  package: { name: string; version: string | null; own: boolean };
  import: string;
  code: ErrorCode;
  title: string;
  proofs: { missing: true; reached: 'startup' | 'lazy' | 'protected'; owed: Owed };
  /** From the entry to the import that fails, as "file:line". */
  path: string[];
  /** Project-relative place in your own code where the path starts, for annotations. */
  start: { file: string; line: number } | null;
  cause: Cause;
  fix: Fix;
  /** How many import statements hit the same missing thing. */
  count: number;
}

export interface UnknownItem {
  file: string;
  line: number;
  reason: string;
}

export interface IgnoreRule {
  package: string;
  import: string;
  reason: string;
  until?: string;
}

export interface Report {
  schema: 1;
  target: { os: string; cpu: string; libc: string | null; node: string };
  entries: string[];
  ready: boolean;
  summary: {
    files: number;
    boot: number;
    path: number;
    advice: number;
    feature: number;
    unknown: number;
    ignored: number;
  };
  findings: Finding[];
  unknown: UnknownItem[];
  notes: Note[];
}

export interface Note {
  kind: 'works-by-luck' | 'platform-mismatch' | 'native-present' | 'unused-ignore' | 'expired-ignore';
  text: string;
}

export interface CheckOptions {
  cwd: string;
  entries?: string[];
  target?: Partial<Target>;
  failOn?: Verdict[];
  ignore?: IgnoreRule[];
  /** ISO date used to expire ignores. The core has no clock of its own. */
  today?: string;
  /** Folder for the import cache, or false for none. */
  cacheDir?: string | false;
  /** Called before each file is read, so a host can stop a stuck run. */
  onFile?: (file: string) => void;
  /** Files to leave unread, as given to onFile. They are reported as unknown. */
  skipFiles?: string[];
}

/** A problem with how willboot was used, not a finding. The CLI exits with code 2. */
export class UsageError extends Error {
  override name = 'UsageError';
}
