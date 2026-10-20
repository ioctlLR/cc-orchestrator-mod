// GrantRepo (STEP-1-PLAN.md §2.3, §3 3b; DESIGN §0 grant = a type-scope approval, §6).
//
// Pinned (the plan is silent):
// - add sets created_by = by and created_at = clock.now(); returns the grant id.
// - active(agent_type) lists that type's unrevoked grants ordered by id; active() with no
//   argument lists every type's.
// - revoke sets revoked_at = clock.now() and revoked_by; revoking an already revoked grant
//   throws (a grant is revoked once).
// - get(id) returns the row, revoked or not.

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';

import { FakeClock } from '../helpers/clock.ts';
import { T0, memoryStore } from '../helpers/store.ts';
import type { Store } from '../../src/store/store.ts';

let clock: FakeClock;
let store: Store;

beforeEach(() => {
  clock = new FakeClock(T0);
  store = memoryStore(clock);
});
afterEach(() => store.close());

const ids = (rows: { id: number }[]): number[] => rows.map((r) => r.id);

describe('grants', () => {
  it('add records the grant; active lists the type\'s grants', () => {
    clock.advance(4);
    const g = store.grants.add({ agent_type: 'tester', tool: 'Bash', scope_key: 'npm test', ask: 12, by: 'owner' });
    const rows = store.grants.active('tester');
    assert.equal(rows.length, 1);
    const row = rows[0];
    assert.ok(row);
    assert.equal(row.id, g);
    assert.equal(row.agent_type, 'tester');
    assert.equal(row.tool, 'Bash');
    assert.equal(row.scope_key, 'npm test');
    assert.equal(row.ask, 12);
    assert.equal(row.created_by, 'owner');
    assert.equal(row.created_at, T0 + 4);
    assert.equal(row.revoked_at, null);
  });

  it('active excludes revoked grants and other types', () => {
    const a = store.grants.add({ agent_type: 'tester', tool: 'Bash', scope_key: 'npm test', by: 'owner' });
    const b = store.grants.add({ agent_type: 'tester', tool: 'mcp', scope_key: 'gh:issue_read', by: 'owner' });
    const c = store.grants.add({ agent_type: 'tester', tool: 'Bash', scope_key: 'make', by: 'owner' });
    store.grants.add({ agent_type: 'reviewer', tool: 'Bash', scope_key: 'npm test', by: 'owner' });
    clock.advance(9);
    store.grants.revoke(b, 'second');

    assert.deepEqual(ids(store.grants.active('tester')), [a, c]);
    assert.deepEqual(ids(store.grants.active('nobody')), []);
    const revoked = store.grants.get(b);
    assert.equal(revoked?.revoked_at, T0 + 9);
    assert.equal(revoked?.revoked_by, 'second');
  });

  it('active() with no type lists every type\'s unrevoked grants by id', () => {
    const a = store.grants.add({ agent_type: 'tester', tool: 'Bash', scope_key: 'npm test', by: 'owner' });
    const b = store.grants.add({ agent_type: 'reviewer', tool: 'Bash', scope_key: 'npm test', by: 'owner' });
    const gone = store.grants.add({ agent_type: 'tester', tool: 'Bash', scope_key: 'make', by: 'owner' });
    const c = store.grants.add({ agent_type: 'fixer', tool: 'Bash', scope_key: 'make', by: 'owner' });
    store.grants.revoke(gone, 'owner');
    assert.deepEqual(ids(store.grants.active()), [a, b, c]);
  });

  it('revoking a revoked grant throws', () => {
    const g = store.grants.add({ agent_type: 'tester', tool: 'Bash', scope_key: 'npm test', by: 'owner' });
    store.grants.revoke(g, 'owner');
    assert.throws(() => store.grants.revoke(g, 'second'));
    assert.equal(store.grants.get(g)?.revoked_by, 'owner');
  });
});
