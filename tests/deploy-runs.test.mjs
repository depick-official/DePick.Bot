// Unit tests for scripts/lib/deploy-runs.mjs — the pure helpers behind `npm run deploy`.
// Run: node --test tests/deploy-runs.test.mjs   (Node's built-in runner, no packages)
import test from 'node:test';
import assert from 'node:assert/strict';
import { lastDeployedFromRuns, pickFreshRun } from '../scripts/lib/deploy-runs.mjs';

const run = (displayTitle, conclusion, databaseId, extra = {}) => ({
  displayTitle, conclusion, status: 'completed', databaseId, event: 'workflow_dispatch', ...extra,
});

test('lastDeployedFromRuns: newest successful deploy per stage, from the run-name title', () => {
  const runs = [ // gh returns newest first
    run('deploy v6.0.1 to uat', 'failure', 9),
    run('deploy v6.0.0 to prod', 'success', 8),
    run('deploy v6.0.0 to dev', 'success', 7),
    run('deploy v6.0.0 to uat', 'success', 6),
    run('deploy v5.9.0 to uat', 'success', 5),
    run('build', 'success', 4),
  ];
  assert.deepEqual(lastDeployedFromRuns(runs), {
    uat: { version: 'v6.0.0', source: 'last successful deploy run' },
    dev: { version: 'v6.0.0', source: 'last successful deploy run' },
    prod: { version: 'v6.0.0', source: 'last successful deploy run' },
  });
});

test('lastDeployedFromRuns: a stage with no successful run is absent', () => {
  assert.deepEqual(lastDeployedFromRuns([run('deploy v6.0.0 to uat', 'failure', 1)]), {});
});

test('lastDeployedFromRuns: ignores titles that are not the run-name shape', () => {
  assert.deepEqual(lastDeployedFromRuns([run('deploy', 'success', 1), run('deploy v1 to uat', 'success', 2)]), {});
});

test('pickFreshRun: only a run that is new, dispatched, and carries the expected title', () => {
  const before = new Set([10, 11]);
  const runs = [
    run('deploy v6.0.0 to dev', 'success', 13),          // a colleague's run, other stage
    run('deploy v6.0.0 to uat', null, 12, { status: 'in_progress' }),
    run('deploy v6.0.0 to uat', 'success', 11),          // existed before the dispatch
  ];
  assert.equal(pickFreshRun(runs, before, 'deploy v6.0.0 to uat'), 12);
});

test('pickFreshRun: two identical fresh runs -> the oldest (lowest id) is ours', () => {
  const runs = [run('deploy v6.0.0 to uat', null, 22), run('deploy v6.0.0 to uat', null, 21)];
  assert.equal(pickFreshRun(runs, new Set(), 'deploy v6.0.0 to uat'), 21);
});

test('pickFreshRun: nothing fresh -> null (never a stale run)', () => {
  const runs = [run('deploy v6.0.0 to uat', 'success', 5)];
  assert.equal(pickFreshRun(runs, new Set([5]), 'deploy v6.0.0 to uat'), null);
  assert.equal(pickFreshRun([run('build', 'success', 3)], new Set(), 'build v6.0.0'), null);
});

test('pickFreshRun: a push-triggered run is never ours', () => {
  const runs = [run('deploy v6.0.0 to uat', null, 30, { event: 'push' })];
  assert.equal(pickFreshRun(runs, new Set(), 'deploy v6.0.0 to uat'), null);
});
