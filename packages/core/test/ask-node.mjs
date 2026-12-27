// Asks this Node's own resolvers. Input: JSON list of [mode, text, fromFile]. It resolves names and loads nothing.
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const cache = new Map();
const requireFrom = (f) => cache.get(f) ?? (cache.set(f, createRequire(f)), cache.get(f));
const real = (f) => fs.realpathSync(f);
const out = JSON.parse(fs.readFileSync(process.argv[2], 'utf8')).map(([mode, text, from]) => {
  try {
    if (mode === 'require') {
      const r = requireFrom(from).resolve(text);
      return /^(?:node:)?[\w/]+$/.test(r) && !fs.existsSync(r) ? { builtin: true } : fs.existsSync(r) ? { file: real(r) } : { builtin: true };
    }
    const url = import.meta.resolve(text, pathToFileURL(from).href);
    if (!url.startsWith('file:')) return { builtin: true };
    const file = fileURLToPath(url);
    const s = fs.statSync(file, { throwIfNoEntry: false });
    if (!s) return { code: 'ERR_MODULE_NOT_FOUND' };
    if (s.isDirectory()) return { code: 'ERR_UNSUPPORTED_DIR_IMPORT' };
    if (/[\\/]$/.test(file)) return { code: 'ERR_MODULE_NOT_FOUND' }; // "a.js/": only Windows calls this a file
    return { file: real(file) };
  } catch (e) {
    return { code: e.code ?? e.name };
  }
});
fs.writeFileSync(process.argv[3], JSON.stringify(out));
