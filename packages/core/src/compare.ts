import type { Baseline } from './config.ts';
import type { Finding, Report, Verdict } from './types.ts';

export interface Comparison {
  added: Finding[];
  unchanged: Finding[];
  /** Ids that were in the baseline and are gone now. */
  fixed: string[];
}

const RANK: Record<Verdict, number> = { boot: 3, path: 2, advice: 1, feature: 0 };

/** What did this change add? A finding that became worse, such as advice turning into a crash, counts as new. */
export function compare(before: Baseline | Report, after: Report): Comparison {
  const old = new Map(before.findings.map((f) => [f.id, f.verdict]));
  const added: Finding[] = [];
  const unchanged: Finding[] = [];
  for (const f of after.findings) {
    if (f.verdict === 'feature') continue;
    const was = old.get(f.id);
    (was === undefined || RANK[f.verdict] > RANK[was] ? added : unchanged).push(f);
  }
  const now = new Set(after.findings.filter((f) => f.verdict !== 'feature').map((f) => f.id));
  const fixed = before.findings.filter((f) => f.verdict !== 'feature' && !now.has(f.id)).map((f) => f.id);
  return { added, unchanged, fixed };
}
