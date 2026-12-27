import fs from 'node:fs';
import path from 'node:path';
import type { Disk, Package } from './disk.ts';
import type { Resolution, Target } from './types.ts';

/** What the header of a native file says. Reading it never loads the file. */
export interface NativeInfo {
  os: 'linux' | 'win32' | 'darwin' | null;
  cpus: string[];
  libc: 'glibc' | 'musl' | null;
}

const ELF_CPU: Record<number, string> = {
  0x03: 'ia32', 0x15: 'ppc64', 0x16: 's390x', 0x28: 'arm', 0x3e: 'x64', 0xb7: 'arm64', 0xf3: 'riscv64', 0x102: 'loong64',
};
const PE_CPU: Record<number, string> = { 0x14c: 'ia32', 0x1c4: 'arm', 0x8664: 'x64', 0xaa64: 'arm64' };
const MACH_CPU: Record<number, string> = { 0x7: 'ia32', 0x01000007: 'x64', 0x0100000c: 'arm64' };

const NOTHING: NativeInfo = { os: null, cpus: [], libc: null };

/** Reads an ELF, PE or Mach-O header. Every offset comes from an untrusted file, so every read is bounded. */
export function readNative(file: string): NativeInfo {
  let fd: number | undefined;
  try {
    fd = fs.openSync(file, 'r');
    const open = fd;
    const at = (offset: number, length: number): Buffer | null => {
      if (!Number.isSafeInteger(offset) || offset < 0 || length < 0 || length > 65_536) return null;
      const b = Buffer.alloc(length);
      return fs.readSync(open, b, 0, length, offset) === length ? b : null;
    };
    const head = at(0, 64);
    if (!head) return NOTHING;
    const magic = head.readUInt32BE(0);
    if (magic === 0x7f454c46) return readElf(head, at);
    if (head.readUInt16BE(0) === 0x4d5a) {
      const pe = at(head.readUInt32LE(0x3c), 6);
      if (!pe || pe.readUInt32BE(0) !== 0x50450000) return NOTHING;
      return { os: 'win32', cpus: known(PE_CPU[pe.readUInt16LE(4)]), libc: null };
    }
    if (magic === 0xcffaedfe || magic === 0xcefaedfe) {
      return { os: 'darwin', cpus: known(MACH_CPU[head.readUInt32LE(4)]), libc: null };
    }
    if (magic === 0xcafebabe || magic === 0xcafebabf) {
      const size = magic === 0xcafebabe ? 20 : 32;
      const count = head.readUInt32BE(4);
      if (count === 0 || count > 32) return NOTHING; // Java class files share this magic number
      const table = at(8, count * size);
      if (!table) return NOTHING;
      const cpus: string[] = [];
      for (let i = 0; i < count; i++) cpus.push(...known(MACH_CPU[table.readUInt32BE(i * size)]));
      return { os: 'darwin', cpus, libc: null };
    }
    return NOTHING;
  } catch {
    return NOTHING;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function known(cpu: string | undefined): string[] {
  return cpu ? [cpu] : [];
}

function readElf(head: Buffer, at: (offset: number, length: number) => Buffer | null): NativeInfo {
  const wide = head[4] === 2;
  const little = head[5] === 1;
  const u16 = (b: Buffer, o: number) => (little ? b.readUInt16LE(o) : b.readUInt16BE(o));
  const u32 = (b: Buffer, o: number) => (little ? b.readUInt32LE(o) : b.readUInt32BE(o));
  const word = (b: Buffer, o: number) => (wide ? Number(little ? b.readBigUInt64LE(o) : b.readBigUInt64BE(o)) : u32(b, o));
  const info: NativeInfo = { os: 'linux', cpus: known(ELF_CPU[u16(head, 18)]), libc: null };

  // Find the list of needed libraries: program headers -> PT_DYNAMIC -> DT_NEEDED + DT_STRTAB.
  const offset = word(head, wide ? 32 : 28);
  const size = u16(head, wide ? 54 : 42);
  const count = u16(head, wide ? 56 : 44);
  if (size < (wide ? 56 : 32) || count === 0 || count > 256) return info;
  const table = at(offset, size * count);
  if (!table) return info;
  const loads: { offset: number; address: number; size: number }[] = [];
  let dynamic: { offset: number; size: number } | null = null;
  for (let i = 0; i < count; i++) {
    const p = table.subarray(i * size, (i + 1) * size);
    const type = u32(p, 0);
    const part = { offset: word(p, wide ? 8 : 4), address: word(p, wide ? 16 : 8), size: word(p, wide ? 32 : 16) };
    if (type === 1) loads.push(part);
    if (type === 2) dynamic = part;
  }
  if (!dynamic) return info;
  const step = wide ? 16 : 8;
  const entries = at(dynamic.offset, Math.min(dynamic.size - (dynamic.size % step), 32_768));
  if (!entries) return info;
  const needed: number[] = [];
  let strings = -1;
  for (let o = 0; o + step <= entries.length; o += step) {
    const tag = word(entries, o);
    const value = word(entries, o + step / 2);
    if (tag === 0) break;
    if (tag === 1 && needed.length < 64) needed.push(value);
    if (tag === 5) strings = value;
  }
  const home = loads.find((l) => strings >= l.address && strings < l.address + l.size);
  if (!home) return info;
  for (const n of needed) {
    const start = strings - home.address + home.offset + n;
    const b = at(start, 32) ?? at(start, 12);
    if (!b) continue;
    const end = b.indexOf(0);
    const name = b.toString('latin1', 0, end === -1 ? b.length : end);
    if (/^libc\.musl-|^ld-musl-|^libc\.so$/.test(name)) return { ...info, libc: 'musl' };
    if (/^libc\.so\.6$|^ld-linux/.test(name)) info.libc = 'glibc';
  }
  return info;
}

export type Fit = 'fits' | 'wrong-system' | 'wrong-libc' | 'not-native';

export function fit(info: NativeInfo, target: Target): Fit {
  if (info.os === null) return 'not-native';
  // An ELF file is also right for BSD, Android and Solaris; their headers are not told apart here.
  const os = target.os === 'win32' || target.os === 'darwin' ? target.os : 'linux';
  if (info.os !== os || (info.cpus.length > 0 && !info.cpus.includes(target.cpu))) return 'wrong-system';
  if (target.libc && info.libc && info.libc !== target.libc) return 'wrong-libc';
  return 'fits';
}

export function describeNative(info: NativeInfo): string {
  if (info.os === null) return 'not a native file';
  return `${info.os}-${info.cpus.join('+') || 'unknown'}${info.libc === 'musl' ? '-musl' : ''}`;
}

// --- loaders -----------------------------------------------------------------------------------------------------

/**
 * The search done by the `bindings` package. The two folders that contain a Node version are matched by shape,
 * because a file's header doesn't say which Node version it was built for.
 */
export function findWithBindings(disk: Disk, fromFile: string, name: string, target: Target): Resolution {
  let root = path.dirname(fromFile);
  while (!disk.isFile(path.join(root, 'package.json')) && disk.kind(path.join(root, 'node_modules')) === 0) {
    const up = path.dirname(root);
    if (up === root) return { ok: false, code: 'NATIVE_FILE_MISSING' };
    root = up;
  }
  const file = path.extname(name) === '.node' ? name : `${name}.node`;
  // Same order as the package, because the first match wins
  const dirs = [
    'build', 'build/Debug', 'build/Release', 'out/Debug', 'Debug', 'out/Release', 'Release', 'build/default',
    ...disk.list(path.join(root, 'compiled')).map((v) => `compiled/${v}/${target.os}/${target.cpu}`),
    'addon-build/release/install-root', 'addon-build/debug/install-root', 'addon-build/default/install-root',
    ...disk
      .list(path.join(root, 'lib/binding'))
      .filter((d) => /^node-v\d+-/.test(d) && d.endsWith(`-${target.os}-${target.cpu}`))
      .map((d) => `lib/binding/${d}`),
  ];
  for (const dir of dirs) {
    const candidate = path.join(root, dir, file);
    if (disk.isFile(candidate)) return { ok: true, builtin: false, file: disk.real(candidate) };
  }
  return { ok: false, code: 'NATIVE_FILE_MISSING', where: path.join(root, 'build/Release', file) };
}

interface PrebuildTags {
  file: string;
  runtime?: string;
  napi?: true;
  abi?: string;
  uv?: string;
  libc?: string;
  /** How many tags the name has. The most specific file wins. */
  count: number;
}

/** Reads names such as "node.napi.musl.node". */
function prebuildTags(file: string): PrebuildTags | null {
  const words = file.split('.');
  if (words.pop() !== 'node') return null;
  const tags: PrebuildTags = { file, count: 0 };
  for (const w of words) {
    if (w === 'node' || w === 'electron' || w === 'node-webkit') tags.runtime = w;
    else if (w === 'napi') tags.napi = true;
    else if (w.startsWith('abi')) tags.abi = w.slice(3);
    else if (w.startsWith('uv')) tags.uv = w.slice(2);
    else if (w === 'glibc' || w === 'musl') tags.libc = w;
    else if (!w.startsWith('armv')) continue;
    tags.count++;
  }
  return tags;
}

function prebuildFits(t: PrebuildTags, target: Target): boolean {
  if (t.runtime && t.runtime !== 'node') return false;
  // The ABI number is known only for the Node line that runs willboot. For any other, the file gets the benefit of the doubt.
  const sameLine = target.node.split('.')[0] === process.versions.node.split('.')[0];
  if (t.abi && !t.napi && sameLine && t.abi !== process.versions.modules) return false;
  if (t.uv && t.uv !== '1') return false;
  // node-gyp-build says "glibc" on every system that isn't Alpine, even on Windows.
  return !t.libc || t.libc === (target.libc ?? 'glibc');
}

/** The search done by `node-gyp-build`: a local build first, then a matching prebuilt file. */
export function findWithNodeGypBuild(disk: Disk, fromFile: string, folder: string, target: Target): Resolution {
  const root = path.resolve(path.dirname(fromFile), folder);
  for (const dir of ['build/Release', 'build/Debug']) {
    const hit = disk.list(path.join(root, dir)).find((f) => f.endsWith('.node'));
    if (hit) return { ok: true, builtin: false, file: disk.real(path.join(root, dir, hit)) };
  }
  const prebuilds = path.join(root, 'prebuilds');
  // It picks one folder first, preferring one made for a single processor, and never looks in a second one.
  const tuple = disk
    .list(prebuilds)
    .map((name) => ({ name, parts: name.split('-') }))
    .map(({ name, parts }) => ({ name, os: parts[0], cpus: parts.length === 2 ? parts[1]!.split('+') : [] }))
    .filter((t) => t.os === target.os && t.cpus.every(Boolean) && t.cpus.includes(target.cpu))
    .sort((x, y) => x.cpus.length - y.cpus.length)[0];
  if (tuple) {
    const hit = disk
      .list(path.join(prebuilds, tuple.name))
      .map(prebuildTags)
      .filter((t) => t !== null && prebuildFits(t, target))
      .sort((x, y) => (x!.runtime !== y!.runtime ? (x!.runtime === 'node' ? -1 : 1) : x!.abi !== y!.abi ? (x!.abi ? -1 : 1) : y!.count - x!.count))[0];
    if (hit) return { ok: true, builtin: false, file: disk.real(path.join(prebuilds, tuple.name, hit.file)) };
  }
  return { ok: false, code: 'NATIVE_FILE_MISSING', where: path.join(root, 'build/Release') };
}

// --- packages made for one platform -------------------------------------------------------------------------------

export interface Platform {
  os: string;
  cpu: string;
  libc: 'glibc' | 'musl' | null;
}

const OS_WORDS: Record<string, string> = {
  linux: 'linux', linuxmusl: 'linux', darwin: 'darwin', macos: 'darwin', win32: 'win32', windows: 'win32', freebsd: 'freebsd', android: 'android',
};
const CPU_WORDS: Record<string, string> = {
  x64: 'x64', amd64: 'x64', arm64: 'arm64', aarch64: 'arm64', arm: 'arm', armv6: 'arm', armv7: 'arm', armv7l: 'arm', armhf: 'arm',
  ia32: 'ia32', i686: 'ia32', x86: 'ia32', universal: '*', riscv64: 'riscv64', ppc64: 'ppc64', ppc64le: 'ppc64', s390x: 's390x', loong64: 'loong64',
};

/** Reads the platform out of names such as "@img/sharp-linuxmusl-arm64" or "@esbuild/win32-x64". */
export function platformOf(name: string): Platform | null {
  const words = name.toLowerCase().replace(/x86[_-]64/g, 'x64').split(/[^a-z\d]+/);
  const os = words.find((w) => Object.hasOwn(OS_WORDS, w));
  const cpu = words.find((w) => Object.hasOwn(CPU_WORDS, w));
  if (!os || !cpu) return null;
  const musl = os === 'linuxmusl' || words.some((w) => w.startsWith('musl'));
  const gnu = words.some((w) => w.startsWith('gnu') || w === 'glibc');
  return { os: OS_WORDS[os]!, cpu: CPU_WORDS[cpu]!, libc: musl ? 'musl' : gnu ? 'glibc' : null };
}

export function platformFits(p: Platform, target: Target): boolean {
  return p.os === target.os && (p.cpu === '*' || p.cpu === target.cpu) && (p.libc === null || p.libc === target.libc);
}

/** Packages such as sharp or esbuild keep their native file in one optional dependency per platform. */
export function missingPlatformPackage(
  pkg: Package,
  target: Target,
  installed: (name: string) => boolean,
): { wanted: string | null } | null {
  const names = Object.keys(pkg.json.optionalDependencies ?? {});
  const made = names.map((name) => ({ name, platform: platformOf(name) })).filter((x) => x.platform !== null);
  if (made.length < 2) return null;
  if (names.some((n) => /wasm/i.test(n) && installed(n))) return null;
  const right = made.filter((x) => platformFits(x.platform!, target));
  if (right.some((x) => installed(x.name))) return null;
  return { wanted: right[0]?.name ?? null };
}

/** Packages built with node-pre-gyp name their file in package.json. */
export function missingPreGypFile(disk: Disk, pkg: Package): string | null {
  const binary = pkg.json.binary as { module_name?: unknown; module_path?: unknown } | undefined;
  if (typeof binary !== 'object' || binary === null) return null;
  if (typeof binary.module_name !== 'string' || typeof binary.module_path !== 'string') return null;
  const wanted = `${binary.module_name}.node`;
  const queue: [string, number][] = [[pkg.dir, 0]];
  for (let steps = 0; queue.length && steps < 500; steps++) {
    const [dir, depth] = queue.shift()!;
    for (const name of disk.list(dir)) {
      if (name === wanted) return null;
      if (depth < 5 && name !== 'node_modules' && name !== 'src' && disk.isDir(path.join(dir, name))) queue.push([path.join(dir, name), depth + 1]);
    }
  }
  return wanted;
}

export type Installed = { fits: true } | { fits: false; found: string | null };

/** For which system was this node_modules folder installed? Judged by the platform packages in it. */
export function installedFor(disk: Disk, startDir: string, target: Target): Installed {
  const seen = new Set<string>();
  for (let dir = startDir; ; dir = path.dirname(dir)) {
    const modules = path.join(dir, 'node_modules');
    for (const folder of [modules, path.join(modules, '.pnpm')]) {
      for (const name of disk.list(folder)) {
        if (name === '.pnpm' || name === '.bin' || name === '.cache') continue;
        const names = name.startsWith('@') && folder === modules ? disk.list(path.join(folder, name)).map((n) => `${name}/${n}`) : [name];
        for (const n of names) {
          const p = platformOf(n);
          if (!p) continue;
          if (platformFits(p, target)) return { fits: true };
          seen.add(`${p.os}-${p.cpu === '*' ? 'any' : p.cpu}${p.libc === 'musl' ? '-musl' : ''}`);
        }
      }
    }
    if (path.dirname(dir) === dir) break;
  }
  return { fits: false, found: [...seen].sort()[0] ?? null };
}
