/** Smallest headers that look like real native files. They contain no code. */
export function elf(machine: number, needed: string[] = []): Buffer {
  const strings = Buffer.from(`\0${needed.join('\0')}\0`, 'latin1');
  const dynamicAt = 64 + 56 * 2;
  const entries = needed.length + 2;
  const stringsAt = dynamicAt + entries * 16;
  const b = Buffer.alloc(Math.max(stringsAt + strings.length + 40, 256));
  b.write('\x7fELF', 0, 'latin1');
  b[4] = 2;
  b[5] = 1;
  b.writeUInt16LE(3, 16);
  b.writeUInt16LE(machine, 18);
  b.writeBigUInt64LE(64n, 32);
  b.writeUInt16LE(56, 54);
  b.writeUInt16LE(2, 56);
  const header = (at: number, type: number, offset: number, size: number) => {
    b.writeUInt32LE(type, at);
    b.writeBigUInt64LE(BigInt(offset), at + 8);
    b.writeBigUInt64LE(BigInt(offset + 0x1000), at + 16);
    b.writeBigUInt64LE(BigInt(size), at + 32);
  };
  header(64, 1, 0, b.length);
  header(64 + 56, 2, dynamicAt, entries * 16);
  let name = 1;
  needed.forEach((n, i) => {
    b.writeBigUInt64LE(1n, dynamicAt + i * 16);
    b.writeBigUInt64LE(BigInt(name), dynamicAt + i * 16 + 8);
    name += n.length + 1;
  });
  b.writeBigUInt64LE(5n, dynamicAt + needed.length * 16);
  b.writeBigUInt64LE(BigInt(stringsAt + 0x1000), dynamicAt + needed.length * 16 + 8);
  strings.copy(b, stringsAt);
  return b;
}

export function pe(machine: number): Buffer {
  const b = Buffer.alloc(256);
  b.write('MZ', 0, 'latin1');
  b.writeUInt32LE(128, 0x3c);
  b.write('PE\0\0', 128, 'latin1');
  b.writeUInt16LE(machine, 132);
  return b;
}

export function macho(cpu: number): Buffer {
  const b = Buffer.alloc(128);
  b.writeUInt32BE(0xcffaedfe, 0);
  b.writeUInt32LE(cpu, 4);
  return b;
}

export function fatMacho(...cpus: number[]): Buffer {
  const b = Buffer.alloc(256);
  b.writeUInt32BE(0xcafebabe, 0);
  b.writeUInt32BE(cpus.length, 4);
  cpus.forEach((c, i) => b.writeUInt32BE(c, 8 + i * 20));
  return b;
}
