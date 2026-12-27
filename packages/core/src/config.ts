import type { IgnoreRule, Report, Verdict } from './types.ts';
import { UsageError } from './types.ts';

export interface Config {
  entries?: string[];
  target?: string;
  node?: string;
  conditions?: string[];
  failOn?: Verdict[];
  ignore?: IgnoreRule[];
}

const KEYS = new Set(['$schema', 'entries', 'target', 'node', 'conditions', 'failOn', 'ignore']);
const VERDICTS = new Set(['boot', 'path', 'advice', 'feature']);

/** Reads willboot.config.json. JSON only: a config that runs code would break the promise of never running code. */
export function parseConfig(text: string): Config {
  const fail = (why: string): never => {
    throw new UsageError(`willboot.config.json: ${why}`);
  };
  let json: unknown;
  try {
    json = JSON.parse(text.replace(/^\uFEFF/, ''));
  } catch {
    fail('not valid JSON.');
  }
  if (typeof json !== 'object' || json === null || Array.isArray(json)) fail('must be an object.');
  const c = json as Record<string, unknown>;
  for (const key of Object.keys(c)) if (!KEYS.has(key)) fail(`unknown setting "${key}".`);
  const strings = (key: string): void => {
    const v = c[key];
    if (v !== undefined && !(Array.isArray(v) && v.every((x) => typeof x === 'string' && x !== ''))) fail(`"${key}" must be a list of texts.`);
  };
  strings('entries');
  strings('conditions');
  strings('failOn');
  for (const key of ['target', 'node']) if (c[key] !== undefined && typeof c[key] !== 'string') fail(`"${key}" must be a text.`);
  for (const v of (c.failOn as string[] | undefined) ?? []) if (!VERDICTS.has(v)) fail(`"failOn" doesn't know "${v}". Use boot, path, advice or feature.`);
  if (c.ignore !== undefined) {
    if (!Array.isArray(c.ignore)) fail('"ignore" must be a list.');
    for (const r of c.ignore as unknown[]) {
      if (typeof r !== 'object' || r === null) fail('every ignore must be an object.');
      const rule = r as Record<string, unknown>;
      for (const key of Object.keys(rule)) if (!['package', 'import', 'reason', 'until'].includes(key)) fail(`an ignore has the unknown setting "${key}".`);
      for (const key of ['package', 'import']) if (typeof rule[key] !== 'string' || rule[key] === '') fail(`every ignore needs a "${key}".`);
      if (typeof rule.reason !== 'string' || rule.reason.trim() === '') fail('every ignore needs a "reason".');
      if (rule.until !== undefined && !isDate(rule.until)) fail('"until" must be a date such as 2027-06-30.');
    }
  }
  const { $schema: _, ...config } = c;
  return config as Config;
}

function isDate(v: unknown): boolean {
  if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return false;
  const d = new Date(`${v}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().startsWith(v);
}

/** The small file that `--baseline` writes: only what is needed to recognise a finding again. */
export interface Baseline {
  schema: 1;
  findings: { id: string; verdict: Verdict }[];
}

export function toBaseline(report: Report): Baseline {
  const findings = report.findings
    .filter((f) => f.verdict !== 'feature')
    .map(({ id, verdict }) => ({ id, verdict }))
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return { schema: 1, findings };
}

/** Accepts a baseline or a full JSON report. */
export function parseBaseline(text: string): Baseline {
  let json: unknown;
  try {
    json = JSON.parse(text.replace(/^\uFEFF/, ''));
  } catch {
    throw new UsageError('The baseline is not valid JSON.');
  }
  const b = json as Partial<Baseline> | null;
  if (b?.schema !== 1 || !Array.isArray(b.findings) || !b.findings.every((f) => typeof f?.id === 'string' && VERDICTS.has(f.verdict))) {
    throw new UsageError('The baseline has an unknown format. Create it again with --baseline.');
  }
  return { schema: 1, findings: b.findings.map(({ id, verdict }) => ({ id, verdict })) };
}
