// scripts/lib/deploy-runs.mjs — pure helpers for `npm run deploy` (scripts/deploy.mjs),
// kept free of gh/network so tests/deploy-runs.test.mjs can drive them.

const TITLE_RE = /^deploy (v\d+\.\d+\.\d+) to (uat|dev|prod)$/;

/** Newest successful deploy per stage, read from the run names deploy.yml sets
 *  ("deploy <tag> to <stage>"). `runs` is `gh run list --json …` output, newest first.
 *  The agent has no public /version, so this is what "now running" is based on; a
 *  break-glass deploy made by hand on the VPS is invisible here, hence `source`. */
export function lastDeployedFromRuns(runs) {
  const out = {};
  for (const r of runs) {
    const m = TITLE_RE.exec(r.displayTitle || '');
    if (m && r.conclusion === 'success' && !out[m[2]]) {
      out[m[2]] = { version: m[1], source: 'last successful deploy run' };
    }
  }
  return out;
}

/** The run our dispatch created: not in `before`, triggered by workflow_dispatch, and
 *  named `title`. When two identical dispatches race, the oldest fresh one is ours.
 *  null when no such run exists yet (never a stale run). */
export function pickFreshRun(runs, before, title) {
  const fresh = runs.filter((r) => !before.has(r.databaseId) && r.event === 'workflow_dispatch' && r.displayTitle === title);
  if (!fresh.length) return null;
  return fresh.reduce((a, b) => (a.databaseId < b.databaseId ? a : b)).databaseId;
}
