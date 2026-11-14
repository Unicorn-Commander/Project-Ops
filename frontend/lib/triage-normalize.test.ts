import assert from 'node:assert/strict';
import { test } from 'node:test';
import { normalizeProposal, normalizeProposals } from './triage-normalize.ts';

test('a proposal with no alternatives gets an empty list, not null', () => {
  for (const alternatives of [null, undefined, 'x', {}]) {
    const out = normalizeProposal({ id: 'p1', alternatives });
    assert.deepEqual(out.alternatives, []);
    assert.equal(out.alternatives.length, 0);
    assert.equal(out.id, 'p1');
  }
});

test('existing alternatives are kept as they are', () => {
  const alternatives = [{ projectNumber: 'P-00001', title: 'Fictional', score: 0.5 }];
  assert.deepEqual(normalizeProposal({ id: 'p1', alternatives }).alternatives, alternatives);
});

test('a missing or malformed list response becomes an empty list', () => {
  assert.deepEqual(normalizeProposals(null), []);
  assert.deepEqual(normalizeProposals(undefined), []);
  assert.deepEqual(
    normalizeProposals([{ id: 'a', alternatives: null }, { id: 'b', alternatives: [] }]).map(
      (p) => p.alternatives.length
    ),
    [0, 0]
  );
});
