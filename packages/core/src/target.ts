import type { Mode, Target } from './types.ts';
import { UsageError } from './types.ts';

const OSES = new Set(['linux', 'darwin', 'win32', 'freebsd', 'openbsd', 'netbsd', 'sunos', 'aix', 'android']);
const CPUS = new Set(['x64', 'arm64', 'arm', 'ia32', 'riscv64', 'ppc64', 's390x', 'loong64', 'mips64el']);

/** The machine willboot is running on. */
export function thisMachine(): Target {
  return {
    os: process.platform,
    cpu: process.arch,
    libc: process.platform === 'linux' ? detectLibc() : null,
    node: process.versions.node,
    conditions: [],
  };
}

function detectLibc(): 'glibc' | 'musl' {
  const report = process.report as unknown as { excludeNetwork: boolean; getReport(): unknown };
  const before = report.excludeNetwork;
  try {
    report.excludeNetwork = true; // otherwise Node may do slow DNS lookups here
    const header = (report.getReport() as { header?: { glibcVersionRuntime?: string } }).header;
    return header?.glibcVersionRuntime ? 'glibc' : 'musl';
  } catch {
    return 'glibc';
  } finally {
    report.excludeNetwork = before;
  }
}

/** Reads "linux-x64-musl", "win32-x64" and similar. */
export function parseTarget(text: string): Pick<Target, 'os' | 'cpu' | 'libc'> {
  const [os = '', cpu = '', libc, ...rest] = text.split('-');
  const bad = () =>
    new UsageError(`Unknown target "${text}". Use os-cpu or os-cpu-libc, for example linux-x64-musl or win32-x64.`);
  if (!OSES.has(os) || !CPUS.has(cpu) || rest.length) throw bad();
  if (libc !== undefined && (os !== 'linux' || (libc !== 'glibc' && libc !== 'musl' && libc !== 'gnu'))) throw bad();
  return { os, cpu, libc: os !== 'linux' ? null : libc === 'musl' ? 'musl' : 'glibc' };
}

export function completeTarget(part: Partial<Target> = {}): Target {
  const here = thisMachine();
  const os = part.os ?? here.os;
  const target: Target = {
    os,
    cpu: part.cpu ?? here.cpu,
    libc: os !== 'linux' ? null : (part.libc ?? here.libc ?? 'glibc'),
    node: (part.node ?? here.node).replace(/^v/, ''),
    conditions: [...(part.conditions ?? [])],
  };
  if (!OSES.has(target.os) || !CPUS.has(target.cpu)) throw new UsageError(`Unknown target "${target.os}-${target.cpu}".`);
  if (!/^\d{1,3}(\.\d{1,4}){0,2}$/.test(target.node)) {
    throw new UsageError(`Unknown Node version "${target.node}". Use a number such as 24 or 24.16.0.`);
  }
  if (Number(target.node.split('.')[0]) < 18) throw new UsageError('willboot knows the loading rules of Node 18 and newer.');
  return target;
}

export function targetName(t: { os: string; cpu: string; libc: string | null }): string {
  return `${t.os}-${t.cpu}${t.libc === 'musl' ? '-musl' : ''}`;
}

/** "24" stands for the newest 24.x, so missing parts compare as very large. */
export function atLeast(version: string, major: number, minor = 0, patch = 0): boolean {
  const [a = 0, b = Infinity, c = Infinity] = version.split('.').map(Number);
  if (a !== major) return a > major;
  if (b !== minor) return b > minor;
  return c >= patch;
}

/** `require()` of an ES module without a flag: Node 20.19, 22.12 and everything from 23. */
export function canRequireEsm(node: string): boolean {
  const major = Number(node.split('.')[0]);
  if (major === 20) return atLeast(node, 20, 19);
  if (major === 22) return atLeast(node, 22, 12);
  return major >= 23;
}

/** Runs .ts files by removing the types, without a flag: Node 22.18, 23.6 and later. Never inside node_modules. */
export function canStripTypes(node: string): boolean {
  return Number(node.split('.')[0]) === 22 ? atLeast(node, 22, 18) : atLeast(node, 23, 6);
}

/** Recognises an ES module by its code when package.json has no "type": Node 20.19, 22.7 and everything from 23. */
export function canDetectModules(node: string): boolean {
  const major = Number(node.split('.')[0]);
  if (major === 20) return atLeast(node, 20, 19);
  if (major === 22) return atLeast(node, 22, 7);
  return major >= 23;
}

/** Conditions for `exports` and `imports`, decided by the target and never by the Node running willboot. */
export function conditionsFor(mode: Mode, target: Target): Set<string> {
  const set = new Set<string>(['node', mode, 'node-addons', 'default', ...target.conditions]);
  if (canRequireEsm(target.node)) set.add('module-sync');
  return set;
}

export const BUILTINS = new Set(
  (
    '_http_agent _http_client _http_common _http_incoming _http_outgoing _http_server _stream_duplex ' +
    '_stream_passthrough _stream_readable _stream_transform _stream_wrap _stream_writable _tls_common _tls_wrap ' +
    'assert assert/strict async_hooks buffer child_process cluster console constants crypto dgram ' +
    'diagnostics_channel dns dns/promises domain events fs fs/promises http http2 https inspector ' +
    'inspector/promises module net os path path/posix path/win32 perf_hooks process punycode querystring ' +
    'readline readline/promises repl stream stream/consumers stream/promises stream/web string_decoder sys ' +
    'timers timers/promises tls trace_events tty url util util/types v8 vm wasi worker_threads zlib'
  ).split(' '),
);

/** Built-ins that exist only with the "node:" prefix, and since when. */
const PREFIX_ONLY: Record<string, (node: string) => boolean> = {
  test: () => true,
  'test/reporters': (v) => (v.startsWith('18') ? atLeast(v, 18, 17) : atLeast(v, 19, 9)),
  sea: (v) => (v.startsWith('20') ? atLeast(v, 20, 12) : atLeast(v, 21, 7)),
  sqlite: (v) => (v.startsWith('22') ? atLeast(v, 22, 13) : atLeast(v, 23, 4)),
};

/** Built-ins that Node 26 took out (DEP0125 and DEP0193). */
export function removedBuiltin(text: string, node: string): boolean {
  return /^(?:node:)?_stream_(?:duplex|passthrough|readable|transform|wrap|writable)$/.test(text) && atLeast(node, 26);
}

/** true, false, or 'unknown' for a "node:" name newer than this table. */
export function builtinStatus(text: string, node: string): boolean | 'unknown' {
  if (removedBuiltin(text, node)) return false;
  if (!text.startsWith('node:')) return BUILTINS.has(text);
  const name = text.slice(5);
  if (BUILTINS.has(name)) return true;
  if (Object.hasOwn(PREFIX_ONLY, name)) return PREFIX_ONLY[name]!(node);
  return Number(node.split('.')[0]) > 24 ? 'unknown' : false;
}
